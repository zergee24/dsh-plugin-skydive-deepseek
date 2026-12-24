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

const EMPTY_RESPONSE_HINT = 'Respond immediately with ONLY a compact single-line JSON object; keep reasoning minimal.'
const VALID_REASONING_EFFORTS = new Set(['low', 'medium', 'high'])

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
  return {
    thought: typeof obj.thought === 'string' ? obj.thought.slice(0, 500) : '',
    actions,
    continue: typeof obj.continue === 'boolean'
      ? obj.continue
      : !actions.some(a => ['task_finish', 'confirm', 'hangup', 'stop'].includes(String(a?.type || '').replace(/^computer\./, ''))),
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
  constructor({ ctx = null, config, modelFn = null, fetchImpl = globalThis.fetch } = {}) {
    this.ctx = ctx
    this.config = config
    this.modelFn = modelFn
    this.fetchImpl = fetchImpl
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
    if (selected.channel === 'dsh-deepseek-vision') {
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
        return { text, warnings: [], channel: 'dsh-deepseek-vision', model: selected.model }
      }
      if (selected.fallbackHostRoute) {
        const out = await this.#callHost(selected.fallbackHostRoute, userText, frame, signal, opts)
        return {
          text: out.text,
          warnings: out.warnings,
          channel: 'host',
          model: `${selected.fallbackHostRoute.provider}:${selected.fallbackHostRoute.model}`,
        }
      }
      throw new Error('No DeepSeek credentials found: sign in to DeepSeek or set DEEPSEEK_API_KEY')
    }
    if (selected.channel === 'host') {
      const out = await this.#callHost(selected.route, userText, frame, signal, opts)
      return { text: out.text, warnings: out.warnings, channel: 'host', model: selected.model }
    }
    const text = await this.#callOpenAiCompatible(selected, userText, frame, signal, opts)
    return { text, warnings: [], channel: selected.channel, model: selected.model }
  }

  async #runWithRetries(selected, baseUserText, frame, signal, { systemPrompt, mimeType, reasoningEffort, normalize }) {
    const attempts = [
      { maxTokens: 4096, reasoningEffort, thinkingMode: undefined, userText: baseUserText },
      { maxTokens: 8192, reasoningEffort: undefined, thinkingMode: 'disabled', userText: `${baseUserText}\n${EMPTY_RESPONSE_HINT}` },
      { maxTokens: 8192, reasoningEffort: undefined, thinkingMode: undefined, userText: `${baseUserText}\n${EMPTY_RESPONSE_HINT}` },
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

  async planTurn({ goal, frame, turn = 1, history = [], reasoningEffort, signal } = {}) {
    const startedAt = performance.now()
    const selected = this.selectChannel()
    const userText = JSON.stringify({
      goal,
      turn,
      coordSpace: this.config.coordSpace,
      frame: frame ? { width: frame.width, height: frame.height, seq: frame.seq } : null,
      history: history.slice(-6),
    })

    if (selected.channel === 'custom') {
      const res = await this.modelFn({ goal, frame, turn, history, reasoningEffort, systemPrompt: SYSTEM_PROMPT, userText, signal })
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
      systemPrompt: SYSTEM_PROMPT,
      mimeType: 'image/jpeg',
      reasoningEffort,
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

  async #callHost(route, userText, frame, signal, { systemPrompt = SYSTEM_PROMPT, mimeType = 'image/jpeg', maxTokens = 4096, reasoningEffort, thinkingMode } = {}) {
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

  async #callOpenAiCompatible(selected, userText, frame, signal, { systemPrompt = SYSTEM_PROMPT, mimeType = 'image/jpeg', maxTokens = 4096, reasoningEffort, thinkingMode } = {}) {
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
    } else if (typeof reasoningEffort === 'string' && VALID_REASONING_EFFORTS.has(reasoningEffort)) {
      extras.reasoning_effort = reasoningEffort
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
