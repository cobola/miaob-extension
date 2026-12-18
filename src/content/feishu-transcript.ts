export interface TranscriptParagraph {
  speaker: string
  time: string
  text: string
}

export interface ExtractedTranscript {
  title: string
  transcript: string
  paragraphCount: number
  charCount: number
}

export interface TranscriptProgress {
  count: number
  chars: number
  ratio: number
}

const HOLDER_SELECTOR = '#minutes-detail-transcript .rc-virtual-list-holder, .rc-virtual-list-holder'
const PARAGRAPH_SELECTOR = '.transcript-paragraph-item'

export function isFeishuMinutesUrl(href: string): boolean {
  try {
    const url = new URL(href)
    return /(^|\.)(feishu\.cn|larksuite\.com)$/i.test(url.hostname) && /^\/minutes\//i.test(url.pathname)
  } catch {
    return false
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function readParagraph(el: Element): TranscriptParagraph | null {
  const content = el.querySelector('.mm-paragraph-content')?.textContent || el.textContent || ''
  const text = content.replace(/\u200b/g, '').replace(/\s+/g, ' ').trim()
  if (!text) return null
  const speaker = el.querySelector('.p-user-name-editable')?.getAttribute('user-name-content')?.trim() || ''
  const time = el.querySelector('.p-time')?.getAttribute('time-content')?.trim() || ''
  return { speaker, time, text }
}

function getMinutesTitle(): string {
  const raw = (document.title || '').trim()
  return raw.replace(/\s*[-_–|]\s*飞书.*$/i, '').replace(/\s*[-_–|]\s*Feishu.*$/i, '').trim() || '会议纪要'
}

function formatTranscript(paragraphs: TranscriptParagraph[]): string {
  return paragraphs.map((p) => {
    const prefix = [p.time ? `[${p.time}]` : '', p.speaker ? `${p.speaker}:` : ''].filter(Boolean).join(' ')
    return prefix ? `${prefix} ${p.text}` : p.text
  }).join('\n')
}

/**
 * 读取飞书妙记的虚拟滚动转写列表。
 * 页面只渲染视口内的段落，需要滚动 holder 逐屏收集并对同段去重；结束后恢复原滚动位置。
 */
export async function extractFeishuTranscript(
  onProgress?: (progress: TranscriptProgress) => void,
): Promise<ExtractedTranscript> {
  const started = Date.now()
  let holder: HTMLElement | null = null
  while (Date.now() - started < 15_000) {
    holder = document.querySelector<HTMLElement>(HOLDER_SELECTOR)
    if (holder && document.querySelector(PARAGRAPH_SELECTOR)) break
    await sleep(300)
  }
  if (!holder) {
    throw new Error('未找到妙记文字记录，请确认已展开 Transcript（文字记录）')
  }

  const savedScrollTop = holder.scrollTop
  const seen = new Map<string, TranscriptParagraph>()

  const collect = () => {
    for (const el of document.querySelectorAll(PARAGRAPH_SELECTOR)) {
      const paragraph = readParagraph(el)
      if (!paragraph) continue
      const key = `${paragraph.time}|${paragraph.speaker}|${paragraph.text}`
      if (!seen.has(key)) seen.set(key, paragraph)
    }
  }

  const report = () => {
    if (!onProgress) return
    let chars = 0
    for (const p of seen.values()) chars += p.text.length + p.speaker.length + 8
    const maxScroll = Math.max(1, holder!.scrollHeight - holder!.clientHeight)
    const ratio = holder!.scrollHeight <= holder!.clientHeight ? 1 : Math.min(1, holder!.scrollTop / maxScroll)
    onProgress({ count: seen.size, chars, ratio })
  }

  try {
    holder.scrollTop = 0
    holder.dispatchEvent(new Event('scroll', { bubbles: true }))
    await sleep(200)
    collect()
    report()

    const step = Math.max(240, Math.floor(holder.clientHeight * 0.8))
    let y = 0
    let guard = 0
    while (guard++ < 400) {
      const maxScroll = Math.max(0, holder.scrollHeight - holder.clientHeight)
      if (y >= maxScroll) break
      y = Math.min(maxScroll, y + step)
      holder.scrollTop = y
      holder.dispatchEvent(new Event('scroll', { bubbles: true }))
      await sleep(90)
      collect()
      report()
      if (seen.size > 5000) break
    }
    await sleep(120)
    collect()
    report()
  } finally {
    holder.scrollTop = savedScrollTop
  }

  const paragraphs = [...seen.values()]
  if (paragraphs.length === 0) throw new Error('没有读取到妙记转写内容')
  return {
    title: getMinutesTitle(),
    transcript: formatTranscript(paragraphs),
    paragraphCount: paragraphs.length,
    charCount: formatTranscript(paragraphs).length,
  }
}
