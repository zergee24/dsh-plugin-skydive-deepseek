import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const SYSTEM_PROMPT = [
  'You are an Android phone visual controller bridging DeepSeek V4.1 Flash to the Skydive real-time protocol.',
  'You receive a single screenshot of the phone screen plus the user goal and compact prior turn history.',
  'Respond with ONLY a single strict JSON object (no prose, no markdown):',
  '{"thought":"brief reason","actions":[...],"continue":true|false}',
  'Coordinates use the configured normalized grid: x, y in 0..1000 (norm1000) unless instructed otherwise.',
  'Supported action objects:',
  '- {"type":"tap_text","text":"exact visible label"} (prefer when text is unique and unambiguous)',
  '- {"type":"launch_app","app":"package or app name"}',
  '- {"type":"click","x":500,"y":500,"button":"left"}',
  '- {"type":"long_press","x":500,"y":500,"ms":650}',
  '- {"type":"fling","x":500,"y":750,"dx":0,"dy":-450}',
  '- {"type":"scroll","x":500,"y":500,"dx":0,"dy":-300}',
  '- {"type":"text","text":"non-sensitive input"}',
  '- {"type":"press","key":"back|home|enter|backspace"}',
  '- {"type":"gesture","name":"back|home|recents|notifications"}',
  '- {"type":"box","x":100,"y":100,"width":200,"height":80,"color":"#3b82f6"} (overlay highlight)',
  '- {"type":"label","x":100,"y":90,"text":"short note"} (overlay text)',
  '- {"type":"sleep","ms":400}',
  '- {"type":"confirm","text":"why user confirmation is needed"} (always use before payment/delete/send/credentials)',
  '- {"type":"task_finish","title":"summary of completed goal"}',
  'Never enter passwords, OTPs, or payment details. Set "continue":false once the goal finishes or asks the user.',
].join('\n')

export const PHONE_VLA_SYSTEM_PROMPT = [
  'You are an Android phone VLA controller running inside dsh-Go 2.3.2.',
  'Each turn you receive the structured accessibility tree summary (screenId, display, packageName, orientation, poorTree, hasSecret, elements[]) and optionally a screenshot image of the CURRENT screen.',
  'Respond with ONLY a single strict JSON object (no prose, no markdown fences):',
  '{"thought":"brief reason","need_vision":false,"actions":[...],"continue":true|false}',
  'If tree elements are sparse/ambiguous and visionAttached is false (and hasSecret is false), set "need_vision":true and "actions":[] and "continue":true to request a screenshot before acting.',
  'Supported action objects:',
  '- {"type":"tap","id":3} (preferred when element [index] is clear in the tree)',
  '- {"type":"long_press","id":3}',
  '- {"type":"tap_text","text":"exact visible label"}',
  '- {"type":"type","id":4,"text":"non-sensitive input","submit":false}',
  '- {"type":"scroll","dir":"up|down|left|right"}',
  '- {"type":"key","key":"back|home|recents|notifications|enter"}',
  '- {"type":"open_app","app":"app name or package"}',
  '- {"type":"tap_xy","action":"tap|long|swipe","x":500,"y":300,"x2":500,"y2":700,"duration_ms":400,"observation":"brief visual target"} (norm1000 grid 0..1000; use ONLY when visionAttached is true and tree target is missing/poorTree)',
  '- {"type":"wait","ms":800}',
  '- {"type":"handoff","reason":"why human must take over (payment/login/password/captcha/uncertain)"}',
  '- {"type":"ask","text":"question for the user"}',
  '- {"type":"done","summary":"brief confirmation that the goal is achieved"}',
  'Never type passwords, OTPs, or payment info. When the goal is complete, emit {"type":"done","summary":"..."} with "continue":false.',
].join('\n')

export const COMPACTION_SYSTEM_PROMPT = [
  'You are a working-memory compressor for an Android UI automation agent.',
  'Fold existing_summary and evicted_items into one plain-text factual summary (<=320 chars, no markdown, no JSON).',
  'Preserve prices, names, findings, completed milestones, user steers, and failed dead-ends. Drop routine noise.',
  'Output ONLY the compacted plain-text summary.',
].join('\n')

const EMPTY_RESPONSE_HINT = 'Respond immediately with ONLY a compact single-line JSON object; keep reasoning minimal.'
const VALID_REASONING_EFFORTS = new Set(['low', 'medium', 'high'])
const DEFAULT_MAX_TOKENS = 8192
const RETRY_MIN_MAX_TOKENS = 32768
const ANTHROPIC_VERSION = '2023-06-01'
const MESSAGES_FALLBACK_STATUSES = new Set([400, 404, 405, 501])

class MessagesFallbackError extends Error {
  constructor(message, { status = null, origin = '' } = {}) {
    super(message)
    this.code = 'MESSAGES_FALLBACK'
    this.status = status
    this.origin = origin
  }
}

function createEmptyModelError({ finishReason = null, reasoningChars = 0, completionTokens = null } = {}) {
  const parts = []
  if (finishReason != null && finishReason !== '') parts.push(`finish_reason=${finishReason}`)
  parts.push(`reasoning_chars=${reasoningChars}`)
  if (completionTokens != null) parts.push(`completion_tokens=${completionTokens}`)
  const err = new Error(`Model returned empty response (${parts.join(', ')})`)
  err.code = 'EMPTY_MODEL_RESPONSE'
  err.finishReason = finishReason
  err.reasoningChars = reasoningChars
  err.completionTokens = completionTokens
  return err
}

function isRetryablePlanError(err) {
  const msg = String(err?.message || '')
  return err?.code === 'EMPTY_MODEL_RESPONSE'
    || msg.includes('Model returned empty response')
    || msg.includes('Model output is not valid JSON')
}

