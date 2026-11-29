# 输入框提示回归验证（零依赖，用本机 Chrome 跑）

复现并验证「插件在输入框里检测出重复字后，用户打不下去字」这个 bug。

## 为什么要这一套

线上问题不是"检测错了字"，而是**插件改坏了宿主页面结构**：旧实现每检查一次
都会把输入框从原父节点摘下、包进一个 `div.miaob-wrapper` 再插回去。
节点被移动，浏览器就会丢掉焦点和选区——用户正打字时光标消失，后续按键全部落空。
用 jsdom 之类测不出来（没有真实焦点与布局），所以这里用**真实 Chrome + 真实构建产物**。

## 怎么跑

```bash
# 1. 构建（只要 content bundle 即可，不需要整包）
npx esbuild src/content/index.ts --bundle --format=iife --minify --target=chrome100 --outfile=/tmp/content-after.js
npx esbuild ../miaob-server/dist/check/checkers/typo.checker.js --bundle --format=iife --global-name=TypoBundle --outfile=/tmp/typo.js

# 2. 跑某个场景（$BUNDLE 指向待测 content.js，$LABEL 是输出前缀）
BUNDLE=/tmp/content-after.js LABEL=after bash verify/input-marker/run.sh chat-composer
```

每个页面都能单独用 Chrome 打开（`file://` 即可），结果会渲染在页面顶部的
`RESULT {...}` 里，也可以直接肉眼看视觉。

## 场景与判定

| 页面 | 复现的问题 | 修复后应满足 |
|---|---|---|
| `chat-composer.html` | 检测到问题后焦点丢失，下一键打不进去；输入框被压成一行高 | `activeElement` 始终是输入框；可见文本持续增长；`#prompt` 的父节点仍是 `.composer` |
| `fields.html` | textarea / input 同样被 wrapper 包裹、布局被顶开 | 父节点不变、高度不变、面板不压住字段和相邻按钮 |
| `ime.html` | 中文输入法组字期间把拼音送检 | 组字期间 `CHECK_BLOCKS` 调用数为 0，落字后才送检 |
| `hover.html` | 提示面板挡住点击 | 面板 `pointer-events: none`，条目可 hover 出 tooltip |

## 关键判定字段

- `activeElement` / `focusInPrompt`：焦点是否还在输入框。**焦点丢了 = 用户打不了字**，这是本 bug 的核心。
- `promptParent` / `composerChildren`：宿主 DOM 结构是否被改动。
- `promptHeight` / `panelOverlapsPrompt`：布局是否被顶开、面板是否压住输入区。
- `chipPresent`：输入中应只显示紧凑计数条，失焦后才展开完整明细。

## 实测结论（2026-11-29，Chrome 158）

`--before`（HEAD 行为）的复现输出：

```
{"label":"4_continue_typing_after_panel", "promptParent":"DIV.miaob-wrapper",
 "panelPointerEvents":"auto", "promptHeight":30,
 "activeElement":"BODY", "focusInPrompt":false, "classList":["miaob-has-errors"]}
{"step":"4", "blockedAt":"的"}
```

即：检测出问题的瞬间，输入框被包进 `div.miaob-wrapper`，焦点从输入框掉到 `BODY`，
高度从 100px 塌成 30px，用户下一次按键（`的`）**打不进去**。

修复后同一场景：

```
{"label":"4_continue_typing_after_panel", "promptParent":"composer",
 "promptHeight":100, "activeElement":"prompt", "focusInPrompt":true}
{"step":"4", "ok":true, "typedSoFar":"PDF to Markdown的话你你你有什么的"}
```

## 根因

`ErrorMarker.getOrCreateWrapper()` 里这两行：

```ts
element.parentElement?.insertBefore(wrapper, element)
wrapper.appendChild(element)
```

每次检查都会把输入框从原父节点摘下、插进新建的 `div`。
**移动一个正在聚焦的可编辑节点，浏览器会丢弃其焦点与选区**——这是 DOM 规范行为，
不是插件"故意"抢焦点。同一操作还破坏了宿主的 flex 布局（输入框被压成一行高）。

## 修法

`marker.ts` 改为零侵入：宿主 DOM 一个节点都不动，提示挂 `document.body` 做 fixed 浮层，
`pointer-events: none`，聚焦时只显示紧凑计数条、失焦才展开明细。

顺带修的两处同源问题：
- `index.ts` 增加 `compositionstart/end` 处理：中文输入法组字期间不送检（修复前会把拼音 `ni` 送去检查）。
- `traverse.ts` / `getPageTextForStats` 的排除选择器补上新的浮层类名，避免把插件自己画的提示当正文采集。
