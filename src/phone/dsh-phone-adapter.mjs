import { createHash } from 'node:crypto'
import { readImageDimensions } from '../media/frame-decoder.mjs'

export const REQUIRED_PHONE_TOOLS = Object.freeze([
  'mcp__phone__screen',
  'mcp__phone__apps',
  'mcp__phone__tap',
  'mcp__phone__type',
  'mcp__phone__scroll',
  'mcp__phone__key',
  'mcp__phone__tap_xy',
])

export const OPTIONAL_PHONE_TOOLS = Object.freeze([
  'mcp__phone__open',
  'mcp__phone__handoff',
  'mcp__phone__run',
])

const SECRET_TEXT_RE =
  /密码|不可代填|口令|验证码|支付密码|安全键盘|\b(password|passcode|pin\s*code|otp|cvv|secret|one-time\s+code)\b/i
const STALE_RE = /stale|snapshot\s*expired|屏幕已变化|界面已变化|编号已失效|screen\s*id\s*mismatch/i
const POOR_TREE_HINT_RE = /树可能不完整|元素极少|元素为空|无障碍节点少|自绘|poor\s*tree|empty\s*tree/i
const SCREEN_ID_RE = /\b([sb]\d+)\b/
const PACKAGE_RE = /\b([a-zA-Z][a-zA-Z0-9_]*(?:\.[a-zA-Z0-9_]+){1,})\b/
const ELEMENT_LINE_RE = /^\s*\[(\d+)\]\s*(.+)$/
const COORD_BOX_RE = /@\[(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\]/
const COORD_PT_RE = /@(\d+)\s*,\s*(\d+)/
const ZONE_RE = /(顶部|中部|底部|top|middle|center|bottom)/i
const ROLE_SPLIT_RE = /^(按钮|开关|输入框|编辑框|文本框|文本|标签|列表项|图标|复选框|单选框|滑块|图片|链接|容器|tab|button|switch|input|edittext|textview|text|checkbox|radio|image|link)\s*[·:：\s]\s*/i

export const TAP_XY_MAX_AGE_RICH_MS = 80_000
export const TAP_XY_MAX_AGE_POOR_MS = 25_000

let cachedPipelineCtor = undefined

async function loadPipelineCtor() {
  if (cachedPipelineCtor !== undefined) return cachedPipelineCtor
  try {
    const mod = await import('@deepseek-ai/dsh-tools/pipeline')
    cachedPipelineCtor = mod?.ToolExecutionPipeline || null
  } catch {
    cachedPipelineCtor = null
  }
  return cachedPipelineCtor
}

export function requirePhoneCaller(exec) {
  const runId = exec?.phoneCaller?.runId
  const callerSessionId = exec?.phoneCaller?.sessionId
  const agentId = exec?.agent?.id
  if (!runId || !agentId || callerSessionId !== agentId) {
    throw new Error('caller-required')
  }
  return exec.phoneCaller
}

export function extractTextFromResult(res) {
  if (typeof res === 'string') return res
  if (!res || typeof res !== 'object') return ''
  if (typeof res.text === 'string') return res.text
  if (Array.isArray(res.content)) {
    return res.content
      .filter(b => b && b.type === 'text' && typeof b.text === 'string')
      .map(b => b.text)
      .join('\n')
  }
  return ''
}

export function extractImageFromResult(res) {
  if (!res || typeof res !== 'object') return null
  if (res.type === 'image' && typeof res.data === 'string' && res.data.length > 0) {
    return { mimeType: res.mimeType || 'image/png', data: res.data }
  }
  if (Array.isArray(res.content)) {
    const block = res.content.find(b => b && b.type === 'image' && typeof b.data === 'string' && b.data.length > 0)
    if (block) return { mimeType: block.mimeType || 'image/png', data: block.data }
  }
  return null
}

/**
 * Parse dsh-Go 2.3.2 mcp__phone__screen output (main sN and background bN formats).
 */
export function parsePhoneScreen(rawText, { background = false, imageBlock = null, capturedAt = Date.now() } = {}) {
  const text = String(rawText || '')
  const lines = text.split(/\r?\n/)
  const firstHeader = lines.slice(0, 5).join(' ')
  const idMatch = firstHeader.match(SCREEN_ID_RE) || text.match(SCREEN_ID_RE)
  const screenId = idMatch ? idMatch[1] : (background ? 'b0' : 's0')
  const display = background || screenId.startsWith('b') ? 'background' : 'main'
  const pkgMatch = firstHeader.match(PACKAGE_RE)
  const packageName = pkgMatch ? pkgMatch[1] : ''
  const orientation = /横屏|landscape/i.test(firstHeader)
    ? 'landscape'
    : (/竖屏|portrait/i.test(firstHeader) ? 'portrait' : '')

  const treeComplete = /树扫描完整/.test(text)
  const truncated = /…另有|\.\.\.\s*另有|另有\s*\d+/.test(text)

  const elements = []
  let currentZone = ''
  let hasSecret = SECRET_TEXT_RE.test(text)

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line) continue
    if (/^(顶部|中部|底部)$/.test(line)) {
      currentZone = line
      continue
    }
    const m = line.match(ELEMENT_LINE_RE)
    if (!m) continue
    const index = Number.parseInt(m[1], 10)
    let rest = m[2].trim()

    let warn = false
    if (rest.includes('⚠')) {
      warn = true
      rest = rest.replace(/⚠/g, '').trim()
    }
    let disabled = false
    if (/(\(禁用\)|\[禁用\]|disabled|不可点|灰色)/i.test(rest)) {
      disabled = true
    }

    let bounds = null
    let x = null
    let y = null
    const boxMatch = rest.match(COORD_BOX_RE)
    if (boxMatch) {
      const l = Number.parseInt(boxMatch[1], 10)
      const t = Number.parseInt(boxMatch[2], 10)
      const r = Number.parseInt(boxMatch[3], 10)
      const b = Number.parseInt(boxMatch[4], 10)
      bounds = { left: l, top: t, right: r, bottom: b }
      x = Math.round((l + r) / 2)
      y = Math.round((t + b) / 2)
      rest = rest.replace(COORD_BOX_RE, '').trim()
    } else {
      const ptMatch = rest.match(COORD_PT_RE)
      if (ptMatch) {
        x = Number.parseInt(ptMatch[1], 10)
        y = Number.parseInt(ptMatch[2], 10)
        rest = rest.replace(COORD_PT_RE, '').trim()
      }
    }

    let clickable = false
    if (/^\+/.test(rest) || /\s\+$/.test(rest)) {
      clickable = true
      rest = rest.replace(/^\+\s*|\s*\+$/g, '').trim()
    }

    let zone = currentZone
    const zm = rest.match(ZONE_RE)
    if (zm && rest.startsWith(zm[1])) {
      zone = zm[1]
      rest = rest.slice(zm[0].length).replace(/^[·:\s]+/, '').trim()
    }

    let role = ''
    const rm = rest.match(ROLE_SPLIT_RE)
    if (rm) {
      role = rm[1].toLowerCase()
      rest = rest.slice(rm[0].length).trim()
    }

    const secret = SECRET_TEXT_RE.test(rawLine)
    if (secret) hasSecret = true

    elements.push({
      index,
      role,
      label: secret ? '[secret]' : rest,
      zone,
      warn,
      disabled,
      clickable,
      secret,
      x,
      y,
      bounds,
    })
  }

  let image = null
  if (imageBlock?.data && typeof imageBlock.data === 'string' && imageBlock.data.length > 0) {
    const buf = Buffer.from(imageBlock.data, 'base64')
    const mimeType = imageBlock.mimeType || 'image/png'
    let width = imageBlock.width || 0
    let height = imageBlock.height || 0
    try {
      const dims = readImageDimensions(buf, mimeType)
      width = dims.width
      height = dims.height
    } catch {
      // Keep explicit dims if parser could not decode synthetic test stub
    }
    image = {
      mimeType,
      base64: imageBlock.data,
      width,
      height,
      capturedAt,
      consumed: false,
    }
  }

  const poorTree = elements.length < 5 || POOR_TREE_HINT_RE.test(text)
  const sigInput = `${display}|${packageName}|${elements.map(e => `${e.role}:${e.label}:${e.disabled ? 1 : 0}`).join('|')}`
  const signature = createHash('sha256').update(sigInput).digest('hex').slice(0, 16)

  return {
    screenId,
    display,
    background: display === 'background',
    packageName,
    orientation,
    treeComplete,
    truncated,
    poorTree,
    hasSecret,
    elements,
    rawText: text,
    signature,
    capturedAt,
    image,
  }
}

