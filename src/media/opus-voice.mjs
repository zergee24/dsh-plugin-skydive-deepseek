import os from 'node:os'
import OpusScript from 'opusscript'

const FRAME_MS = 20
const IS_LITTLE_ENDIAN = os.endianness() === 'LE'

function toInt16View(input) {
  if (input instanceof Int16Array) return input
  const buf = Buffer.isBuffer(input)
    ? input
    : input instanceof Uint8Array
      ? Buffer.from(input.buffer, input.byteOffset, input.byteLength)
      : Buffer.alloc(0)
  const samples = Math.floor(buf.length / 2)
  const out = new Int16Array(samples)
  for (let i = 0; i < samples; i += 1) {
    out[i] = buf.readInt16LE(i * 2)
  }
  return out
}

function int16ToBufferLE(samples) {
  if (IS_LITTLE_ENDIAN) {
    return Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength)
  }
  const buf = Buffer.allocUnsafe(samples.length * 2)
  for (let i = 0; i < samples.length; i += 1) {
    buf.writeInt16LE(samples[i], i * 2)
  }
  return buf
}

/**
 * Encode mono 16-bit PCM samples as a standard 44-byte RIFF/WAVE Buffer.
 */
export function encodeWavPcm16Mono(pcm16, sampleRate = 16000) {
  let dataBuf
  if (pcm16 instanceof Int16Array) {
    dataBuf = int16ToBufferLE(pcm16)
  } else if (Buffer.isBuffer(pcm16)) {
    const evenLen = pcm16.length - (pcm16.length % 2)
    dataBuf = evenLen === pcm16.length ? pcm16 : pcm16.subarray(0, evenLen)
  } else if (pcm16 instanceof Uint8Array) {
    const evenLen = pcm16.byteLength - (pcm16.byteLength % 2)
    dataBuf = Buffer.from(pcm16.buffer, pcm16.byteOffset, evenLen)
  } else {
    dataBuf = Buffer.alloc(0)
  }

  const rate = Number.isInteger(sampleRate) && sampleRate > 0 ? sampleRate : 16000
  const channels = 1
  const bitsPerSample = 16
  const blockAlign = (channels * bitsPerSample) / 8
  const byteRate = rate * blockAlign
  const dataSize = dataBuf.length

  const header = Buffer.allocUnsafe(44)
  header.write('RIFF', 0, 4, 'ascii')
  header.writeUInt32LE(36 + dataSize, 4)
  header.write('WAVE', 8, 4, 'ascii')
  header.write('fmt ', 12, 4, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20) // PCM
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(rate, 24)
  header.writeUInt32LE(byteRate, 28)
  header.writeUInt16LE(blockAlign, 32)
  header.writeUInt16LE(bitsPerSample, 34)
  header.write('data', 36, 4, 'ascii')
  header.writeUInt32LE(dataSize, 40)

  return Buffer.concat([header, dataBuf])
}

/**
 * Downsample 48 kHz mono PCM16 to 16 kHz mono PCM16 using 3:1 box averaging.
 */
export function downsample48kTo16k(pcm48kInt16) {
  const src = toInt16View(pcm48kInt16)
  const outLen = Math.floor(src.length / 3)
  const out = new Int16Array(outLen)
  for (let i = 0; i < outLen; i += 1) {
    const j = i * 3
    out[i] = Math.round((src[j] + src[j + 1] + src[j + 2]) / 3)
  }
  return out
}

/**
 * Upsample 24 kHz mono PCM16 to 48 kHz mono PCM16 using 2x linear interpolation.
 */
export function upsample24kTo48k(pcm24kInt16) {
  const src = toInt16View(pcm24kInt16)
  const outLen = src.length * 2
  const out = new Int16Array(outLen)
  for (let i = 0; i < src.length; i += 1) {
    const s0 = src[i]
    const s1 = i + 1 < src.length ? src[i + 1] : s0
    out[i * 2] = s0
    out[i * 2 + 1] = Math.round((s0 + s1) / 2)
  }
  return out
}

/**
 * Returns true for empty or <= 3-byte Opus DTX/silence keepalive packets (e.g. 0xF8 0xFF 0xFE).
 */
export function isOpusSilenceKeepalive(payload) {
  return !payload || payload.length <= 3
}

