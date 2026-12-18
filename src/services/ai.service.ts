import { sendRuntimeMessage } from '../lib/api'
import type { ExpressionBlockInput, ExpressionFinding } from './expression.service'
import type { TextError } from '../shared/types'

export interface AiAnalyzeQuoteInput {
  blocks: ExpressionBlockInput[]
  selectionText?: string
  lang?: 'zh' | 'en'
}

export interface AiAnalyzeQuoteResponse {
  price: number
  priceVersion: string
  balance: number
  cached: boolean
  totalChars: number
  expressionUncached: number
  deepChars: number
  deepTruncated: boolean
  selectionUsed: boolean
  deepCached: boolean
}

export interface AiAnalyzeResponse {
  blocks: Array<{ id: string; expressions: ExpressionFinding[] }>
  errors: TextError[]
  deepChars: number
  deepTruncated: boolean
  selectionUsed: boolean
  cached: boolean
  cost: number
  price: number
  balance: number
  noResult?: boolean
  refunded?: boolean
  replayed?: boolean
}

export const aiService = {
  quote(payload: AiAnalyzeQuoteInput): Promise<AiAnalyzeQuoteResponse> {
    return sendRuntimeMessage<AiAnalyzeQuoteResponse>({ type: 'AI_ANALYZE_QUOTE', data: payload })
  },
  analyze(payload: AiAnalyzeQuoteInput & {
    requestId: string
    priceVersion: string
    expectedPrice: number
  }): Promise<AiAnalyzeResponse> {
    return sendRuntimeMessage<AiAnalyzeResponse>({ type: 'AI_ANALYZE', data: payload })
  },
}