function isImageFresh(screen, now = Date.now()) {
  if (!screen?.image || screen.image.consumed) return false
  const age = now - (screen.image.capturedAt || screen.capturedAt || 0)
  const maxAge = screen.poorTree ? TAP_XY_MAX_AGE_POOR_MS : TAP_XY_MAX_AGE_RICH_MS
  return age >= 0 && age <= maxAge
}

function isStaleError(errOrText) {
  const msg = typeof errOrText === 'string' ? errOrText : (errOrText?.message || '')
  return STALE_RE.test(msg)
}

function toPhoneRunStep(action) {
  const type = String(action?.type || '').toLowerCase()
  switch (type) {
    case 'open_app':
      return action.url
        ? { do: 'open', url: action.url }
        : { do: 'open', app: action.app || '' }
    case 'tap':
      return { do: 'tap', on: { id: action.id } }
    case 'long_press':
      return { do: 'tap', on: { id: action.id }, long: true }
    case 'tap_text':
      return { do: 'tap', on: { text: action.text } }
    case 'type':
      return {
        do: 'type',
        text: action.text ?? '',
        ...(action.id !== undefined ? { on: { id: action.id } } : (action.target_text ? { on: { text: action.target_text } } : {})),
        ...(action.submit ? { submit: true } : {}),
      }
    case 'scroll':
      return { do: 'scroll', dir: action.dir || 'down' }
    case 'key':
      return { do: 'key', key: action.key }
    case 'wait':
      return { do: 'wait', ms: action.ms ?? 500 }
    default:
      return null
  }
}

