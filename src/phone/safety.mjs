const HIGH_RISK_RE =
  /支付|付款|下单|转账|转帐|汇款|红包|充值|扣款|购买|结算|发送|发消息|发布|发帖|删除|清空|卸载|注销|永久|重置|恢复出厂|密码|验证码|口令|密钥|银行卡|信用卡|\b(pay|payment|purchase|buy|checkout|transfer|delete|erase|uninstall|wipe|reset|send|publish|post|password|passcode|otp|cvv|secret|token|bank)\b/i

const SECRET_FIELD_RE =
  /密码|口令|验证码|支付密码|安全键盘|\b(password|passcode|pin|otp|cvv|secret|verification\s*code)\b/i

const SUPPORTED_KEYS = new Set(['back', 'home', 'recents', 'notifications', 'enter'])

const CONTROL_FLOW_VERBS = new Set(['done', 'ask', 'handoff', 'confirm', 'need_vision', 'wait', 'stop'])

/**
 * Control-flow classification is decoupled from business safetyMode so
 * ASK / HANDOFF / DONE / WAIT / KEY ENTER / missing targets NEVER fall through
 * to adapter.write() and throw `unsupported`.
 */
export function classifyControlFlow(action, screen) {
  if (!action || typeof action !== 'object') {
    return { kind: 'skip', reason: 'empty-action' }
  }
  const type = String(action.type || '').toLowerCase()

  if (type === 'done') {
    return { kind: 'done', summary: String(action.summary || action.title || '任务完成') }
  }
  if (type === 'ask' || type === 'confirm') {
    return { kind: 'ask', reason: String(action.text || action.reason || '需要用户确认') }
  }
  if (type === 'handoff' || type === 'stop') {
    return { kind: 'handoff', reason: String(action.reason || action.text || '需要人工接管') }
  }
  if (type === 'need_vision') {
    return { kind: 'need_vision', reason: 'model-requested-vision' }
  }
  if (type === 'wait') {
    const ms = Number.isFinite(Number(action.ms)) ? Math.max(50, Math.min(10_000, Math.round(Number(action.ms)))) : 500
    return { kind: 'wait', ms }
  }

  if (type === 'key') {
    const key = String(action.key || '').toLowerCase()
    if (!SUPPORTED_KEYS.has(key)) {
      return { kind: 'handoff', reason: `不支持的按键操作：${key || '(empty)'}` }
    }
    return { kind: 'execute', normalized: { ...action, type: 'key', key } }
  }

  if (type === 'tap' || type === 'long_press') {
    const el = (screen?.elements || []).find(e => e.index === action.id)
    if (screen?.elements?.length > 0 && !el) {
      return { kind: 'ask', reason: `目标元素 [${action.id}] 不在当前屏幕上` }
    }
    if (el?.disabled) {
      return { kind: 'ask', reason: `目标元素 [${action.id}] 当前不可点击` }
    }
    return { kind: 'execute', targetElement: el || null }
  }

  if (type === 'type') {
    let el = null
    if (action.id !== undefined) {
      el = (screen?.elements || []).find(e => e.index === action.id) || null
      if (screen?.elements?.length > 0 && !el) {
        return { kind: 'ask', reason: `输入框 [${action.id}] 不在当前屏幕上` }
      }
      if (el?.disabled) {
        return { kind: 'ask', reason: `输入框 [${action.id}] 当前不可编辑` }
      }
    }
    return { kind: 'execute', targetElement: el }
  }

  if (type === 'tap_text' || type === 'scroll' || type === 'open_app' || type === 'tap_xy') {
    if (type === 'tap_xy') {
      if (!Number.isFinite(Number(action.x)) || !Number.isFinite(Number(action.y))) {
        return { kind: 'ask', reason: 'tap_xy 坐标无效' }
      }
    }
    return { kind: 'execute' }
  }

  if (CONTROL_FLOW_VERBS.has(type)) {
    return { kind: 'done', summary: type }
  }
  return { kind: 'ask', reason: `不支持的动作类型：${type || '(unknown)'}` }
}

/**
 * Business risk evaluation for executable actions.
 * Password / secret fields are ALWAYS blocked regardless of safetyMode.
 */
export function evaluateBusinessRisk(action, screen, goal = '', safetyMode = 'balanced', targetElement = null) {
  const type = String(action?.type || '').toLowerCase()
  const el = targetElement || (action?.id !== undefined
    ? (screen?.elements || []).find(e => e.index === action.id)
    : null)

  // Absolute guard: never type into password / secret fields or enter secrets in any mode.
  if (type === 'type') {
    const targetText = `${el?.label || ''} ${action?.target_text || ''} ${action?.text || ''}`
    if (el?.secret || screen?.hasSecret || SECRET_FIELD_RE.test(targetText)) {
      return {
        decision: 'handoff',
        risk: 'critical',
        reason: '检测到密码/验证码/敏感输入框，已交由人工输入',
      }
    }
  }

  if (safetyMode === 'strict') {
    return {
      decision: 'confirm',
      risk: 'medium',
      reason: `严格模式需确认操作：${type}`,
    }
  }

  if (safetyMode === 'host-only') {
    return { decision: 'allow', risk: 'low', reason: 'host-only' }
  }

  // balanced mode
  if (el?.warn) {
    return {
      decision: 'handoff',
      risk: 'high',
      reason: `目标带有高风险标记（⚠）：${el.label || `[${el.index}]`}`,
    }
  }

  const contextTexts = [
    el?.label,
    action?.text,
    action?.target_text,
    action?.observation,
    action?.app,
  ].filter(v => typeof v === 'string' && v.trim())

  if (contextTexts.some(t => HIGH_RISK_RE.test(t))) {
    return {
      decision: 'handoff',
      risk: 'high',
      reason: `检测到高风险操作目标：${contextTexts.find(t => HIGH_RISK_RE.test(t))}`,
    }
  }

  if (type === 'key' && action?.key === 'enter' && HIGH_RISK_RE.test(String(goal || ''))) {
    return {
      decision: 'confirm',
      risk: 'high',
      reason: '涉及发送/下单/提交的高风险回车操作',
    }
  }

  return { decision: 'allow', risk: 'low', reason: 'ok' }
}
