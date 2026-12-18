import { sendRuntimeMessage } from '../lib/api'

export interface PricingFeature {
  key: string
  name: string
  unit?: string
  price: number
  priceHigh?: number
  thresholdChars?: number
  maxChars?: number
  maxBlocks?: number
  maxBlockChars?: number
  slots?: number
  description?: string
}

export interface PricingPayload {
  priceVersion: string
  minExtensionVersion: string
  features: PricingFeature[]
  earnRules: Record<string, unknown>
  rechargeTiers: Array<{ amount: number; credits: number; bonus?: number; total: number }>
}

export interface CreditsBalanceResponse {
  userId?: string
  balance: number
  spendable: boolean
}

export interface PromoRedeemResponse {
  ok: boolean
  code: string
  credits: number
  balance: number
  remainingUses?: number
  expiresAt?: string
}

export const creditsService = {
  getPricing(): Promise<PricingPayload> {
    return sendRuntimeMessage<PricingPayload>({ type: 'GET_PRICING' })
  },

  getBalance(): Promise<CreditsBalanceResponse> {
    return sendRuntimeMessage<CreditsBalanceResponse>({ type: 'GET_BALANCE' })
  },

  redeemPromo(code: string): Promise<PromoRedeemResponse> {
    return sendRuntimeMessage<PromoRedeemResponse>({ type: 'REDEEM_PROMO', code })
  },
}
