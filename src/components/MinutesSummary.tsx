import { useEffect, useRef, useState } from 'react'
import '../styles/minutes-summary.css'
import { extractFeishuTranscript, type TranscriptProgress } from '../content/feishu-transcript'
import { minutesService, type MinutesQuoteResponse, type MinutesSummary } from '../services/minutes.service'
import { useCreditsBalance, usePricing } from '../lib/hooks'
import { generateRequestId, openMiaobPage, retryOnTransport, toPaidErrorState, type PaidErrorState } from '../lib/api'
import { creditsService } from '../services/credits.service'
import { t } from '../lib/i18n'
import { ActivationPrompt } from './ActivationPrompt'
import { PaidErrorNotice } from './PaidErrorNotice'

interface SummaryResponse {
  summary: MinutesSummary
  model: string
  cached: boolean
  price?: number
  cost?: number
  balance?: number
  replayed?: boolean
}

interface QuoteState {
  quote: MinutesQuoteResponse
  refresh: boolean
}

interface ExtractedState {
  title: string
  transcript: string
}

type Status = 'idle' | 'extracting' | 'quoting' | 'quoted' | 'summarizing' | 'done' | 'error'

function summaryToText(summary: MinutesSummary): string {
  const lines: string[] = [summary.title, '']
  if (summary.overview) lines.push(summary.overview, '')
  for (const section of summary.sections) {
    lines.push(`【${section.heading}】`)
    for (const point of section.points) lines.push(`• ${point}`)
    lines.push('')
  }
  if (summary.actionItems.length > 0) {
    lines.push(`【${t('minutes_todo')}】`)
    for (const item of summary.actionItems) {
      const meta = [item.owner, item.due].filter(Boolean).join(' / ')
      lines.push(`☐ ${item.task}${meta ? `（${meta}）` : ''}`)
    }
  }
  return lines.join('\n').trim()
}

async function copyToClipboard(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    return
  } catch {
    // 剪贴板 API 不可用时回退到 execCommand
  }
  const ta = document.createElement('textarea')
  ta.value = text
  ta.style.position = 'fixed'
  ta.style.opacity = '0'
  document.body.appendChild(ta)
  ta.select()
  try { document.execCommand('copy') } finally { ta.remove() }
}

const LOCAL_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const LOCAL_CACHE_PREFIX = 'miaob_minutes_summary_'

function getMinutesToken(url: string): string | null {
  try {
    const match = new URL(url).pathname.match(/^\/minutes\/([^/?#]+)/i)
    return match?.[1] || null
  } catch {
    return null
  }
}

function storageGet(key: string): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    try {
      chrome.storage.local.get([key], (result) => {
        void chrome.runtime.lastError
        resolve(result || null)
      })
    } catch {
      resolve(null)
    }
  })
}

async function loadLocalCache(pageUrl: string): Promise<SummaryResponse | null> {
  const token = getMinutesToken(pageUrl)
  if (!token) return null
  const key = LOCAL_CACHE_PREFIX + token
  const stored = await storageGet(key)
  const entry = stored?.[key] as { savedAt?: unknown; response?: unknown } | undefined
  if (!entry || typeof entry.savedAt !== 'number') return null
  if (Date.now() - entry.savedAt > LOCAL_CACHE_TTL_MS) {
    try { chrome.storage.local.remove(key, () => { void chrome.runtime.lastError }) } catch { /* ignore */ }
    return null
  }
  const response = entry.response as SummaryResponse | undefined
  if (!response || typeof response !== 'object' || !response.summary) return null
  return { summary: response.summary, model: response.model || '', cached: true, cost: 0 }
}

function saveLocalCache(pageUrl: string, response: SummaryResponse): void {
  const token = getMinutesToken(pageUrl)
  if (!token) return
  try {
    chrome.storage.local.set({
      [LOCAL_CACHE_PREFIX + token]: {
        savedAt: Date.now(),
        response: { summary: response.summary, model: response.model },
      },
    }, () => { void chrome.runtime.lastError })
  } catch { /* ignore */ }
}

interface MinutesSummaryPanelProps {
  pageUrl: string
  open: boolean
  onClose: () => void
}

