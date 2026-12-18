import { openMiaobPage, type PaidErrorState } from '../lib/api'
import { t } from '../lib/i18n'

interface PaidErrorNoticeProps {
  error: PaidErrorState
  activated: boolean
  onRetry?: () => void
  onReconfirm?: () => void
  retryLabel?: string
  compact?: boolean
}

export function PaidErrorNotice({ error, activated, onRetry, onReconfirm, retryLabel, compact }: PaidErrorNoticeProps) {
  const code = error.code || ''
  const status = error.status
  const isUpgrade = code === 'EXTENSION_UPGRADE_REQUIRED' || status === 426
  const isActivation = code === 'ACTIVATION_REQUIRED' || status === 403
  const isInsufficient = code === 'INSUFFICIENT_CREDITS' || status === 402
  const isPriceChanged = code === 'PRICE_CHANGED' || (status === 409 && !code)
  const isFailed = code === 'FEATURE_FAILED' || status === 502
  const isInFlight = code === 'REQUEST_IN_FLIGHT' || code === 'FEATURE_BUSY' || status === 409 && (code === 'REQUEST_IN_FLIGHT' || code === 'FEATURE_BUSY')
  const isRefunded = code === 'REQUEST_REFUNDED'
  const isConflict = code === 'REQUEST_CONFLICT'
  const isRateLimited = code === 'RATE_LIMITED' || status === 429

  let title = t('paid_errorTitle')
  let message = error.message
  let showReconfirm = false
  let showRetry = !!onRetry && (error.transport || code === 'RATE_LIMITED')

  if (isUpgrade) {
    title = t('paid_upgradeRequired')
    message = error.message || t('paid_upgradeRequired')
    showRetry = false
    return (
      <div className={`miaob-paid-notice ${compact ? 'compact' : ''}`} role="alert">
        <div className="miaob-paid-notice-title">{title}</div>
        <div className="miaob-paid-notice-text">{message}</div>
        <div className="miaob-paid-notice-actions">
          <button type="button" className="miaob-paid-notice-btn primary" onClick={() => window.open(error.upgradeUrl || 'https://miaob.net/install', '_blank', 'noopener,noreferrer')}>
            {t('paid_upgradeCta')}
          </button>
        </div>
      </div>
    )
  }

  if (isActivation) {
    return (
      <div className={`miaob-paid-notice warning ${compact ? 'compact' : ''}`} role="alert">
        <div className="miaob-paid-notice-title">{t('panel_activationRequired')}</div>
        <div className="miaob-paid-notice-text">{error.message || t('panel_activationRequired')}</div>
      </div>
    )
  }

  if (isInsufficient) {
    title = t('paid_insufficientTitle')
    return (
      <div className={`miaob-paid-notice warning ${compact ? 'compact' : ''}`} role="alert">
        <div className="miaob-paid-notice-title">{title}</div>
        <div className="miaob-paid-notice-text">
          {activated
            ? t('paid_insufficientActivated', error.balance ?? '?')
            : t('paid_insufficientUnactivated')}
        </div>
        {activated && (
          <div className="miaob-paid-notice-actions">
            <button type="button" className="miaob-paid-notice-btn primary" onClick={() => void openMiaobPage('/pricing')}>{t('credits_recharge')}</button>
            <button type="button" className="miaob-paid-notice-btn" onClick={() => void openMiaobPage('/profile/credit-logs')}>{t('credits_logs')}</button>
          </div>
        )}
        {activated && <div className="miaob-paid-notice-hint">{t('paid_checkinHint')}</div>}
      </div>
    )
  }

  if (isInFlight) {
    message = error.message || t('paid_inFlight')
    showRetry = false
    showReconfirm = !!onReconfirm
  } else if (isRefunded) {
    message = error.message || t('paid_requestRefunded')
    showReconfirm = !!onReconfirm
  } else if (isConflict) {
    message = error.message || t('paid_requestConflict')
    showReconfirm = !!onReconfirm
  } else if (isPriceChanged) {
    message = error.message || t('paid_priceChanged')
    showReconfirm = true
  } else if (isFailed) {
    message = error.message || t('paid_errorTitle')
    showReconfirm = !!onReconfirm
    showRetry = false
  } else if (isRateLimited) {
    message = error.message || t('paid_rateLimited')
  } else if (error.transport) {
    message = t('paid_networkError')
  }

  return (
    <div className={`miaob-paid-notice ${compact ? 'compact' : ''}`} role="alert">
      <div className="miaob-paid-notice-title">{title}</div>
      <div className="miaob-paid-notice-text">
        {isFailed && error.refunded && !message.includes(t('paid_refunded'))
          ? `${message} · ${t('paid_refunded')}`
          : message}
      </div>
      {(showRetry || showReconfirm || isPriceChanged || isFailed) && (
        <div className="miaob-paid-notice-actions">
          {showRetry && onRetry && (
            <button type="button" className="miaob-paid-notice-btn primary" onClick={onRetry}>
              {retryLabel || t('paid_retrySameRequest')}
            </button>
          )}
          {(showReconfirm || isPriceChanged || isFailed) && onReconfirm && (
            <button type="button" className="miaob-paid-notice-btn primary" onClick={onReconfirm}>
              {t('paid_reconfirm')}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