function extractJsonObject(raw) {
  const text = String(raw || '').trim()
  if (!text) throw new Error('Model returned empty response')
  try {
    return JSON.parse(text)
  } catch {
    // Strip optional ```json ... ``` fences
    const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i)
    if (fenced) return JSON.parse(fenced[1].trim())
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    if (start >= 0 && end > start) {
      return JSON.parse(text.slice(start, end + 1))
    }
    throw new Error('Model output is not valid JSON')
  }
}

export function normalizePlan(rawPlan, maxActions = 6) {
  const obj = typeof rawPlan === 'string' ? extractJsonObject(rawPlan) : rawPlan
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('Model plan must be a JSON object')
  }
  const actions = Array.isArray(obj.actions) ? obj.actions.slice(0, maxActions) : []
  const memoryPatch = obj.memory_patch && typeof obj.memory_patch === 'object' && !Array.isArray(obj.memory_patch)
    ? obj.memory_patch
    : (obj.memoryPatch && typeof obj.memoryPatch === 'object' && !Array.isArray(obj.memoryPatch) ? obj.memoryPatch : null)
  return {
    thought: typeof obj.thought === 'string' ? obj.thought.slice(0, 500) : '',
    actions,
    continue: typeof obj.continue === 'boolean'
      ? obj.continue
      : !actions.some(a => ['task_finish', 'confirm', 'hangup', 'stop'].includes(String(a?.type || '').replace(/^computer\./, ''))),
    memoryPatch,
    needDeepThink: Boolean(obj.need_deep_think || obj.needDeepThink),
    label: typeof obj.label === 'string' ? obj.label.slice(0, 80) : '',
    say: typeof obj.say === 'string' ? obj.say.slice(0, 120) : '',
  }
}

export function normalizePhonePlan(rawPlan, maxActions = 6) {
  const obj = typeof rawPlan === 'string' ? extractJsonObject(rawPlan) : rawPlan
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('Model phone plan must be a JSON object')
  }
  const actions = Array.isArray(obj.actions) ? obj.actions.slice(0, maxActions) : []
  const needVision = Boolean(obj.need_vision || obj.needVision)
  const terminal = actions.some(a => ['done', 'ask', 'handoff', 'confirm', 'stop'].includes(String(a?.type || '').toLowerCase()))
  return {
    thought: typeof obj.thought === 'string' ? obj.thought.slice(0, 500) : '',
    needVision,
    actions,
    continue: typeof obj.continue === 'boolean'
      ? obj.continue
      : needVision || !terminal,
  }
}

export function resolveHostRoute(ctx, config) {
  try {
    const llm = ctx?.get?.('llm')
    if (typeof llm?.prepareCall !== 'function') return null
    const current = ctx?.get?.('agentDefaultModel')?.currentSelection?.()
    const provider = config.hostProvider || current?.provider
    const model = config.hostModel || current?.model
    if (!provider || !model) return null
    return { llm, provider, model, reasoningEffort: current?.reasoningEffort }
  } catch {
    return null
  }
}

function normalizeCredentialValue(value) {
  return typeof value === 'string' && value.trim() && !/[\x00-\x20\x7f-\uffff]/.test(value)
    ? value
    : undefined
}

function defaultChatCompletionsUrl(baseUrl) {
  return `${String(baseUrl || 'https://api.deepseek.com/v1').replace(/\/+$/, '')}/chat/completions`
}

function resolveCandidateEndpoint(baseUrl, candidateEndpoint) {
  if (typeof candidateEndpoint === 'string' && candidateEndpoint.trim()) {
    const raw = candidateEndpoint.trim()
    if (/\/chat\/completions\/?$/i.test(raw)) return raw
    return `${raw.replace(/\/+$/, '')}/v1/chat/completions`
  }
  return defaultChatCompletionsUrl(baseUrl)
}

export function resolveMessagesEndpoint(baseUrl, candidateEndpoint) {
  const raw = (typeof candidateEndpoint === 'string' && candidateEndpoint.trim())
    ? candidateEndpoint.trim()
    : (typeof baseUrl === 'string' && baseUrl.trim() ? baseUrl.trim() : 'https://api.deepseek.com')
  const trimmed = raw.replace(/\/+$/, '')
  if (/\/messages$/i.test(trimmed)) return trimmed
  if (/\/anthropic\/v1$/i.test(trimmed)) return `${trimmed}/messages`
  if (/\/anthropic$/i.test(trimmed)) return `${trimmed}/v1/messages`
  try {
    const u = new URL(trimmed)
    return `${u.origin}/anthropic/v1/messages`
  } catch {
    return `${trimmed.replace(/\/v1$/i, '')}/anthropic/v1/messages`
  }
}

function getOrigin(urlString) {
  try {
    return new URL(String(urlString || '')).origin
  } catch {
    return ''
  }
}

function getHostname(urlString) {
  try {
    return new URL(String(urlString || '')).hostname.toLowerCase()
  } catch {
    return ''
  }
}

function isMessagesLikeUrl(urlString) {
  const raw = String(urlString || '')
  return /\/anthropic(?:\/|$)/i.test(raw) || /\/messages(?:\/|\?|$)/i.test(raw)
}

