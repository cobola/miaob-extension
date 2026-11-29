import type { TextError } from '../shared/types'
import { t } from '../lib/i18n'

/**
 * 可编辑元素的错误提示。
 *
 * 旧实现把宿主元素包进一个 `.miaob-wrapper` div，再把提示面板作为兄弟节点塞进去：
 *   parent.insertBefore(wrapper, element); wrapper.appendChild(element)
 * 每检查一次，contenteditable / textarea / input 就被从原父节点摘下、再插进新 div——
 * 节点移动会让浏览器丢掉焦点和选区，用户打到一半光标就没了，后面敲的键全落空
 * （已在 Chrome 里实测复现：检测出问题的那一轮，activeElement 从输入框变成 BODY，
 * 下一次按键直接打不进去）。同时多出的 wrapper 打破了宿主布局：参与 flex 的
 * 输入框被压成一行高，面板还挤在输入框和下方按钮之间把原布局顶开。
 *
 * 现在零侵入：
 *   - 宿主 DOM 一个节点都不动，只在元素上改 outline 内联样式做描边
 *   - 提示挂到 document.body 上做 fixed 浮层，优先贴元素右侧，放不下再翻到下方/上方
 *   - 浮层 pointer-events: none，绝不挡输入、不挡按钮、不抢焦点
 *   - 输入中只显示一行计数条，失焦后再展开完整明细（否则一块面板一直压在下巴上）
 */

const Z_INDEX = '2147483000'
const TOOLTIP_Z_INDEX = '2147483001'
const GAP = 6
const EDGE = 8
const OUTLINE_ERROR = '2px solid #ef4444'
const OUTLINE_WARNING = '2px solid #f59e0b'

interface Mounted {
  node: HTMLElement
  errors: TextError[]
  /** 当前挂的是紧凑版还是完整版，用来判断聚焦状态变化时要不要重画 */
  compact: boolean
}

export class ErrorMarker {
  /** 宿主元素 → 已挂载的浮层 */
  private notices = new Map<HTMLElement, Mounted>()
  /** 宿主元素被我们改过的 outline（保存原值，清理时原样还原） */
  private outlines = new WeakMap<HTMLElement, { value: string; priority: string }>()
  private repositionBound = false
  private focusBound = new WeakSet<HTMLElement>()

  /* ---------- 宿主交互：只监听，不改结构 ---------- */

  private bindFocus(element: HTMLElement) {
    if (this.focusBound.has(element)) return
    this.focusBound.add(element)
    // 用捕获阶段：宿主自己在冒泡阶段 stopPropagation 也不会漏
    element.addEventListener('focus', this.onFocusChange, true)
    element.addEventListener('blur', this.onFocusChange, true)
  }

  private onFocusChange = (event: Event) => {
    const element = event.currentTarget as HTMLElement
    const mounted = this.notices.get(element)
    if (!mounted) return
    const shouldCompact = this.hasFocus(element)
    if (shouldCompact === mounted.compact) return
    this.render(element, mounted.errors)
  }

  /** 焦点是否在这个元素内部（contenteditable 里的嵌套节点也算） */
  private hasFocus(element: HTMLElement): boolean {
    const active = element.ownerDocument.activeElement
    return !!active && (active === element || element.contains(active))
  }

  /**
   * 描边只在元素上改 outline 内联样式：不动 class，避免命中宿主自己的选择器
   * （有些框架按 class 名做状态判断），清理时按原值还原。
   */
  private setOutline(element: HTMLElement, value: string) {
    if (!this.outlines.has(element)) {
      this.outlines.set(element, {
        value: element.style.getPropertyValue('outline') || '',
        priority: element.style.getPropertyPriority('outline') || '',
      })
    }
    element.style.setProperty('outline', value, 'important')
  }

  private restoreOutline(element: HTMLElement) {
    const saved = this.outlines.get(element)
    if (!saved) return
    this.outlines.delete(element)
    if (saved.value) element.style.setProperty('outline', saved.value, saved.priority)
    else element.style.removeProperty('outline')
    if (element.getAttribute('style') === '') element.removeAttribute('style')
  }

  /* ---------- 浮层定位 ---------- */

