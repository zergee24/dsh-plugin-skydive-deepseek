import { randomUUID } from 'node:crypto'

const RISKY_TEXT_RE =
  /支付|付款|下单|转账|转帐|汇款|红包|充值|扣款|购买|结算|发送|发消息|发布|删除|清空|卸载|注销|永久|重置|密码|验证码|口令|密钥|银行卡|信用卡|\b(pay|purchase|buy|checkout|transfer|delete|erase|uninstall|wipe|reset|send|submit|password|passcode|otp|cvv|secret|token)\b/i

const MUTATING_TYPES = new Set([
  'click',
  'long_press',
  'drag',
  'scroll',
  'fling',
  'pinch',
  'press',
  'text',
  'gesture',
  'launch_app',
  'tap_text',
])

const NON_MUTATING_PASSTHROUGH = new Set([
  'move',
  'release',
  'sleep',
  'wait',
  'stop',
  'hangup',
  'box',
  'rect',
  'fill',
  'circle',
  'line',
  'polyline',
  'label',
  'platter',
  'ink',
  'annotations.clear',
  'clear',
  'clear_annotations',
  'confirm',
  'confirm.cancel',
  'task.activate',
  'task.finish',
  'task.dismiss',
  'task_activate',
  'task_finish',
  'task_dismiss',
])

/**
 * Exact JS mirror of dsh-Go 2.3.2 SkydiveProtocol.kt:hasValidH264VideoAnswer.
 */
export function hasValidH264VideoAnswer(answerSdp) {
  if (typeof answerSdp !== 'string' || !answerSdp) return false
  let inActiveVideo = false
  for (const rawLine of answerSdp.split(/\r?\n/)) {
    const line = rawLine.trim()
    const lower = line.toLowerCase()
    if (lower.startsWith('m=')) {
      inActiveVideo = false
      if (lower.startsWith('m=video ')) {
        const parts = line.split(/\s+/).filter(Boolean)
        const port = Number.parseInt(parts[1], 10)
        if (Number.isInteger(port) && port > 0) {
          inActiveVideo = true
        }
      }
    } else if (
      inActiveVideo &&
      lower.startsWith('a=rtpmap:') &&
      lower.includes('h264/90000')
    ) {
      return true
    }
  }
  return false
}

const VALID_REASONING_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh'])

