import { readLocalDshCredentialsKey } from './deepseek-brain.mjs'

const VALID_TTS_VOICES = new Set(['stella', 'tide'])
const DEFAULT_ORIGIN = 'https://api.deepseek.com'

const STOP_COMMANDS = new Set([
  '停',
  '停止',
  '暂停',
  '取消',
  '别动',
  '不要动',
  '别点了',
  'stop',
  'cancel',
  'abort',
  'pause',
])

function normalizeCredentialValue(value) {
  return typeof value === 'string' && value.trim() && !/[\x00-\x20\x7f-\uffff]/.test(value)
    ? value
    : undefined
}

function toOrigin(urlString, fallback = DEFAULT_ORIGIN) {
  try {
    return new URL(String(urlString || fallback)).origin
  } catch {
    return DEFAULT_ORIGIN
  }
}

function combineSignal(signal, timeoutMs) {
  const safeTimeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0
    ? Math.max(50, Math.trunc(timeoutMs))
    : 30000
  const timeoutSignal = AbortSignal.timeout(safeTimeoutMs)
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
}

export function isVoiceStopCommand(text) {
  const normalized = String(text ?? '')
    .trim()
    .replace(/[。！!？?.,，、;；~～\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .toLowerCase()
  return STOP_COMMANDS.has(normalized)
}

export class DeepSeekSpeechClient {
  constructor({ ctx = null, config = {}, fetchImpl = globalThis.fetch } = {}) {
    this.ctx = ctx
    this.config = config || {}
    this.fetchImpl = fetchImpl
  }

  #defaultOrigin() {
    return toOrigin(this.config.apiBaseUrl || DEFAULT_ORIGIN, DEFAULT_ORIGIN)
  }

  async #resolveAuth(op, signal) {
    const defaultOrigin = this.#defaultOrigin()

    // 1. Explicit config API key
    const explicitKey = normalizeCredentialValue(this.config.apiKey)
    if (explicitKey) {
      return {
        kind: 'api-key',
        origin: defaultOrigin,
        headers: { authorization: `Bearer ${explicitKey}` },
      }
    }

    // 2. Host deepseekAuth service (account first, then api-key)
    if (this.ctx?.get) {
      const auth = this.ctx.get('deepseekAuth')
      const account = this.ctx.get('deepseekAccount')
      const credsStore = this.ctx.get('credentials')

      if (auth && typeof auth.candidates === 'function') {
        for (const kind of ['account', 'api-key']) {
          if (signal?.aborted) throw signal.reason || new Error('aborted')
          let candidates = []
          try {
            candidates = auth.candidates({
              consumer: 'dsh-go-bridge',
              accepts: [kind],
              billing: kind,
              destination: { path: `/v1/tools/${op}` },
            }) || []
          } catch {
            continue
          }
          const candidate = Array.isArray(candidates) ? candidates[0] : null
          if (!candidate || 'unresolved' in candidate) continue

          if (kind === 'api-key') {
            try {
              const hit = await credsStore?.resolve?.('DEEPSEEK_API_KEY')
              const key = normalizeCredentialValue(hit?.value)
              if (key) {
                return {
                  kind: 'api-key',
                  origin: toOrigin(candidate.endpoint || defaultOrigin, defaultOrigin),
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
                origin: toOrigin(authorization.endpoint || candidate.endpoint || defaultOrigin, defaultOrigin),
                headers: { ...rawHeaders },
              }
            }
          } catch {
            if (signal?.aborted) throw signal.reason || new Error('aborted')
          }
        }
      }

      // 3. Host deepseekAccount token
      if (account && typeof account.resolveToken === 'function') {
        try {
          const origin = toOrigin(account.inferenceOrigin || defaultOrigin, defaultOrigin)
          const endpoint = `${origin}/v1/tools/${op}`
          const token = normalizeCredentialValue(await account.resolveToken(endpoint))
          if (token) {
            return {
              kind: 'account',
              origin,
              headers: { 'x-dsh-auth-token': token },
            }
          }
        } catch {
          if (signal?.aborted) throw signal.reason || new Error('aborted')
        }
      }

      // 4. Host credentials store
      if (credsStore && typeof credsStore.resolve === 'function') {
        try {
          const hit = await credsStore.resolve('DEEPSEEK_API_KEY')
          const key = normalizeCredentialValue(hit?.value)
          if (key) {
            return {
              kind: 'api-key',
              origin: defaultOrigin,
              headers: { authorization: `Bearer ${key}` },
            }
          }
        } catch {
          if (signal?.aborted) throw signal.reason || new Error('aborted')
        }
      }
    }

    // 5. Standalone CLI fallback strictly when ctx == null
    if (this.ctx == null) {
      const localKey = readLocalDshCredentialsKey('DEEPSEEK_API_KEY')
      if (localKey) {
        return {
          kind: 'api-key',
          origin: defaultOrigin,
          headers: { authorization: `Bearer ${localKey}` },
        }
      }
    }

    throw new Error('No DeepSeek speech credentials found: sign in to DeepSeek or set DEEPSEEK_API_KEY')
  }

  async transcribe(wavBuffer, { signal, timeoutMs = 30000 } = {}) {
    if (!wavBuffer || wavBuffer.length === 0) return ''
    const combinedSignal = combineSignal(signal, timeoutMs)
    const auth = await this.#resolveAuth('asr', combinedSignal)
    const form = new FormData()
    form.append('file', new Blob([wavBuffer], { type: 'audio/wav' }), 'speech.wav')

    const res = await this.fetchImpl(`${auth.origin}/v1/tools/asr`, {
      method: 'POST',
      headers: { ...auth.headers },
      body: form,
      signal: combinedSignal,
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new Error(`DeepSeek ASR HTTP ${res.status}: ${body.slice(0, 300)}`)
    }
    const json = await res.json()
    return typeof json?.text === 'string' ? json.text.trim() : ''
  }

  async *synthesizeStream(text, { voice = 'stella', signal, timeoutMs = 20000 } = {}) {
    const input = String(text ?? '').trim()
    if (!input) return

    const selectedVoice = voice == null || voice === '' ? 'stella' : String(voice).trim().toLowerCase()
    if (!VALID_TTS_VOICES.has(selectedVoice)) {
      throw new Error(`Invalid TTS voice "${voice}": expected "stella" or "tide"`)
    }

    const combinedSignal = combineSignal(signal, timeoutMs)
    const auth = await this.#resolveAuth('tts', combinedSignal)

    const res = await this.fetchImpl(`${auth.origin}/v1/tools/tts`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...auth.headers,
      },
      body: JSON.stringify({
        text: input,
        voice_id: selectedVoice,
        format: 'pcm',
        filter_markdown: true,
      }),
      signal: combinedSignal,
    })
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new Error(`DeepSeek TTS HTTP ${res.status}: ${body.slice(0, 300)}`)
    }

    const body = res.body
    if (body && typeof body.getReader === 'function') {
      const reader = body.getReader()
      try {
        while (true) {
          combinedSignal.throwIfAborted?.()
          const { done, value } = await reader.read()
          if (done) break
          if (value && value.byteLength > 0) {
            yield Buffer.from(value.buffer ?? value, value.byteOffset ?? 0, value.byteLength)
          }
        }
      } finally {
        reader.releaseLock?.()
      }
      return
    }
    if (body && typeof body[Symbol.asyncIterator] === 'function') {
      for await (const chunk of body) {
        combinedSignal.throwIfAborted?.()
        const buf = Buffer.from(chunk)
        if (buf.length > 0) yield buf
      }
      return
    }
    if (typeof res.arrayBuffer === 'function') {
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.length > 0) yield buf
    }
  }
}
