import { sendRuntimeMessage } from '../lib/api'
import type { CreditsBalanceResponse } from './credits.service'

export class UserService {
  // 所有 API 都走 background 代理（绕过 CORS）
  async createAnonymousUser(fingerprint: string): Promise<{ userId: string; credits: number; inviteCode: string; isActivated: boolean }> {
    return sendRuntimeMessage({ type: 'CREATE_ANONYMOUS', fingerprint })
  }

  async getUserProfile(userId: string): Promise<{ userId: string; name?: string | null; credits: number; isActivated: boolean; consecutiveDays: number; inviteCode: string }> {
    return sendRuntimeMessage({ type: 'GET_PROFILE', userId })
  }

  async getBalance(): Promise<CreditsBalanceResponse> {
    return sendRuntimeMessage({ type: 'GET_BALANCE' })
  }

  async dailyCheckin(userId: string): Promise<{ ok: boolean; credits: number; balance?: number; consecutiveDays: number; alreadyCheckedIn: boolean; streakBonus: number }> {
    return sendRuntimeMessage({ type: 'DAILY_CHECKIN', userId })
  }

  // ===== 微信扫码激活 =====
  async startActivation(): Promise<{ ok: boolean; sessionId: string; expiresAt: string }> {
    return sendRuntimeMessage({ type: 'ACTIVATION_START' })
  }

  async getActivationStatus(sessionId: string): Promise<{ ok: boolean; status: string }> {
    return sendRuntimeMessage({ type: 'ACTIVATION_STATUS', sessionId })
  }

  async completeActivation(sessionId: string): Promise<{ ok: boolean; userId: string; credits: number; isActivated: boolean; extensionToken?: string }> {
    return sendRuntimeMessage({ type: 'ACTIVATION_COMPLETE', sessionId })
  }

  async getWechatQrcode(sessionId: string): Promise<{ ok: boolean; sessionId: string; qrcodeUrl: string; expiresAt: number }> {
    return sendRuntimeMessage({ type: 'WECHAT_QRCODE', sessionId })
  }

  async getWechatStatus(sessionId: string): Promise<{ ok: boolean; status: string; scanned?: boolean }> {
    return sendRuntimeMessage({ type: 'WECHAT_STATUS', sessionId })
  }

  async sendEmailCode(email: string): Promise<{ ok: boolean; message: string }> {
    return sendRuntimeMessage({ type: 'EMAIL_SEND_CODE', email })
  }

  async verifyEmail(email: string, code: string): Promise<{ ok: boolean; userId: string; credits: number; isActivated: boolean; extensionToken?: string; bonusPending?: number }> {
    return sendRuntimeMessage({ type: 'EMAIL_VERIFY', email, code })
  }
}

export const userService = new UserService()
