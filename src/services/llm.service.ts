import type { TextError } from '../shared/types'
import { sendRuntimeMessage } from '../lib/api'

export interface LlmQuoteResponse {
  cached: boolean
  price: number
  balance: number
  priceVersion: string
}

export interface LlmCheckResponse {
  errors: TextError[]
  idioms?: Array<Record<string, unknown>>
  phrases?: Array<Record<string, unknown>>
  processedAt?: string
  stats?: {
    total: number
    typo: number
    grammar: number
    punctuation: number
    sensitive: number
    idioms: number
    phrases: number
  }
  cached: boolean
  cost: number
  price: number
  balance: number
  replayed?: boolean
}

export const llmService = {
  quote(text: string, lang: 'zh' | 'en' = 'zh'): Promise<LlmQuoteResponse> {
    return sendRuntimeMessage<LlmQuoteResponse>({ type: 'CHECK_TEXT_LLM_QUOTE', data: { text, lang } })
  },

  check(payload: {
    text: string
    lang?: 'zh' | 'en'
    requestId: string
    priceVersion: string
    expectedPrice: number
  }): Promise<LlmCheckResponse> {
    return sendRuntimeMessage<LlmCheckResponse>({ type: 'CHECK_TEXT_LLM', data: payload })
  },
}