export class DshPhoneAdapter {
  constructor({ ctx = null, pipelineRunner = null } = {}) {
    this.ctx = ctx
    this.pipelineRunner = pipelineRunner
    this.inFlight = false
    this._lastInFlightTool = null
  }

  _toolsService(exec) {
    if (exec?.tools) return exec.tools
    if (!this.ctx) return null
    if (typeof this.ctx.get === 'function') {
      try {
        const svc = this.ctx.get('tools')
        if (svc) return svc
      } catch {}
    }
    try { return this.ctx.tools || null } catch { return null }
  }

  has(shortOrFullName, toolsOverride = null) {
    const fullName = shortOrFullName.startsWith('mcp__phone__')
      ? shortOrFullName
      : `mcp__phone__${shortOrFullName}`
    const tools = toolsOverride || this._toolsService()
    if (!tools || typeof tools.get !== 'function') return false
    return Boolean(tools.get(fullName))
  }

  capabilities(toolsOverride = null) {
    const tools = toolsOverride || this._toolsService()
    const required = {}
    const optional = {}
    for (const name of REQUIRED_PHONE_TOOLS) {
      required[name] = this.has(name, tools)
    }
    for (const name of OPTIONAL_PHONE_TOOLS) {
      optional[name] = this.has(name, tools)
    }
    return {
      ready: Object.values(required).every(Boolean),
      required,
      optional,
    }
  }

  async _invoke(toolName, args, exec, { mutating = false } = {}) {
    requirePhoneCaller(exec)
    const runner = exec?.pipelineRunner || this.pipelineRunner
    if (mutating) {
      this.inFlight = true
      this._lastInFlightTool = toolName
    }
    try {
      let result
      if (typeof runner === 'function') {
        result = await runner(toolName, args, exec)
      } else {
        const tools = this._toolsService(exec)
        if (!tools || typeof tools.get !== 'function') {
          throw new Error(`tools-unavailable: ${toolName}`)
        }
        const toolDef = tools.get(toolName)
        if (!toolDef) {
          throw new Error(`tool-not-found: ${toolName}`)
        }
        const PipelineCtor = await loadPipelineCtor()
        if (PipelineCtor) {
          const pipeline = new PipelineCtor({ tools })
          result = await pipeline.execute({
            name: toolName,
            args,
            agent: exec.agent,
            phoneCaller: exec.phoneCaller,
            signal: exec.signal,
          })
        } else if (typeof toolDef.execute === 'function') {
          result = await toolDef.execute(args, exec)
        } else {
          throw new Error(`tool-not-executable: ${toolName}`)
        }
      }

      if (result?.isError || result?.error) {
        const errText = extractTextFromResult(result) || String(result.error?.message || result.error || 'tool-error')
        if (isStaleError(errText)) {
          throw new Error('staleSnapshot')
        }
        throw new Error(errText)
      }
      return result
    } catch (err) {
      if (isStaleError(err)) {
        throw new Error('staleSnapshot')
      }
      throw err
    } finally {
      if (mutating) {
        this.inFlight = false
        this._lastInFlightTool = null
      }
    }
  }