  private bindReposition() {
    if (this.repositionBound) return
    this.repositionBound = true
    // capture：输入框常在可滚动容器里，scroll 不会冒泡到 window
    window.addEventListener('scroll', this.repositionAll, true)
    window.addEventListener('resize', this.repositionAll)
  }

  private repositionAll = () => {
    for (const [element, mounted] of Array.from(this.notices)) {
      // 宿主被 SPA 卸载了：浮层留着就是孤儿，直接收掉
      if (!element.isConnected) {
        this.notices.delete(element)
        mounted.node.remove()
        continue
      }
      // 宿主滚出视口：收掉，免得一条提示孤零零挂在那儿指代不明
      const rect = element.getBoundingClientRect()
      if (rect.bottom < 0 || rect.top > window.innerHeight) {
        this.notices.delete(element)
        mounted.node.remove()
        continue
      }
      this.place(element, mounted.node)
    }
  }

  /**
   * 优先贴在元素右侧（宽输入框旁边通常有空白），右侧放不下再翻到下方/上方。
   * 贴着正下方时，表单里紧邻的下一行输入框正好被盖住，所以侧贴优先。
   */
  private place(element: HTMLElement, node: HTMLElement) {
    const rect = element.getBoundingClientRect()
    if (rect.width === 0 && rect.height === 0) return

    const box = node.getBoundingClientRect()
    const clampTop = (top: number) => Math.max(EDGE, Math.min(top, window.innerHeight - box.height - EDGE))
    const clampLeft = (left: number) => Math.max(EDGE, Math.min(left, window.innerWidth - box.width - EDGE))

    // 侧贴：右侧至少要能放下一个像样的面板，否则挤成竖条更难看
    const sideRoom = window.innerWidth - rect.right - GAP
    if (sideRoom >= Math.min(box.width, 240)) {
      node.style.top = `${Math.round(clampTop(rect.top))}px`
      node.style.left = `${Math.round(rect.right + GAP)}px`
      return
    }

    const spaceBelow = window.innerHeight - rect.bottom - GAP
    const spaceAbove = rect.top - GAP
    const above = spaceBelow < box.height && spaceAbove > spaceBelow
    const rawTop = above ? rect.top - box.height - GAP : rect.bottom + GAP

    node.style.top = `${Math.round(clampTop(rawTop))}px`
    node.style.left = `${Math.round(clampLeft(rect.left))}px`
  }

  /* ---------- 渲染 ---------- */

  private createShell(className: string): HTMLElement {
    const node = document.createElement('div')
    node.className = className
    // 宿主页面的 CSS 优先级不可控，定位相关一律走内联样式
    node.style.position = 'fixed'
    node.style.zIndex = Z_INDEX
    node.style.maxWidth = 'min(360px, calc(100vw - 16px))'
    return node
  }

  /** 输入中：只一行计数，不遮挡视野也不挡点击 */
  private buildCompact(errors: TextError[]): HTMLElement {
    const node = this.createShell('miaob-error-chip')
    const dot = document.createElement('span')
    dot.className = 'miaob-error-chip-dot'
    dot.textContent = '!'
    const text = document.createElement('span')
    text.textContent = t('marker_summary', errors.length)
    node.append(dot, text)
    return node
  }

  /** 失焦后：完整明细，条目可 hover 看建议 */
  private buildFull(errors: TextError[]): HTMLElement {
    const node = this.createShell('miaob-error-panel')

    const summary = document.createElement('div')
    summary.className = 'miaob-error-summary'
    summary.textContent = t('marker_summary', errors.length)
    node.appendChild(summary)

    const list = document.createElement('div')
    list.className = 'miaob-error-list'

    errors.slice(0, 5).forEach((error) => {
      const item = document.createElement('div')
      item.className = `miaob-error-item miaob-error-item-${error.type}`

      const suggestion = error.suggestion ? ` -> ${error.suggestion}` : ''
      item.textContent = `${error.original}: ${error.message}${suggestion}`
      item.addEventListener('mouseenter', () => this.showTooltip(item, error))
      item.addEventListener('mouseleave', () => this.hideTooltip())
      list.appendChild(item)
    })

    if (errors.length > 5) {
      const more = document.createElement('div')
      more.className = 'miaob-error-more'
      more.textContent = t('marker_more', errors.length - 5)
      list.appendChild(more)
    }

    node.appendChild(list)
    return node
  }

