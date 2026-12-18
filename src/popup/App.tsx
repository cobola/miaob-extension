import { useState, useEffect, useCallback } from 'react'
import './index.css'
import { PopupActivation } from '../components/PopupActivation'
import { userService } from '../services/user.service'
import { creditsService } from '../services/credits.service'
import { openMiaobPage, sendRuntimeMessage } from '../lib/api'
import { t } from '../lib/i18n'

// 获取扩展内资源的绝对 URL（popup 页面相对路径解析不同）
const assetUrl = (p: string) => chrome.runtime.getURL(p)

function todayStr() {
  // 用本地日期，和服务端「按 UTC 日」略有偏差也无所谓：服务端才是权威，这里只用于置灰按钮
  const d = new Date()
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
}

function App() {
  const [config, setConfig] = useState<any>(null)
  const [loading, setLoading] = useState(true)
  const [checking, setChecking] = useState(false)
  const [userId, setUserId] = useState('')
  const [credits, setCredits] = useState(0)
  const [isActivated, setIsActivated] = useState(false)
  // 签到（克制版）：静默展示，不弹窗、不加红点
  const [checkedInToday, setCheckedInToday] = useState(true)
  const [checkinBusy, setCheckinBusy] = useState(false)
  const [streak, setStreak] = useState(0)
  const [checkinError, setCheckinError] = useState('')
  const [miaobenDue, setMiaobenDue] = useState(0)
  const [miaobenDone, setMiaobenDone] = useState(false)
  const [promoCode, setPromoCode] = useState('')
  const [promoBusy, setPromoBusy] = useState(false)
  const [promoMessage, setPromoMessage] = useState('')
  const [promoError, setPromoError] = useState('')

  useEffect(() => {
    loadConfig()
    loadUser()
    void refreshBalance()
    const onFocus = () => { void refreshBalance() }
    const onVisibility = () => { if (document.visibilityState === 'visible') void refreshBalance() }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [])

  const refreshBalance = useCallback(async () => {
    try {
      const res = await creditsService.getBalance()
      setCredits(res.balance)
      setIsActivated(res.spendable)
      chrome.storage.local.set({ credits: res.balance, isActivated: res.spendable })
    } catch {
      // 网络错误时保留缓存值
    }
  }, [])

  const refreshMiaobenDue = useCallback(async () => {
    try {
      const res = await sendRuntimeMessage<{ dueToday?: number; doneToday?: boolean }>({ type: 'GET_MIAOBEN_DUE' })
      setMiaobenDue(Math.max(0, Number(res?.dueToday) || 0))
      setMiaobenDone(!!res?.doneToday)
    } catch {
      // 保留缓存值
    }
  }, [])

  useEffect(() => {
    if (!isActivated) {
      setMiaobenDue(0)
      setMiaobenDone(false)
      return
    }
    void refreshMiaobenDue()
    const onFocus = () => { void refreshMiaobenDue() }
    const onVisibility = () => { if (document.visibilityState === 'visible') void refreshMiaobenDue() }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [isActivated, refreshMiaobenDue])

  useEffect(() => {
    const handleStorageChange = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => {
      if (areaName !== 'local') return
      if (typeof changes.credits?.newValue === 'number') setCredits(changes.credits.newValue)
      if (typeof changes.isActivated?.newValue === 'boolean') setIsActivated(changes.isActivated.newValue)
    }
    try { chrome.storage.onChanged.addListener(handleStorageChange) } catch { /* ignore */ }
    return () => { try { chrome.storage.onChanged.removeListener(handleStorageChange) } catch { /* ignore */ } }
  }, [])

  const loadUser = () => {
    chrome.storage.local.get(['userId', 'credits', 'isActivated', 'miaobLastCheckin', 'consecutiveDays'], (result) => {
      if (result.userId) setUserId(result.userId as string)
      if (result.credits !== undefined) setCredits(result.credits as number)
      if (result.isActivated !== undefined) setIsActivated(result.isActivated as boolean)
      if (typeof result.consecutiveDays === 'number') setStreak(result.consecutiveDays)
      setCheckedInToday(result.miaobLastCheckin === todayStr())

      if (result.userId) {
        userService.getUserProfile(result.userId as string)
          .then(profile => {
            setCredits(profile.credits)
            setIsActivated(profile.isActivated)
            if (typeof profile.consecutiveDays === 'number') setStreak(profile.consecutiveDays)
            chrome.storage.local.set({ credits: profile.credits, isActivated: profile.isActivated, consecutiveDays: profile.consecutiveDays })
          })
          .catch(() => {}) // 网络错误时保持缓存值
      }
    })
  }

  const handleCheckin = async () => {
    if (checkinBusy || checkedInToday || !userId) return
    setCheckinBusy(true)
    setCheckinError('')
    try {
      const res = await userService.dailyCheckin(userId)
      if (res.alreadyCheckedIn) {
        setCheckedInToday(true)
      } else {
        const nextCredits = typeof res.balance === 'number' ? res.balance : res.credits
        setCredits(nextCredits)
        setStreak(res.consecutiveDays)
        setCheckedInToday(true)
        chrome.storage.local.set({
          credits: nextCredits,
          consecutiveDays: res.consecutiveDays,
          miaobLastCheckin: todayStr(),
        })
      }
    } catch (e) {
      setCheckinError(e instanceof Error ? e.message : t('popup_checkinFailed'))
    } finally {
      setCheckinBusy(false)
    }
  }

  const handleActivated = (newCredits?: number) => {
    if (typeof newCredits === 'number') setCredits(newCredits)
    setIsActivated(true)
    void refreshBalance()
  }

  const handleRedeemPromo = async () => {
    const code = promoCode.trim().toUpperCase()
    if (!code || promoBusy) return
    setPromoBusy(true)
    setPromoError('')
    setPromoMessage('')
    try {
      const res = await creditsService.redeemPromo(code)
      setCredits(res.balance)
      setPromoCode('')
      setPromoMessage(t('popup_promoSuccess', String(res.credits)))
      chrome.storage.local.set({ credits: res.balance })
    } catch (error) {
      setPromoError(t('popup_promoFailed', error instanceof Error ? error.message : ''))
    } finally {
      setPromoBusy(false)
    }
  }

  const loadConfig = async () => {
    chrome.storage.sync.get(['config'], (result) => {
      setConfig(result.config || getDefaultConfig())
      setLoading(false)
    })
  }

  const saveConfig = async (newConfig: any) => {
    chrome.storage.sync.set({ config: newConfig }, () => {
      setConfig(newConfig)
    })
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
      if (tab?.id) {
        await chrome.tabs.sendMessage(tab.id, { type: 'CONFIG_UPDATED', data: newConfig })
      }
    } catch { /* tab 可能没有 content script */ }
  }

  const handleManualCheck = async () => {
    setChecking(true)
    try {
      await chrome.runtime.sendMessage({ type: 'CHECK_PAGE' })
    } catch (error) {
      console.error('检查失败:', error)
    } finally {
      setChecking(false)
    }
  }

  const handleClearMarks = async () => {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
      if (tab?.id) {
        await chrome.tabs.sendMessage(tab.id, { type: 'CLEAR_ALL_MARKS' })
      }
    } catch (error) {
      console.error('清除失败:', error)
    }
  }

  const getDefaultConfig = () => ({
    enabled: true,
    autoCheck: true,
    debounceMs: 800,
    minLength: 4,
    checkOnBlur: true,
  })

  if (loading) {
    return (
      <div className="popup-container">
        <div className="flex items-center justify-center h-48">
          <div className="animate-pulse text-gray-400">{t('popup_loading')}</div>
        </div>
      </div>
    )
  }

  return (
    <div className="popup-container">
      {/* Header */}
      <div className="popup-header">
        <div className="flex items-center gap-3">
          <img src={assetUrl('src/assets/icons/icon128.png')} alt={t('popup_brand')} className="w-10 h-10 rounded-full" />
          <div>
            <h1 className="text-lg font-bold text-gray-900">{t('popup_brand')}</h1>
            <p className="text-xs text-gray-500">{t('popup_tagline')}</p>
          </div>
        </div>
        {userId && (
          <PopupActivation
            credits={credits}
            isActivated={isActivated}
            onActivated={handleActivated}
          />
        )}
      </div>

      {/* Actions */}
      <div className="popup-actions">
        <button
          onClick={handleManualCheck}
          disabled={checking}
          className="btn-primary"
        >
          {checking ? (
            <>
              <span className="spinner"></span>
              {t('popup_checking')}
            </>
          ) : (
            <>{t('popup_checkPage')}</>
          )}
        </button>
        <button onClick={handleClearMarks} className="btn-secondary">
          {t('popup_clearMarks')}
        </button>
      </div>

      {/* 每日签到（克制版）：仅在已激活账号显示，静默、不弹窗 */}
      {isActivated && (
        <div className="popup-checkin">
          {checkedInToday ? (
            <span className="popup-checkin-done">
              {streak > 0 ? t('popup_checkinDoneStreak', String(streak)) : t('popup_checkinDone')}
            </span>
          ) : (
            <button className="popup-checkin-btn" onClick={handleCheckin} disabled={checkinBusy}>
              {checkinBusy ? t('popup_checkinBusy') : t('popup_checkinCta')}
            </button>
          )}
          {checkinError && <span className="popup-checkin-error">{checkinError}</span>}
        </div>
      )}

      {/* 活动码兑换（已激活显示） */}
      {isActivated && (
        <div className="popup-promo">
          <div className="popup-promo-row">
            <input
              type="text"
              className="popup-promo-input"
              value={promoCode}
              maxLength={32}
              placeholder={t('popup_promoPlaceholder')}
              aria-label={t('popup_promoTitle')}
              onChange={(e) => setPromoCode(e.target.value.toUpperCase())}
              onKeyDown={(e) => { if (e.key === 'Enter') void handleRedeemPromo() }}
              disabled={promoBusy}
            />
            <button
              type="button"
              className="popup-promo-btn"
              onClick={() => void handleRedeemPromo()}
              disabled={promoBusy || !promoCode.trim()}
            >
              {promoBusy ? t('popup_promoBusy') : t('popup_promoBtn')}
            </button>
          </div>
          {promoMessage && <span className="popup-promo-ok">{promoMessage}</span>}
          {promoError && <span className="popup-promo-err">{promoError}</span>}
        </div>
      )}

      {/* 妙笔本入口：今日待复习 / 开始复习 */}
      {isActivated && (
        <div className="popup-miaoben">
          <div className="popup-miaoben-info">
            <span className="popup-miaoben-title">{t('popup_miaobenTitle')}</span>
            <span className="popup-miaoben-desc">
              {miaobenDue > 0 ? t('popup_miaobenDue', String(miaobenDue)) : (miaobenDone ? t('popup_miaobenDone') : t('popup_miaobenEmpty'))}
            </span>
          </div>
          <button type="button" className="popup-miaoben-btn" onClick={() => void openMiaobPage('/miaoben?tab=review')}>
            {miaobenDue > 0 ? t('popup_miaobenReview') : t('popup_miaobenOpen')}
          </button>
        </div>
      )}

      {/* 积分入口：充值/流水（已激活走网站一次性票据，未激活直接打开公开页） */}
      <div className="popup-credit-links">
        <button type="button" onClick={() => void openMiaobPage('/pricing')}>{t('credits_recharge')}</button>
        <button type="button" onClick={() => void openMiaobPage('/profile/credit-logs')}>{t('credits_logs')}</button>
      </div>

      {/* Settings */}
      <div className="popup-settings">
        <Toggle
          label={t('popup_enableCheck')}
          checked={config.enabled}
          onChange={(v) => saveConfig({ ...config, enabled: v })}
        />
        <Toggle
          label={t('popup_autoCheck')}
          checked={config.autoCheck}
          onChange={(v) => saveConfig({ ...config, autoCheck: v })}
        />
        <Toggle
          label={t('popup_checkOnBlur')}
          checked={config.checkOnBlur}
          onChange={(v) => saveConfig({ ...config, checkOnBlur: v })}
        />

      </div>

      {/* Footer */}
      <div className="popup-footer">
        <span>{t('popup_shortcut')}</span>
      </div>
    </div>
  )
}

function Toggle({ label, checked, onChange }: { label: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="toggle-row">
      <span>{label}</span>
      <button
        onClick={() => onChange(!checked)}
        className={`toggle-switch ${checked ? 'on' : ''}`}
      >
        <span className="toggle-knob" />
      </button>
    </div>
  )
}

export default App