  async read(exec, { background = false, detail = true, image = false } = {}) {
    const res = await this._invoke(
      'mcp__phone__screen',
      { detail: Boolean(detail), image: Boolean(image), background: Boolean(background) },
      exec,
      { mutating: false },
    )
    const text = extractTextFromResult(res)
    const imageBlock = image ? extractImageFromResult(res) : null
    return parsePhoneScreen(text, { background, imageBlock, capturedAt: Date.now() })
  }

  async apps(exec) {
    const res = await this._invoke('mcp__phone__apps', {}, exec, { mutating: false })
    return extractTextFromResult(res)
  }

  async open(exec, { app, url, background = false } = {}) {
    const args = { ...(app ? { app } : {}), ...(url ? { url } : {}), ...(background ? { background: true } : {}) }
    return this._invoke('mcp__phone__open', args, exec, { mutating: true })
  }

  async handoff(exec, reason = '需要人工接管') {
    if (!this.has('handoff', this._toolsService(exec)) && !(exec?.pipelineRunner || this.pipelineRunner)) {
      return { ok: false, fallback: true, reason }
    }
    return this._invoke('mcp__phone__handoff', { reason: String(reason || '需要人工接管').slice(0, 300) }, exec, { mutating: false })
  }

  async write(exec, action, currentScreen) {
    const type = String(action?.type || '').toLowerCase()
    const background = Boolean(currentScreen?.background)

    if (type === 'open_app') {
      return this.open(exec, { app: action.app, url: action.url, background })
    }

    if (type === 'tap' || type === 'long_press') {
      const args = {
        screen: currentScreen?.screenId,
        id: action.id,
        ...(type === 'long_press' ? { long: true } : {}),
        ...(background ? { background: true } : {}),
      }
      return this._invoke('mcp__phone__tap', args, exec, { mutating: true })
    }

    if (type === 'tap_text') {
      const args = {
        screen: currentScreen?.screenId,
        text: action.text,
        ...(background ? { background: true } : {}),
      }
      return this._invoke('mcp__phone__tap', args, exec, { mutating: true })
    }

    if (type === 'type') {
      const args = {
        screen: currentScreen?.screenId,
        ...(action.id !== undefined ? { id: action.id } : {}),
        ...(action.target_text ? { target_text: action.target_text } : {}),
        text: String(action.text ?? ''),
        ...(action.submit !== undefined ? { submit: Boolean(action.submit) } : {}),
        ...(background ? { background: true } : {}),
      }
      return this._invoke('mcp__phone__type', args, exec, { mutating: true })
    }

    if (type === 'scroll') {
      const args = {
        screen: currentScreen?.screenId,
        dir: action.dir || 'down',
        ...(background ? { background: true } : {}),
      }
      return this._invoke('mcp__phone__scroll', args, exec, { mutating: true })
    }

    if (type === 'key') {
      const args = {
        key: action.key,
        ...(background ? { background: true } : {}),
      }
      return this._invoke('mcp__phone__key', args, exec, { mutating: true })
    }

    if (type === 'tap_xy') {
      let screen = currentScreen
      if (!isImageFresh(screen)) {
        screen = await this.read(exec, { background, detail: true, image: true })
        if (!screen.image) {
          throw new Error('tap_xy-requires-screenshot')
        }
      }
      const args = {
        screen: screen.screenId,
        observation: String(action.observation || action.reason || 'visual target').slice(0, 200),
        x: Math.round(action.x),
        y: Math.round(action.y),
        action: action.action || 'tap',
        ...(action.action === 'swipe'
          ? {
              x2: Math.round(action.x2 ?? action.x),
              y2: Math.round(action.y2 ?? action.y),
              ...(Number.isFinite(action.duration_ms) ? { duration_ms: Math.max(100, Math.min(2000, Math.round(action.duration_ms))) } : {}),
            }
          : {}),
        ...(background ? { background: true } : {}),
      }
      // Single-use rule: consume screenshot before dispatch so it cannot be reused.
      screen.image.consumed = true
      const res = await this._invoke('mcp__phone__tap_xy', args, exec, { mutating: true })
      return { res, refreshedScreen: screen !== currentScreen ? screen : null }
    }

    throw new Error(`unsupported-action: ${type}`)
  }

  async runBatch(exec, actions, currentScreen) {
    const steps = actions.map(toPhoneRunStep).filter(Boolean)
    if (steps.length < 2) {
      throw new Error('runBatch requires at least 2 compatible steps')
    }
    const args = {
      screen: currentScreen?.screenId,
      steps,
      ...(currentScreen?.background ? { background: true } : {}),
    }
    return this._invoke('mcp__phone__run', args, exec, { mutating: true })
  }
}
