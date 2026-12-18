import { type UserConfig } from '../shared/types'
import { getFingerprint } from '../lib/fingerprint'
import { t } from '../lib/i18n'

// Background Service Worker - activeTab 模式
console.log('妙笔 Background Service Worker 已启动')

// 注册右键菜单
const CHECK_SELECTION_ID = 'miaob-check-selection'
const OPTIONS_ID = 'miaob-options'
const MIAOBEN_BADGE_ALARM = 'miaob-miaoben-badge'
chrome.runtime.onInstalled.addListener(() => {
  // 页面右键菜单：检查选中文字
  chrome.contextMenus.create({
    id: CHECK_SELECTION_ID,
    title: t('bg_contextMenuCheck'),
    contexts: ['selection'],
  })
  // 扩展图标右键菜单：打开设置
  chrome.contextMenus.create({
    id: OPTIONS_ID,
    title: t('bg_contextMenuSettings'),
    contexts: ['action'],
  })
  void setupMiaobenBadgeAlarm()
})

chrome.runtime.onStartup.addListener(() => {
  void setupMiaobenBadgeAlarm()
})

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === MIAOBEN_BADGE_ALARM) void refreshMiaobenBadge(false)
})

chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId !== chrome.windows.WINDOW_ID_NONE) void refreshMiaobenBadge(false)
})

/** 客户端版本头：所有服务端请求都必须携带，用于旧版本门禁 */
function clientVersionHeader(): string {
  try {
    return chrome.runtime.getManifest().version
  } catch {
    return '0.17.0'
  }
}

class BackgroundApiError extends Error {
  status?: number
  code?: string
  data?: Record<string, unknown>
  constructor(message: string, options: { status?: number; code?: string; data?: Record<string, unknown> } = {}) {
    super(message)
    this.name = 'BackgroundApiError'
    this.status = options.status
    this.code = options.code
    this.data = options.data
  }
}

function badRequest(message: string): BackgroundApiError {
  return new BackgroundApiError(message, { status: 400, code: 'BAD_REQUEST' })
}

function serializeError(error: unknown): Record<string, unknown> {
  const err = error as { message?: unknown; code?: unknown; status?: unknown; data?: unknown } | null
  const out: Record<string, unknown> = {
    error: typeof err?.message === 'string' && err.message ? err.message : String(error),
  }
  if (typeof err?.code === 'string') out.code = err.code
  if (typeof err?.status === 'number') out.status = err.status
  if (err?.data && typeof err.data === 'object') out.data = err.data
  return out
}

/** 任何包含 balance 的响应都同步到 storage 并广播，避免各界面余额漂移 */
async function syncBalanceFromResponse(data: unknown): Promise<void> {
  if (!data || typeof data !== 'object') return
  const record = data as Record<string, unknown>
  const updates: Record<string, unknown> = {}
  if (typeof record.balance === 'number' && Number.isFinite(record.balance)) updates.credits = record.balance
  if (typeof record.spendable === 'boolean') updates.isActivated = record.spendable
  else if (typeof record.isActivated === 'boolean') updates.isActivated = record.isActivated
  if (Object.keys(updates).length === 0) return
  try {
    await chrome.storage.local.set(updates)
  } catch { /* ignore */ }
  if (typeof record.balance === 'number') {
    try {
      chrome.runtime.sendMessage({ type: 'CREDITS_UPDATED', credits: record.balance }, () => { void chrome.runtime.lastError })
    } catch { /* ignore */ }
  }
}

// 注入内容脚本到指定标签页（如已注入则发送消息触发检查）
async function injectContentScript(tabId: number) {
  try {
    // 尝试注入，如果已存在会报错，忽略即可
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content.js'],
    })
  } catch (_) {
    // 已注入，发送消息触发检查
    try {
      await chrome.tabs.sendMessage(tabId, { type: 'RUN_CHECK' })
    } catch (_) {}
  }
  // 注入 CSS（幂等，重复注入无影响）
  try {
    await chrome.scripting.insertCSS({
      target: { tabId },
      files: ['content.css'],
    })
  } catch (_) {}
}

// 点击扩展图标：直接检查当前页
chrome.action.onClicked.addListener((tab) => {
  if (!tab?.id) return
  injectContentScript(tab.id)
})

// 标签页切换激活时自动检查
chrome.tabs.onActivated.addListener(async (activeInfo) => {
  try {
    const tab = await chrome.tabs.get(activeInfo.tabId)
    if (tab.url?.startsWith('http')) {
      injectContentScript(activeInfo.tabId)
    }
  } catch (_) {}
})

// 标签页更新（导航/刷新）时自动检查
chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === 'complete' && tab.url?.startsWith('http')) {
    injectContentScript(tabId)
  }
})