async function resolveDshDeepSeekMessagesCredential(ctx, baseUrl, signal, apiKeyEnv = 'DEEPSEEK_API_KEY') {
  if (!ctx?.get) return null
  const auth = ctx.get('deepseekAuth')
  const account = ctx.get('deepseekAccount')
  const credsStore = ctx.get('credentials')

  if (auth && typeof auth.candidates === 'function') {
    for (const kind of ['account', 'api-key']) {
      if (signal?.aborted) throw signal.reason || new Error('aborted')
      let candidates = []
      try {
        candidates = auth.candidates({
          consumer: 'dsh-go-bridge',
          accepts: [kind],
          billing: kind,
          destination: { path: '/anthropic/v1/messages' },
        }) || []
      } catch {
        continue
      }
      const candidate = Array.isArray(candidates) ? candidates[0] : null
      if (!candidate || 'unresolved' in candidate) continue
      if (kind === 'api-key') {
        try {
          const hit = await credsStore?.resolve?.(apiKeyEnv)
          const key = normalizeCredentialValue(hit?.value)
          if (key) {
            return {
              kind: 'api-key',
              endpoint: resolveMessagesEndpoint(baseUrl, candidate.endpoint),
              headers: { 'x-api-key': key },
            }
          }
        } catch {
          if (signal?.aborted) throw signal.reason || new Error('aborted')
        }
        continue
      }
      try {
        const authorization = await candidate.resolve?.(signal)
        const rawHeaders = authorization?.credentialHeaders ?? authorization?.headers
        if (rawHeaders && typeof rawHeaders === 'object') {
          return {
            kind: 'account',
            endpoint: resolveMessagesEndpoint(baseUrl, authorization.endpoint || candidate.endpoint),
            headers: { ...rawHeaders },
          }
        }
      } catch {
        if (signal?.aborted) throw signal.reason || new Error('aborted')
      }
    }
  }

  if (account && typeof account.resolveToken === 'function') {
    try {
      const origin = account.inferenceOrigin || 'https://api.deepseek.com'
      const endpoint = resolveMessagesEndpoint(origin)
      const token = normalizeCredentialValue(await account.resolveToken(endpoint))
      if (token) {
        return {
          kind: 'account',
          endpoint,
          headers: { 'x-dsh-auth-token': token },
        }
      }
    } catch {
      if (signal?.aborted) throw signal.reason || new Error('aborted')
    }
  }

  if (credsStore && typeof credsStore.resolve === 'function') {
    try {
      const hit = await credsStore.resolve(apiKeyEnv)
      const key = normalizeCredentialValue(hit?.value)
      if (key) {
        return {
          kind: 'api-key',
          endpoint: resolveMessagesEndpoint(baseUrl),
          headers: { 'x-api-key': key },
        }
      }
    } catch {
      if (signal?.aborted) throw signal.reason || new Error('aborted')
    }
  }

  return null
}

async function* readResponseChunks(res) {
  const body = res?.body
  if (!body) {
    if (typeof res?.text === 'function') {
      const txt = await res.text()
      if (txt) yield txt
    }
    return
  }
  const decoder = new TextDecoder('utf-8')
  if (typeof body.getReader === 'function') {
    const reader = body.getReader()
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        if (value !== undefined) {
          yield typeof value === 'string' ? value : decoder.decode(value, { stream: true })
        }
      }
      const tail = decoder.decode()
      if (tail) yield tail
    } finally {
      reader.releaseLock?.()
    }
    return
  }
  if (typeof body[Symbol.asyncIterator] === 'function') {
    for await (const chunk of body) {
      yield typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
    }
    const tail = decoder.decode()
    if (tail) yield tail
  }
}

async function parseMessagesSseResponse(res, { onThinkingDelta = null, signal = null } = {}) {
  let buffer = ''
  let eventName = ''
  let dataLines = []
  let text = ''
  let reasoningChars = 0
  let stopReason = null
  let outputTokens = null

  const flushEvent = () => {
    const currentEvent = eventName
    const rawData = dataLines.join('\n').trim()
    eventName = ''
    dataLines = []
    if (!rawData || rawData === '[DONE]') return
    let payload
    try {
      payload = JSON.parse(rawData)
    } catch {
      return
    }
    const type = payload?.type || currentEvent
    if (type === 'content_block_delta') {
      const delta = payload.delta
      if (delta?.type === 'thinking_delta' && typeof delta.thinking === 'string') {
        reasoningChars += delta.thinking.length
        if (typeof onThinkingDelta === 'function') onThinkingDelta(delta.thinking)
      } else if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
        text += delta.text
      }
    } else if (type === 'message_delta') {
      if (payload.delta?.stop_reason != null) stopReason = payload.delta.stop_reason
      if (Number.isFinite(payload.usage?.output_tokens)) outputTokens = payload.usage.output_tokens
    } else if (type === 'message_start') {
      if (Number.isFinite(payload.message?.usage?.output_tokens)) {
        outputTokens = payload.message.usage.output_tokens
      }
    } else if (type === 'error') {
      const msg = payload.error?.message || payload.message || JSON.stringify(payload)
      throw new Error(`DeepSeek Messages API error: ${msg}`)
    }
  }

  const processLine = (rawLine) => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    if (line === '') {
      flushEvent()
      return
    }
    if (line.startsWith(':')) return
    if (line.startsWith('event:')) {
      eventName = line.slice(6).trim()
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart())
    }
  }

  for await (const chunk of readResponseChunks(res)) {
    signal?.throwIfAborted?.()
    buffer += chunk
    let idx = buffer.indexOf('\n')
    while (idx >= 0) {
      processLine(buffer.slice(0, idx))
      buffer = buffer.slice(idx + 1)
      idx = buffer.indexOf('\n')
    }
  }
  if (buffer.length > 0) processLine(buffer)
  flushEvent()

  if (!text.trim()) {
    throw createEmptyModelError({
      finishReason: stopReason,
      reasoningChars,
      completionTokens: outputTokens,
    })
  }
  return text
}

