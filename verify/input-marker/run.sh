#!/usr/bin/env bash
#
# 输入框提示回归验证：用本机 Chrome（headless）跑真实构建产物。
#
#   bash verify/input-marker/run.sh              # 全部场景
#   bash verify/input-marker/run.sh chat-composer # 单个场景
#   bash verify/input-marker/run.sh --before     # 额外构建一份 HEAD 版本做对比
#
# 依赖：本机 Google Chrome、node。不依赖 puppeteer/jsdom。
set -euo pipefail
cd "$(dirname "$0")"

CHROME="${CHROME_BIN:-/Applications/Google Chrome.app/Contents/MacOS/Google Chrome}"
ROOT="$(cd ../.. && pwd)"
ESBUILD="$ROOT/node_modules/.bin/esbuild"
TYPO_DIST="$ROOT/../miaob-server/dist/check/checkers/typo.checker.js"

if [[ ! -x "$CHROME" ]]; then
  echo "找不到 Chrome，可用 CHROME_BIN 指定" >&2
  exit 1
fi
if [[ ! -x "$ESBUILD" ]]; then
  echo "找不到 esbuild，请先在 $ROOT 跑 npm install" >&2
  exit 1
fi

# 1. 待测产物：当前工作区
"$ESBUILD" "$ROOT/src/content/index.ts" --bundle --format=iife --minify --target=chrome100 \
  --outfile=./content.js --log-level=warning
"$ESBUILD" "$ROOT/src/content/index.css" --bundle --outfile=./content.css --log-level=warning 2>/dev/null ||
  cp "$ROOT/dist/content.css" ./content.css 2>/dev/null || : > ./content.css

# 服务端规则引擎（复现"检测到重复的字"要用真实规则，不是随手 mock）
if [[ -f "$TYPO_DIST" ]]; then
  "$ESBUILD" "$TYPO_DIST" --bundle --format=iife --global-name=TypoBundle \
    --outfile=./typo.js --log-level=warning
else
  echo "缺少 $TYPO_DIST，先用 miaob-server/npm run build 构建服务端" >&2
  exit 1
fi

# 可选：HEAD 版本，用于复现修复前行为
if [[ "${1:-}" == "--before" ]]; then
  git -C "$ROOT" stash push -- src/content/marker.ts src/content/styles.css \
    src/content/index.ts src/content/dom/traverse.ts >/dev/null 2>&1 || true
  "$ESBUILD" "$ROOT/src/content/index.ts" --bundle --format=iife --minify --target=chrome100 \
    --outfile=./content-before.js --log-level=warning
  git -C "$ROOT" stash pop >/dev/null 2>&1 || true
  echo "已生成 content-before.js（HEAD 行为）"
  BUNDLE="./content-before.js"
  shift
fi
BUNDLE="${BUNDLE:-./content.js}"

run_page() {
  local page="$1" bundle="${2:-$BUNDLE}"
  local profile="./.profile-$(basename "$page" .html)"
  rm -rf "$profile"
  "$CHROME" --headless=new --no-sandbox --disable-gpu --disable-software-rasterizer \
    --no-first-run --no-default-browser-check \
    --user-data-dir="$profile" --virtual-time-budget=25000 \
    --dump-dom "file://$PWD/$page?bundle=$bundle" 2>/dev/null |
    python3 -c '
import re, sys, json
html = sys.stdin.read()
m = re.search(r"RESULT (\[.*?\]|\{.*?\})</(?:pre|div)>", html, re.S)
if not m:
    print("  NO RESULT — 页面未跑完或产物未加载")
    sys.exit(1)
data = json.loads(m.group(1))
for row in (data if isinstance(data, list) else [data]):
    print("  " + json.dumps(row, ensure_ascii=False))
'
  rm -rf "$profile"
}

PAGES=("$@")
if [[ ${#PAGES[@]} -eq 0 ]]; then
  PAGES=(chat-composer fields ime hover)
fi

fail=0
for name in "${PAGES[@]}"; do
  page="${name%.html}.html"
  echo ""
  echo "===== $page ====="
  run_page "$page" || fail=1
done

echo ""
if [[ $fail -eq 0 ]]; then
  echo "全部场景跑完。判定标准见 README.md。"
else
  echo "有场景未产出结果，检查上面的 NO RESULT。" >&2
fi
exit $fail
