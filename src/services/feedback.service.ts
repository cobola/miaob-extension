import { TextError } from '../shared/types'
import { getFingerprint } from '../lib/fingerprint'

export interface FeedbackResponse {
  success: boolean
  credits: number
  balance?: number
  reward?: number
  message?: string
}

// 通过 background script 发消息（绕过 CORS）
interface FeedbackApiError extends Error {
  code?: string
  status?: number
}

function sendMessage<T>(message: Record<string, unknown>): Promise<T> {
  return new Promise((resolve, reject) => {
    if (typeof chrome === 'undefined' || !chrome.runtime?.sendMessage) {
      reject(new Error('chrome.runtime not available'))
      return
    }
    chrome.runtime.sendMessage(message, (response: { success: boolean; data?: T; error?: string; code?: string; status?: number }) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message))
      } else if (response?.success) {
        resolve(response.data as T)
      } else {
        const error = new Error(response?.error || 'Unknown error') as FeedbackApiError
        if (typeof response?.code === 'string') error.code = response.code
        if (typeof response?.status === 'number') error.status = response.status
        reject(error)
      }
    })
  })
}

export class FeedbackService {
  async submitFeedback(
    userId: string,
    error: TextError,
    isCorrect: boolean,
    context: string,
  ): Promise<FeedbackResponse> {
    const fingerprint = await getFingerprint()
    return sendMessage<FeedbackResponse>({
      type: 'SUBMIT_FEEDBACK',
      data: {
        userId,
        fingerprint,
        errorType: error.type,
        originalText: error.original,
        suggestion: error.suggestion,
        context,
        isCorrect,
      },
    })
  }

  async getStats() {
    return sendMessage({ type: 'GET_FEEDBACK_STATS' })
  }
}

export const feedbackService = new FeedbackService()
