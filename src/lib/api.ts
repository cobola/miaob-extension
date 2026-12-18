/**
 * 与 background 通信的统一封装：
 *  - 把 background 传来的结构化错误（status/code/data）保留在 ApiError 上
 *  - 提供付费请求的 requestId / 传输错误重试 / 错误状态整理工具
 */

export interface ApiErrorOptions {
  status?: number
  code?: string
  data?: Record<string, unknown>
}

export class ApiError extends Error {
  status?: number
  code?: string
  data?: Record<string, unknown>

  constructor(message: string, options: ApiErrorOptions = {}) {
    super(message)
    this.name = 'ApiError'
    this.status = options.status
    this.code = options.code
    this.data = options.data
  }
}

interface BackgroundResponse<T> {
  success?: boolean
  data?: T
  error?: string
  code?: string
  status?: number
}

export function sendRuntimeMessage<T = unknown>(message: Record<string, unknown>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
      reject(new ApiError('chrome.runtime not available'))
      return
    }
    try {
      chrome.runtime.sendMessage(message, (response: BackgroundResponse<T>) => {
        if (chrome.runtime.lastError) {
          reject(new ApiError(chrome.runtime.lastError.message || 'runtime error'))
          return
        }
        if (response?.success) {
          resolve(response.data as T)
          return
        }
        const data = response?.data && typeof response.data === 'object'
          ? (response.data as Record<string, unknown>)
          : undefined
        const code = typeof response?.code === 'string'
          ? response.code
          : (typeof data?.code === 'string' ? data.code : undefined)
        const status = typeof response?.status === 'number'
          ? response.status
          : (typeof data?.status === 'number' ? data.status : undefined)
        const messageText = response?.error || (typeof data?.message === 'string' ? data.message : '') || 'Unknown error'
        reject(new ApiError(messageText, { status, code, data }))
      })
    } catch (error) {
      reject(error instanceof Error ? error : new ApiError(String(error)))
    }
  })
}

/** 生成服务端要求的 UUID v4 requestId */
export function generateRequestId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID()
    }
  } catch { /* fall through */ }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16)
    const v = c === 'x' ? r : ((r & 0x3) | 0x8)
    return v.toString(16)
  })
}

/** 网络中断/超时等传输层不确定错误：请求可能已在服务端执行，只允许复用同一 requestId 重试 */
export function isTransportError(error: unknown): boolean {
  if (error instanceof ApiError) {
    if (error.code === 'TIMEOUT' || error.code === 'NETWORK_ERROR') return true
    return typeof error.status !== 'number' || error.status === 0
  }
  return false
}

/** 仅对传输层错误自动重试一次（复用同一 requestId / 请求体） */
export async function retryOnTransport<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (error) {
    if (!isTransportError(error)) throw error
    await new Promise((resolve) => setTimeout(resolve, 400))
    return run()
  }
}

export interface PaidErrorState {
  code?: string
  status?: number
  message: string
  balance?: number
  upgradeUrl?: string
  newPrice?: number
  priceVersion?: string
  refunded?: boolean
  required?: number
  transport?: boolean
}

export function toPaidErrorState(error: unknown): PaidErrorState {
  if (error instanceof ApiError) {
    const data = (error.data || {}) as Record<string, unknown>
    return {
      code: error.code || (typeof data.code === 'string' ? data.code : undefined),
      status: error.status ?? (typeof data.status === 'number' ? data.status : undefined),
      message: error.message,
      balance: typeof data.balance === 'number' ? data.balance : undefined,
      upgradeUrl: typeof data.upgradeUrl === 'string' ? data.upgradeUrl : undefined,
      newPrice: typeof data.newPrice === 'number' ? data.newPrice : undefined,
      priceVersion: typeof data.priceVersion === 'string' ? data.priceVersion : undefined,
      refunded: data.refunded === true,
      required: typeof data.required === 'number' ? data.required : undefined,
      transport: isTransportError(error),
    }
  }
  return {
    message: error instanceof Error ? error.message : String(error),
    transport: false,
  }
}

export function isActivationError(error: unknown): boolean {
  if (error instanceof ApiError) {
    const data = (error.data || {}) as Record<string, unknown>
    return error.code === 'ACTIVATION_REQUIRED' || data.code === 'ACTIVATION_REQUIRED' || error.status === 403
  }
  return false
}

/** 拿网站一次性登录票据打开页面；票据换取失败时直接打开公开页面 */
export async function openMiaobPage(nextPath: string): Promise<void> {
  const path = nextPath.startsWith('/') ? nextPath : `/${nextPath}`
  try {
    const resp = await sendRuntimeMessage<{ ticket?: string }>({ type: 'GET_WEB_TICKET' })
    if (resp?.ticket) {
      window.open(`https://miaob.net/auth/ticket?t=${encodeURIComponent(resp.ticket)}&next=${encodeURIComponent(path)}`, '_blank', 'noopener,noreferrer')
      return
    }
  } catch { /* 未激活/网络失败时退回公开链接 */ }
  window.open(`https://miaob.net${path}`, '_blank', 'noopener,noreferrer')
}