function computeRmsAndZcr(pcm) {
  const n = pcm.length
  if (n === 0) return { rms: 0, zcr: 0 }
  let sumSq = 0
  let crossings = 0
  let prev = pcm[0]
  sumSq += prev * prev
  for (let i = 1; i < n; i += 1) {
    const s = pcm[i]
    sumSq += s * s
    if ((s >= 0 && prev < 0) || (s < 0 && prev >= 0)) crossings += 1
    prev = s
  }
  return {
    rms: Math.sqrt(sumSq / n),
    zcr: n > 1 ? crossings / (n - 1) : 0,
  }
}

/**
 * Pure JS/WASM full-duplex WebRTC Opus voice pipeline:
 * - Lazy opusscript codec init (zero overhead on silent sessions)
 * - Adaptive RMS + ZCR VAD with pre-roll ring buffer and utterance segmentation
 * - < 60ms barge-in interrupting active TTS playback
 * - 24 kHz PCM16LE -> 48 kHz Opus 20ms RTP pacing
 */
export class OpusVoicePipeline {
  #sampleRate
  #channels
  #frameSamples
  #vadRmsThreshold
  #vadNoiseMultiplier
  #vadHysteresisRatio
  #vadBargeInMultiplier
  #vadNoiseAlphaDown
  #vadNoiseAlphaUp
  #vadMaxNoiseFloor
  #minSpeechFrames
  #bargeInFrames
  #silenceEndFrames
  #preRollFrames
  #maxUtteranceMs
  #bargeInEnabled
  #onSpeechStart
  #onBargeIn
  #onUtterance
  #onOutboundRtp
  #onError

  #decoder = null
  #encoder = null
  #closed = false
  #inSpeech = false
  #voicedStreak = 0
  #silenceStreak = 0
  #noiseFloorRms = null
  #utteranceVoicedFrames = 0
  #preRoll = []
  #utteranceFrames = []

  #ttsGen = 0
  #speaking = false
  #activeSleepCancel = null

  #rxPackets = 0
  #rxSpeechFrames = 0
  #utterances = 0
  #droppedShortUtterances = 0
  #bargeIns = 0
  #ttsUtterances = 0
  #txPackets = 0

  constructor({
    sampleRate = 48000,
    channels = 1,
    vadRmsThreshold = 1800,
    vadNoiseMultiplier = 2.6,
    vadHysteresisRatio = 0.72,
    vadBargeInMultiplier = 1.6,
    vadNoiseAlphaDown = 0.08,
    vadNoiseAlphaUp = 0.015,
    vadMaxNoiseFloor = 6000,
    minSpeechFrames = 6,
    bargeInFrames = 3,
    silenceEndFrames = 28,
    preRollFrames = 10,
    maxUtteranceMs = 15000,
    bargeInEnabled = true,
    onSpeechStart = null,
    onBargeIn = null,
    onUtterance = null,
    onOutboundRtp = null,
    onError = null,
  } = {}) {
    this.#sampleRate = Number.isInteger(sampleRate) && sampleRate > 0 ? sampleRate : 48000
    this.#channels = Number.isInteger(channels) && channels > 0 ? channels : 1
    this.#frameSamples = Math.round((this.#sampleRate * FRAME_MS) / 1000)
    this.#vadRmsThreshold = Number.isFinite(vadRmsThreshold) && vadRmsThreshold >= 0 ? vadRmsThreshold : 1800
    this.#vadNoiseMultiplier = Number.isFinite(vadNoiseMultiplier) && vadNoiseMultiplier >= 0 ? vadNoiseMultiplier : 2.6
    this.#vadHysteresisRatio = Number.isFinite(vadHysteresisRatio) && vadHysteresisRatio > 0 ? vadHysteresisRatio : 0.72
    this.#vadBargeInMultiplier = Number.isFinite(vadBargeInMultiplier) && vadBargeInMultiplier >= 1 ? vadBargeInMultiplier : 1.6
    this.#vadNoiseAlphaDown = Number.isFinite(vadNoiseAlphaDown) && vadNoiseAlphaDown > 0 && vadNoiseAlphaDown <= 1 ? vadNoiseAlphaDown : 0.08
    this.#vadNoiseAlphaUp = Number.isFinite(vadNoiseAlphaUp) && vadNoiseAlphaUp > 0 && vadNoiseAlphaUp <= 1 ? vadNoiseAlphaUp : 0.015
    this.#vadMaxNoiseFloor = Number.isFinite(vadMaxNoiseFloor) && vadMaxNoiseFloor >= 0 ? vadMaxNoiseFloor : 6000
    this.#minSpeechFrames = Number.isInteger(minSpeechFrames) && minSpeechFrames >= 1 ? minSpeechFrames : 6
    this.#bargeInFrames = Number.isInteger(bargeInFrames) && bargeInFrames >= 1 ? bargeInFrames : 3
    this.#silenceEndFrames = Number.isInteger(silenceEndFrames) && silenceEndFrames >= 1 ? silenceEndFrames : 28
    this.#preRollFrames = Number.isInteger(preRollFrames) && preRollFrames >= 0 ? preRollFrames : 10
    this.#maxUtteranceMs = Number.isFinite(maxUtteranceMs) && maxUtteranceMs > 0 ? maxUtteranceMs : 15000
    this.#bargeInEnabled = Boolean(bargeInEnabled)
    this.#onSpeechStart = onSpeechStart
    this.#onBargeIn = onBargeIn
    this.#onUtterance = onUtterance
    this.#onOutboundRtp = onOutboundRtp
    this.#onError = onError
  }