export function MinutesSummaryPanel({ pageUrl, open, onClose }: MinutesSummaryPanelProps) {
  const [status, setStatus] = useState<Status>('idle')
  const [progress, setProgress] = useState<TranscriptProgress | null>(null)
  const [result, setResult] = useState<SummaryResponse | null>(null)
  const [quoteState, setQuoteState] = useState<QuoteState | null>(null)
  const [quoteNotice, setQuoteNotice] = useState('')
  const [errorState, setErrorState] = useState<PaidErrorState | null>(null)
  const [localError, setLocalError] = useState('')
  const [copied, setCopied] = useState(false)
  const [showActivationGate, setShowActivationGate] = useState(false)
  const generationRef = useRef(0)
  const lastRefreshRef = useRef(false)
  const extractedRef = useRef<ExtractedState | null>(null)
  const pendingSummaryRef = useRef<{ requestId: string; payload: Parameters<typeof minutesService.summarize>[0] } | null>(null)
  const errorOriginRef = useRef<'quote' | 'confirm' | 'local'>('local')

  const { credits, isActivated, loaded: creditsLoaded, refresh: refreshBalance, applyBalance, setActivated } = useCreditsBalance()
  const { loading: pricingLoading, error: pricingError, reload: reloadPricing } = usePricing()
  const pricingBlocked = pricingLoading || pricingError

  useEffect(() => {
    const id = ++generationRef.current
    setStatus('idle')
    setProgress(null)
    setResult(null)
    setQuoteState(null)
    setQuoteNotice('')
    setErrorState(null)
    setLocalError('')
    setCopied(false)
    setShowActivationGate(false)
    lastRefreshRef.current = false
    extractedRef.current = null
    pendingSummaryRef.current = null
    void (async () => {
      const cached = await loadLocalCache(pageUrl)
      if (id !== generationRef.current) return
      if (cached) {
        setResult(cached)
        setStatus('done')
      }
    })()
  }, [pageUrl])

  useEffect(() => {
    if (open) void refreshBalance()
  }, [open, refreshBalance])

  const handleActivated = () => {
    setActivated(true)
    setShowActivationGate(false)
    void refreshBalance()
  }

  const requireActivation = async (): Promise<boolean> => {
    try {
      const res = await creditsService.getBalance()
      applyBalance(res.balance, res.spendable)
      if (res.spendable) return true
    } catch {
      if (isActivated) return true
    }
    setShowActivationGate(true)
    void refreshBalance()
    return false
  }

  const handleLocalError = (message: string) => {
    errorOriginRef.current = 'local'
    setLocalError(message)
    setErrorState(null)
    setStatus('error')
  }

  const requestQuote = async (genId: number, refresh: boolean, notice = '') => {
    const extracted = extractedRef.current
    if (!extracted) return
    setStatus('quoting')
    setErrorState(null)
    setLocalError('')
    setQuoteNotice(notice)
    try {
      const quote = await minutesService.quote({
        title: extracted.title,
        transcript: extracted.transcript,
        sourceUrl: pageUrl,
        refresh,
      })
      if (genId !== generationRef.current) return
      applyBalance(quote.balance)
      setQuoteState({ quote, refresh })
      setStatus('quoted')
    } catch (error) {
      if (genId !== generationRef.current) return
      const state = toPaidErrorState(error)
      if (state.code === 'ACTIVATION_REQUIRED' || state.status === 403) {
        setShowActivationGate(true)
        setStatus(result ? 'done' : 'idle')
        return
      }
      applyBalance(state.balance)
      errorOriginRef.current = 'quote'
      setErrorState(state)
      setLocalError('')
      setStatus('error')
    }
  }

  const readAndQuote = async (refresh = false) => {
    if (status === 'extracting' || status === 'quoting' || status === 'summarizing') return
    if (!(await requireActivation())) return
    if (pricingBlocked) return
    const id = ++generationRef.current
    lastRefreshRef.current = refresh
    pendingSummaryRef.current = null
    setShowActivationGate(false)
    setStatus('extracting')
    setProgress(null)
    setErrorState(null)
    setLocalError('')
    setQuoteState(null)
    setQuoteNotice('')
    setCopied(false)
    try {
      const extracted = await extractFeishuTranscript((p) => {
        if (id === generationRef.current) setProgress(p)
      })
      if (id !== generationRef.current) return
      if (extracted.transcript.trim().length < 20) {
        handleLocalError(t('minutes_transcriptTooShort'))
        return
      }
      if (extracted.transcript.length > 120000) {
        handleLocalError(t('minutes_transcriptTooLong'))
        return
      }
      extractedRef.current = { title: extracted.title, transcript: extracted.transcript }
      await requestQuote(id, refresh)
    } catch (error) {
      if (id !== generationRef.current) return
      const message = error instanceof Error ? error.message : t('minutes_errorTitle')
      handleLocalError(message)
    }
  }

  const confirmGenerate = async () => {
    if (!quoteState || !extractedRef.current) return
    if (!(await requireActivation())) return
    if (pricingBlocked) return
    if (quoteState.quote.price > 0 && creditsLoaded && credits < quoteState.quote.price) return
    const payload = {
      requestId: generateRequestId(),
      priceVersion: quoteState.quote.priceVersion,
      expectedPrice: quoteState.quote.price,
      title: extractedRef.current.title,
      transcript: extractedRef.current.transcript,
      sourceUrl: pageUrl,
      refresh: quoteState.refresh,
    }
    pendingSummaryRef.current = { requestId: payload.requestId, payload }
    await runSummary(payload)
  }

  const runSummary = async (payload: Parameters<typeof minutesService.summarize>[0]) => {
    const id = generationRef.current
    setStatus('summarizing')
    setErrorState(null)
    setLocalError('')
    setQuoteNotice('')
    try {
      const response = await retryOnTransport(() => minutesService.summarize(payload))
      if (id !== generationRef.current) return
      applyBalance(response.balance)
      const nextResult: SummaryResponse = { ...response, cached: response.cached || response.cost === 0 }
      setResult(nextResult)
      saveLocalCache(pageUrl, nextResult)
      setQuoteState(null)
      pendingSummaryRef.current = null
      setStatus('done')
    } catch (error) {
      if (id !== generationRef.current) return
      const state = toPaidErrorState(error)
      applyBalance(state.balance)
      if (state.code === 'ACTIVATION_REQUIRED' || state.status === 403) {
        pendingSummaryRef.current = null
        setShowActivationGate(true)
        setStatus(result ? 'done' : 'idle')
        return
      }
      if (state.code === 'PRICE_CHANGED') {
        pendingSummaryRef.current = null
        await requestQuote(id, lastRefreshRef.current, t('paid_priceChanged'))
        return
      }
      if (state.code === 'INSUFFICIENT_CREDITS' || state.status === 402) {
        pendingSummaryRef.current = null
        errorOriginRef.current = 'confirm'
        setErrorState(state)
        setStatus('quoted')
        return
      }
      if (state.transport && pendingSummaryRef.current) {
        // 传输层不确定错误：保留同一 requestId，允许用户重试
        errorOriginRef.current = 'confirm'
        setErrorState(state)
        setStatus('error')
        return
      }
      // 502/409/429 等：不再复用原 requestId，需重新确认
      pendingSummaryRef.current = null
      errorOriginRef.current = 'confirm'
      setErrorState(state)
      setStatus('error')
    }
  }

  const retryWithSameRequest = async () => {
    const pending = pendingSummaryRef.current
    if (!pending) {
      await retryAfterError()
      return
    }
    await runSummary(pending.payload)
  }

  const retryAfterError = async () => {
    const genId = generationRef.current
    if (errorOriginRef.current === 'quote' && extractedRef.current) {
      await requestQuote(genId, lastRefreshRef.current)
    } else if (errorOriginRef.current === 'confirm' && lastRefreshRef.current !== undefined && extractedRef.current) {
      await requestQuote(genId, lastRefreshRef.current)
    } else {
      await readAndQuote(lastRefreshRef.current)
    }
  }

  const requoteAndConfirm = async () => {
    const genId = generationRef.current
    setErrorState(null)
    setLocalError('')
    if (extractedRef.current) {
      await requestQuote(genId, lastRefreshRef.current)
    } else {
      await readAndQuote(lastRefreshRef.current)
    }
  }

  const cancelQuote = () => {
    setQuoteState(null)
    setQuoteNotice('')
    setErrorState(null)
    setLocalError('')
    pendingSummaryRef.current = null
    extractedRef.current = null
    setStatus(result ? 'done' : 'idle')
  }

  const handleCopy = async () => {
    if (!result) return
    try {
      await copyToClipboard(summaryToText(result.summary))
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    } catch {
      setCopied(false)
    }
  }

  const renderActivationGate = () => (
    <div className="miaob-minutes-gate">
      <div className="miaob-minutes-gate-title">{t('minutes_activationTitle')}</div>
      <div className="miaob-minutes-gate-desc">{t('minutes_activationDesc')}</div>
      <ActivationPrompt onActivated={handleActivated} />
    </div>
  )

  const showGate = showActivationGate || (creditsLoaded && !isActivated && !result)
  const quotePrice = quoteState?.quote.price ?? 0
  const insufficient = !!quoteState && quotePrice > 0 && creditsLoaded && credits < quotePrice

  useEffect(() => {
    if (errorState?.code === 'INSUFFICIENT_CREDITS' && quotePrice > 0 && credits >= quotePrice) {
      setErrorState(null)
    }
  }, [credits, quotePrice, errorState])

  return (
    <aside className={`miaob-minutes-panel ${open ? 'open' : ''}`} role="dialog" aria-label={t('minutes_title')} aria-hidden={!open}>
      <header className="miaob-minutes-header">
        <div className="miaob-minutes-brand">
          <span className="miaob-minutes-brand-logo">妙</span>
          <div>
            <div className="miaob-minutes-brand-title">{t('minutes_title')}</div>
            <div className="miaob-minutes-brand-sub">{t('minutes_subtitle')}</div>
          </div>
        </div>
        <div className="miaob-minutes-header-actions">
          <span className="miaob-minutes-balance">{t('panel_credits', credits)}</span>
          {status === 'done' && result && (
            <>
              <button
                className="miaob-minutes-btn miaob-minutes-btn-ghost"
                disabled={pricingBlocked || pricingLoading}
                onClick={() => void readAndQuote(true)}
                title={t('minutes_regenerateTitle')}
              >
                {t('minutes_regenerate')}
              </button>
              <button className="miaob-minutes-btn" onClick={handleCopy}>{copied ? t('minutes_copied') : t('minutes_copy')}</button>
            </>
          )}
          <button className="miaob-minutes-close" onClick={onClose} aria-label={t('minutes_close')}>×</button>
        </div>
      </header>

      <div className="miaob-minutes-body">
        {pricingError && (
          <div className="miaob-minutes-pricing-error">
            <span>{t('panel_pricingUnavailable')}</span>
            <button type="button" className="miaob-minutes-btn" onClick={() => void reloadPricing()}>{t('panel_retryPricing')}</button>
          </div>
        )}
        {showActivationGate || showGate ? (
          renderActivationGate()
        ) : status === 'extracting' ? (
          <div className="miaob-minutes-loading">
            <div className="miaob-minutes-spinner" />
            <div className="miaob-minutes-loading-title">{t('minutes_loadingTranscriptTitle')}</div>
            <div className="miaob-minutes-loading-detail">
              {t('minutes_loadingTranscriptDetail', progress?.count ?? 0, progress?.chars ?? 0)}
            </div>
            <div className="miaob-minutes-progress">
              <div className="miaob-minutes-progress-bar" style={{ width: `${Math.round((progress?.ratio ?? 0) * 100)}%` }} />
            </div>
          </div>
        ) : status === 'quoting' ? (
          <div className="miaob-minutes-loading">
            <div className="miaob-minutes-spinner" />
            <div className="miaob-minutes-loading-title">{t('minutes_quoting')}</div>
          </div>
        ) : status === 'quoted' && quoteState ? (
          <div className="miaob-minutes-quote">
            <div className="miaob-minutes-quote-title">{t('minutes_quoteTitle')}</div>
            <div className="miaob-minutes-quote-info">
              {quoteState.quote.cached
                ? t('minutes_quoteCached', quoteState.quote.normalizedChars, quoteState.quote.balance)
                : t('minutes_quoteInfo', quoteState.quote.normalizedChars, quoteState.quote.price, quoteState.quote.balance)}
            </div>
            {quoteNotice && <div className="miaob-minutes-quote-notice">{quoteNotice}</div>}
            {errorState && (
              <PaidErrorNotice error={errorState} activated={isActivated} />
            )}
            {!errorState && insufficient && (
              <PaidErrorNotice
                error={{ code: 'INSUFFICIENT_CREDITS', status: 402, message: '', balance: credits }}
                activated={isActivated}
              />
            )}
            <div className="miaob-minutes-quote-actions">
              <button
                className="miaob-minutes-btn miaob-minutes-btn-primary"
                disabled={pricingBlocked || insufficient || errorState?.code === 'INSUFFICIENT_CREDITS'}
                onClick={() => void confirmGenerate()}
              >
                {quoteState.quote.cached
                  ? t('minutes_viewCachedCta')
                  : quoteState.refresh
                    ? t('minutes_regenerateCta', quoteState.quote.price)
                    : t('minutes_generateCta', quoteState.quote.price)}
              </button>
              <button type="button" className="miaob-minutes-btn" onClick={cancelQuote}>{t('minutes_cancel')}</button>
            </div>
          </div>
        ) : status === 'summarizing' ? (
          <div className="miaob-minutes-loading">
            <div className="miaob-minutes-spinner" />
            <div className="miaob-minutes-loading-title">{t('minutes_generatingTitle')}</div>
            <div className="miaob-minutes-loading-detail">{t('minutes_generatingDetail')}</div>
          </div>
        ) : status === 'error' ? (
          <div className="miaob-minutes-error">
            <div className="miaob-minutes-error-title">{t('minutes_errorTitle')}</div>
            {localError ? (
              <>
                <div className="miaob-minutes-error-text">{localError}</div>
                <button className="miaob-minutes-retry" onClick={() => void readAndQuote(lastRefreshRef.current)}>{t('minutes_retry')}</button>
              </>
            ) : errorState ? (
              <PaidErrorNotice
                error={errorState}
                activated={isActivated}
                onRetry={errorState.transport || errorState.code === 'RATE_LIMITED'
                  ? (errorOriginRef.current === 'confirm' && pendingSummaryRef.current ? () => void retryWithSameRequest() : () => void retryAfterError())
                  : undefined}
                onReconfirm={errorState.code !== 'RATE_LIMITED' && !errorState.transport ? () => void requoteAndConfirm() : undefined}
              />
            ) : (
              <button className="miaob-minutes-retry" onClick={() => void readAndQuote(lastRefreshRef.current)}>{t('minutes_retry')}</button>
            )}
          </div>
        ) : status === 'done' && result ? (
          <article className="miaob-minutes-summary">
            <h2 className="miaob-minutes-title">{result.summary.title}</h2>
            {result.summary.overview && (
              <p className="miaob-minutes-overview">{result.summary.overview}</p>
            )}
            {result.summary.sections.map((section, idx) => (
              <section className="miaob-minutes-section" key={`${section.heading}-${idx}`}>
                {section.heading && <h3 className="miaob-minutes-section-heading">{section.heading}</h3>}
                <ul className="miaob-minutes-points">
                  {section.points.map((point, i) => <li key={i}>{point}</li>)}
                </ul>
              </section>
            ))}
            <section className="miaob-minutes-section">
              <h3 className="miaob-minutes-section-heading">{t('minutes_todo')}</h3>
              {result.summary.actionItems.length > 0 ? (
                <ul className="miaob-minutes-actions">
                  {result.summary.actionItems.map((item, idx) => (
                    <li key={idx}>
                      <span className="miaob-minutes-check" aria-hidden="true" />
                      <div>
                        <div className="miaob-minutes-task">{item.task}</div>
                        {(item.owner || item.due) && (
                          <div className="miaob-minutes-meta">
                            {item.owner && <span className="miaob-minutes-chip">{item.owner}</span>}
                            {item.due && <span className="miaob-minutes-chip">{item.due}</span>}
                          </div>
                        )}
                      </div>
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="miaob-minutes-empty">{t('minutes_noTodo')}</div>
              )}
            </section>
          </article>
        ) : (
          <div className="miaob-minutes-empty-state">
            <div className="miaob-minutes-empty-title">{t('minutes_emptyTitle')}</div>
            <div className="miaob-minutes-empty-desc">{t('minutes_emptyDesc')}</div>
            <button
              type="button"
              className="miaob-minutes-btn miaob-minutes-btn-primary"
              disabled={pricingBlocked || pricingLoading}
              onClick={() => void readAndQuote(false)}
            >
              {pricingLoading ? t('panel_pricingLoading') : t('minutes_readQuote')}
            </button>
          </div>
        )}
      </div>

      <footer className="miaob-minutes-footer">
        <span>{t('minutes_footerHint')}</span>
        <span>
          {result
            ? (result.cached || result.cost === 0
              ? t('minutes_costCached')
              : t('minutes_costPaid', result.cost ?? 0, result.balance ?? credits))
            : t('panel_credits', credits)}
        </span>
        <span className="miaob-minutes-footer-links">
          <button type="button" onClick={() => void openMiaobPage('/pricing')}>{t('credits_recharge')}</button>
          <button type="button" onClick={() => void openMiaobPage('/profile/credit-logs')}>{t('credits_logs')}</button>
        </span>
      </footer>
    </aside>
  )
}