// 右键菜单点击
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === OPTIONS_ID) {
    chrome.tabs.create({ url: chrome.runtime.getURL('src/options/index.html') })
    return
  }

  if (info.menuItemId !== CHECK_SELECTION_ID || !tab?.id) return
  const text = (info.selectionText || '').trim()
  if (!text) return

  handleTextCheck({ text })
    .then((result) => {
      const data = {
        text,
        errors: result?.errors || [],
        idioms: result?.idioms || [],
        phrases: result?.phrases || [],
      }
      chrome.scripting.executeScript({
        target: { tabId: tab.id! },
        func: showSelectionCard,
        args: [{ ...data, l10n: buildCardL10n() }],
      }).catch(() => {})
    })
    .catch((error) => {
      chrome.scripting.executeScript({
        target: { tabId: tab.id! },
        func: showSelectionCard,
        args: [{ text, errors: [], idioms: [], phrases: [], error: error.message, l10n: buildCardL10n() }],
      }).catch(() => {})
    })
})

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === 'MIAOB_PING') {
    sendResponse({ success: true })
    return false
  }
  console.log('收到消息:', message)

  if (message.type === 'CHECK_TEXT') {
    handleTextCheck(message.data)
      .then(result => sendResponse({ success: true, data: result }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  // 块级批量检查（整页/增量），只跑服务端本地规则 + 静态文化匹配
  if (message.type === 'CHECK_BLOCKS') {
    handleBlocksCheck(message.data)
      .then(data => sendResponse({ success: true, data }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  // LLM 直检（深度检查）
  if (message.type === 'CHECK_TEXT_LLM') {
    handleTextCheckLLM(message.data)
      .then(result => sendResponse({ success: true, data: result }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  // 妙记摘要报价（免费）
  if (message.type === 'MINUTES_QUOTE') {
    handleMinutesQuote(message.data)
      .then(result => sendResponse({ success: true, data: result }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  // 飞书妙记摘要（走服务端 LLM，先 quote 再确认扣积分）
  if (message.type === 'MINUTES_SUMMARY') {
    handleMinutesSummary(message.data)
      .then(result => sendResponse({ success: true, data: result }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  if (message.type === 'CHECK_TEXT_LLM_QUOTE') {
    handleTextCheckLLMQuote(message.data)
      .then(result => sendResponse({ success: true, data: result }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  if (message.type === 'GET_PRICING') {
    handleGetPricing()
      .then(result => sendResponse({ success: true, data: result }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  if (message.type === 'GET_BALANCE') {
    handleGetBalance()
      .then(result => sendResponse({ success: true, data: result }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  if (message.type === 'EXPRESSIONS_QUOTE') {
    handleExpressionsQuote(message.data)
      .then(result => sendResponse({ success: true, data: result }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  if (message.type === 'EXPRESSIONS_ANALYZE') {
    handleExpressionsAnalyze(message.data)
      .then(result => sendResponse({ success: true, data: result }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  if (message.type === 'AI_ANALYZE_QUOTE') {
    handleAiAnalyzeQuote(message.data)
      .then(result => sendResponse({ success: true, data: result }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  if (message.type === 'AI_ANALYZE') {
    handleAiAnalyze(message.data)
      .then(result => sendResponse({ success: true, data: result }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  if (message.type === 'GET_CONFIG') {
    chrome.storage.sync.get(['config'], (result) => {
      const config = (result.config as UserConfig | undefined) ?? getDefaultConfig()
      if (config.apiUrl?.includes('localhost')) {
        config.apiUrl = 'https://api.miaob.net'
      }
      sendResponse({ success: true, data: config })
    })
    return true
  }

  if (message.type === 'CHECK_PAGE') {
    checkCurrentPage()
      .then(() => sendResponse({ success: true }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  // 激活相关 API（background 代理，绕过 CORS）
  if (message.type === 'WECHAT_QRCODE') {
    handleWechatQrcode(message.sessionId)
      .then(data => sendResponse({ success: true, data }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  if (message.type === 'ACTIVATION_START') {
    handleActivationStart()
      .then(data => sendResponse({ success: true, data }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  if (message.type === 'ACTIVATION_STATUS') {
    handleActivationStatus(message.sessionId)
      .then(data => sendResponse({ success: true, data }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  if (message.type === 'ACTIVATION_COMPLETE') {
    handleActivationComplete(message.sessionId)
      .then(data => sendResponse({ success: true, data }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  if (message.type === 'WECHAT_STATUS') {
    handleWechatStatus(message.sessionId)
      .then(data => sendResponse({ success: true, data }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }
  if (message.type === 'EMAIL_SEND_CODE') {
    handleEmailSendCode(message.email).then(data => sendResponse({ success: true, data })).catch(error => sendResponse({ success: false, ...serializeError(error) })); return true
  }
  if (message.type === 'EMAIL_VERIFY') {
    handleEmailVerify(message.email, message.code).then(data => sendResponse({ success: true, data })).catch(error => sendResponse({ success: false, ...serializeError(error) })); return true
  }

  if (message.type === 'FETCH_IDIOM_DETAIL') {
    handleFetchIdiomDetail(message.idiom)
      .then(data => sendResponse({ success: true, data }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }
  if (message.type === 'ADD_MIAOBEN') {
    handleAddMiaoben(message)
      .then(data => sendResponse({ success: true, data }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  if (message.type === 'GET_MIAOBEN_DUE') {
    handleGetMiaobenDue()
      .then(data => sendResponse({ success: true, data }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }


  // 反馈相关（也走 background 避免 CORS）
  if (message.type === 'SUBMIT_FEEDBACK') {
    handleSubmitFeedback(message.data)
      .then(data => sendResponse({ success: true, data }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  if (message.type === 'GET_FEEDBACK_STATS') {
    handleGetFeedbackStats()
      .then(data => sendResponse({ success: true, data }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  if (message.type.startsWith('SQUARE_')) {
    handleSquareMessage(message).then(data => sendResponse({ success: true, data })).catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  // 换网站一次性登录票据（打开妙笔本等页面时免扫码）
  if (message.type === 'GET_WEB_TICKET') {
    handleWebTicket()
      .then(data => sendResponse({ success: true, data }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  // 每日签到
  if (message.type === 'DAILY_CHECKIN') {
    handleDailyCheckin()
      .then(data => sendResponse({ success: true, data }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  // 活动码兑换
  if (message.type === 'REDEEM_PROMO') {
    handleRedeemPromo(typeof message.code === 'string' ? message.code : '')
      .then(data => sendResponse({ success: true, data }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  // 发现相关
  if (message.type === 'RECORD_DISCOVERIES') {
    handleRecordDiscoveries(message.items, message.sourceUrl)
      .then(data => sendResponse({ success: true, data }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  if (message.type === 'GET_DISCOVERY_STATS') {
    handleGetDiscoveryStats()
      .then(data => sendResponse({ success: true, data }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  if (message.type === 'CREATE_SHARE') {
    handleCreateShare(message.data)
      .then(data => sendResponse({ success: true, data }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  // 用户相关（也走 background 避免 CORS）
  if (message.type === 'CREATE_ANONYMOUS') {
    handleCreateAnonymous(message.fingerprint as string)
      .then(data => sendResponse({ success: true, data }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  if (message.type === 'GET_PROFILE') {
    handleGetProfile(message.userId as string)
      .then(data => sendResponse({ success: true, data }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  // 表达高光投票
  if (message.type === 'EXPRESSION_VOTE') {
    handleExpressionVote(message.data)
      .then(data => sendResponse({ success: true, data }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }

  if (message.type === 'EXPRESSION_VOTE_STATUS') {
    handleExpressionVoteStatus(message.data)
      .then(data => sendResponse({ success: true, data }))
      .catch(error => sendResponse({ success: false, ...serializeError(error) }))
    return true
  }
})

/**
 * 构建注入页面的结果卡片文案。
 * showSelectionCard 运行在页面主世界（无 chrome.i18n），必须在 background 预解析后传入。
 */
function buildCardL10n(): Record<string, string> {
  return {
    title: t('bg_cardTitle'),
    checkFailed: t('bg_checkFailed'),
    noFindings: t('bg_noFindings'),
    found: t('bg_foundCount'),
    idiom: t('bg_idiom'),
    quote: t('bg_quote'),
    xiehouyu: t('bg_xiehouyu'),
  }
}

/**
 * 在页面中创建浮动结果卡片（注入执行的函数）
 */
function showSelectionCard(data: {
  text: string
  errors: Array<{ type: string; original: string; suggestion?: string; message?: string }>
  idioms: Array<{ idiom: string; derivation?: string; explanation?: string }>
  phrases: Array<{ text: string; type: string; answer?: string; from?: string }>
  error?: string
  l10n?: Record<string, string>
}) {
  document.querySelectorAll('#miaob-selection-card').forEach(el => el.remove())

  const L = data.l10n || {}

  const card = document.createElement('div')
  card.id = 'miaob-selection-card'
  card.style.cssText = 'position:fixed;top:16px;right:16px;z-index:2147483647;max-width:380px;max-height:70vh;overflow:auto;background:#fff;border:1px solid #e5e7eb;border-radius:10px;box-shadow:0 10px 25px rgba(0,0,0,.15);padding:16px;font-size:14px;line-height:1.6;font-family:-apple-system,sans-serif;'

  const title = document.createElement('div')
  title.textContent = L.title || '妙笔检查'
  title.style.cssText = 'font-weight:600;margin-bottom:8px;color:#111'
  card.appendChild(title)

  const close = document.createElement('button')
  close.textContent = '×'
  close.style.cssText = 'position:absolute;top:6px;right:10px;border:none;background:none;font-size:18px;cursor:pointer;color:#666'
  close.onclick = () => card.remove()
  card.appendChild(close)

  const esc = (s: string) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string))

  if (data.error) {
    const err = document.createElement('div')
    err.textContent = (L.checkFailed || '检查失败：$1').replace('$1', data.error)
    err.style.cssText = 'color:#dc2626'
    card.appendChild(err)
  } else {
    const idioms = data.idioms || []
    const phrases = data.phrases || []
  const total = idioms.length + phrases.length

    if (total === 0) {
      const ok = document.createElement('div')
    ok.textContent = L.noFindings || '未发现成语、名句或歇后语'
      ok.style.cssText = 'color:#16a34a'
      card.appendChild(ok)
    } else {
      const count = document.createElement('div')
    count.textContent = (L.found || '发现 $1 个成语 · $2 个名句/歇后语').replace('$1', String(idioms.length)).replace('$2', String(phrases.length))
      count.style.cssText = 'color:#4b5563;margin-bottom:10px;font-size:13px'
      card.appendChild(count)

      const addItem = (tag: string, tagColor: string, content: string) => {
        const item = document.createElement('div')
        item.style.cssText = 'padding:8px 10px;margin-bottom:6px;border-left:3px solid ' + tagColor + ';background:#f9fafb;border-radius:4px;font-size:13px'
        item.innerHTML = `<span style="font-weight:600;color:${tagColor}">${tag}</span> ${content}`
        card.appendChild(item)
      }

      idioms.forEach(i => {
        addItem(L.idiom || '成语', '#8C3D2B', `${esc(i.idiom)}${i.derivation ? ' — ' + esc(i.derivation.slice(0, 40)) : ''}`)
      })
      phrases.forEach(p => {
        const tag = p.type === 'quote' ? (L.quote || '名句') : (L.xiehouyu || '歇后语')
        const color = p.type === 'quote' ? '#10b981' : '#f59e0b'
        const extra = p.type === 'quote' ? (p.from || '') : (p.answer || '')
        addItem(tag, color, `${esc(p.text)}${extra ? ' — ' + esc(extra) : ''}`)
      })
    }
  }

  document.body.appendChild(card)
}

// ===== 激活 API 处理器（background 代理绕过 CORS） =====
const API_TIMEOUT_MS = 30000 // 激活接口 30 秒超时
/**
 * 块批量检查的超时。别调小：`only` 含 expressions 时服务端要过 LLM，
 * 单块就可能十几秒，10 秒会把正常请求掐死并弹"服务不可用"。
 */
const CHECK_BLOCKS_TIMEOUT_MS = 30000

/** 通用 fetch 代理：注入超时/版本头、解析 JSON、保留结构化错误；任何响应带 balance 都同步本地余额 */
async function fetchProxy(url: string, options?: RequestInit, timeoutMs = API_TIMEOUT_MS): Promise<any> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const providedAuth = new Headers(options?.headers || {}).has('Authorization')
  const isBootstrap = url.endsWith('/api/extension/bootstrap')

  const doFetch = async (token?: string | null) => {
    const headers = new Headers(options?.headers || {})
    headers.set('X-Miaob-Client-Version', clientVersionHeader())
    if (token && !headers.has('Authorization')) headers.set('Authorization', `Bearer ${token}`)
    return fetch(url, { ...options, headers, signal: controller.signal })
  }

  try {
    let token: string | null = null
    if (!providedAuth && !isBootstrap) {
      // 拿不到 token（bootstrap 失败、指纹算不出）不能把整个请求拖死——
      // 服务端本来就接受无 token 的匿名请求
      try {
        token = await ensureExtensionToken()
      } catch (error) {
        console.warn('[miaob] 获取扩展令牌失败，按匿名请求继续:', error)
      }
    }
    let response = await doFetch(token)

    // 旧令牌过期/被吊销/来自旧服务端：清掉本地 token 重新 bootstrap 并重试一次
    if (response.status === 401 && !providedAuth && !isBootstrap) {
      try {
        const refreshed = await ensureExtensionToken(true)
        if (refreshed) response = await doFetch(refreshed)
      } catch (error) {
        console.warn('[miaob] 刷新扩展令牌失败:', error)
      }
    }

    if (!response.ok) {
      const errBody = await response.text().catch(() => '')
      let parsed: Record<string, unknown> | null = null
      if (errBody) {
        try { parsed = JSON.parse(errBody) as Record<string, unknown> } catch { /* non-json */ }
      }
      const parsedMessage = parsed && typeof parsed.message === 'string' && parsed.message ? parsed.message : ''
      const message = parsedMessage || (errBody ? `HTTP ${response.status}: ${errBody.slice(0, 200)}` : `HTTP ${response.status}`)
      // 402/409/502 等错误响应里也可能带最新 balance，同样同步到本地
      if (parsed) await syncBalanceFromResponse(parsed)
      throw new BackgroundApiError(message, {
        status: response.status,
        code: parsed && typeof parsed.code === 'string' ? parsed.code : undefined,
        data: parsed || undefined,
      })
    }
    const data = await response.json()
    await syncBalanceFromResponse(data)
    return data
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new BackgroundApiError(`Request timeout (${timeoutMs / 1000}s)`, { code: 'TIMEOUT' })
    }
    if (error instanceof BackgroundApiError) throw error
    if (error instanceof TypeError) {
      throw new BackgroundApiError(error.message || 'Network error', { code: 'NETWORK_ERROR' })
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

/**
 * POST + 有限重试。
 * 只重试 5xx/429：超时和 4xx 重试只会把总耗时翻倍，客户端 20 块一批已经很短。
 */
async function postJsonWithRetry(url: string, body: unknown, timeoutMs: number, attempts = 2): Promise<any> {
  let lastError: unknown = null
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return await fetchProxy(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }, timeoutMs)
    } catch (error) {
      lastError = error
      const status = (error as { status?: number } | null)?.status
      const retryable = status === 429 || (typeof status === 'number' && status >= 500 && status < 600)
      if (!retryable || attempt === attempts - 1) throw error
      await new Promise((resolve) => setTimeout(resolve, 300 * (attempt + 1)))
    }
  }
  throw lastError
}

/** 块级批量检查。服务端 blocks 协议，回传块内偏移 + hash。 */
async function handleBlocksCheck(data: {
  blocks: Array<{ id: string; hash?: string; text: string }>
  only?: string[]
  lang?: string
}) {
  if (!Array.isArray(data?.blocks) || data.blocks.length === 0) {
    throw new Error('blocks is required')
  }
  const apiUrl = await getApiUrlCached()
  return postJsonWithRetry(`${apiUrl}/api/check`, {
    blocks: data.blocks,
    only: data.only,
    lang: data.lang || 'zh',
  }, CHECK_BLOCKS_TIMEOUT_MS)
}

let extensionTokenPromise: Promise<string> | null = null
async function ensureExtensionToken(forceRefresh = false): Promise<string | null> {
  if (forceRefresh) {
    await chrome.storage.local.remove(['extensionToken'])
  } else {
    const stored = await chrome.storage.local.get(['extensionToken'])
    if (typeof stored.extensionToken === 'string' && stored.extensionToken) return stored.extensionToken
  }
  if (!extensionTokenPromise) {
    extensionTokenPromise = (async () => {
      const apiUrl = await getApiUrlCached()
      const fp = await getFingerprint()
      const data = await fetchProxy(`${apiUrl}/api/extension/bootstrap`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fingerprint: fp }),
      })
      await chrome.storage.local.set({ extensionToken: data.extensionToken, isActivated: data.isActivated })
      return data.extensionToken as string
    })().finally(() => { extensionTokenPromise = null })
  }
  return extensionTokenPromise
}

/** 获取 API 地址（带缓存，避免重复读取 storage） */
let cachedApiUrl: string | null = null
function getApiUrlCached(): Promise<string> {
  if (cachedApiUrl) return Promise.resolve(cachedApiUrl)
  return getConfig().then(cfg => {
    cachedApiUrl = cfg.apiUrl || 'https://api.miaob.net'
    return cachedApiUrl
  })
}

async function handleWechatQrcode(sessionId: string) {
  const apiUrl = await getApiUrlCached()
  return fetchProxy(`${apiUrl}/api/user/activation/qrcode?sessionId=${encodeURIComponent(sessionId)}`)
}

async function handleActivationStart() {
  const apiUrl = await getApiUrlCached()
  return fetchProxy(`${apiUrl}/api/user/activation/start`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
  })
}

async function handleActivationStatus(sessionId: string) {
  const apiUrl = await getApiUrlCached()
  return fetchProxy(`${apiUrl}/api/user/activation/status?sessionId=${sessionId}`)
}

async function handleActivationComplete(sessionId: string) {
  const apiUrl = await getApiUrlCached()
  return fetchProxy(`${apiUrl}/api/user/activation/complete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId }),
  })
}

async function handleWechatStatus(sessionId: string) {
  const apiUrl = await getApiUrlCached()
  return fetchProxy(`${apiUrl}/api/user/activation/wechat-status?sessionId=${encodeURIComponent(sessionId)}`)
}
async function handleEmailSendCode(email: string) { const apiUrl = await getApiUrlCached(); return fetchProxy(`${apiUrl}/api/user/email/send-code`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email }) }) }
async function handleEmailVerify(email: string, code: string) { const apiUrl = await getApiUrlCached(); return fetchProxy(`${apiUrl}/api/user/email/verify`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, code }) }) }

async function handleFetchIdiomDetail(idiom: unknown) {
  if (typeof idiom !== 'string' || Array.from(idiom).length === 0 || Array.from(idiom).length > 15) {
    throw new Error('invalid idiom')
  }
  const apiUrl = await getApiUrlCached()
  const key = idiom
  const cached = idiomDetailCache.get(key)
  if (cached && cached.expiresAt > Date.now()) return cached.data
  const data = await fetchProxy(`${apiUrl}/api/idiom/detail?idiom=${encodeURIComponent(idiom)}`)
  idiomDetailCache.set(key, { data, expiresAt: Date.now() + 3600000 })
  return data
}

async function handleCreateShare(data: any) {
  if (!data || typeof data.title !== 'string' || typeof data.url !== 'string' || !Array.isArray(data.items)) throw new Error('invalid share data')
  const apiUrl = await getApiUrlCached()
  return fetchProxy(`${apiUrl}/api/share`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) })
}

const idiomDetailCache = new Map<string, { data: any; expiresAt: number }>()

function setMiaobenBadge(count: number): void {
  try {
    const text = count > 0 ? (count > 99 ? '99+' : String(count)) : ''
    chrome.action.setBadgeText({ text })
    if (count > 0) chrome.action.setBadgeBackgroundColor({ color: '#8C3D2B' })
  } catch { /* ignore */ }
}

async function setupMiaobenBadgeAlarm(): Promise<void> {
  try {
    await chrome.alarms.create(MIAOBEN_BADGE_ALARM, { periodInMinutes: 30 })
  } catch { /* ignore */ }
  await refreshMiaobenBadge(false)
}

async function refreshMiaobenBadge(force: boolean): Promise<Record<string, unknown>> {
  const zero = { dueTotal: 0, dueToday: 0, reviewedToday: 0, remainingToday: 0, dailyLimit: 10, doneToday: false, weekStudyDays: 0, weekGoal: 3, streak: 0 }
  try {
    const stored = await chrome.storage.local.get(['isActivated'])
    if (!force && stored.isActivated === false) {
      setMiaobenBadge(0)
      return { ...zero, updatedAt: Date.now() }
    }
    const apiUrl = await getApiUrlCached()
    const data = await fetchProxy(`${apiUrl}/api/miaoben/due-count`, undefined, 10000)
    const dueToday = Number(data?.dueToday) || 0
    setMiaobenBadge(dueToday)
    const cache = { ...data, updatedAt: Date.now() }
    await chrome.storage.local.set({ miaobenDueCache: cache })
    return cache
  } catch (error: any) {
    setMiaobenBadge(0)
    if (error?.status === 403 || error?.status === 401 || error?.code === 'ACTIVATION_REQUIRED' || error?.data?.code === 'ACTIVATION_REQUIRED') {
      const cache = { ...zero, needsActivation: true, updatedAt: Date.now() }
      await chrome.storage.local.set({ miaobenDueCache: cache })
      return cache
    }
    if (!force) throw error
    const stored = await chrome.storage.local.get(['miaobenDueCache'])
    if (stored.miaobenDueCache && typeof stored.miaobenDueCache === 'object') return stored.miaobenDueCache as Record<string, unknown>
    return { ...zero, updatedAt: Date.now() }
  }
}

async function handleGetMiaobenDue(): Promise<Record<string, unknown>> {
  try {
    return await refreshMiaobenBadge(true)
  } catch {
    const stored = await chrome.storage.local.get(['miaobenDueCache'])
    return (stored.miaobenDueCache as Record<string, unknown> | undefined) || { dueTotal: 0, dueToday: 0, reviewedToday: 0, remainingToday: 0, doneToday: false }
  }
}

async function handleAddMiaoben(message: any) {
  const itemText = typeof message?.itemText === 'string'
    ? message.itemText
    : (typeof message?.idiom === 'string' ? message.idiom : '')
  if (!itemText) throw new Error('invalid itemText')
  const itemType = typeof message?.itemType === 'string' ? message.itemType : 'idiom'
  const body: Record<string, unknown> = { itemType, itemText }
  if (typeof message.sourceUrl === 'string') body.sourceUrl = message.sourceUrl
  if (typeof message.sourceTitle === 'string') body.sourceTitle = message.sourceTitle
  if (typeof message.context === 'string') body.context = message.context
  if (message.meta && typeof message.meta === 'object' && !Array.isArray(message.meta)) body.meta = message.meta
  const apiUrl = await getApiUrlCached()
  try {
    return await fetchProxy(`${apiUrl}/api/miaoben/items`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  } catch (error: any) {
    if (error?.status === 403 || error?.code === 'ACTIVATION_REQUIRED' || error?.data?.code === 'ACTIVATION_REQUIRED') {
      return { ok: false, needsActivation: true, code: 'ACTIVATION_REQUIRED' }
    }
    throw error
  }
}


// 反馈相关
async function handleSubmitFeedback(data: Record<string, unknown>) {
  const apiUrl = await getApiUrlCached()
  return fetchProxy(`${apiUrl}/api/feedback`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  })
}

async function handleGetFeedbackStats() {
  const apiUrl = await getApiUrlCached()
  return fetchProxy(`${apiUrl}/api/feedback/stats`)
}

async function handleSquareMessage(message: any) {
  const apiUrl = await getApiUrlCached()
  const base = `${apiUrl}/api/square`

  // 构建查询参数
  function buildListParams(p: any) {
    const sp = new URLSearchParams()
    if (p?.page) sp.set('page', p.page)
    if (p?.limit) sp.set('limit', p.limit)
    if (p?.range && p.range !== 'all') sp.set('range', p.range)
    if (p?.search) sp.set('search', p.search)
    return sp.toString()
  }

  if (message.type === 'SQUARE_GET_ERRORS') {
    const qs = buildListParams(message)
    return fetchProxy(`${base}/errors?${qs}`)
  }
  if (message.type === 'SQUARE_GET_IDIOMS') {
    const qs = buildListParams(message)
    return fetchProxy(`${base}/idioms?${qs}`)
  }
  if (message.type === 'SQUARE_SUBMIT_ERROR') {
    return fetchProxy(`${base}/errors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(message.data),
    })
  }
  if (message.type === 'SQUARE_SUBMIT_IDIOM') {
    return fetchProxy(`${base}/idioms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(message.data),
    })
  }
  // 投票
  if (message.type === 'SQUARE_VOTE_IDIOM' || message.type === 'SQUARE_VOTE_ERROR') {
    const isIdiom = message.type === 'SQUARE_VOTE_IDIOM'
    const isCorrect = message.isCorrect !== undefined ? !!message.isCorrect : (isIdiom ? !!message.isIdiom : !!message.isError)
    return fetchProxy(`${base}/${isIdiom ? 'idioms' : 'errors'}/${message.itemId}/vote`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ isCorrect }),
    })
  }
  // 投诉
  if (message.type === 'SQUARE_COMPLAINT') {
    const targetType = message.targetType || 'idiom'
    return fetchProxy(`${base}/${targetType === 'error' ? 'errors' : 'idioms'}/${message.itemId}/complaint`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
  }
  // 删除
  if (message.type === 'SQUARE_REMOVE') {
    const targetType = message.targetType || 'idiom'
    return fetchProxy(`${base}/${targetType === 'error' ? 'errors' : 'idioms'}/${message.itemId}`, {
      method: 'DELETE',
    })
  }
  throw new Error(`Unknown SQUARE_ message type: ${message.type}`)
}

// 每日签到
/** 换网站一次性登录票据：fetchProxy 自动带 Bearer token */
async function handleWebTicket() {
  const apiUrl = await getApiUrlCached()
  return fetchProxy(`${apiUrl}/api/auth/web-ticket`, { method: 'POST' })
}

async function handleDailyCheckin() {
  const apiUrl = await getApiUrlCached()
  return fetchProxy(`${apiUrl}/api/user/checkin`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  })
}

async function handleRedeemPromo(code: string) {
  const apiUrl = await getApiUrlCached()
  return fetchProxy(`${apiUrl}/api/promo/redeem`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  })
}

// 发现相关
async function handleRecordDiscoveries(items: any[], sourceUrl?: string) {
  const apiUrl = await getApiUrlCached()
  return fetchProxy(`${apiUrl}/api/game/discoveries`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ items, sourceUrl }),
  })
}

async function handleGetDiscoveryStats() {
  const apiUrl = await getApiUrlCached()
  return fetchProxy(`${apiUrl}/api/game/stats/current`)
}

// 用户相关（也走 background 避免 CORS）
async function handleCreateAnonymous(fingerprint: string) {
  // 指纹只参与 bootstrap；后续一律由扩展令牌决定账号，避免客户端 ID 覆盖已绑定账号。
  void fingerprint
  const token = await ensureExtensionToken()
  if (!token) throw new Error('extension authentication unavailable')
  const apiUrl = await getApiUrlCached()
  return fetchProxy(`${apiUrl}/api/user/me`)
}

async function handleGetProfile(userId: string) {
  void userId
  const apiUrl = await getApiUrlCached()
  return fetchProxy(`${apiUrl}/api/user/me`)
}

// LLM 直检（深度检查）
// 表达高光投票
async function handleExpressionVote(data: any) {
  if (!data || typeof data.expressionHash !== 'string' || typeof data.text !== 'string') {
    throw new Error('invalid vote data')
  }
  const apiUrl = await getApiUrlCached()
  return fetchProxy(`${apiUrl}/api/expression/vote`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  })
}

async function handleExpressionVoteStatus(data: any) {
  if (!data || !Array.isArray(data.hashes)) {
    throw new Error('invalid vote status data')
  }
  const apiUrl = await getApiUrlCached()
  return fetchProxy(`${apiUrl}/api/expression/vote-status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hashes: data.hashes }),
  })
}

const LLM_CHECK_TIMEOUT_MS = 120000

async function handleTextCheckLLMQuote(data: { text: string; lang?: string }) {
  if (!data || typeof data.text !== 'string' || data.text.trim().length === 0) {
    throw badRequest('text is required')
  }
  if (data.text.length > 20000) throw badRequest('文本最多 2 万字')
  const apiUrl = await getApiUrlCached()
  return fetchProxy(`${apiUrl}/api/check/llm-direct/quote`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: data.text, lang: data.lang === 'en' ? 'en' : 'zh' }),
  })
}

async function handleTextCheckLLM(data: { text: string; lang?: string; requestId?: unknown; priceVersion?: unknown; expectedPrice?: unknown }) {
  if (!data || typeof data.text !== 'string' || data.text.trim().length === 0) {
    throw badRequest('text is required')
  }
  if (data.text.length > 20000) throw badRequest('文本最多 2 万字')
  if (typeof data.requestId !== 'string' || !data.requestId) throw badRequest('requestId is required')
  const apiUrl = await getApiUrlCached()
  const lang = data.lang === 'en' ? 'en' : 'zh'

  return fetchProxy(`${apiUrl}/api/check/llm-direct`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text: data.text,
      lang,
      requestId: data.requestId,
      priceVersion: typeof data.priceVersion === 'string' ? data.priceVersion : '',
      expectedPrice: typeof data.expectedPrice === 'number' ? data.expectedPrice : undefined,
    }),
  }, LLM_CHECK_TIMEOUT_MS)
}

const MINUTES_SUMMARY_TIMEOUT_MS = 160000

function validateMinutesData(data: { title?: unknown; transcript?: unknown; sourceUrl?: unknown; refresh?: unknown }) {
  if (!data || typeof data.transcript !== 'string' || data.transcript.trim().length < 20) {
    throw badRequest('未找到有效的妙记转写内容')
  }
  if (data.transcript.length > 120000) {
    throw badRequest('转写内容过长（最多 12 万字），暂不支持')
  }
  return {
    title: typeof data.title === 'string' ? data.title : '',
    transcript: data.transcript,
    sourceUrl: typeof data.sourceUrl === 'string' ? data.sourceUrl : undefined,
    refresh: data.refresh === true,
  }
}

async function handleMinutesQuote(data: { title?: unknown; transcript?: unknown; sourceUrl?: unknown; refresh?: unknown }) {
  const body = validateMinutesData(data)
  const apiUrl = await getApiUrlCached()
  return fetchProxy(`${apiUrl}/api/minutes/summary/quote`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function handleMinutesSummary(data: { title?: unknown; transcript?: unknown; sourceUrl?: unknown; refresh?: unknown; requestId?: unknown; priceVersion?: unknown; expectedPrice?: unknown }) {
  const body = validateMinutesData(data)
  if (typeof data.requestId !== 'string' || !data.requestId) throw badRequest('requestId is required')
  const apiUrl = await getApiUrlCached()
  return fetchProxy(`${apiUrl}/api/minutes/summary`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...body,
      requestId: data.requestId,
      priceVersion: typeof data.priceVersion === 'string' ? data.priceVersion : '',
      expectedPrice: typeof data.expectedPrice === 'number' ? data.expectedPrice : undefined,
    }),
  }, MINUTES_SUMMARY_TIMEOUT_MS)
}

// ===== 积分价格表 / 余额 / 表达高光分析 =====
const PRICING_CACHE_KEY = 'miaobPricingCache'
const PRICING_CACHE_TTL_MS = 24 * 60 * 60 * 1000

async function readPricingCache(): Promise<{ data: any; fetchedAt: number } | null> {
  try {
    const stored = await chrome.storage.local.get([PRICING_CACHE_KEY])
    const entry = stored?.[PRICING_CACHE_KEY] as { data?: unknown; fetchedAt?: unknown } | undefined
    if (entry && entry.data && typeof entry.data === 'object' && typeof entry.fetchedAt === 'number') {
      return { data: entry.data, fetchedAt: entry.fetchedAt }
    }
  } catch { /* ignore */ }
  return null
}

async function handleGetPricing() {
  const cached = await readPricingCache()
  if (cached && Date.now() - cached.fetchedAt < PRICING_CACHE_TTL_MS) return cached.data
  try {
    const apiUrl = await getApiUrlCached()
    const data = await fetchProxy(`${apiUrl}/api/pricing/credits`, undefined, 15000)
    await chrome.storage.local.set({ [PRICING_CACHE_KEY]: { fetchedAt: Date.now(), data } })
    return data
  } catch (error) {
    if (cached && cached.data && Date.now() - cached.fetchedAt < PRICING_CACHE_TTL_MS) return cached.data
    const err = new BackgroundApiError('无法获取最新价格，请稍后重试', { code: 'PRICING_UNAVAILABLE' })
    ;(err as any).cause = error
    throw err
  }
}

async function handleGetBalance() {
  const apiUrl = await getApiUrlCached()
  return fetchProxy(`${apiUrl}/api/credits/balance`)
}

function validateExpressionBlocksPayload(data: unknown): { blocks: Array<{ id: string; text: string }> } {
  const blocks = (data as { blocks?: unknown } | null)?.blocks
  if (!Array.isArray(blocks) || blocks.length === 0 || blocks.length > 200) {
    throw badRequest('blocks 必须为 1-200 个文本块')
  }
  const normalized = blocks.map((block: any) => ({
    id: typeof block?.id === 'string' ? block.id : '',
    text: typeof block?.text === 'string' ? block.text : '',
  }))
  const totalChars = normalized.reduce((sum, b) => sum + b.text.length, 0)
  if (totalChars > 50000) throw badRequest('单次分析文本最多 5 万字')
  return { blocks: normalized }
}

async function handleExpressionsQuote(data: unknown) {
  const { blocks } = validateExpressionBlocksPayload(data)
  const apiUrl = await getApiUrlCached()
  return fetchProxy(`${apiUrl}/api/expressions/quote`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ blocks }),
  })
}

const EXPRESSIONS_ANALYZE_TIMEOUT_MS = 200000

async function handleAiAnalyzeQuote(data: unknown) {
  const { blocks } = validateExpressionBlocksPayload(data)
  const selectionText = typeof (data as any)?.selectionText === 'string' ? (data as any).selectionText : undefined
  const lang = (data as any)?.lang === 'en' ? 'en' : 'zh'
  const apiUrl = await getApiUrlCached()
  return fetchProxy(`${apiUrl}/api/ai/analyze/quote`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ blocks, ...(selectionText ? { selectionText } : {}), lang }),
  })
}

async function handleAiAnalyze(data: { blocks?: unknown; selectionText?: unknown; lang?: unknown; requestId?: unknown; priceVersion?: unknown; expectedPrice?: unknown } | null) {
  const { blocks } = validateExpressionBlocksPayload(data)
  if (!data || typeof data.requestId !== 'string' || !data.requestId) throw badRequest('requestId is required')
  const selectionText = typeof data.selectionText === 'string' ? data.selectionText : undefined
  const lang = data.lang === 'en' ? 'en' : 'zh'
  const apiUrl = await getApiUrlCached()
  return fetchProxy(`${apiUrl}/api/ai/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      blocks,
      ...(selectionText ? { selectionText } : {}),
      lang,
      requestId: data.requestId,
      priceVersion: typeof data.priceVersion === 'string' ? data.priceVersion : '',
      expectedPrice: typeof data.expectedPrice === 'number' ? data.expectedPrice : undefined,
    }),
  }, EXPRESSIONS_ANALYZE_TIMEOUT_MS)
}

async function handleExpressionsAnalyze(data: { blocks?: unknown; requestId?: unknown; priceVersion?: unknown; expectedPrice?: unknown } | null) {
  const { blocks } = validateExpressionBlocksPayload(data)
  if (!data || typeof data.requestId !== 'string' || !data.requestId) throw badRequest('requestId is required')
  const apiUrl = await getApiUrlCached()
  return fetchProxy(`${apiUrl}/api/expressions/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      blocks,
      requestId: data.requestId,
      priceVersion: typeof data.priceVersion === 'string' ? data.priceVersion : '',
      expectedPrice: typeof data.expectedPrice === 'number' ? data.expectedPrice : undefined,
    }),
  }, EXPRESSIONS_ANALYZE_TIMEOUT_MS)
}

async function handleTextCheck(data: { text: string }) {
  if (!data?.text || data.text.trim().length === 0) {
    throw new Error('text is required')
  }
  const config = await getConfig()
  const apiUrl = config.apiUrl || 'https://api.miaob.net'

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 120000)

  try {
    const response = await fetch(`${apiUrl}/api/check`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Miaob-Client-Version': clientVersionHeader() },
      body: JSON.stringify({
        text: data.text,
        lang: 'zh',
      }),
      signal: controller.signal,
    })

    if (!response.ok) {
      let detail = ''
      try {
        const errBody = await response.json()
        detail = errBody?.message || JSON.stringify(errBody)
      } catch { /* ignore */ }
      throw new Error(t('bg_httpError', response.status) + (detail ? ': ' + detail : ''))
    }

    return await response.json()
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new Error(t('bg_timeout'))
    }
    throw error
  } finally {
    clearTimeout(timer)
  }
}

async function checkCurrentPage() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
  if (!tab?.id) {
    throw new Error(t('bg_noTab'))
  }
  await chrome.tabs.sendMessage(tab.id, { type: 'RUN_CHECK' })
}

// 获取配置
async function getConfig() {
  return new Promise<UserConfig>((resolve) => {
    chrome.storage.sync.get(['config'], (result) => {
      const config = (result.config as UserConfig | undefined) ?? getDefaultConfig()
      if (config.apiUrl?.includes('localhost')) {
        config.apiUrl = 'https://api.miaob.net'
      }
      resolve(config)
    })
  })
}

// 默认配置
function getDefaultConfig(): UserConfig {
  return {
    apiUrl: 'https://api.miaob.net',
    enabled: true,
    autoCheck: true,
    debounceMs: 800,
    minLength: 4,
    checkOnBlur: true,
  }
}