  #computeOnsetThreshold() {
    return Math.max(this.#vadRmsThreshold, (this.#noiseFloorRms ?? 0) * this.#vadNoiseMultiplier)
  }

  get stats() {
    return {
      voiceReady: !this.#closed && typeof OpusScript === 'function',
      rxPackets: this.#rxPackets,
      rxSpeechFrames: this.#rxSpeechFrames,
      utterances: this.#utterances,
      droppedShortUtterances: this.#droppedShortUtterances,
      noiseFloorRms: this.#noiseFloorRms === null ? 0 : Math.round(this.#noiseFloorRms * 100) / 100,
      effectiveVadThreshold: Math.round(this.#computeOnsetThreshold() * 100) / 100,
      bargeIns: this.#bargeIns,
      ttsUtterances: this.#ttsUtterances,
      txPackets: this.#txPackets,
      speaking: this.#speaking,
    }
  }

  #ensureDecoder() {
    if (this.#closed) return null
    if (!this.#decoder) {
      this.#decoder = new OpusScript(this.#sampleRate, this.#channels, OpusScript.Application.VOIP)
    }
    return this.#decoder
  }

  #ensureEncoder() {
    if (this.#closed) return null
    if (!this.#encoder) {
      this.#encoder = new OpusScript(this.#sampleRate, this.#channels, OpusScript.Application.VOIP)
    }
    return this.#encoder
  }

  #updateNoiseFloor(rms) {
    if (this.#inSpeech || this.#speaking) return
    if (this.#noiseFloorRms === null) {
      if (rms < this.#vadRmsThreshold * 2.0) {
        this.#noiseFloorRms = Math.min(rms, this.#vadRmsThreshold * 1.2, this.#vadMaxNoiseFloor)
      }
      return
    }
    const ceiling = Math.max(this.#vadRmsThreshold * 2.0, this.#noiseFloorRms * 2.0)
    if (rms < ceiling) {
      const alpha = rms < this.#noiseFloorRms ? this.#vadNoiseAlphaDown : this.#vadNoiseAlphaUp
      const updated = this.#noiseFloorRms * (1 - alpha) + rms * alpha
      this.#noiseFloorRms = Math.max(0, Math.min(this.#vadMaxNoiseFloor, updated))
    }
  }

  #isVoicedFrame(pcm) {
    const { rms, zcr } = computeRmsAndZcr(pcm)
    this.#updateNoiseFloor(rms)
    const onsetThreshold = this.#computeOnsetThreshold()
    let requiredRms = onsetThreshold
    if (this.#speaking) {
      requiredRms = onsetThreshold * this.#vadBargeInMultiplier
    } else if (this.#inSpeech) {
      requiredRms = onsetThreshold * this.#vadHysteresisRatio
    }
    return rms >= requiredRms && zcr >= 0.005 && zcr <= 0.40
  }

  #flushUtterance() {
    const frames = this.#utteranceFrames
    const voicedFrames = this.#utteranceVoicedFrames
    this.#utteranceFrames = []
    this.#utteranceVoicedFrames = 0
    this.#inSpeech = false
    this.#voicedStreak = 0
    this.#silenceStreak = 0
    if (frames.length === 0) return
    if (voicedFrames < this.#minSpeechFrames) {
      this.#droppedShortUtterances += 1
      return
    }

    let totalSamples = 0
    for (const f of frames) totalSamples += f.length
    const pcm48k = new Int16Array(totalSamples)
    let offset = 0
    for (const f of frames) {
      pcm48k.set(f, offset)
      offset += f.length
    }

    const durationMs = Math.round((totalSamples / this.#sampleRate) * 1000)
    const pcm16k = this.#sampleRate === 48000 ? downsample48kTo16k(pcm48k) : pcm48k
    const wav = encodeWavPcm16Mono(pcm16k, this.#sampleRate === 48000 ? 16000 : this.#sampleRate)
    this.#utterances += 1
    try {
      this.#onUtterance?.({ wav, durationMs })
    } catch (err) {
      this.#onError?.(err)
    }
  }

  pushRtpPayload(payload) {
    if (this.#closed) return false
    const buf = Buffer.isBuffer(payload)
      ? payload
      : payload instanceof Uint8Array
        ? Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength)
        : null
    if (isOpusSilenceKeepalive(buf)) {
      if (this.#inSpeech) {
        // Count DTX silence keepalives toward end-of-utterance so speech ends promptly without Opus decode.
        this.#utteranceFrames.push(new Int16Array(this.#frameSamples))
        this.#silenceStreak += 1
        const durationMs = this.#utteranceFrames.length * FRAME_MS
        if (this.#silenceStreak >= this.#silenceEndFrames || durationMs >= this.#maxUtteranceMs) {
          this.#flushUtterance()
        }
      }
      return false
    }

    let decoded
    try {
      const decoder = this.#ensureDecoder()
      if (!decoder) return false
      decoded = decoder.decode(buf)
    } catch (err) {
      this.#onError?.(err)
      return false
    }

    this.#rxPackets += 1
    const pcm = toInt16View(decoded)
    const isVoiced = this.#isVoicedFrame(pcm)
    if (isVoiced) this.#rxSpeechFrames += 1

    if (!this.#inSpeech) {
      this.#preRoll.push(pcm)
      const maxKeep = Math.max(this.#preRollFrames, this.#bargeInFrames)
      if (this.#preRoll.length > maxKeep) {
        this.#preRoll.splice(0, this.#preRoll.length - maxKeep)
      }

      if (isVoiced) {
        this.#voicedStreak += 1
        if (this.#voicedStreak >= this.#bargeInFrames) {
          this.#inSpeech = true
          this.#silenceStreak = 0
          this.#utteranceVoicedFrames = this.#voicedStreak
          this.#utteranceFrames = this.#preRoll
          this.#preRoll = []

          let bargeIn = false
          if (this.#speaking && this.#bargeInEnabled) {
            bargeIn = this.interrupt()
            if (bargeIn) {
              this.#bargeIns += 1
              try {
                this.#onBargeIn?.()
              } catch (err) {
                this.#onError?.(err)
              }
            }
          }

          try {
            this.#onSpeechStart?.({ bargeIn })
          } catch (err) {
            this.#onError?.(err)
          }
        }
      } else {
        this.#voicedStreak = 0
      }
      return true
    }

    // Currently inside an active utterance
    this.#utteranceFrames.push(pcm)
    if (isVoiced) {
      this.#silenceStreak = 0
      this.#utteranceVoicedFrames += 1
    } else {
      this.#silenceStreak += 1
    }

    const durationMs = this.#utteranceFrames.length * FRAME_MS
    if (this.#silenceStreak >= this.#silenceEndFrames || durationMs >= this.#maxUtteranceMs) {
      this.#flushUtterance()
    }
    return true
  }

  #sleepCancelable(ms, gen, signal) {
    if (ms <= 0 || this.#closed || gen !== this.#ttsGen || signal?.aborted) {
      return Promise.resolve()
    }
    return new Promise(resolve => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        if (this.#activeSleepCancel === finish) this.#activeSleepCancel = null
        if (signal) signal.removeEventListener('abort', finish)
        resolve()
      }
      const timer = setTimeout(finish, ms)
      timer.unref?.()
      this.#activeSleepCancel = finish
      if (signal) signal.addEventListener('abort', finish, { once: true })
    })
  }

  async speakPcm24k(source, { signal, frameMs = FRAME_MS } = {}) {
    if (this.#closed || signal?.aborted || !source) {
      return { interrupted: true, packetsSent: 0 }
    }
    if (this.#speaking) {
      this.interrupt()
    }

    const gen = ++this.#ttsGen
    this.#speaking = true
    this.#ttsUtterances += 1

    const encoder = this.#ensureEncoder()
    if (!encoder) {
      if (this.#ttsGen === gen) this.#speaking = false
      return { interrupted: true, packetsSent: 0 }
    }

    const frameSamples = this.#frameSamples
    let pendingByte = null
    let pending48k = new Int16Array(0)
    let packetsSent = 0
    const paceMs = Number.isFinite(frameMs) && frameMs > 0 ? frameMs : 0

    const isCanceled = () => this.#closed || gen !== this.#ttsGen || Boolean(signal?.aborted)

    const emitQueued = async (flushFinal) => {
      let offset = 0
      while (offset + frameSamples <= pending48k.length) {
        if (isCanceled()) return false
        const slice = pending48k.subarray(offset, offset + frameSamples)
        offset += frameSamples
        const encoded = encoder.encode(int16ToBufferLE(slice), frameSamples)
        if (isCanceled()) return false
        this.#txPackets += 1
        packetsSent += 1
        try {
          this.#onOutboundRtp?.(Buffer.from(encoded), { timestampIncrement: frameSamples })
        } catch (err) {
          this.#onError?.(err)
        }
        if (paceMs > 0 && (offset + frameSamples <= pending48k.length || flushFinal)) {
          await this.#sleepCancelable(paceMs, gen, signal)
          if (isCanceled()) return false
        }
      }
      pending48k = offset > 0 ? pending48k.slice(offset) : pending48k

      if (flushFinal && pending48k.length > 0) {
        if (isCanceled()) return false
        const padded = new Int16Array(frameSamples)
        padded.set(pending48k)
        pending48k = new Int16Array(0)
        const encoded = encoder.encode(int16ToBufferLE(padded), frameSamples)
        if (isCanceled()) return false
        this.#txPackets += 1
        packetsSent += 1
        try {
          this.#onOutboundRtp?.(Buffer.from(encoded), { timestampIncrement: frameSamples })
        } catch (err) {
          this.#onError?.(err)
        }
      }
      return true
    }

    const pushChunk = async (raw) => {
      if (!raw || raw.length === 0 || isCanceled()) return !isCanceled()
      let buf = Buffer.isBuffer(raw)
        ? raw
        : raw instanceof Uint8Array
          ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength)
          : Buffer.from(raw)
      if (pendingByte !== null) {
        buf = Buffer.concat([Buffer.from([pendingByte]), buf])
        pendingByte = null
      }
      if (buf.length % 2 === 1) {
        pendingByte = buf[buf.length - 1]
        buf = buf.subarray(0, buf.length - 1)
      }
      if (buf.length === 0) return true

      const upsampled = upsample24kTo48k(buf)
      if (pending48k.length === 0) {
        pending48k = upsampled
      } else {
        const merged = new Int16Array(pending48k.length + upsampled.length)
        merged.set(pending48k, 0)
        merged.set(upsampled, pending48k.length)
        pending48k = merged
      }
      return emitQueued(false)
    }

    try {
      if (Buffer.isBuffer(source) || source instanceof Uint8Array) {
        if (await pushChunk(source)) {
          await emitQueued(true)
        }
      } else if (typeof source[Symbol.asyncIterator] === 'function' || typeof source[Symbol.iterator] === 'function') {
        for await (const chunk of source) {
          if (isCanceled()) break
          if (!(await pushChunk(chunk))) break
        }
        if (!isCanceled()) {
          await emitQueued(true)
        }
      } else {
        throw new TypeError('speakPcm24k source must be a Buffer/Uint8Array or AsyncIterable<Uint8Array>')
      }
    } catch (err) {
      if (!isCanceled()) {
        this.#onError?.(err)
      }
    } finally {
      if (this.#ttsGen === gen) {
        this.#speaking = false
        this.#activeSleepCancel = null
      }
    }

    return { interrupted: isCanceled(), packetsSent }
  }

  interrupt() {
    const wasSpeaking = this.#speaking
    this.#ttsGen += 1
    this.#speaking = false
    if (this.#activeSleepCancel) {
      const cancel = this.#activeSleepCancel
      this.#activeSleepCancel = null
      cancel()
    }
    return wasSpeaking
  }

  close() {
    if (this.#closed) return
    this.#closed = true
    this.interrupt()
    this.#preRoll = []
    this.#utteranceFrames = []
    this.#utteranceVoicedFrames = 0
    if (this.#decoder) {
      try { this.#decoder.delete() } catch {}
      this.#decoder = null
    }
    if (this.#encoder) {
      try { this.#encoder.delete() } catch {}
      this.#encoder = null
    }
  }
}
