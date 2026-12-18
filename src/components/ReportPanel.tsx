import { useState, useEffect, useCallback, useRef } from 'react'
import { ActivationPrompt } from './ActivationPrompt'
import { MinutesSummaryPanel } from './MinutesSummary'
import { isFeishuMinutesUrl } from '../content/feishu-transcript'
import '../styles/report-panel.css'
import { ShareModal } from './ShareModal'
import { expressionVoteService } from '../services/expression-vote.service'
import type { ExpressionFinding } from '../services/expression.service'
import { aiService, type AiAnalyzeQuoteResponse, type AiAnalyzeResponse } from '../services/ai.service'
import { feedbackService } from '../services/feedback.service'
import { creditsService } from '../services/credits.service'
import { userService } from '../services/user.service'
import { t } from '../lib/i18n'
import { localizeScript } from '../lib/script-conversion'
import { generateRequestId, openMiaobPage, retryOnTransport, sendRuntimeMessage, toPaidErrorState, type PaidErrorState } from '../lib/api'
import { useCreditsBalance, usePricing } from '../lib/hooks'
import { PaidErrorNotice } from './PaidErrorNotice'
import type { VocabularyStats } from '../content/vocabulary-stats'
import type { TextError } from '../shared/types'

// 阅读难度文案（英文/中文随浏览器语言切换）
function readabilityLabel(level: VocabularyStats['readabilityLevel']): string {
  switch (level) {
    case 'smooth': return t('panel_readability_smooth')
    case 'comfortable': return t('panel_readability_comfortable')
    case 'someVocab': return t('panel_readability_someVocab')
    case 'manyNew': return t('panel_readability_manyNew')
  }
}

// 同步简单 hash（用于本地状态追踪，避免异步阻塞按钮）
function simpleHash(str: string): string {
  let h = 0
  for (let i = 0; i < str.length; i++) {
    h = ((h << 5) - h + str.charCodeAt(i)) | 0
  }
  return h.toString(16)
}

interface IdiomEntry { idiom: string; derivation?: string; explanation?: string }
interface QuoteEntry { text: string; from?: string }
interface XiehouyuEntry { text: string; answer?: string }
interface ExpressionEntry { type: string; text: string; score?: number }
interface ExpressionBlockInput { id: string; text: string }
interface ExpressionBatchInfo {
  blocks: ExpressionBlockInput[]
  remaining: number
  total: number
  index: number
  totalChars: number
  truncated: boolean
}
interface ExpressionApplyResult { id: string; expressions: ExpressionFinding[] }
interface ReportPanelProps {
  idioms?: IdiomEntry[]
  quotes?: QuoteEntry[]
  xiehouyu?: XiehouyuEntry[]
  expressions?: ExpressionEntry[]
  vocabularyStats?: VocabularyStats
  onItemClick?: (text: string, type: 'idiom' | 'quote' | 'xiehouyu' | 'expression' | 'error', start?: number, end?: number) => void
  onExpressionsStart?: () => void
  onExpressionsNextBatch?: () => ExpressionBatchInfo | null
  onExpressionsApply?: (results: ExpressionApplyResult[]) => void
  onGetDeepCheckText?: () => { text: string; source: 'selection' | 'page' }
}

function errorTypeLabel(type: string): string {
  switch (type) {
    case 'typo': return t('err_typo')
    case 'grammar': return t('err_grammar')
    case 'punctuation': return t('err_punctuation')
    case 'sensitive': return t('err_sensitive')
    case 'redundant': return t('err_redundant')
    case 'collocation': return t('err_collocation')
    default: return type
  }
}

const expressionLabels: Record<string, string> = { golden_sentence: t('ct_exprGolden'), parallelism: t('ct_exprParallelism'), contrast: t('ct_exprContrast'), rhetorical_question: t('ct_exprRhetorical'), numeric_impact: t('ct_exprNumeric'), metaphor: t('ct_exprMetaphor'), citation: t('ct_exprCitation') }

// 悬浮胶囊按钮尺寸 / 边距（与 report-panel.css 保持一致）
const TOGGLE_WIDTH = 104
const TOGGLE_HEIGHT = 40
const EDGE_MARGIN = 8
const PANEL_WIDTH = 400
// 妙记摘要面板：宽 430 + 右侧 16 边距
const MINUTES_PANEL_OCCUPIED_WIDTH = 446

/** 把悬浮按钮限制在视口内，避免拖出屏幕后找不回来 */
function clampTogglePos(x: number, y: number) {
  const vw = window.innerWidth || document.documentElement.clientWidth
  const vh = window.innerHeight || document.documentElement.clientHeight
  return {
    x: Math.max(EDGE_MARGIN, Math.min(x, vw - TOGGLE_WIDTH - EDGE_MARGIN)),
    y: Math.max(EDGE_MARGIN, Math.min(y, vh - TOGGLE_HEIGHT - EDGE_MARGIN)),
  }
}