/**
 * Resolve DeepSeek auth directly from dsh-Go host services (matching dsh-go-bridge/lib/speech.js).
 */
export async function resolveDshDeepSeekCredential(ctx, baseUrl, signal, apiKeyEnv = 'DEEPSEEK_API_KEY') {
  if (!ctx?.get) return null
  const auth = ctx.get('deepseekAuth')
  const account = ctx.get('deepseekAccount')
  const credsStore = ctx.get('credentials')

  if (auth && typeof auth.candidates === 'function') {
    for (const kind of ['account', 'api-key']) {
      if (signal?.aborted) throw signal.reason || new Error('aborted')
      let candidates = []
      try {
        candidates = auth.candidates({
          consumer: 'dsh-go-bridge',
          accepts: [kind],
          billing: kind,
          destination: { path: '/v1/chat/completions' },
        }) || []
      } catch {
        continue
      }
      const candidate = Array.isArray(candidates) ? candidates[0] : null
      if (!candidate || 'unresolved' in candidate) continue
      if (kind === 'api-key') {
        try {
          const hit = await credsStore?.resolve?.(apiKeyEnv)
          const key = normalizeCredentialValue(hit?.value)
          if (key) {
            return {
              kind: 'api-key',
              endpoint: resolveCandidateEndpoint(baseUrl, candidate.endpoint),
              headers: { authorization: `Bearer ${key}` },
            }
          }
        } catch {
          if (signal?.aborted) throw signal.reason || new Error('aborted')
        }
        continue
      }
      try {
        const authorization = await candidate.resolve?.(signal)
        const rawHeaders = authorization?.credentialHeaders ?? authorization?.headers
        if (rawHeaders && typeof rawHeaders === 'object') {
          return {
            kind: 'account',
            endpoint: resolveCandidateEndpoint(baseUrl, authorization.endpoint || candidate.endpoint),
            headers: { ...rawHeaders },
          }
        }
      } catch {
        if (signal?.aborted) throw signal.reason || new Error('aborted')
      }
    }
  }

  if (account && typeof account.resolveToken === 'function') {
    try {
      const origin = account.inferenceOrigin || 'https://api.deepseek.com'
      const endpoint = `${String(origin).replace(/\/+$/, '')}/v1/chat/completions`
      const token = normalizeCredentialValue(await account.resolveToken(endpoint))
      if (token) {
        return {
          kind: 'account',
          endpoint,
          headers: { 'x-dsh-auth-token': token },
        }
      }
    } catch {
      if (signal?.aborted) throw signal.reason || new Error('aborted')
    }
  }

  if (credsStore && typeof credsStore.resolve === 'function') {
    try {
      const hit = await credsStore.resolve(apiKeyEnv)
      const key = normalizeCredentialValue(hit?.value)
      if (key) {
        return {
          kind: 'api-key',
          endpoint: defaultChatCompletionsUrl(baseUrl),
          headers: { authorization: `Bearer ${key}` },
        }
      }
    } catch {
      if (signal?.aborted) throw signal.reason || new Error('aborted')
    }
  }

  return null
}

/**
 * Standalone CLI fallback only (used strictly when ctx == null).
 */
export function readLocalDshCredentialsKey(envName = 'DEEPSEEK_API_KEY') {
  try {
    const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
    const credPath = path.join(dshHome, '.credentials.yaml')
    const text = readFileSync(credPath, 'utf8')
    const re = new RegExp(`^\\s*${envName}\\s*:\\s*['"]?([^'"\\s#]+)['"]?`, 'm')
    const m = text.match(re)
    return normalizeCredentialValue(m?.[1]) || ''
  } catch {
    return ''
  }
}

export class DeepSeekBrain {
  #chatOnlyOrigins = new Set()
  #lastTransport = null

  constructor({ ctx = null, config, modelFn = null, fetchImpl = globalThis.fetch } = {}) {
    this.ctx = ctx
    this.config = config
    this.modelFn = modelFn
    this.fetchImpl = fetchImpl
  }

  get lastTransport() {
    return this.#lastTransport
  }