export function parseHandshakeRequest(rawBody) {
  let parsed
  try {
    parsed = typeof rawBody === 'string' ? JSON.parse(rawBody) : rawBody
  } catch {
    return { error: 'Malformed JSON handshake request' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { error: 'Handshake body must be a JSON object' }
  }
  const session = parsed.session
  const transport = parsed.transport
  if (!session || typeof session !== 'object' || session.type !== 'skydive') {
    return { error: 'session.type must be "skydive"' }
  }
  if (!transport || typeof transport !== 'object' || transport.type !== 'webrtc') {
    return { error: 'transport.type must be "webrtc"' }
  }
  if (typeof transport.sdp !== 'string' || !transport.sdp.trim()) {
    return { error: 'Missing transport.sdp offer' }
  }
  const model = typeof session.model === 'string' ? session.model : null
  const modelLower = (model || '').toLowerCase()
  const speed = (modelLower.includes('ultrafast') || modelLower.includes('ultra-fast') || modelLower.includes('ultra_fast'))
    ? 'ultrafast'
    : 'fast'
  const computer = session.computer && typeof session.computer === 'object' ? session.computer : {}
  const rawEffort = typeof computer.reasoning_effort === 'string' ? computer.reasoning_effort.trim().toLowerCase() : ''
  const reasoningEffort = VALID_REASONING_EFFORTS.has(rawEffort) ? rawEffort : 'low'
  const drawingSupported = Array.isArray(computer.drawing?.supported)
    ? computer.drawing.supported.filter(v => typeof v === 'string')
    : []
  const commandExtensions = Array.isArray(computer.command_extensions)
    ? computer.command_extensions.filter(v => typeof v === 'string')
    : []
  return {
    offerSdp: transport.sdp,
    model,
    computer,
    speed,
    reasoningEffort,
    drawingSupported,
    commandExtensions,
  }
}

export function buildHandshakeResponse(sessionId, answerSdp) {
  return {
    session: { id: sessionId },
    transport: {
      type: 'webrtc',
      sdp: answerSdp,
    },
  }
}

export function parseClientEvent(rawJson) {
  let root
  try {
    root = typeof rawJson === 'string' ? JSON.parse(rawJson) : rawJson
  } catch {
    return { type: 'invalid', raw: rawJson }
  }
  if (!root || typeof root !== 'object' || Array.isArray(root)) {
    return { type: 'invalid', raw: rawJson }
  }
  const type = typeof root.type === 'string' ? root.type : ''
  switch (type) {
    case 'input.text.append':
      return {
        type,
        eventId: typeof root.event_id === 'string' ? root.event_id : null,
        submissionId: typeof root.submission_id === 'string' ? root.submission_id : null,
        text: typeof root.text === 'string' ? root.text : '',
        source: typeof root.source === 'string' ? root.source : 'typed',
      }
    case 'computer.command.results':
      return {
        type,
        eventId: typeof root.event_id === 'string' ? root.event_id : null,
        results: Array.isArray(root.results)
          ? root.results.map(r => (r && typeof r === 'object'
              ? {
                  ...r,
                  command_id: typeof r.command_id === 'string' ? r.command_id : null,
                  status: typeof r.status === 'string' ? r.status : null,
                  ...(r.code !== undefined ? { code: r.code } : {}),
                  ...(r.timestamp !== undefined ? { timestamp: r.timestamp } : {}),
                }
              : r))
          : [],
      }
    case 'annotations.clear':
      return { type: 'annotations.clear' }
    case 'audio_clear':
      return { type: 'audio_clear' }
    default:
      return { type: type || 'unknown', raw: root }
  }
}

export function buildSessionCreated(sessionId) {
  return JSON.stringify({
    type: 'session.created',
    session: { id: sessionId },
  })
}

export function buildInputAccepted() {
  return JSON.stringify({
    type: 'input.accepted',
  })
}

export function buildComputerCommands({ batchSeq = 1, commands = [], inputVideoCaptureNtpMs = Date.now(), idPrefix = 'cmd' }) {
  const updates = commands.map((command, idx) => ({
    op: 'ready',
    command_id: command.commandId || `${idPrefix}_${batchSeq}_${idx + 1}`,
    input_video_capture_ntp_ms: Math.round(inputVideoCaptureNtpMs),
    command: command.command ?? command,
  }))
  return JSON.stringify({
    type: 'computer.commands',
    batch_seq: batchSeq,
    updates,
  })
}

export function buildTaskActivate(taskId, title, { batchSeq = 1, inputVideoCaptureNtpMs = Date.now() } = {}) {
  return buildComputerCommands({
    batchSeq,
    inputVideoCaptureNtpMs,
    commands: [{
      commandId: `task_act_${batchSeq}`,
      command: {
        type: 'computer.task.activate',
        task_id: String(taskId || `task_${randomUUID().slice(0, 8)}`),
        title: String(title || '').slice(0, 200),
      },
    }],
  })
}

export function buildTaskFinish(taskId, title, { batchSeq = 1, inputVideoCaptureNtpMs = Date.now() } = {}) {
  return buildComputerCommands({
    batchSeq,
    inputVideoCaptureNtpMs,
    commands: [{
      commandId: `task_fin_${batchSeq}`,
      command: {
        type: 'computer.task.finish',
        task_id: String(taskId || 'task_1'),
        title: String(title || '完成').slice(0, 200),
      },
    }],
  })
}

export function buildStatusLabel(id, text, { x = 50, y = 50, color = '#3b82f6' } = {}) {
  return {
    type: 'computer.label',
    id: String(id || `lbl_${randomUUID().slice(0, 8)}`),
    at: { x: Math.max(0, Math.round(x)), y: Math.max(0, Math.round(y)) },
    text: String(text || '').slice(0, 512),
    style: { color, stroke: color },
  }
}

export function buildClearAnnotations() {
  return { type: 'annotations.clear' }
}

export function buildAudioClear() {
  return JSON.stringify({ type: 'audio_clear' })
}

export function buildSafetyFinished(outcome = 'completed', explanation = '') {
  return JSON.stringify({
    type: 'computer.safety.finished',
    outcome,
    explanation,
  })
}

export function buildError(code, message) {
  return JSON.stringify({
    type: 'error',
    code,
    message,
  })
}

export function buildSessionClosed(reason = 'normal', message = '') {
  return JSON.stringify({
    type: 'session.closed',
    reason,
    message,
  })
}

export function scaleCoord(value, dim, coordSpace = 'norm1000') {
  const num = Number(value)
  if (!Number.isFinite(num) || !Number.isFinite(dim) || dim <= 0) return 0
  const maxVal = Math.max(0, Math.round(dim) - 1)
  let px
  if (coordSpace === 'norm1000') {
    px = (num / 1000) * maxVal
  } else if (coordSpace === 'norm1') {
    px = num * maxVal
  } else {
    px = num
  }
  return Math.max(0, Math.min(maxVal, Math.round(px)))
}

export function scaleDelta(value, dim, coordSpace = 'norm1000') {
  const num = Number(value)
  if (!Number.isFinite(num) || !Number.isFinite(dim) || dim <= 0) return 0
  if (coordSpace === 'norm1000') return Math.round((num / 1000) * dim)
  if (coordSpace === 'norm1') return Math.round(num * dim)
  return Math.round(num)
}

function absCoord(value, dim, coordSpace) {
  return { absolute: scaleCoord(value, dim, coordSpace) }
}

function pointObj(x, y, frameDims, coordSpace) {
  return {
    x: scaleCoord(x, frameDims.width, coordSpace),
    y: scaleCoord(y, frameDims.height, coordSpace),
  }
}

function isRiskyAction(action) {
  const type = String(action?.type || '').replace(/^computer\./, '').toLowerCase()
  if (!MUTATING_TYPES.has(type)) return false
  const texts = [
    action.text,
    action.app,
    action.reason,
    action.label,
    action.key,
    action.description,
  ].filter(v => typeof v === 'string' && v.trim())
  return texts.some(t => RISKY_TEXT_RE.test(t))
}

const RESET_RISK_RE = /\b(reset|restart|new\s+game|clear\s+data)\b|重置|重新开始|清空记录/i
const NEGATION_PREFIX_RE = /(?:never|avoid|do\s+not|don't|dont|not|no|without|skip|不要|别|禁止|切勿|避免|不点|勿点)(?:\s+(?:tap|click|press|hit|touch|trigger|use|select|open|the|a|on|button|btn)){0,3}\s*$/i
const ZH_NEGATION_PREFIX_RE = /(?:不要|别|禁止|切勿|避免|勿)(?:去|再|误)?(?:点击|点按|点|按|触发|打开)?\s*$/
const CLICK_LIKE_TYPES = new Set(['click', 'long_press', 'tap_text'])

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function findAffirmativeMatch(text, regex) {
  if (typeof text !== 'string' || !text.trim()) return null
  const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`
  const re = new RegExp(regex.source, flags)
  let match
  while ((match = re.exec(text)) !== null) {
    const before = text.slice(Math.max(0, match.index - 40), match.index)
    if (NEGATION_PREFIX_RE.test(before) || ZH_NEGATION_PREFIX_RE.test(before)) {
      continue
    }
    return match[0]
  }
  return null
}

function matchForbiddenTarget(action, context, type) {
  const rawTargets = Array.isArray(context?.forbiddenTargets) ? context.forbiddenTargets : []
  const targets = rawTargets
    .map(t => String(t || '').trim().toLowerCase())
    .filter(Boolean)
  if (targets.length === 0) return null

  const directFields = [action.text, action.label, action.app, action.reason, action.description]
    .filter(v => typeof v === 'string' && v.trim())
  const contextFields = CLICK_LIKE_TYPES.has(type)
    ? [context?.thought, context?.label].filter(v => typeof v === 'string' && v.trim())
    : []

  for (const target of targets) {
    const isAsciiWord = /^[a-z0-9_ ]+$/i.test(target)
    const pattern = isAsciiWord
      ? new RegExp(`\\b${escapeRegex(target)}\\b`, 'i')
      : new RegExp(escapeRegex(target), 'i')
    for (const field of directFields) {
      if (pattern.test(field)) return { target, source: 'action', matched: field.slice(0, 60) }
    }
    for (const field of contextFields) {
      const hit = findAffirmativeMatch(field, pattern)
      if (hit) return { target, source: 'context', matched: field.slice(0, 60) }
    }
  }
  return null
}

function findRiskyActionMatch(action, context, type) {
  if (!MUTATING_TYPES.has(type)) return null
  const directTexts = [
    action.text,
    action.app,
    action.reason,
    action.label,
    action.key,
    action.description,
  ].filter(v => typeof v === 'string' && v.trim())
  for (const t of directTexts) {
    if (RISKY_TEXT_RE.test(t) || RESET_RISK_RE.test(t)) return t
  }
  if (CLICK_LIKE_TYPES.has(type)) {
    const ctxTexts = [context?.thought, context?.label].filter(v => typeof v === 'string' && v.trim())
    for (const t of ctxTexts) {
      const hit = findAffirmativeMatch(t, RISKY_TEXT_RE) || findAffirmativeMatch(t, RESET_RISK_RE)
      if (hit) return hit
    }
  }
  return null
}

export function applySafetyPolicyWithReport(actions, safetyMode = 'balanced', context = {}) {
  const blocked = []
  if (!Array.isArray(actions)) return { actions: [], blocked }
  const out = []

  for (const action of actions) {
    if (!action || typeof action !== 'object') continue
    const type = String(action.type || '').replace(/^computer\./, '').toLowerCase()
    if (type === 'confirm' || NON_MUTATING_PASSTHROUGH.has(type)) {
      out.push(action)
      continue
    }

    if (MUTATING_TYPES.has(type)) {
      const forbidden = matchForbiddenTarget(action, context, type)
      if (forbidden) {
        blocked.push({
          type,
          reason: `forbidden_target:${forbidden.target}`,
          source: forbidden.source,
          detail: forbidden.matched,
        })
        continue
      }
    }

    if (safetyMode === 'off') {
      out.push(action)
      continue
    }
    if (safetyMode === 'strict' && MUTATING_TYPES.has(type)) {
      out.push({
        type: 'confirm',
        text: `确认执行 ${type}${action.text ? `: ${String(action.text).slice(0, 60)}` : ''}${action.app ? `: ${String(action.app).slice(0, 60)}` : ''}`,
      })
      break
    }
    if (safetyMode === 'balanced') {
      const risky = findRiskyActionMatch(action, context, type)
      if (risky) {
        out.push({
          type: 'confirm',
          text: `检测到敏感操作（${type}）：${String(action.text || action.app || action.reason || risky).slice(0, 80)}，是否允许执行？`,
        })
        break
      }
    }
    out.push(action)
  }
  return { actions: out, blocked }
}

export function applySafetyPolicy(actions, safetyMode = 'balanced', context = {}) {
  return applySafetyPolicyWithReport(actions, safetyMode, context).actions
}

function resolveStyle(action) {
  const style = {}
  if (typeof action.color === 'string' && action.color.trim()) {
    style.color = action.color.trim()
    style.stroke = action.color.trim()
  }
  if (action.style && typeof action.style === 'object') {
    Object.assign(style, action.style)
  }
  return Object.keys(style).length ? style : undefined
}

export function compileActionToSkydiveCommand(action, frameDims = { width: 360, height: 640 }, coordSpace = 'norm1000') {
  if (!action || typeof action !== 'object') {
    throw new Error('Action must be an object')
  }
  const rawType = String(action.type || '').trim().toLowerCase()
  const kind = rawType.replace(/^computer\./, '')
  const dims = {
    width: Math.max(1, Math.round(Number(frameDims?.width) || 360)),
    height: Math.max(1, Math.round(Number(frameDims?.height) || 640)),
  }

  switch (kind) {
    case 'click':
      return {
        type: 'computer.click',
        button: typeof action.button === 'string' ? action.button : 'left',
        ...(action.x !== undefined ? { x: absCoord(action.x, dims.width, coordSpace) } : {}),
        ...(action.y !== undefined ? { y: absCoord(action.y, dims.height, coordSpace) } : {}),
      }
    case 'move':
      return {
        type: 'computer.move',
        x: absCoord(action.x ?? 0, dims.width, coordSpace),
        y: absCoord(action.y ?? 0, dims.height, coordSpace),
      }
    case 'long_press':
      return {
        type: 'computer.long_press',
        ...(action.x !== undefined ? { x: absCoord(action.x, dims.width, coordSpace) } : {}),
        ...(action.y !== undefined ? { y: absCoord(action.y, dims.height, coordSpace) } : {}),
        ms: Number.isFinite(Number(action.ms)) ? Math.max(100, Math.min(10000, Math.round(Number(action.ms)))) : 650,
      }
    case 'drag':
      return {
        type: 'computer.drag',
        ...(action.x !== undefined ? { x: absCoord(action.x, dims.width, coordSpace) } : {}),
        ...(action.y !== undefined ? { y: absCoord(action.y, dims.height, coordSpace) } : {}),
      }
    case 'release':
      return { type: 'computer.release' }
    case 'scroll':
      return {
        type: 'computer.scroll',
        ...(action.x !== undefined ? { x: absCoord(action.x, dims.width, coordSpace) } : {}),
        ...(action.y !== undefined ? { y: absCoord(action.y, dims.height, coordSpace) } : {}),
        dx: { absolute: scaleDelta(action.dx ?? 0, dims.width, coordSpace) },
        dy: { absolute: scaleDelta(action.dy ?? 0, dims.height, coordSpace) },
      }
    case 'fling':
      return {
        type: 'computer.fling',
        ...(action.x !== undefined ? { x: absCoord(action.x, dims.width, coordSpace) } : {}),
        ...(action.y !== undefined ? { y: absCoord(action.y, dims.height, coordSpace) } : {}),
        dx: { absolute: scaleDelta(action.dx ?? 0, dims.width, coordSpace) },
        dy: { absolute: scaleDelta(action.dy ?? 0, dims.height, coordSpace) },
        ...(Number.isFinite(Number(action.duration_ms ?? action.durationMs))
          ? { duration_ms: Math.round(Number(action.duration_ms ?? action.durationMs)) }
          : {}),
      }
    case 'pinch':
      return {
        type: 'computer.pinch',
        ...(action.x !== undefined ? { x: absCoord(action.x, dims.width, coordSpace) } : {}),
        ...(action.y !== undefined ? { y: absCoord(action.y, dims.height, coordSpace) } : {}),
        ...(Number.isFinite(Number(action.scale)) ? { scale: Number(action.scale) } : { scale: 1.6 }),
        ...(Number.isFinite(Number(action.span)) ? { span: Number(action.span) } : {}),
        ...(Number.isFinite(Number(action.duration_ms ?? action.durationMs))
          ? { duration_ms: Math.round(Number(action.duration_ms ?? action.durationMs)) }
          : {}),
      }
    case 'press':
    case 'key':
      return {
        type: 'computer.press',
        key: String(action.key ?? action.name ?? '').trim(),
      }
    case 'text':
    case 'type':
      return {
        type: 'computer.text',
        text: String(action.text ?? '').slice(0, 512),
      }
    case 'sleep':
      return {
        type: 'computer.sleep',
        ms: Math.max(0, Math.min(30000, Math.round(Number(action.ms) || 300))),
      }
    case 'wait':
      return { type: 'computer.wait' }
    case 'stop':
      return { type: 'computer.stop' }
    case 'hangup':
      return { type: 'computer.hangup' }
    case 'gesture':
      return {
        type: 'computer.gesture',
        name: String(action.name ?? action.gesture ?? '').trim(),
      }
    case 'launch_app':
    case 'open_app':
      return {
        type: 'computer.launch_app',
        app: String(action.app ?? action.package ?? action.name ?? '').trim(),
      }
    case 'tap_text':
    case 'click_text':
      return {
        type: 'computer.tap_text',
        text: String(action.text ?? '').trim(),
      }
    case 'box':
    case 'rect':
    case 'fill': {
      const origin = action.origin && typeof action.origin === 'object'
        ? pointObj(action.origin.x, action.origin.y, dims, coordSpace)
        : pointObj(action.x ?? 0, action.y ?? 0, dims, coordSpace)
      const out = {
        type: `computer.${kind}`,
        id: typeof action.id === 'string' ? action.id : `draw_${randomUUID().slice(0, 8)}`,
        origin,
      }
      if (action.to && typeof action.to === 'object') {
        out.to = pointObj(action.to.x, action.to.y, dims, coordSpace)
      } else if (action.width !== undefined && action.height !== undefined) {
        out.size = {
          width: Math.max(1, scaleDelta(action.width, dims.width, coordSpace)),
          height: Math.max(1, scaleDelta(action.height, dims.height, coordSpace)),
        }
      } else if (action.size && typeof action.size === 'object') {
        out.size = {
          width: Math.max(1, scaleDelta(action.size.width ?? action.size.w ?? 0, dims.width, coordSpace)),
          height: Math.max(1, scaleDelta(action.size.height ?? action.size.h ?? 0, dims.height, coordSpace)),
        }
      }
      const style = resolveStyle(action)
      if (style) out.style = style
      return out
    }
    case 'circle': {
      const center = action.center && typeof action.center === 'object'
        ? pointObj(action.center.x, action.center.y, dims, coordSpace)
        : pointObj(action.x ?? 0, action.y ?? 0, dims, coordSpace)
      const style = resolveStyle(action)
      return {
        type: 'computer.circle',
        id: typeof action.id === 'string' ? action.id : `draw_${randomUUID().slice(0, 8)}`,
        center,
        radius: Math.max(4, Math.abs(scaleDelta(action.radius ?? 40, Math.min(dims.width, dims.height), coordSpace))),
        ...(style ? { style } : {}),
      }
    }
    case 'line': {
      const from = action.from && typeof action.from === 'object'
        ? pointObj(action.from.x, action.from.y, dims, coordSpace)
        : pointObj(action.x1 ?? action.x ?? 0, action.y1 ?? action.y ?? 0, dims, coordSpace)
      const to = action.to && typeof action.to === 'object'
        ? pointObj(action.to.x, action.to.y, dims, coordSpace)
        : pointObj(action.x2 ?? action.x ?? 0, action.y2 ?? action.y ?? 0, dims, coordSpace)
      const style = resolveStyle(action)
      return {
        type: 'computer.line',
        id: typeof action.id === 'string' ? action.id : `draw_${randomUUID().slice(0, 8)}`,
        from,
        to,
        ...(style ? { style } : {}),
      }
    }
    case 'label': {
      const at = action.at && typeof action.at === 'object'
        ? pointObj(action.at.x, action.at.y, dims, coordSpace)
        : pointObj(action.x ?? 50, action.y ?? 50, dims, coordSpace)
      const style = resolveStyle(action)
      return {
        type: 'computer.label',
        id: typeof action.id === 'string' ? action.id : `lbl_${randomUUID().slice(0, 8)}`,
        at,
        text: String(action.text ?? action.title ?? '').slice(0, 512),
        ...(style ? { style } : {}),
      }
    }
    case 'clear_annotations':
    case 'annotations.clear':
    case 'clear':
      return { type: 'annotations.clear' }
    case 'confirm':
      return {
        type: 'computer.confirm',
        text: String(action.text ?? action.prompt ?? '请确认是否继续操作').slice(0, 512),
      }
    case 'confirm.cancel':
      return { type: 'computer.confirm.cancel' }
    case 'task_activate':
    case 'task.activate':
      return {
        type: 'computer.task.activate',
        task_id: String(action.task_id ?? action.taskId ?? `task_${randomUUID().slice(0, 8)}`),
        title: String(action.title ?? action.text ?? '').slice(0, 200),
      }
    case 'task_finish':
    case 'task.finish':
      return {
        type: 'computer.task.finish',
        task_id: String(action.task_id ?? action.taskId ?? 'task_1'),
        title: String(action.title ?? action.text ?? '完成').slice(0, 200),
      }
    case 'task_dismiss':
    case 'task.dismiss':
      return {
        type: 'computer.task.dismiss',
        task_id: String(action.task_id ?? action.taskId ?? 'task_1'),
        title: String(action.title ?? action.text ?? '').slice(0, 200),
      }
    default:
      throw new Error(`Unsupported action type: ${rawType}`)
  }
}

export function isTerminalCommand(cmd) {
  const type = String(cmd?.type || '').replace(/^computer\./, '').toLowerCase()
  return type === 'confirm' || type === 'hangup' || type === 'stop' || type === 'task.finish' || type === 'task.dismiss'
}
