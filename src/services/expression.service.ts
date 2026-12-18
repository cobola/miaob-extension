import { sendRuntimeMessage } from '../lib/api'

export interface ExpressionBlockInput {
  id: string
  text: string
}

export interface ExpressionFinding {
  type: string
  text: string
  start: number
  end: number
  score: number
  tags?: string[]
}

export interface ExpressionQuoteResponse {
  price: number
  priceVersion: string
  balance: number
  cachedBlocks: Array<{ id: string; expressions: ExpressionFinding[] }>
  uncachedBlocks: number
  uncachedIds: string[]
  cached: boolean
}

export interface ExpressionAnalyzeResponse {
  blocks: Array<{ id: string; expressions: ExpressionFinding[] }>
  cached: boolean
  cost: number
  price: number
  balance: number
  replayed?: boolean
}

export const expressionService = {
  quote(blocks: ExpressionBlockInput[]): Promise<ExpressionQuoteResponse> {
    return sendRuntimeMessage<ExpressionQuoteResponse>({ type: 'EXPRESSIONS_QUOTE', data: { blocks } })
  },

  analyze(payload: {
    blocks: ExpressionBlockInput[]
    requestId: string
    priceVersion: string
    expectedPrice: number
  }): Promise<ExpressionAnalyzeResponse> {
    return sendRuntimeMessage<ExpressionAnalyzeResponse>({ type: 'EXPRESSIONS_ANALYZE', data: payload })
  },
}