  private render(element: HTMLElement, errors: TextError[]) {
    this.unmount(element)
    if (!element.isConnected) return

    const compact = this.hasFocus(element)
    const node = compact ? this.buildCompact(errors) : this.buildFull(errors)
    document.body.appendChild(node)
    this.bindReposition()
    this.place(element, node)
    this.notices.set(element, { node, errors, compact })
  }

  private unmount(element: HTMLElement) {
    const mounted = this.notices.get(element)
    if (mounted) mounted.node.remove()
    this.notices.delete(element)
  }

  /* ---------- 对外接口 ---------- */

  // 标注输入区域错误
  markErrors(element: HTMLElement, errors: TextError[]) {
    this.bindFocus(element)
    this.setOutline(element, OUTLINE_ERROR)
    this.render(element, errors)
  }

  showServiceError(element: HTMLElement, message: string) {
    this.unmount(element)
    this.setOutline(element, OUTLINE_WARNING)
    if (!element.isConnected) return

    // 服务不可用只提示一次、不跟随输入：挂个固定位置的短条即可，同样不挡交互
    const node = this.createShell('miaob-service-error')
    node.textContent = t('marker_noService', message)
    document.body.appendChild(node)
    this.bindReposition()
    this.place(element, node)
    this.notices.set(element, { node, errors: [], compact: false })
  }

  // 添加悬浮提示
  attachTooltip(marker: HTMLElement, error: TextError) {
    marker.addEventListener('mouseenter', () => {
      this.showTooltip(marker, error)
    })

    marker.addEventListener('mouseleave', () => {
      this.hideTooltip()
    })
  }

  // 显示提示
  showTooltip(marker: HTMLElement, error: TextError) {
    // 移除旧提示
    this.hideTooltip()

    const tooltip = document.createElement('div')
    tooltip.className = 'miaob-tooltip'
    tooltip.style.zIndex = TOOLTIP_Z_INDEX
    tooltip.innerHTML = `
      <div class="miaob-tooltip-message">${error.message}</div>
      ${error.suggestion ? `
        <div class="miaob-tooltip-suggestion">
          ${t('marker_suggestion', error.suggestion)}
        </div>
        <button class="miaob-tooltip-fix">${t('marker_fix')}</button>
      ` : ''}
    `

    // 定位：默认在条目下方，放不下就翻到上方
    const rect = marker.getBoundingClientRect()
    tooltip.style.position = 'fixed'
    tooltip.style.left = `${rect.left}px`
    tooltip.style.top = `${rect.bottom + 5}px`
    tooltip.style.maxWidth = 'min(300px, calc(100vw - 16px))'

    document.body.appendChild(tooltip)

    const box = tooltip.getBoundingClientRect()
    if (rect.bottom + 5 + box.height > window.innerHeight - EDGE) {
      tooltip.style.top = `${Math.max(EDGE, rect.top - box.height - 5)}px`
    }
    if (rect.left + box.width > window.innerWidth - EDGE) {
      tooltip.style.left = `${Math.max(EDGE, window.innerWidth - box.width - EDGE)}px`
    }

    // 修复按钮
    const fixBtn = tooltip.querySelector('.miaob-tooltip-fix')
    if (fixBtn) {
      fixBtn.addEventListener('click', () => {
        this.applyFix(marker, error)
        this.hideTooltip()
      })
    }
  }

  // 隐藏提示
  hideTooltip() {
    const tooltip = document.querySelector('.miaob-tooltip')
    if (tooltip) {
      tooltip.remove()
    }
  }

  // 应用修复
  applyFix(_marker: HTMLElement, error: TextError) {
    // TODO: 实现文本替换逻辑
    console.log('应用修复:', error)
  }

  // 清除所有标注
  clearAll() {
    for (const element of Array.from(this.notices.keys())) {
      this.clearMarkers(element)
    }
  }

  // 清除标注
  clearMarkers(element: HTMLElement) {
    this.unmount(element)
    this.restoreOutline(element)
  }
}