export function ReportPanel({
  idioms = [],
  quotes = [],
  xiehouyu = [],
  expressions = [],
  vocabularyStats,
  onItemClick,
  onExpressionsStart,
  onExpressionsNextBatch,
  onExpressionsApply,
  onGetDeepCheckText,
}: ReportPanelProps) {
  const [isOpen, setIsOpen] = useState(false)
  const [pageUrl, setPageUrl] = useState(() => location.href)
  const isMinutesPage = isFeishuMinutesUrl(pageUrl)
  const { credits, isActivated, loaded: creditsLoaded, refresh: refreshBalance, applyBalance, setActivated } = useCreditsBalance()
  const { loading: pricingLoading, error: pricingError, reload: reloadPricing, featurePrice } = usePricing()
  const pricingBlocked = pricingLoading || pricingError
  const [userId, setUserId] = useState('')
  const [userName, setUserName] = useState('')
  const [activeTab, setActiveTab] = useState<'idiom' | 'quote' | 'xiehouyu' | 'expression'>('idiom')
  const [shareUrl, setShareUrl] = useState<string | null>(null)
  const [sharing, setSharing] = useState(false)
  // 统一 AI 分析：表达高光 + 深度校验，一次确认、一次扣 5 积分
  const [aiStage, setAiStage] = useState<'idle' | 'quoting' | 'confirm' | 'analyzing' | 'done' | 'error'>('idle')
  const [aiBatch, setAiBatch] = useState<ExpressionBatchInfo | null>(null)
  const [aiSelection, setAiSelection] = useState<{ text?: string; source: 'page' | 'selection' }>({ source: 'page' })
  const [aiQuote, setAiQuote] = useState<AiAnalyzeQuoteResponse | null>(null)
  const [aiResult, setAiResult] = useState<AiAnalyzeResponse | null>(null)
  const [aiError, setAiError] = useState<PaidErrorState | null>(null)
  const [aiNotice, setAiNotice] = useState('')
  const [aiResultView, setAiResultView] = useState<'errors' | 'expressions'>('errors')
  const [submittedErrors, setSubmittedErrors] = useState<Set<string>>(new Set())
  const [errorSubmitNotice, setErrorSubmitNotice] = useState('')
  const aiPendingRef = useRef<{ blocks: ExpressionBlockInput[]; selectionText?: string; requestId: string; priceVersion: string; expectedPrice: number } | null>(null)
  const [voteError, setVoteError] = useState('')
  // 表达高光投票状态：hash → { hasVoted, totalVotes, approved }
  const [voteStatusMap, setVoteStatusMap] = useState<Record<string, { hasVoted: boolean; totalVotes: number; approved: boolean }>>({})
  const [voteLoading, setVoteLoading] = useState<Record<string, boolean>>({})
  const [miaobenDue, setMiaobenDue] = useState(0)
  const [miaobenNotice, setMiaobenNotice] = useState('')
  const [savedItems, setSavedItems] = useState<Set<string>>(new Set())
  const [pendingSaves, setPendingSaves] = useState<Record<string, boolean>>({})
  const miaobenNoticeTimerRef = useRef<number | null>(null)
  // 预计算的 expression hash 列表（与 expressions 一一对应）
  const [exprHashes, setExprHashes] = useState<string[]>([])
  // 悬浮圆钮拖拽位置（null = 默认右下角）；位置记忆跨页面 / 刷新
  const [togglePos, setTogglePos] = useState<{ x: number; y: number } | null>(null)
  const [viewport, setViewport] = useState({ w: window.innerWidth, h: window.innerHeight })
  const [isDragging, setIsDragging] = useState(false)
  const toggleRef = useRef<HTMLDivElement>(null)
  const dragStateRef = useRef<{ pointerId: number; startX: number; startY: number; originX: number; originY: number; moved: boolean } | null>(null)
  const didDragRef = useRef(false)
  const latestPosRef = useRef<{ x: number; y: number } | null>(null)

  const handleShare = () => {
    setSharing(true)
    const author = document.querySelector('meta[name="author"]')?.getAttribute('content') || ''
    const favicon = (document.querySelector('link[rel*="icon"]') as HTMLLinkElement | null)?.href || ''
    const bodyText = document.body.innerText || ''
    const context = (text: string) => { const i = bodyText.indexOf(text); if (i < 0) return text; const s = Math.max(0, i - 30), e = Math.min(bodyText.length, i + text.length + 30); return (s ? '...' : '') + bodyText.slice(s, e).trim() + (e < bodyText.length ? '...' : '') }
    const items = [
      ...idioms.map(i => ({ type: 'idiom', text: i.idiom, context: context(i.idiom), explanation: i.explanation || '', derivation: i.derivation || '' })),
      ...quotes.map(i => ({ type: 'quote', text: i.text, context: context(i.text), from: i.from || '' })),
      ...xiehouyu.map(i => ({ type: 'xiehouyu', text: i.text, context: context(i.text), answer: i.answer || '' })),
      ...expressions.map(i => ({ type: i.type, text: i.text, context: context(i.text), score: i.score })),
    ]
    chrome.runtime.sendMessage({ type: 'CREATE_SHARE', data: { title: document.title || t('share_untitled'), url: location.href, author, favicon, items } }, (response) => { setSharing(false); if (response?.success && response.data?.shareUrl) setShareUrl(response.data.shareUrl); else alert(t('share_failed') + (response?.error || response?.data?.message || t('share_retry'))) })
  }

  // 初始加载用户数据（余额/激活状态由 useCreditsBalance 同步并在打开/focus 时刷新）
  useEffect(() => {
    chrome.storage.local.get(['userId', 'userName'], (result) => {
      if (result.userId) setUserId(result.userId as string)
      if (result.userName) setUserName(result.userName as string)
      if (result.userId) {
        userService.getUserProfile(result.userId as string).then(profile => {
          if (profile.name) {
            setUserName(profile.name)
            chrome.storage.local.set({ userName: profile.name })
          }
          applyBalance(profile.credits, profile.isActivated)
        }).catch(() => {})
      }
    })
  }, [applyBalance])

  useEffect(() => {
    if (isOpen) void refreshBalance()
  }, [isOpen, refreshBalance])

  // 同步计算 hash（立即生效，不阻塞按钮）
  useEffect(() => {
    if (expressions.length === 0) {
      setExprHashes([])
      return
    }
    setExprHashes(expressions.map(e => simpleHash(e.text)))
  }, [expressions])

  // 加载投票状态（优先用本地缓存，再请求服务端）
  useEffect(() => {
    if (exprHashes.length === 0) return
    let cancelled = false
    const load = async () => {
      // 先加载本地缓存（立即反映已投票状态）
      await expressionVoteService.loadCache()
      if (cancelled) return
      // 用缓存初始化投票状态
      const cached: Record<string, { hasVoted: boolean; totalVotes: number; approved: boolean }> = {}
      for (const h of exprHashes) {
        if (expressionVoteService.hasVotedLocal(h)) {
          cached[h] = { hasVoted: true, totalVotes: 0, approved: false }
        }
      }
      if (Object.keys(cached).length > 0) setVoteStatusMap(cached)
      // 再请求服务端获取最新状态
      try {
        const status = await expressionVoteService.getStatus(exprHashes)
        if (!cancelled) setVoteStatusMap(status)
      } catch {
        // 忽略投票状态加载失败
      }
    }
    load()
    return () => { cancelled = true }
  }, [exprHashes])

  const handleVote = useCallback(async (hash: string, text: string, type: string) => {
    const current = voteStatusMap[hash]
    if (current?.hasVoted) return
    if (!isActivated) {
      setVoteError(t('panel_exprVoteActivation'))
      return
    }
    setVoteError('')
    setVoteLoading(prev => ({ ...prev, [hash]: true }))
    try {
      const result = await expressionVoteService.vote({
        expressionHash: hash,
        text,
        type,
        sourceUrl: location.href,
        vote: true,
      })
      setVoteStatusMap(prev => {
        const next = { ...prev, [hash]: { hasVoted: result.voted, totalVotes: result.totalVotes, approved: result.approved } }
        return next
      })
      if (Number(result.reward) > 0) setVoteError(t('panel_voteReward'))
    } catch (e) {
      setVoteError(e instanceof Error ? e.message : t('panel_errorGeneric'))
    } finally {
      setVoteLoading(prev => ({ ...prev, [hash]: false }))
    }
  }, [voteStatusMap, isActivated])

  // 手机端（窄屏）：面板改为底部抽屉，且不再有发现就自动弹出来遮挡文章
  const [isMobile, setIsMobile] = useState(() =>
    typeof window !== 'undefined' ? window.matchMedia('(max-width: 640px)').matches : false,
  )
  useEffect(() => {
    const mq = window.matchMedia('(max-width: 640px)')
    const onChange = () => setIsMobile(mq.matches)
    mq.addEventListener?.('change', onChange)
    return () => mq.removeEventListener?.('change', onChange)
  }, [])

  // 监听 SPA 路由变化：飞书妙记页面使用同一个按钮打开摘要面板
  useEffect(() => {
    const syncUrl = () => setPageUrl(prev => prev === location.href ? prev : location.href)
    const timer = window.setInterval(syncUrl, 800)
    window.addEventListener('popstate', syncUrl)
    window.addEventListener('hashchange', syncUrl)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('popstate', syncUrl)
      window.removeEventListener('hashchange', syncUrl)
    }
  }, [])

  useEffect(() => {
    setIsOpen(false)
    setAiStage('idle')
    setAiBatch(null)
    setAiQuote(null)
    setAiResult(null)
    setAiError(null)
    setAiNotice('')
    setAiResultView('errors')
    setErrorSubmitNotice('')
    aiPendingRef.current = null
    setVoteError('')
  }, [pageUrl])

  // 有发现时自动打开面板（仅桌面端；手机端靠圆钮角标提示，点了才展开；妙记页面不自动弹）
  useEffect(() => {
    if (isMobile || isMinutesPage) return
    if (idioms.length + quotes.length + xiehouyu.length + expressions.length > 0 && !isOpen) {
      const hasOpened = sessionStorage.getItem('miaob_panel_opened')
      if (!hasOpened) {
        setIsOpen(true)
        sessionStorage.setItem('miaob_panel_opened', 'true')
      }
    }
  }, [idioms.length, quotes.length, xiehouyu.length, expressions.length, isOpen, isMobile, isMinutesPage])

  const handleActivation = () => {
    setActivated(true)
    void refreshBalance()
  }

  const totalFindings = idioms.length + quotes.length + xiehouyu.length + expressions.length

  const handleOpenMiaoben = async () => {
    await openMiaobPage('/miaoben?tab=review')
  }

  const refreshMiaobenDue = useCallback(async () => {
    if (!isActivated) {
      setMiaobenDue(0)
      return
    }
    try {
      const data = await sendRuntimeMessage<Record<string, unknown>>({ type: 'GET_MIAOBEN_DUE' })
      setMiaobenDue(Math.max(0, Number(data?.dueToday) || 0))
    } catch { /* 网络失败保持旧值 */ }
  }, [isActivated])

  useEffect(() => {
    if (!isOpen) return
    void refreshMiaobenDue()
  }, [isOpen, isActivated, refreshMiaobenDue])

  useEffect(() => {
    return () => {
      if (miaobenNoticeTimerRef.current) window.clearTimeout(miaobenNoticeTimerRef.current)
    }
  }, [])

  const showMiaobenNotice = (message: string) => {
    setMiaobenNotice(message)
    if (miaobenNoticeTimerRef.current) window.clearTimeout(miaobenNoticeTimerRef.current)
    miaobenNoticeTimerRef.current = window.setTimeout(() => setMiaobenNotice(''), 4000)
  }

  const saveMiaobenItem = async (
    itemType: 'idiom' | 'quote' | 'xiehouyu' | 'expression',
    text: string,
    meta: Record<string, unknown>,
  ) => {
    const key = `${itemType}:${text}`
    if (!text || savedItems.has(key) || pendingSaves[key]) return
    if (!isActivated) {
      showMiaobenNotice(t('panel_miaobenNeedActivation'))
      return
    }
    setPendingSaves(prev => ({ ...prev, [key]: true }))
    try {
      const data = await sendRuntimeMessage<Record<string, unknown>>({
        type: 'ADD_MIAOBEN',
        itemType,
        itemText: text,
        sourceUrl: pageUrl,
        sourceTitle: document.title || '',
        meta,
      })
      const duplicate = data?.duplicate === true || data?.code === 'ALREADY_EXISTS'
      setSavedItems(prev => {
        const next = new Set(prev)
        next.add(key)
        return next
      })
      showMiaobenNotice(duplicate ? t('panel_miaobenDuplicate') : t('panel_miaobenSaved'))
    } catch (error) {
      const err = error as { code?: string; status?: number }
      if (err?.code === 'ACTIVATION_REQUIRED' || err?.status === 403) showMiaobenNotice(t('panel_miaobenNeedActivation'))
      else showMiaobenNotice(t('panel_miaobenSaveFail'))
    } finally {
      setPendingSaves(prev => {
        const next = { ...prev }
        delete next[key]
        return next
      })
    }
  }

  const renderMiaobenSaveButton = (
    itemType: 'idiom' | 'quote' | 'xiehouyu' | 'expression',
    text: string,
    meta: Record<string, unknown>,
  ) => {
    const key = `${itemType}:${text}`
    const saved = savedItems.has(key)
    const pending = !!pendingSaves[key]
    return (
      <button
        type="button"
        className="ai-link-btn miaoben-save-btn"
        disabled={saved || pending}
        onClick={(event) => {
          event.stopPropagation()
          void saveMiaobenItem(itemType, text, meta)
        }}
      >
        {saved ? t('panel_miaobenSavedBtn') : pending ? t('panel_miaobenSaving') : t('panel_miaobenSave')}
      </button>
    )
  }

  useEffect(() => {
    const activeHasContent =
      (activeTab === 'idiom' && idioms.length > 0) ||
      (activeTab === 'quote' && quotes.length > 0) ||
      (activeTab === 'xiehouyu' && xiehouyu.length > 0) ||
      (activeTab === 'expression' && expressions.length > 0)
    if (activeHasContent) return
    if (idioms.length > 0) setActiveTab('idiom')
    else if (quotes.length > 0) setActiveTab('quote')
    else if (xiehouyu.length > 0) setActiveTab('xiehouyu')
    else if (expressions.length > 0) setActiveTab('expression')
    else setActiveTab('expression')
  }, [idioms.length, quotes.length, xiehouyu.length, expressions.length, activeTab])

  const ensureActivated = async (): Promise<boolean> => {
    try {
      const res = await creditsService.getBalance()
      applyBalance(res.balance, res.spendable)
      return res.spendable
    } catch {
      return isActivated
    }
  }

  // ===== 统一 AI 分析：quote → 确认 → 一次 analyze（表达高光 + 深度校验） =====
  const cancelAiConfirm = () => {
    setAiStage('idle')
    setAiQuote(null)
    setAiError(null)
    setAiNotice('')
    aiPendingRef.current = null
  }

  const submitErrorFeedback = async (err: TextError) => {
    const key = `${err.type}:${err.original}:${err.suggestion || ''}`
    if (submittedErrors.has(key)) return
    setErrorSubmitNotice('')
    try {
      if (!userId) throw new Error(t('panel_activationRequired'))
      const res = await feedbackService.submitFeedback(userId, err, true, pageUrl)
      if (typeof res.balance === 'number') applyBalance(res.balance)
      else await refreshBalance()
      setSubmittedErrors((prev) => new Set(prev).add(key))
      setErrorSubmitNotice(t('panel_errorSubmittedReward', res.reward ?? 1))
    } catch (e) {
      const err = e as Error & { code?: string; status?: number }
      if (err.code === 'FEEDBACK_DUPLICATE' || err.status === 409) {
        setSubmittedErrors((prev) => new Set(prev).add(key))
        setErrorSubmitNotice(t('panel_errorDuplicate'))
      } else {
        setErrorSubmitNotice(t('panel_errorSubmitFailed', err.message || ''))
      }
    }
  }

  const runAiAnalyze = async (
    payload: { blocks: ExpressionBlockInput[]; selectionText?: string; requestId: string; priceVersion: string; expectedPrice: number },
    batchArg?: ExpressionBatchInfo | null,
    selectionArg?: { text?: string; source: 'page' | 'selection' },
  ) => {
    setAiStage('analyzing')
    setAiError(null)
    setAiNotice('')
    try {
      const res = await retryOnTransport(() => aiService.analyze({
        blocks: payload.blocks,
        ...(payload.selectionText ? { selectionText: payload.selectionText } : {}),
        lang: 'zh',
        requestId: payload.requestId,
        priceVersion: payload.priceVersion,
        expectedPrice: payload.expectedPrice,
      }))
      applyBalance(res.balance)
      onExpressionsApply?.(res.blocks.map((b) => ({ id: b.id, expressions: b.expressions })))
      setAiResult(res)
      setAiResultView('errors')
      setAiQuote(null)
      setAiNotice(res.deepTruncated ? t('panel_aiDeepTruncated') : '')
      setSubmittedErrors(new Set())
      setErrorSubmitNotice('')
      setAiStage('done')
      aiPendingRef.current = null
    } catch (error) {
      const state = toPaidErrorState(error)
      applyBalance(state.balance)
      if (state.code === 'PRICE_CHANGED') {
        aiPendingRef.current = null
        const batch = batchArg ?? aiBatch
        const selection = selectionArg ?? aiSelection
        if (batch) await runAiQuote(batch, selection, t('paid_priceChanged'))
        else setAiStage('idle')
        return
      }
      if (state.code === 'ACTIVATION_REQUIRED' || state.status === 403) {
        aiPendingRef.current = null
        setAiError(state)
        setAiStage('error')
        return
      }
      if (state.transport && aiPendingRef.current) {
        setAiError(state)
        setAiStage('error')
        return
      }
      aiPendingRef.current = null
      setAiError(state)
      setAiStage('error')
    }
  }

  const runAiQuote = async (batch: ExpressionBatchInfo, selection: { text?: string; source: 'page' | 'selection' }, notice = '') => {
    setAiBatch(batch)
    setAiSelection(selection)
    setAiQuote(null)
    setAiStage('quoting')
    setAiError(null)
    setAiNotice(notice)
    setAiResult(null)
    setErrorSubmitNotice('')
    try {
      const quote = await aiService.quote({
        blocks: batch.blocks,
        ...(selection.text ? { selectionText: selection.text } : {}),
        lang: 'zh',
      })
      applyBalance(quote.balance)
      if (quote.cached || quote.price === 0) {
        const payload = {
          blocks: batch.blocks,
          ...(selection.text ? { selectionText: selection.text } : {}),
          requestId: generateRequestId(),
          priceVersion: quote.priceVersion,
          expectedPrice: 0,
        }
        aiPendingRef.current = payload
        await runAiAnalyze(payload, batch, selection)
        return
      }
      setAiQuote(quote)
      setAiStage('confirm')
    } catch (error) {
      const state = toPaidErrorState(error)
      applyBalance(state.balance)
      setAiError(state)
      setAiStage('error')
    }
  }

  const startAiFlow = async () => {
    if (aiStage === 'quoting' || aiStage === 'analyzing') return
    if (!(await ensureActivated())) {
      setAiError({ code: 'ACTIVATION_REQUIRED', status: 403, message: t('panel_activationRequired') })
      setAiStage('error')
      return
    }
    if (pricingError) {
      setAiError({ code: 'PRICING_UNAVAILABLE', message: t('panel_pricingUnavailable') })
      setAiStage('error')
      return
    }
    if (pricingLoading) return
    setAiError(null)
    setAiNotice('')
    setAiResult(null)
    setErrorSubmitNotice('')
    onExpressionsStart?.()
    const batch = onExpressionsNextBatch?.() || null
    if (!batch || batch.blocks.length === 0) {
      setAiNotice(t('panel_exprNoBlocks'))
      setAiStage('idle')
      return
    }
    const found = onGetDeepCheckText?.() || { text: '', source: 'page' as const }
    const selectionText = found.source === 'selection' ? found.text.trim() : undefined
    if (selectionText && selectionText.length > 20000) {
      setAiError({ code: 'LOCAL_ERROR', message: t('panel_llmTooLong', selectionText.length) })
      setAiStage('error')
      return
    }
    const selection = { text: selectionText || undefined, source: found.source }
    await runAiQuote(batch, selection, batch.truncated ? t('panel_exprTruncated') : '')
  }

  const confirmAi = async () => {
    if (!aiQuote || !aiBatch) return
    if (!(await ensureActivated())) {
      setAiError({ code: 'ACTIVATION_REQUIRED', status: 403, message: t('panel_activationRequired') })
      setAiStage('error')
      return
    }
    if (pricingBlocked) return
    if (aiQuote.price > 0 && creditsLoaded && credits < aiQuote.price) {
      setAiError({ code: 'INSUFFICIENT_CREDITS', status: 402, message: t('paid_insufficientTitle'), balance: credits })
      return
    }
    const payload = {
      blocks: aiBatch.blocks,
      ...(aiSelection.text ? { selectionText: aiSelection.text } : {}),
      requestId: generateRequestId(),
      priceVersion: aiQuote.priceVersion,
      expectedPrice: aiQuote.price,
    }
    aiPendingRef.current = payload
    await runAiAnalyze(payload, aiBatch, aiSelection)
  }

  const retryAiAction = async () => {
    const pending = aiPendingRef.current
    if (pending) {
      await runAiAnalyze(pending, aiBatch, aiSelection)
      return
    }
    if (aiBatch) await runAiQuote(aiBatch, aiSelection)
    else await startAiFlow()
  }

  const reconfirmAi = async () => {
    if (!(await ensureActivated())) {
      setAiError({ code: 'ACTIVATION_REQUIRED', status: 403, message: t('panel_activationRequired') })
      setAiStage('error')
      return
    }
    aiPendingRef.current = null
    setAiError(null)
    if (aiBatch) await runAiQuote(aiBatch, aiSelection)
    else await startAiFlow()
  }

  // 读取上次拖拽位置
  useEffect(() => {
    try {
      chrome.storage?.local?.get?.(['miaobTogglePos'], (r) => {
        const p = r?.miaobTogglePos as { x?: number; y?: number } | undefined
        if (p && typeof p.x === 'number' && typeof p.y === 'number') {
          const c = clampTogglePos(p.x, p.y)
          latestPosRef.current = c
          setTogglePos(c)
        }
      })
    } catch { /* ignore */ }
  }, [])

  // 视口尺寸变化时把圆钮拉回可见范围
  useEffect(() => {
    const onResize = () => {
      setViewport({ w: window.innerWidth, h: window.innerHeight })
      setTogglePos((p) => {
        if (!p) return p
        const c = clampTogglePos(p.x, p.y)
        latestPosRef.current = c
        return c
      })
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  // 悬浮圆钮拖拽：拖动超过阈值才算拖拽，否则仍视为点击开合面板
  const onTogglePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return
    const rect = e.currentTarget.getBoundingClientRect()
    dragStateRef.current = {
      pointerId: e.pointerId,
      startX: e.clientX, startY: e.clientY,
      originX: rect.left, originY: rect.top,
      moved: false,
    }
    didDragRef.current = false
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* ignore */ }
  }

  const onTogglePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragStateRef.current
    if (!d || d.pointerId !== e.pointerId) return
    const dx = e.clientX - d.startX
    const dy = e.clientY - d.startY
    if (!d.moved) {
      if (Math.hypot(dx, dy) < 4) return
      d.moved = true
      didDragRef.current = true
      setIsDragging(true)
    }
    if (e.cancelable) e.preventDefault()
    const next = clampTogglePos(d.originX + dx, d.originY + dy)
    latestPosRef.current = next
    // 直接改 DOM 样式，拖动过程不触发整块面板重渲染，保证顺滑
    const el = toggleRef.current
    if (el) {
      el.style.left = `${next.x}px`
      el.style.top = `${next.y}px`
      el.style.right = 'auto'
      el.style.bottom = 'auto'
    }
  }

  const endToggleDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragStateRef.current
    if (!d || d.pointerId !== e.pointerId) return
    dragStateRef.current = null
    try { e.currentTarget.releasePointerCapture(e.pointerId) } catch { /* ignore */ }
    if (d.moved) {
      setIsDragging(false)
      const p = latestPosRef.current
      if (p) {
        setTogglePos(p)
        try { chrome.storage?.local?.set?.({ miaobTogglePos: p }) } catch { /* ignore */ }
      }
    }
  }

  const handleToggleClick = () => {
    if (didDragRef.current) { didDragRef.current = false; return }
    setIsOpen(!isOpen)
  }

  // 面板从右侧滑出时，若按钮会被盖住就临时挪到面板左侧（不改记忆位置）
  const openPanelOccupiedWidth = isMinutesPage ? MINUTES_PANEL_OCCUPIED_WIDTH : PANEL_WIDTH
  const maxXForOpenPanel = Math.max(EDGE_MARGIN, viewport.w - openPanelOccupiedWidth - TOGGLE_WIDTH - 12)
  // 手机端抽屉几乎全宽，按钮没有地方可让，直接隐藏
  const effectiveTogglePos = togglePos
    ? { x: isOpen && !isMobile ? Math.min(togglePos.x, maxXForOpenPanel) : togglePos.x, y: togglePos.y }
    : null
  const defaultOpenRight = isMinutesPage ? MINUTES_PANEL_OCCUPIED_WIDTH + 12 : 420
  const toggleStyle = effectiveTogglePos
    ? { left: effectiveTogglePos.x, top: effectiveTogglePos.y, right: 'auto', bottom: 'auto' }
    : isOpen && !isMobile
      ? { right: defaultOpenRight, bottom: 20 }
      : undefined
  const toggleLabel = isMinutesPage ? t('panel_fabMinutes') : t('panel_fabMiaob')

  // 点条目：滚动定位到原文；手机端顺手收起点开的面板，露出文章
  const handleItemClick = (text: string, type: 'idiom' | 'quote' | 'xiehouyu' | 'expression' | 'error', start?: number, end?: number) => {
    onItemClick?.(text, type, start, end)
    if (isMobile) setIsOpen(false)
  }

  // 移动端抽屉：向下拖拽把手关闭
  const sheetDragRef = useRef<{ pointerId: number; startY: number; moved: boolean } | null>(null)
  const onSheetHandlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    sheetDragRef.current = { pointerId: e.pointerId, startY: e.clientY, moved: false }
    try { e.currentTarget.setPointerCapture(e.pointerId) } catch { /* ignore */ }
  }
  const onSheetHandlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = sheetDragRef.current
    if (!d || d.pointerId !== e.pointerId) return
    if (e.clientY - d.startY > 60) {
      d.moved = true
      setIsOpen(false)
      sheetDragRef.current = null
    }
  }
  const onSheetHandlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = sheetDragRef.current
    if (!d || d.pointerId !== e.pointerId) return
    sheetDragRef.current = null
    try { e.currentTarget.releasePointerCapture(e.pointerId) } catch { /* ignore */ }
  }

  const tabs = [
    { key: 'idiom' as const, label: t('panel_tabIdiom'), count: idioms.length, color: '#8C3D2B' },
    { key: 'quote' as const, label: t('panel_tabQuote'), count: quotes.length, color: '#10b981' },
    { key: 'xiehouyu' as const, label: t('panel_tabXiehouyu'), count: xiehouyu.length, color: '#f59e0b' },
    { key: 'expression' as const, label: t('panel_tabExpression'), count: expressions.length, color: '#06b6d4' },
  ]

  return (
    <>
      <div
        ref={toggleRef}
        className={`miaob-panel-toggle ${isOpen ? 'open' : ''} ${isDragging ? 'dragging' : ''}`}
        style={toggleStyle}
        onPointerDown={onTogglePointerDown}
        onPointerMove={onTogglePointerMove}
        onPointerUp={endToggleDrag}
        onPointerCancel={endToggleDrag}
        onClick={handleToggleClick}
        hidden={isMobile && isOpen}
        role="button"
        tabIndex={0}
        title={isMinutesPage ? t('panel_fabMinutesTitle') : t('panel_fabTitle')}
        aria-label={isMinutesPage ? t('panel_fabMinutes') : t('panel_fabMiaob')}
      >
        <span className="miaob-fab-logo">妙</span>
        <span className="miaob-fab-label">{toggleLabel}</span>
        {!isMinutesPage && totalFindings > 0 && <span className="badge">{totalFindings}</span>}
      </div>

      {isMinutesPage ? (
        <div id="miaob-minutes-root">
          <MinutesSummaryPanel pageUrl={pageUrl} open={isOpen} onClose={() => setIsOpen(false)} />
        </div>
      ) : (
        <>
      {/* 手机端：抽屉下拉时点遮罩关闭 */}
      <div className={`miaob-panel-overlay ${isOpen && isMobile ? 'open' : ''}`} onClick={() => setIsOpen(false)} />

      <div className={`miaob-panel ${isOpen ? 'open' : ''}`}>
        <div
          className="panel-sheet-handle"
          onPointerDown={onSheetHandlePointerDown}
          onPointerMove={onSheetHandlePointerMove}
          onPointerUp={onSheetHandlePointerUp}
          onPointerCancel={onSheetHandlePointerUp}
        >
          <span className="panel-sheet-handle-bar" />
        </div>
        <div className="panel-header">
          <div className="panel-heading">
            <h3>{t('panel_welcome', userName || t('panel_friend'))}</h3>
            <div className="panel-user-meta">
              {userId && <span className="user-id" title={userId}>{t('panel_idPrefix', userId.slice(0, 8))}</span>}
              <span className="header-credits">{isActivated ? t('panel_credits', credits) : t('panel_creditsLocked', credits)}</span>
            </div>
          </div>
          <div className="header-actions">
            <button className="miaoben-btn" onClick={handleOpenMiaoben}>{miaobenDue > 0 ? t('panel_miaobenDue', miaobenDue) : t('panel_miaoben')}</button>
            <button className="close-btn" onClick={() => setIsOpen(false)}>✕</button>
          </div>
        </div>

        <div className="panel-tabs">
          {tabs.map(tab => (tab.count > 0 || tab.key === 'expression') && (
            <button
              key={tab.key}
              className={`panel-tab ${activeTab === tab.key ? 'active' : ''}`}
              style={{ '--tab-color': tab.color } as React.CSSProperties}
              onClick={() => setActiveTab(tab.key)}
            >
              {tab.label} {tab.count}
            </button>
          ))}
        </div>

        <div className="panel-content">
          {miaobenNotice && <div className="ai-notice" role="status" aria-live="polite">{miaobenNotice}</div>}
          <div className="ai-tools">
            <div className="ai-tool-card">
              <div className="ai-tool-head">
                <span className="ai-tool-title">{t('panel_aiTools')}</span>
                <span className="ai-mode-price">{t('panel_aiPrice', featurePrice('ai_analyze', 5))}</span>
              </div>
              {pricingError && (
                <div className="ai-pricing-error">
                  <span>{t('panel_pricingUnavailable')}</span>
                  <button type="button" className="ai-link-btn" onClick={() => void reloadPricing()}>{t('panel_retryPricing')}</button>
                </div>
              )}
              <div className="ai-tool-desc">{t('panel_aiHint')}</div>
              <div className="ai-tool-actions">
                <button
                  type="button"
                  className="ai-action-btn primary"
                  disabled={pricingBlocked || aiStage === 'quoting' || aiStage === 'analyzing'}
                  onClick={() => void startAiFlow()}
                >
                  {aiStage === 'quoting' ? t('panel_aiQuoting') : aiStage === 'analyzing' ? t('panel_aiAnalyzing') : t('panel_aiStartBtn')}
                </button>
              </div>

              {aiStage === 'confirm' && aiQuote && aiBatch && (
                <div className="ai-quote-box">
                  <div className="ai-quote-info">
                    {t('panel_aiQuoteInfo', aiBatch.totalChars, aiQuote.price, aiQuote.balance)}
                  </div>
                  {aiQuote.price > 0 && <div className="ai-notice">{t('panel_aiRefundHint')}</div>}
                  {aiSelection.source === 'selection' && aiSelection.text && (
                    <div className="ai-notice">{t('panel_aiSelectionNotice', aiSelection.text.length)}</div>
                  )}
                  {aiNotice && <div className="ai-notice">{aiNotice}</div>}
                  <div className="ai-quote-actions">
                    <button
                      type="button"
                      className="ai-action-btn primary"
                      disabled={pricingBlocked || (creditsLoaded && credits < aiQuote.price)}
                      onClick={() => void confirmAi()}
                    >
                      {aiQuote.cached || aiQuote.price === 0 ? t('panel_llmConfirmFree') : t('panel_aiConfirm', aiQuote.price)}
                    </button>
                    <button type="button" className="ai-action-btn" onClick={cancelAiConfirm}>{t('panel_exprCancel')}</button>
                  </div>
                </div>
              )}
              {aiStage !== 'confirm' && aiNotice && <div className="ai-notice">{aiNotice}</div>}
              {aiError && (
                <PaidErrorNotice
                  error={aiError}
                  activated={isActivated}
                  compact
                  onRetry={aiError.transport || aiError.code === 'RATE_LIMITED' ? () => void retryAiAction() : undefined}
                  onReconfirm={['FEATURE_FAILED', 'REQUEST_REFUNDED', 'REQUEST_CONFLICT', 'PRICE_CHANGED', 'REQUEST_IN_FLIGHT', 'FEATURE_BUSY'].includes(aiError.code || '') ? () => void reconfirmAi() : undefined}
                />
              )}
              {aiStage === 'done' && aiResult && (
                <div className="llm-result">
                  <div className="llm-result-head">
                    <strong>{t('panel_aiResultTitle')}</strong>
                    <span className="llm-result-cost">
                      {aiResult.noResult
                        ? t('panel_aiNoResultFree')
                        : (aiResult.cached || aiResult.cost === 0 ? t('panel_llmResultFree') : t('panel_llmResultPaid', aiResult.cost))}
                    </span>
                    <button
                      type="button"
                      className="ai-link-btn"
                      onClick={() => { setAiStage('idle'); setAiResult(null); setAiError(null); setAiNotice(''); setErrorSubmitNotice('') }}
                    >
                      {t('panel_llmClose')}
                    </button>
                  </div>
                  {errorSubmitNotice && <div className="ai-success">{errorSubmitNotice}</div>}
                  {aiResult.noResult && (
                    <div className="ai-success">
                      {aiResult.refunded && aiResult.price > 0
                        ? t('panel_aiNoResultRefunded', aiResult.price)
                        : t('panel_aiNoResultNotice')}
                    </div>
                  )}
                  <div className="ai-result-summary">
                    <button
                      type="button"
                      className={`ai-result-chip${aiResultView === 'errors' ? ' active' : ''}`}
                      onClick={() => setAiResultView('errors')}
                    >
                      {t('panel_aiResultErrors', aiResult.errors.length)}
                    </button>
                    <button
                      type="button"
                      className={`ai-result-chip${aiResultView === 'expressions' ? ' active' : ''}`}
                      onClick={() => setAiResultView('expressions')}
                    >
                      {t('panel_aiResultExprs', aiResult.blocks.reduce((n, b) => n + b.expressions.length, 0))}
                    </button>
                  </div>
                  {aiResultView === 'errors' ? (
                    aiResult.errors.length === 0 ? (
                      <div className="llm-no-errors">{t('panel_llmNoErrors')}</div>
                    ) : (
                      <div className="report-list llm-error-list">
                        {aiResult.errors.map((err, idx) => {
                          const key = `${err.type}:${err.original}:${err.suggestion || ''}`
                          const submitted = submittedErrors.has(key)
                          return (
                            <div key={idx} className="report-item llm-report-item" onClick={() => handleItemClick(err.original, 'error', err.start, err.end)}>
                              <span className={`report-tag tag-${err.type}`}>{errorTypeLabel(err.type)}</span>
                              <div className="report-content">
                                <div className="report-text">
                                  <span className="original">{err.original}</span>
                                  {err.suggestion && <><span className="arrow">→</span><span>{err.suggestion}</span></>}
                                </div>
                                {err.message && <div className="report-note">{err.message}</div>}
                              </div>
                              <button
                                type="button"
                                className="ai-link-btn error-submit-btn"
                                disabled={submitted}
                                onClick={(e) => { e.stopPropagation(); void submitErrorFeedback(err) }}
                              >
                                {submitted ? t('panel_errorSubmittedBtn') : t('panel_errorSubmitBtn')}
                              </button>
                            </div>
                          )
                        })}
                      </div>
                    )
                  ) : (
                    (() => {
                      const allExpressions = aiResult.blocks.flatMap((b) => b.expressions.map((expr, i) => ({ ...expr, id: `${b.id}-${i}` })))
                      return allExpressions.length === 0 ? (
                        <div className="llm-no-errors">{t('panel_aiNoExpressions')}</div>
                      ) : (
                        <div className="report-list">
                          {allExpressions.map((expr) => (
                            <div key={expr.id} className="report-item expression-item" onClick={() => handleItemClick(expr.text, 'expression')}>
                              <span className="report-tag tag-expression">{expressionLabels[expr.type] || expr.type}</span>
                              <div className="report-content"><div className="report-text">{expr.text}</div></div>
                              {renderMiaobenSaveButton('expression', expr.text, { expressionType: expr.type })}
                            </div>
                          ))}
                        </div>
                      )
                    })()
                  )}
                </div>
              )}
            </div>
          </div>
          {vocabularyStats && vocabularyStats.totalChineseChars > 0 && (
            <div className="vocabulary-stats" aria-label={t('panel_vocabAria')}>
              <div className="vocabulary-heading"><span className="vocabulary-kicker">{t('panel_vocabKicker')}</span></div>
              <div className="vocabulary-metrics">
                <div><strong>{vocabularyStats.totalChineseChars.toLocaleString()}</strong><span>{t('panel_vocabChars')}</span></div>
                <div><strong>{vocabularyStats.uniqueChineseChars.toLocaleString()}</strong><span>{t('panel_vocabUnique')}</span></div>
                <div><strong>{vocabularyStats.uniqueWords.toLocaleString()}</strong><span>{t('panel_vocabWords')}</span></div>
              </div>
              <div className="vocabulary-readability-label"><span>{t('panel_readingLevel')}</span><b>{readabilityLabel(vocabularyStats.readabilityLevel)}</b><small>{t('panel_levelHint')}</small></div>
              <div className="vocabulary-readability"><div><span className="easy-dot" />{t('panel_easyChars')} <b>{vocabularyStats.easyChars}</b><small>{vocabularyStats.easyPercent}%</small></div><div><span className="difficult-dot" />{t('panel_maybeNewChars')} <b>{vocabularyStats.difficultChars}</b><small>{100 - vocabularyStats.easyPercent}%</small></div></div>
              <div className="vocabulary-track vocabulary-readability-track" aria-label={t('panel_trackAria', vocabularyStats.easyPercent, 100 - vocabularyStats.easyPercent)}><i style={{ width: `${vocabularyStats.easyPercent}%` }} /><b style={{ width: `${100 - vocabularyStats.easyPercent}%` }} /></div>
            </div>
          )}
          {activeTab === 'idiom' && (
            idioms.length === 0 ? (
              <div className="empty-state"><p>{t('panel_emptyIdioms')}</p></div>
            ) : (
              <div className="report-list">
                {idioms.map((i, idx) => (
                  <div key={idx} className="report-item idiom-item" onClick={() => handleItemClick(i.idiom, 'idiom')}>
                      <span className="report-tag tag-idiom">{t('panel_tabIdiom')}</span>
                      <div className="report-content">
                        <span className="report-text">{i.idiom}</span>
                        {i.explanation && <span className="report-note">{localizeScript(i.explanation).slice(0, 42)}</span>}
                        {!i.explanation && i.derivation && <span className="report-note">{localizeScript(i.derivation).slice(0, 30)}</span>}
                      </div>
                      {renderMiaobenSaveButton('idiom', i.idiom, { explanation: i.explanation || '', derivation: i.derivation || '' })}
                  </div>
                ))}
              </div>
            )
          )}
          {activeTab === 'quote' && (
            quotes.length === 0 ? (
              <div className="empty-state"><p>{t('panel_emptyQuotes')}</p></div>
            ) : (
              <div className="report-list">
                {quotes.map((q, idx) => (
                  <div key={idx} className="report-item quote-item" onClick={() => handleItemClick(q.text, 'quote')}>
                    <span className="report-tag tag-quote">{t('panel_tabQuote')}</span>
                    <div className="report-content">
                      <span className="report-text">{q.text}</span>
                      {q.from && <span className="report-note"> — {localizeScript(q.from)}</span>}
                    </div>
                    {renderMiaobenSaveButton('quote', q.text, q.from ? { from: q.from } : {})}
                  </div>
                ))}
              </div>
            )
          )}
          {activeTab === 'xiehouyu' && (
            xiehouyu.length === 0 ? (
              <div className="empty-state"><p>{t('panel_emptyXiehouyu')}</p></div>
            ) : (
              <div className="report-list">
                {xiehouyu.map((x, idx) => (
                  <div key={idx} className="report-item xiehouyu-item" onClick={() => handleItemClick(x.text, 'xiehouyu')}>
                    <span className="report-tag tag-xiehouyu">{t('panel_tabXiehouyu')}</span>
                    <div className="report-content">
                      <span className="report-text">{x.text}</span>
                      {x.answer && <span className="report-note"> — {localizeScript(x.answer)}</span>}
                    </div>
                    {renderMiaobenSaveButton('xiehouyu', x.text, x.answer ? { answer: x.answer } : {})}
                  </div>
                ))}
              </div>
            )
          )}
          {activeTab === 'expression' && (
            expressions.length === 0 ? (
              <div className="empty-state">
                <p>{t('panel_exprEmpty')}</p>
              </div>
            ) : (
              <>
                {voteError && <div className="ai-notice">{voteError}</div>}
                <div className="report-list">
                  {expressions.map((e, idx) => (
                    <div key={idx} className="report-item expression-item" onClick={() => handleItemClick(e.text, 'expression')}>
                      <div className="expression-sidebar">
                        <span className="report-tag tag-expression">{expressionLabels[e.type] || t('ct_exprHighlight')}</span>
                        <div className="vote-actions">
                          <button
                            className={`vote-btn${voteStatusMap[exprHashes[idx]]?.hasVoted ? ' voted' : ''}`}
                            onClick={(ev) => { ev.stopPropagation(); handleVote(exprHashes[idx] || simpleHash(e.text), e.text, e.type) }}
                            disabled={voteLoading[exprHashes[idx]] || voteStatusMap[exprHashes[idx]]?.hasVoted || !isActivated}
                            title={!isActivated ? t('panel_exprVoteActivation') : t('panel_voteUp')}
                          >
                            {(() => { const s = voteStatusMap[exprHashes[idx]]; return s?.hasVoted ? <span className="vote-count">{s.totalVotes}</span> : '👍'; })()}
                          </button>
                        </div>
                      </div>
                      <div className="report-content"><span className="report-text">{e.text}</span></div>
                      {renderMiaobenSaveButton('expression', e.text, { expressionType: e.type })}
                    </div>
                  ))}
                </div>
              </>
            )
          )}
        </div>

        <div className="panel-footer">
          {totalFindings > 0 && <button className="share-btn" onClick={handleShare} disabled={sharing}>{sharing ? t('panel_generating') : t('panel_share')}</button>}
          <div className="panel-footer-links">
            <button type="button" className="footer-link-btn" onClick={() => void openMiaobPage('/pricing')}>{t('credits_recharge')}</button>
            <button type="button" className="footer-link-btn" onClick={() => void openMiaobPage('/profile/credit-logs')}>{t('credits_logs')}</button>
          </div>
          {!isActivated && <ActivationPrompt onActivated={handleActivation} />}
        </div>
      </div>
        </>
      )}
      {shareUrl && <ShareModal url={shareUrl} onClose={() => setShareUrl(null)} />}
    </>
  )
}
