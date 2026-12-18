import { ApiError } from '../lib/api'

export interface MinutesSummarySection {
  heading: string
  points: string[]
}

export interface MinutesSummaryActionItem {
  task: string
  owner: string
  due: string
}

export interface MinutesSummary {
  title: string
  overview: string
  sections: MinutesSummarySection[]
  actionItems: MinutesSummaryActionItem[]
}

export interface MinutesSummaryResponse {
  summary: MinutesSummary
  model: string
  cached: boolean
  price?: number
  cost?: number
  balance?: number
  replayed?: boolean
}

export interface MinutesQuoteRequest {
  title: string
  transcript: string
  sourceUrl?: string
  refresh?: boolean
}

export interface MinutesQuoteResponse {
  normalizedChars: number
  price: number
  basePrice: number
  cached: boolean
  balance: number
  priceVersion: string
}

export interface MinutesSummaryRequest {
  requestId: string
  priceVersion: string
  expectedPrice: number
  title: string
  transcript: string
  sourceUrl?: string
  refresh?: boolean
}

function explainRuntimeError(message: string): string {
  if (/message port closed|extension context invalidated/i.test(message)) {
    return '扩展连接已断开，请刷新当前页面后重试'
  }
  return message
}

interface MinutesBackgroundResponse<T> {
  success?: boolean
  data?: T
  error?: string
  code?: string
  status?: number
}

// 扩展最低支持 Chrome 105，Promise.withResolvers 不可用
function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function minutesSend<T>(type: string, data: unknown): Promise<T> {
  const { promise, resolve, reject } = deferred<T>()
  if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
    reject(new ApiError('chrome.runtime not available'))
    return promise
  }
  // 长会议摘要可能等待 30s 以上；定时 ping 保持 MV3 service worker 活跃，避免消息端口被关闭
  const keepalive = window.setInterval(() => {
    try {
      chrome.runtime.sendMessage({ type: 'MIAOB_PING' }, () => { void chrome.runtime.lastError })
    } catch { /* 页面卸载/扩展更新时忽略 */ }
  }, 15_000)
  try {
    chrome.runtime.sendMessage({ type, data }, (response: MinutesBackgroundResponse<T>) => {
      window.clearInterval(keepalive)
      if (chrome.runtime.lastError) {
        reject(new ApiError(explainRuntimeError(chrome.runtime.lastError.message || '未知错误')))
      } else if (response?.success) {
        resolve(response.data as T)
      } else {
        const body = response?.data && typeof response.data === 'object'
          ? (response.data as Record<string, unknown>)
          : undefined
        const code = typeof response?.code === 'string'
          ? response.code
          : (typeof body?.code === 'string' ? body.code : undefined)
        const status = typeof response?.status === 'number'
          ? response.status
          : (typeof body?.status === 'number' ? body.status : undefined)
        reject(new ApiError(response?.error || '请求失败，请重试', { status, code, data: body }))
      }
    })
  } catch (error) {
    window.clearInterval(keepalive)
    const message = error instanceof Error ? error.message : String(error)
    reject(new ApiError(explainRuntimeError(message)))
  }
  return promise
}

export const minutesService = {
  quote(data: MinutesQuoteRequest): Promise<MinutesQuoteResponse> {
    return minutesSend<MinutesQuoteResponse>('MINUTES_QUOTE', data)
  },

  summarize(data: MinutesSummaryRequest): Promise<MinutesSummaryResponse> {
    return minutesSend<MinutesSummaryResponse>('MINUTES_SUMMARY', data)
  },
}