  #getApiProtocol() {
    return this.config?.apiProtocol || 'auto'
  }

  #shouldTryMessages(selected, endpointHint = '') {
    const proto = this.#getApiProtocol()
    if (proto === 'chat-completions') return false
    if (proto === 'messages') return true
    const target = endpointHint || selected.endpoint || selected.baseUrl || ''
    const origin = getOrigin(target)
    if (origin && this.#chatOnlyOrigins.has(origin)) return false
    if (isMessagesLikeUrl(target) || isMessagesLikeUrl(selected.baseUrl)) return true
    if (selected.channel === 'dsh-deepseek-vision' && getHostname(target) === 'api.deepseek.com') {
      return true
    }
    return false
  }

  _hasDshDeepSeekServices() {
    if (!this.ctx?.get) return false
    try {
      const auth = this.ctx.get('deepseekAuth')
      const account = this.ctx.get('deepseekAccount')
      const creds = this.ctx.get('credentials')
      return Boolean(
        (auth && typeof auth.candidates === 'function')
        || (account && typeof account.resolveToken === 'function')
        || (creds && typeof creds.resolve === 'function'),
      )
    } catch {
      return false
    }
  }

  selectChannel() {
    if (this.modelFn) return { channel: 'custom', model: 'custom-model-fn' }
    const hostRoute = resolveHostRoute(this.ctx, this.config)
    const hasOpenAiKey = Boolean(this.config.apiKey && this.config.apiKey.trim())

    if (this.config.channel === 'host') {
      if (!hostRoute) throw new Error('Host LLM channel requested but ctx.get("llm")/agentDefaultModel unavailable')
      return { channel: 'host', route: hostRoute, model: `${hostRoute.provider}:${hostRoute.model}` }
    }
    if (this.config.channel === 'openai-compatible') {
      return {
        channel: 'openai-compatible',
        baseUrl: this.config.apiBaseUrl,
        apiKey: this.config.apiKey,
        model: this.config.model,
      }
    }
    // auto priority:
    // 1. Explicit API key override
    if (hasOpenAiKey) {
      return {
        channel: 'openai-compatible',
        baseUrl: this.config.apiBaseUrl,
        apiKey: this.config.apiKey,
        model: this.config.model,
      }
    }
    // 2. dsh-Go host DeepSeek auth / credentials store (for multimodal Vision API reuse)
    if (this._hasDshDeepSeekServices()) {
      return {
        channel: 'dsh-deepseek-vision',
        baseUrl: this.config.apiBaseUrl,
        model: this.config.model,
        fallbackHostRoute: hostRoute,
      }
    }
    // 3. Generic host LLM channel (backward compatible with host-only setups/tests)
    if (hostRoute) {
      return { channel: 'host', route: hostRoute, model: `${hostRoute.provider}:${hostRoute.model}` }
    }
    // 4. Standalone CLI fallback ONLY when no ctx was provided
    if (this.ctx == null) {
      const localKey = readLocalDshCredentialsKey('DEEPSEEK_API_KEY')
      if (localKey) {
        return {
          channel: 'openai-compatible',
          baseUrl: this.config.apiBaseUrl,
          apiKey: localKey,
          model: this.config.model,
        }
      }
    }
    throw new Error('No DeepSeek credentials found: sign in to DeepSeek or set DEEPSEEK_API_KEY')
  }

  async #dispatchWithSelected(selected, userText, frame, signal, opts = {}) {
    const proto = this.#getApiProtocol()
    if (selected.channel === 'dsh-deepseek-vision') {
      if (this.#shouldTryMessages(selected, selected.baseUrl)) {
        const msgCred = await resolveDshDeepSeekMessagesCredential(this.ctx, selected.baseUrl, signal)
        if (msgCred && (proto === 'messages' || this.#shouldTryMessages(selected, msgCred.endpoint))) {
          try {
            const text = await this.#callMessagesApi(
              {
                baseUrl: selected.baseUrl,
                endpoint: msgCred.endpoint,
                headers: msgCred.headers,
                model: selected.model,
              },
              userText,
              frame,
              signal,
              { ...opts, allowFallback: proto !== 'messages' },
            )
            this.#lastTransport = 'messages'
            return { text, warnings: [], channel: 'dsh-deepseek-vision', model: selected.model, transport: 'messages' }
          } catch (err) {
            if (err?.code === 'MESSAGES_FALLBACK' && proto !== 'messages') {
              if (err.origin) this.#chatOnlyOrigins.add(err.origin)
            } else {
              throw err
            }
          }
        }
      }
      const cred = await resolveDshDeepSeekCredential(this.ctx, selected.baseUrl, signal)
      if (cred) {
        const text = await this.#callOpenAiCompatible(
          {
            baseUrl: selected.baseUrl,
            endpoint: cred.endpoint,
            headers: cred.headers,
            model: selected.model,
          },
          userText,
          frame,
          signal,
          opts,
        )
        this.#lastTransport = 'chat-completions'
        return { text, warnings: [], channel: 'dsh-deepseek-vision', model: selected.model, transport: 'chat-completions' }
      }
      if (selected.fallbackHostRoute) {
        const out = await this.#callHost(selected.fallbackHostRoute, userText, frame, signal, opts)
        this.#lastTransport = 'host'
        return {
          text: out.text,
          warnings: out.warnings,
          channel: 'host',
          model: `${selected.fallbackHostRoute.provider}:${selected.fallbackHostRoute.model}`,
          transport: 'host',
        }
      }
      throw new Error('No DeepSeek credentials found: sign in to DeepSeek or set DEEPSEEK_API_KEY')
    }
    if (selected.channel === 'host') {
      const out = await this.#callHost(selected.route, userText, frame, signal, opts)
      this.#lastTransport = 'host'
      return { text: out.text, warnings: out.warnings, channel: 'host', model: selected.model, transport: 'host' }
    }
    if (this.#shouldTryMessages(selected, selected.endpoint || selected.baseUrl)) {
      try {
        const text = await this.#callMessagesApi(
          selected,
          userText,
          frame,
          signal,
          { ...opts, allowFallback: proto !== 'messages' },
        )
        this.#lastTransport = 'messages'
        return { text, warnings: [], channel: selected.channel, model: selected.model, transport: 'messages' }
      } catch (err) {
        if (err?.code === 'MESSAGES_FALLBACK' && proto !== 'messages') {
          if (err.origin) this.#chatOnlyOrigins.add(err.origin)
        } else {
          throw err
        }
      }
    }
    const text = await this.#callOpenAiCompatible(selected, userText, frame, signal, opts)
    this.#lastTransport = 'chat-completions'
    return { text, warnings: [], channel: selected.channel, model: selected.model, transport: 'chat-completions' }
  }

  async #runWithRetries(selected, baseUserText, frame, signal, { systemPrompt, mimeType, reasoningEffort, thinkingMode, maxTokens, onThinkingDelta, normalize }) {
    const initialMaxTokens = Number.isInteger(maxTokens) && maxTokens > 0 ? maxTokens : DEFAULT_MAX_TOKENS
    const retryMaxTokens = Math.max(initialMaxTokens, RETRY_MIN_MAX_TOKENS)
    const attempts = [
      { maxTokens: initialMaxTokens, reasoningEffort, thinkingMode, userText: baseUserText },
      { maxTokens: retryMaxTokens, reasoningEffort: undefined, thinkingMode: 'disabled', userText: `${baseUserText}\n${EMPTY_RESPONSE_HINT}` },
      { maxTokens: retryMaxTokens, reasoningEffort: undefined, thinkingMode: undefined, userText: `${baseUserText}\n${EMPTY_RESPONSE_HINT}` },
    ]
    let lastErr = null
    const allWarnings = []
    for (let i = 0; i < attempts.length; i++) {
      signal?.throwIfAborted?.()
      const attempt = attempts[i]
      try {
        const dispatched = await this.#dispatchWithSelected(selected, attempt.userText, frame, signal, {
          systemPrompt,
          mimeType,
          maxTokens: attempt.maxTokens,
          reasoningEffort: attempt.reasoningEffort,
          thinkingMode: attempt.thinkingMode,
          onThinkingDelta,
        })
        if (dispatched.warnings?.length) allWarnings.push(...dispatched.warnings)
        const plan = normalize(dispatched.text)
        return {
          ...plan,
          channel: dispatched.channel,
          model: dispatched.model,
          warnings: allWarnings,
        }
      } catch (err) {
        if (signal?.aborted) throw err
        lastErr = err
        if (!isRetryablePlanError(err) || i === attempts.length - 1) throw err
        allWarnings.push(`plan-retry-${i + 1}: ${err.message}`)
      }
    }
    throw lastErr
  }

  async planTurn({
    goal,
    frame,
    turn = 1,
    history = [],
    reasoningEffort,
    thinkingMode,
    maxTokens,
    systemPrompt,
    userTextOverride,
    onThinkingDelta,
    signal,
  } = {}) {
    const startedAt = performance.now()
    const selected = this.selectChannel()
    const effectiveSystemPrompt = typeof systemPrompt === 'string' && systemPrompt.length > 0
      ? systemPrompt
      : SYSTEM_PROMPT
    const userText = (userTextOverride !== undefined && userTextOverride !== null)
      ? String(userTextOverride)
      : JSON.stringify({
          goal,
          turn,
          coordSpace: this.config.coordSpace,
          frame: frame ? { width: frame.width, height: frame.height, seq: frame.seq } : null,
          history: history.slice(-6),
        })

    if (selected.channel === 'custom') {
      this.#lastTransport = 'custom'
      const res = await this.modelFn({
        goal,
        frame,
        turn,
        history,
        reasoningEffort,
        thinkingMode,
        maxTokens,
        systemPrompt: effectiveSystemPrompt,
        userText,
        onThinkingDelta,
        signal,
      })
      const plan = normalizePlan(res, this.config.maxActionsPerTurn)
      return {
        ...plan,
        channel: 'custom',
        model: 'custom-model-fn',
        latencyMs: Math.round((performance.now() - startedAt) * 100) / 100,
        warnings: [],
      }
    }

    const result = await this.#runWithRetries(selected, userText, frame, signal, {
      systemPrompt: effectiveSystemPrompt,
      mimeType: 'image/jpeg',
      reasoningEffort,
      thinkingMode,
      maxTokens,
      onThinkingDelta,
      normalize: text => normalizePlan(text, this.config.maxActionsPerTurn),
    })
    return {
      ...result,
      latencyMs: Math.round((performance.now() - startedAt) * 100) / 100,
    }
  }

  async planPhoneTurn({ goal, observation, turn = 1, history = [], visionAttached = false, reasoningEffort, signal } = {}) {
    const startedAt = performance.now()
    const selected = this.selectChannel()
    const canAttachImage = Boolean(visionAttached && observation?.image?.base64 && !observation?.hasSecret)
    const mimeType = canAttachImage ? (observation.image.mimeType || 'image/png') : 'image/png'
    const frame = canAttachImage
      ? {
          base64: observation.image.base64,
          width: observation.image.width,
          height: observation.image.height,
          mimeType,
        }
      : null

    const safeElements = (Array.isArray(observation?.elements) ? observation.elements : [])
      .slice(0, 80)
      .map(el => ({
        index: el.index,
        role: el.role || '',
        label: el.secret ? '[secret]' : String(el.label || '').slice(0, 120),
        zone: el.zone || '',
        ...(el.warn ? { warn: true } : {}),
        ...(el.disabled ? { disabled: true } : {}),
        ...(el.secret ? { secret: true } : {}),
        ...(Number.isFinite(el.x) && Number.isFinite(el.y) ? { x: el.x, y: el.y } : {}),
      }))

    const userText = JSON.stringify({
      goal,
      turn,
      coordSpace: this.config.coordSpace || 'norm1000',
      visionAttached: canAttachImage,
      screen: {
        screenId: observation?.screenId || '',
        display: observation?.display || 'main',
        packageName: observation?.packageName || '',
        orientation: observation?.orientation || '',
        poorTree: Boolean(observation?.poorTree),
        hasSecret: Boolean(observation?.hasSecret),
        imageDims: frame ? { width: frame.width, height: frame.height } : null,
        elements: safeElements,
      },
      history: history.slice(-6),
    })

    if (selected.channel === 'custom') {
      this.#lastTransport = 'custom'
      const res = await this.modelFn({
        kind: 'phone',
        goal,
        observation,
        frame,
        visionAttached: canAttachImage,
        turn,
        history,
        reasoningEffort,
        systemPrompt: PHONE_VLA_SYSTEM_PROMPT,
        userText,
        signal,
      })
      const plan = normalizePhonePlan(res, this.config.maxActionsPerTurn)
      return {
        ...plan,
        channel: 'custom',
        model: 'custom-model-fn',
        latencyMs: Math.round((performance.now() - startedAt) * 100) / 100,
        warnings: [],
      }
    }

    const result = await this.#runWithRetries(selected, userText, frame, signal, {
      systemPrompt: PHONE_VLA_SYSTEM_PROMPT,
      mimeType,
      reasoningEffort,
      normalize: text => normalizePhonePlan(text, this.config.maxActionsPerTurn),
    })
    return {
      ...result,
      latencyMs: Math.round((performance.now() - startedAt) * 100) / 100,
    }
  }

  async compactMemory({
    goal = '',
    existingSummary = '',
    evictedItems = [],
    phase = '',
    currentFacts = [],
    timeoutMs = 3000,
    signal,
  } = {}) {
    if (this.modelFn) return null
    if (!Array.isArray(evictedItems) || evictedItems.length === 0) return null
    if (signal?.aborted) return null

    const safeTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.max(50, Math.trunc(timeoutMs)) : 3000
    const timeoutSignal = AbortSignal.timeout(safeTimeoutMs)
    const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal

    try {
      const selected = this.selectChannel()
      const userText = JSON.stringify({
        goal: String(goal || '').slice(0, 200),
        phase: String(phase || '').slice(0, 40),
        existing_summary: String(existingSummary || '').slice(0, 360),
        current_facts: Array.isArray(currentFacts) ? currentFacts.slice(0, 6) : [],
        evicted_items: evictedItems.slice(0, 16),
      })
      const dispatched = await this.#dispatchWithSelected(selected, userText, null, combinedSignal, {
        systemPrompt: COMPACTION_SYSTEM_PROMPT,
        maxTokens: 256,
        thinkingMode: 'disabled',
        reasoningEffort: 'off',
      })
      const cleaned = String(dispatched?.text || '')
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      if (!cleaned) return null
      return cleaned.slice(0, 360)
    } catch {
      return null
    }
  }

  async #callHost(route, userText, frame, signal, { systemPrompt = SYSTEM_PROMPT, mimeType = 'image/jpeg', maxTokens = DEFAULT_MAX_TOKENS, reasoningEffort, thinkingMode } = {}) {
    const warnings = []
    const effectiveEffort = thinkingMode === 'disabled'
      ? 'off'
      : (reasoningEffort !== undefined ? reasoningEffort : route.reasoningEffort)
    const options = {
      provider: route.provider,
      model: route.model,
      maxTokens,
      ...(effectiveEffort !== undefined ? { reasoningEffort: effectiveEffort } : {}),
    }
    const { config: preparedConfig, stream } = await route.llm.prepareCall(options, signal)
    const runStream = async (content) => {
      let text = ''
      for await (const chunk of stream({
        ...preparedConfig,
        system: systemPrompt,
        messages: [{ role: 'user', content }],
        signal,
      })) {
        signal?.throwIfAborted()
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
          text += chunk.text
        } else if (chunk.type === 'error') {
          throw new Error(`Host LLM error: ${chunk.error?.message || 'unknown'}`)
        }
      }
      return text
    }

    const multimodalContent = frame?.base64
      ? [
          { type: 'text', text: userText },
          { type: 'image', data: frame.base64, mimeType: frame.mimeType || mimeType },
        ]
      : [{ type: 'text', text: userText }]

    try {
      const text = await runStream(multimodalContent)
      return { text, warnings }
    } catch (err) {
      if (!frame?.base64 || signal?.aborted) throw err
      // Fallback to text-only if host LLM adapter rejects image blocks.
      warnings.push(`host-image-fallback: ${err.message}`)
      const text = await runStream([{ type: 'text', text: `${userText}\n[note: image block rejected by host adapter]` }])
      return { text, warnings }
    }
  }

  async #callMessagesApi(
    selected,
    userText,
    frame,
    signal,
    {
      systemPrompt = SYSTEM_PROMPT,
      mimeType = 'image/jpeg',
      maxTokens = DEFAULT_MAX_TOKENS,
      reasoningEffort,
      thinkingMode,
      onThinkingDelta = null,
      allowFallback = true,
    } = {},
  ) {
    const actualMime = frame?.mimeType || mimeType
    const content = frame?.base64
      ? [
          { type: 'image', source: { type: 'base64', media_type: actualMime, data: frame.base64 } },
          { type: 'text', text: userText },
        ]
      : [{ type: 'text', text: userText }]

    const endpoint = resolveMessagesEndpoint(selected.baseUrl, selected.endpoint)
    const origin = getOrigin(endpoint)
    const headers = {
      'content-type': 'application/json',
      accept: 'text/event-stream',
      'anthropic-version': ANTHROPIC_VERSION,
      ...(selected.headers || {}),
    }
    if (!selected.headers && selected.apiKey) {
      headers['x-api-key'] = selected.apiKey
    }

    const body = {
      model: selected.model,
      max_tokens: maxTokens,
      stream: true,
      system: systemPrompt,
      messages: [{ role: 'user', content }],
    }

    if (thinkingMode === 'disabled' || reasoningEffort === 'off') {
      body.thinking = { type: 'disabled' }
      body.temperature = 0.1
    } else if (thinkingMode === 'enabled') {
      body.thinking = { type: 'enabled' }
      if (reasoningEffort === 'max' || reasoningEffort === 'xhigh') {
        body.output_config = { effort: 'max' }
      } else if (reasoningEffort === 'high') {
        body.output_config = { effort: 'high' }
      } else if (reasoningEffort === 'low' || reasoningEffort === 'medium') {
        body.output_config = { effort: 'low' }
      }
    } else if (reasoningEffort === 'max' || reasoningEffort === 'xhigh') {
      body.thinking = { type: 'enabled' }
      body.output_config = { effort: 'max' }
    } else if (reasoningEffort === 'high') {
      body.thinking = { type: 'enabled' }
      body.output_config = { effort: 'high' }
    } else if (reasoningEffort === 'low' || reasoningEffort === 'medium') {
      body.thinking = { type: 'enabled' }
      body.output_config = { effort: 'low' }
    } else {
      body.temperature = 0.1
    }

    const res = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
    })

    if (!res.ok) {
      if (allowFallback && MESSAGES_FALLBACK_STATUSES.has(res.status)) {
        throw new MessagesFallbackError(`Messages API HTTP ${res.status}`, { status: res.status, origin })
      }
      const errBody = await res.text().catch(() => '')
      throw new Error(`DeepSeek Messages API HTTP ${res.status}: ${errBody.slice(0, 300)}`)
    }

    const contentType = String(res.headers?.get?.('content-type') || '').toLowerCase()
    const isSse = contentType.includes('text/event-stream')

    if (!isSse && allowFallback && typeof res.json === 'function' && (!res.body || contentType.includes('application/json'))) {
      let json = null
      try {
        json = await res.json()
      } catch {
        json = null
      }
      if (json && Array.isArray(json.choices)) {
        throw new MessagesFallbackError('Messages API returned chat-completions JSON instead of SSE', { origin })
      }
      if (json && Array.isArray(json.content)) {
        const text = json.content
          .filter(b => b?.type === 'text' && typeof b.text === 'string')
          .map(b => b.text)
          .join('')
        if (!text.trim()) {
          throw createEmptyModelError({
            finishReason: json.stop_reason ?? null,
            reasoningChars: 0,
            completionTokens: Number.isFinite(json?.usage?.output_tokens) ? json.usage.output_tokens : null,
          })
        }
        return text
      }
    }

    if (!res.body && typeof res.text !== 'function' && typeof res.json === 'function') {
      const json = await res.json()
      if (allowFallback && json && Array.isArray(json.choices)) {
        throw new MessagesFallbackError('Messages API returned chat-completions JSON instead of SSE', { origin })
      }
      if (json && Array.isArray(json.content)) {
        const text = json.content
          .filter(b => b?.type === 'text' && typeof b.text === 'string')
          .map(b => b.text)
          .join('')
        if (!text.trim()) {
          throw createEmptyModelError({
            finishReason: json.stop_reason ?? null,
            reasoningChars: 0,
            completionTokens: Number.isFinite(json?.usage?.output_tokens) ? json.usage.output_tokens : null,
          })
        }
        return text
      }
    }

    return parseMessagesSseResponse(res, { onThinkingDelta, signal })
  }

  async #callOpenAiCompatible(selected, userText, frame, signal, { systemPrompt = SYSTEM_PROMPT, mimeType = 'image/jpeg', maxTokens = DEFAULT_MAX_TOKENS, reasoningEffort, thinkingMode } = {}) {
    const actualMime = frame?.mimeType || mimeType
    const content = frame?.base64
      ? [
          { type: 'text', text: userText },
          { type: 'image_url', image_url: { url: `data:${actualMime};base64,${frame.base64}` } },
        ]
      : userText

    const headers = { 'content-type': 'application/json', ...(selected.headers || {}) }
    if (!selected.headers && selected.apiKey) headers.authorization = `Bearer ${selected.apiKey}`
    const endpoint = selected.endpoint || `${selected.baseUrl}/chat/completions`

    const baseBody = {
      model: selected.model,
      temperature: 0.1,
      max_tokens: maxTokens,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content },
      ],
    }
    const extras = {}
    if (thinkingMode === 'disabled' || reasoningEffort === 'off') {
      extras.thinking = { type: 'disabled' }
    } else if (reasoningEffort === 'max' || reasoningEffort === 'xhigh') {
      extras.reasoning_effort = 'high'
    } else if (typeof reasoningEffort === 'string' && VALID_REASONING_EFFORTS.has(reasoningEffort)) {
      extras.reasoning_effort = reasoningEffort
    } else if (thinkingMode === 'enabled') {
      extras.thinking = { type: 'enabled' }
    }
    const hasExtras = Object.keys(extras).length > 0

    let res = await this.fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(hasExtras ? { ...baseBody, ...extras } : baseBody),
      signal,
    })
    if (!res.ok && res.status === 400 && hasExtras) {
      res = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(baseBody),
        signal,
      })
    }
    if (!res.ok && res.status === 400 && maxTokens > DEFAULT_MAX_TOKENS) {
      res = await this.fetchImpl(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ...baseBody, max_tokens: DEFAULT_MAX_TOKENS }),
        signal,
      })
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new Error(`OpenAI-compatible API HTTP ${res.status}: ${body.slice(0, 300)}`)
    }
    const json = await res.json()
    const choice = json?.choices?.[0]
    const message = choice?.message
    const contentOut = message?.content
    let text = null
    if (typeof contentOut === 'string') {
      text = contentOut
    } else if (Array.isArray(contentOut)) {
      text = contentOut.filter(b => b?.type === 'text').map(b => b.text).join('')
    } else if (contentOut == null && choice && message && (typeof message.reasoning_content === 'string' || choice.finish_reason != null)) {
      text = ''
    } else {
      throw new Error('OpenAI-compatible response missing choices[0].message.content')
    }
    if (!text.trim()) {
      const reasoningChars = typeof message?.reasoning_content === 'string' ? message.reasoning_content.length : 0
      const completionTokens = Number.isFinite(json?.usage?.completion_tokens) ? json.usage.completion_tokens : null
      throw createEmptyModelError({
        finishReason: choice?.finish_reason ?? null,
        reasoningChars,
        completionTokens,
      })
    }
    return text
  }
}
