import { useCallback, useEffect, useRef, useState } from 'react'
import { creditsService, type PricingPayload } from '../services/credits.service'

export interface PricingState {
  pricing: PricingPayload | null
  loading: boolean
  error: boolean
  reload: () => Promise<void>
  featurePrice: (key: string, fallback: number) => number
}

export function usePricing(): PricingState {
  const [pricing, setPricing] = useState<PricingPayload | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)

  const reload = useCallback(async () => {
    setLoading(true)
    setError(false)
    try {
      const payload = await creditsService.getPricing()
      setPricing(payload)
    } catch {
      setPricing(null)
      setError(true)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void reload()
  }, [reload])

  const featurePrice = useCallback((key: string, fallback: number): number => {
    const feature = pricing?.features?.find((item) => item.key === key)
    return typeof feature?.price === 'number' ? feature.price : fallback
  }, [pricing])

  return { pricing, loading, error, reload, featurePrice }
}

export interface CreditsBalanceState {
  credits: number
  isActivated: boolean
  spendable: boolean
  loaded: boolean
  refresh: () => Promise<void>
  applyBalance: (balance?: number, spendable?: boolean) => void
  setActivated: (activated: boolean) => void
}

/** 余额/激活状态：storage 缓存 + 服务端 GET /api/credits/balance，打开/focus/visibilitychange 刷新 */
export function useCreditsBalance(): CreditsBalanceState {
  const [credits, setCreditsState] = useState(0)
  const [isActivated, setIsActivatedState] = useState(false)
  const [spendable, setSpendableState] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const mountedRef = useRef(true)

  const applyState = useCallback((balance?: number, canSpend?: boolean) => {
    if (typeof balance === 'number' && Number.isFinite(balance)) setCreditsState(balance)
    if (typeof canSpend === 'boolean') {
      setSpendableState(canSpend)
      setIsActivatedState(canSpend)
    }
  }, [])

  const refresh = useCallback(async () => {
    try {
      const res = await creditsService.getBalance()
      if (!mountedRef.current) return
      applyState(res.balance, res.spendable)
    } catch {
      // 网络错误时保留本地缓存值
    } finally {
      if (mountedRef.current) setLoaded(true)
    }
  }, [applyState])

  useEffect(() => {
    mountedRef.current = true
    try {
      chrome.storage.local.get(['credits', 'isActivated'], (result) => {
        if (!mountedRef.current) return
        if (typeof result.credits === 'number') setCreditsState(result.credits)
        if (result.isActivated === true) {
          setIsActivatedState(true)
          setSpendableState(true)
        }
        setLoaded(true)
      })
    } catch {
      setLoaded(true)
    }

    const handleStorageChange = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => {
      if (areaName !== 'local') return
      if (typeof changes.credits?.newValue === 'number') setCreditsState(changes.credits.newValue)
      if (typeof changes.isActivated?.newValue === 'boolean') {
        setIsActivatedState(changes.isActivated.newValue)
        if (changes.isActivated.newValue) setSpendableState(true)
      }
    }
    try { chrome.storage.onChanged.addListener(handleStorageChange) } catch { /* ignore */ }

    const onFocus = () => { void refresh() }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void refresh()
    }
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    void refresh()

    return () => {
      mountedRef.current = false
      try { chrome.storage.onChanged.removeListener(handleStorageChange) } catch { /* ignore */ }
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [refresh])

  const setActivated = useCallback((activated: boolean) => {
    setIsActivatedState(activated)
    if (activated) setSpendableState(true)
  }, [])

  return { credits, isActivated, spendable, loaded, refresh, applyBalance: applyState, setActivated }
}
