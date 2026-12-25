import { randomUUID } from 'node:crypto'
import http from 'node:http'
import { MediaStreamTrack, RTCPeerConnection, RtpHeader, RtpPacket, useH264, useOPUS } from 'werift'
import { extractForbiddenTargets, extractUiHints, WorkingMemory } from '../brain/context-manager.mjs'
import { DeepSeekBrain } from '../brain/deepseek-brain.mjs'
import { classifyVoiceTranscript, DeepSeekSpeechClient } from '../brain/deepseek-speech.mjs'
import { DualBrainController } from '../brain/dual-brain.mjs'
import { validateConfig } from '../config.mjs'
import {
  decodeH264KeyframeToJpeg,
  FrameStore,
  PersistentH264Decoder,
  resolveFfmpegPath,
} from '../media/frame-decoder.mjs'
import { StagnationTracker } from '../media/frame-diff.mjs'
import { H264Depacketizer } from '../media/h264-depacketizer.mjs'
import { OpusVoicePipeline } from '../media/opus-voice.mjs'
import {
  applySafetyPolicyWithReport,
  buildAudioClear,
  buildClearAnnotations,
  buildComputerCommands,
  buildError,
  buildHandshakeResponse,
  buildInputAccepted,
  buildSafetyFinished,
  buildSessionClosed,
  buildSessionCreated,
  buildStatusLabel,
  buildTaskActivate,
  buildTaskFinish,
  compileActionToSkydiveCommand,
  hasValidH264VideoAnswer,
  isTerminalCommand,
  parseClientEvent,
  parseHandshakeRequest,
} from '../protocol/skydive.mjs'

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason || new Error('Aborted'))
    }
    if (signal) {
      if (signal.aborted) {
        clearTimeout(timer)
        reject(signal.reason || new Error('Aborted'))
      } else {
        signal.addEventListener('abort', onAbort, { once: true })
      }
    }
  })
}

function readRequestBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', chunk => {
      total += chunk.length
      if (total > maxBytes) {
        reject(new Error('Request body exceeds limit'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  })
  res.end(body)
}

function waitForIceGathering(pc, timeoutMs = 2500, candidateSettleMs = 150) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve()
  if (pc.localDescription?.sdp?.includes('\na=candidate:') || pc.localDescription?.sdp?.startsWith('a=candidate:')) {
    return new Promise(resolve => setTimeout(resolve, Math.min(candidateSettleMs, timeoutMs)))
  }
  return new Promise(resolve => {
    let done = false
    let settleTimer = null
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (settleTimer) clearTimeout(settleTimer)
      resolve()
    }
    const timer = setTimeout(finish, timeoutMs)
    pc.iceGatheringStateChange?.subscribe?.(state => {
      if (state === 'complete') finish()
    })
    // Once at least one local candidate arrives, settle quickly instead of waiting the full timeout.
    pc.onIceCandidate?.subscribe?.(candidate => {
      if (!done && candidate && !settleTimer) {
        settleTimer = setTimeout(finish, Math.min(candidateSettleMs, timeoutMs))
      }
    })
  })
}

export class SkydiveBridgeServer {
  #server = null
  #sessions = new Map()
  #listeningPort = 0
  #stats = {
    handshakes: 0,
    framesReceived: 0,
    keyframesDecoded: 0,
    framesDropped: 0,
    framesCoalesced: 0,
    turnsExecuted: 0,
    commandsSent: 0,
    commandAcks: 0,
    errors: 0,
    system1Turns: 0,
    system2Turns: 0,
    escalations: 0,
    stagnations: 0,
    compactions: 0,
    llmCompactions: 0,
    deterministicCompactions: 0,
    voiceUtterances: 0,
    voiceIgnored: 0,
    voiceBargeIns: 0,
    voiceTtsCount: 0,
    totalDecodeMs: 0,
    totalSystem1Ms: 0,
    totalSystem2Ms: 0,
    lastDecodeMs: null,
    lastModelMs: null,
    lastFrameDims: null,
  }

  constructor({ ctx = null, config = {}, modelFn = null, fetchImpl = globalThis.fetch, speechClient = null, onEvent = null } = {}) {
    const validated = validateConfig(config)
    if (validated.issues) {
      throw new Error(`Invalid SkydiveBridgeServer config: ${validated.issues.map(i => i.message).join('; ')}`)
    }
    this.ctx = ctx
    this.config = validated.value
    this.ffmpegPath = resolveFfmpegPath(this.config.ffmpegPath)
    this.brain = new DeepSeekBrain({ ctx, config: this.config, modelFn, fetchImpl })
    this.speechClient = speechClient || new DeepSeekSpeechClient({ ctx, config: this.config, fetchImpl })
    this.onEvent = typeof onEvent === 'function' ? onEvent : null
  }

  get running() {
    return this.#server !== null
  }

  get port() {
    return this.#listeningPort
  }

  get url() {
    if (!this.#server) return null
    return `http://${this.config.host}:${this.#listeningPort}`
  }

  get sdUrl() {
    const u = this.url
    return u ? `${u}/realtime/sd` : null
  }

  status() {
    let routeInfo = null
    try {
      const sel = this.brain.selectChannel()
      routeInfo = { channel: sel.channel, model: sel.model }
    } catch (err) {
      routeInfo = { channel: 'unavailable', error: err.message }
    }
    const avgDecodeMs = this.#stats.keyframesDecoded > 0
      ? Math.round((this.#stats.totalDecodeMs / this.#stats.keyframesDecoded) * 100) / 100
      : null
    const avgSystem1Ms = this.#stats.system1Turns > 0
      ? Math.round((this.#stats.totalSystem1Ms / this.#stats.system1Turns) * 100) / 100
      : null
    const avgSystem2Ms = this.#stats.system2Turns > 0
      ? Math.round((this.#stats.totalSystem2Ms / this.#stats.system2Turns) * 100) / 100
      : null
    let compactions = this.#stats.compactions
    let llmCompactions = this.#stats.llmCompactions
    let deterministicCompactions = this.#stats.deterministicCompactions
    let framesDropped = this.#stats.framesDropped
    let framesCoalesced = this.#stats.framesCoalesced
    let voiceUtterances = this.#stats.voiceUtterances
    const voiceIgnored = this.#stats.voiceIgnored
    let voiceBargeIns = this.#stats.voiceBargeIns
    let voiceTtsCount = this.#stats.voiceTtsCount
    let voiceNoiseFloorRms = null
    let voiceEffectiveThreshold = null
    for (const s of this.#sessions.values()) {
      const ds = s.dualBrain?.stats
      if (ds) {
        compactions += ds.compactions || 0
        llmCompactions += ds.llmCompactions || 0
        deterministicCompactions += ds.deterministicCompactions || 0
      }
      const dec = s.streamDecoder?.stats
      if (dec) {
        framesDropped += dec.framesDropped || 0
        framesCoalesced += dec.framesCoalesced || 0
      }
      const vs = s.voice?.stats
      if (vs) {
        voiceUtterances += vs.utterances || 0
        voiceBargeIns += vs.bargeIns || 0
        voiceTtsCount += vs.ttsUtterances || 0
        if (voiceNoiseFloorRms === null && vs.noiseFloorRms != null) {
          voiceNoiseFloorRms = vs.noiseFloorRms
        }
        if (voiceEffectiveThreshold === null && vs.effectiveVadThreshold != null) {
          voiceEffectiveThreshold = vs.effectiveVadThreshold
        }
      }
    }
    return {
      running: this.running,
      url: this.url,
      sdUrl: this.sdUrl,
      ffmpegPath: this.ffmpegPath || null,
      activeSessions: this.#sessions.size,
      route: routeInfo,
      safetyMode: this.config.safetyMode,
      coordSpace: this.config.coordSpace,
      decoderMode: this.config.decoderMode,
      apiTransport: this.brain.lastTransport || 'unknown',
      framesDropped,
      framesCoalesced,
      voiceEnabled: this.config.voiceEnabled,
      voiceUtterances,
      voiceIgnored,
      voiceBargeIns,
      voiceTtsCount,
      voiceNoiseFloorRms,
      voiceEffectiveThreshold,
      system1Turns: this.#stats.system1Turns,
      system2Turns: this.#stats.system2Turns,
      escalations: this.#stats.escalations,
      stagnations: this.#stats.stagnations,
      compactions,
      llmCompactions,
      deterministicCompactions,
      avgSystem1Ms,
      avgSystem2Ms,
      avgDecodeMs,
      stats: {
        ...this.#stats,
        framesDropped,
        framesCoalesced,
        voiceUtterances,
        voiceIgnored,
        voiceBargeIns,
        voiceTtsCount,
        voiceNoiseFloorRms,
        voiceEffectiveThreshold,
        compactions,
        llmCompactions,
        deterministicCompactions,
        avgDecodeMs,
        avgSystem1Ms,
        avgSystem2Ms,
      },
      sessions: Array.from(this.#sessions.values()).map(s => ({
        id: s.id,
        model: s.model,
        speed: s.speed,
        decoderMode: s.decoderMode,
        dcOpen: Boolean(s.dc && s.dc.readyState === 'open'),
        framesReceived: s.framesReceived,
        keyframesDecoded: s.keyframesDecoded,
        turns: s.turns,
        lastFrameDims: s.frames.latest ? { width: s.frames.latest.width, height: s.frames.latest.height } : null,
        lastError: s.lastError,
      })),
    }
  }

  async start() {
    if (this.#server) return this.status()
    const server = http.createServer((req, res) => {
      this.#handleHttp(req, res).catch(err => {
        this.#stats.errors += 1
        this.#emit({ type: 'error', error: err.message })
        if (!res.headersSent) {
          sendJson(res, 500, { error: { code: 'internal_error', message: err.message } })
        }
      })
    })
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.config.port, this.config.host, () => {
        server.off('error', reject)
        resolve()
      })
    })
    this.#server = server
    const addr = server.address()
    this.#listeningPort = typeof addr === 'object' && addr ? addr.port : this.config.port
    this.#emit({ type: 'server.started', url: this.url, sdUrl: this.sdUrl })
    return this.status()
  }

  async stop() {
    const closing = Array.from(this.#sessions.values())
    this.#sessions.clear()
    for (const session of closing) {
      await this.#closeSession(session, 'server_stopped')
    }
    if (this.#server) {
      const server = this.#server
      this.#server = null
      this.#listeningPort = 0
      await new Promise(resolve => server.close(() => resolve()))
    }
    this.#emit({ type: 'server.stopped' })
    return this.status()
  }

  #emit(event) {
    if (this.onEvent) {
      try { this.onEvent(event) } catch {}
    }
  }

  async #handleHttp(req, res) {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
    if (req.method === 'GET' && reqUrl.pathname === '/health') {
      sendJson(res, 200, { ok: true, ...this.status() })
      return
    }
    if (req.method === 'POST' && reqUrl.pathname === '/realtime/sd') {
      if (this.config.authToken) {
        const auth = String(req.headers.authorization || '')
        if (auth !== `Bearer ${this.config.authToken}`) {
          sendJson(res, 401, { error: { code: 'unauthorized', message: 'Invalid bearer token' } })
          return
        }
      }
      const raw = await readRequestBody(req)
      const parsed = parseHandshakeRequest(raw)
      if (parsed.error) {
        sendJson(res, 400, { error: { code: 'bad_request', message: parsed.error } })
        return
      }
      const session = await this.#createWebRtcSession(parsed)
      this.#stats.handshakes += 1
      this.#emit({ type: 'handshake.created', sessionId: session.id, model: session.model })
      // dsh-Go SkydiveProtocol.kt strictly requires HTTP 201 Created!
      sendJson(res, 201, buildHandshakeResponse(session.id, session.answerSdp))
      return
    }
    sendJson(res, 404, { error: { code: 'not_found', message: `${req.method} ${reqUrl.pathname}` } })
  }

  async #createWebRtcSession({ offerSdp, model, computer, speed = 'fast', reasoningEffort = 'low', drawingSupported = [], commandExtensions = [] }) {
    const sessionId = `sd_${randomUUID().replaceAll('-', '').slice(0, 16)}`
    const pc = new RTCPeerConnection({
      codecs: {
        video: [useH264()],
        audio: [useOPUS()],
      },
    })

    const session = {
      id: sessionId,
      model: model || this.config.model,
      computer,
      speed,
      reasoningEffort,
      drawingSupported,
      commandExtensions,
      decoderMode: this.config.decoderMode,
      pc,
      dc: null,
      answerSdp: '',
      frames: new FrameStore(),
      memory: null,
      stagnation: new StagnationTracker({ stuckThreshold: 2 }),
      dualBrain: null,
      streamDecoder: null,
      voice: null,
      outboundAudioTrack: null,
      audioPayloadType: 111,
      audioSeq: 1,
      audioTimestamp: 960,
      audioSsrc: (Math.floor(Math.random() * 0x7fffffff) >>> 0) || 0x10203040,
      ttsAbort: null,
      videoReceiver: null,
      videoSsrc: null,
      depacketizer: null,
      decoding: false,
      pendingDecodeUnit: null,
      batchSeq: 0,
      taskSeq: 0,
      activeHudLabel: false,
      turns: 0,
      framesReceived: 0,
      keyframesDecoded: 0,
      lastError: null,
      activeAbort: null,
      sessionAbort: new AbortController(),
      pendingAcks: new Map(),
      closed: false,
    }

    const requestKeyframe = () => {
      if (session.closed) return
      const rx = session.videoReceiver
      const ssrc = session.videoSsrc
      if (rx && ssrc != null && typeof rx.sendRtcpPLI === 'function') {
        try { rx.sendRtcpPLI(ssrc) } catch {}
      }
    }
    session.requestKeyframe = requestKeyframe

    const recordDecodedFrame = (decoded) => {
      if (session.closed) return
      const stored = session.frames.update(decoded)
      session.keyframesDecoded += 1
      this.#stats.keyframesDecoded += 1
      this.#stats.totalDecodeMs += decoded.decodeMs || 0
      this.#stats.lastDecodeMs = decoded.decodeMs
      this.#stats.lastFrameDims = { width: decoded.width, height: decoded.height }
      this.#emit({
        type: 'frame.decoded',
        sessionId: session.id,
        seq: stored.seq,
        width: stored.width,
        height: stored.height,
        decodeMs: stored.decodeMs,
      })
    }

    const processDecodeOneshot = async (unit) => {
      if (session.closed) return
      if (session.decoding) {
        if (unit.isKeyframe) session.pendingDecodeUnit = unit
        return
      }
      session.decoding = true
      try {
        const decoded = await decodeH264KeyframeToJpeg(unit.annexB, {
          ffmpegPath: this.ffmpegPath,
          timeoutMs: 4000,
        })
        recordDecodedFrame(decoded)
      } catch (err) {
        session.lastError = err.message
        this.#stats.errors += 1
        this.#emit({ type: 'frame.decode_error', sessionId: session.id, error: err.message })
      } finally {
        session.decoding = false
        const queued = session.pendingDecodeUnit
        session.pendingDecodeUnit = null
        if (queued && !session.closed) {
          processDecodeOneshot(queued)
        }
      }
    }

    if (this.config.decoderMode === 'stream' && this.ffmpegPath) {
      session.streamDecoder = new PersistentH264Decoder({
        ffmpegPath: this.ffmpegPath,
        maxWidth: speed === 'ultrafast' ? 720 : 1056,
        quality: speed === 'ultrafast' ? 7 : 5,
        maxInFlight: 3,
        onFrame: decoded => recordDecodedFrame(decoded),
        onError: err => {
          session.lastError = err?.message || String(err)
          this.#stats.errors += 1
          this.#emit({ type: 'frame.decode_error', sessionId: session.id, error: session.lastError })
        },
        onNeedKeyframe: () => requestKeyframe(),
      })
    } else if (this.config.decoderMode === 'stream') {
      session.decoderMode = 'oneshot'
    }

    session.dualBrain = new DualBrainController({
      brain: this.brain,
      config: this.config,
      onBrainMode: info => {
        this.#emit({ type: 'brain.mode', sessionId: session.id, ...info })
        if (info?.escalated) {
          this.#stats.escalations += 1
          this.#sendHudLabel(session, '深度思考中...')
        }
      },
    })

    session.depacketizer = new H264Depacketizer(unit => {
      session.framesReceived += 1
      this.#stats.framesReceived += 1
      if (session.streamDecoder) {
        try {
          session.streamDecoder.pushAccessUnit(unit.annexB, {
            isKeyframe: unit.isKeyframe,
            hasSps: unit.hasSps,
            hasPps: unit.hasPps,
          })
          return
        } catch (err) {
          session.lastError = err.message
          this.#stats.errors += 1
          this.#emit({ type: 'frame.decode_error', sessionId: session.id, error: err.message })
        }
      }
      if (unit.isKeyframe && (unit.hasSps && unit.hasPps || session.frames.latest)) {
        processDecodeOneshot(unit)
      } else if (unit.isKeyframe && !session.frames.latest) {
        // Need SPS/PPS before decoding IDR
        requestKeyframe()
      }
    })

    if (this.config.voiceEnabled) {
      session.voice = new OpusVoicePipeline({
        vadRmsThreshold: this.config.vadRmsThreshold,
        vadNoiseMultiplier: this.config.vadNoiseMultiplier,
        minSpeechFrames: this.config.vadMinSpeechFrames,
        bargeInEnabled: this.config.bargeInEnabled,
        onSpeechStart: info => {
          this.#emit({ type: 'voice.speech_start', sessionId: session.id, ...info })
        },
        onBargeIn: () => {
          session.ttsAbort?.abort(new Error('barge_in'))
          this.#sendDc(session, buildAudioClear())
          this.#emit({ type: 'voice.barge_in', sessionId: session.id })
        },
        onUtterance: ({ wav, durationMs }) => {
          this.#handleVoiceUtterance(session, wav, durationMs).catch(err => {
            if (session.closed || session.sessionAbort?.signal?.aborted) return
            this.#emit({ type: 'voice.error', sessionId: session.id, error: err?.message || String(err) })
          })
        },
        onOutboundRtp: (opusBuffer, { timestampIncrement = 960 } = {}) => {
          if (session.closed || !session.outboundAudioTrack) return
          try {
            const header = new RtpHeader({
              payloadType: session.audioPayloadType,
              sequenceNumber: session.audioSeq,
              timestamp: session.audioTimestamp,
              ssrc: session.audioSsrc,
              marker: false,
            })
            session.outboundAudioTrack.writeRtp(new RtpPacket(header, opusBuffer))
            session.audioSeq = (session.audioSeq + 1) & 0xffff
            session.audioTimestamp = (session.audioTimestamp + timestampIncrement) >>> 0
          } catch {}
        },
        onError: err => {
          this.#emit({ type: 'voice.error', sessionId: session.id, error: err?.message || String(err) })
        },
      })
    }

    pc.onTrack.subscribe(track => {
      if (track.kind === 'audio') {
        if (session.voice) {
          track.onReceiveRtp.subscribe(rtpPacket => {
            if (session.closed) return
            session.voice.pushRtpPayload(rtpPacket.payload)
          })
        }
        return
      }
      if (track.kind !== 'video') return
      const transceiver = pc.getTransceivers().find(t => t.receiver?.track === track)
      session.videoReceiver = transceiver?.receiver || null
      track.onReceiveRtp.subscribe(rtpPacket => {
        if (session.closed) return
        session.videoSsrc = rtpPacket.header?.ssrc ?? session.videoSsrc
        session.depacketizer.pushPacket({
          payload: rtpPacket.payload,
          sequenceNumber: rtpPacket.header?.sequenceNumber,
          timestamp: rtpPacket.header?.timestamp,
          marker: rtpPacket.header?.marker,
        })
      })
      // Request an initial IDR keyframe once the video track is attached.
      setTimeout(() => requestKeyframe(), 100)
    })

    pc.onDataChannel.subscribe(dc => {
      if (dc.label && dc.label !== 'skydive_v1') return
      session.dc = dc
      const announce = () => {
        if (session.closed || dc.readyState !== 'open') return
        this.#sendDc(session, buildSessionCreated(session.id))
        this.#emit({ type: 'datachannel.open', sessionId: session.id, label: dc.label })
      }
      if (dc.readyState === 'open') {
        announce()
      } else {
        dc.stateChanged.subscribe(state => {
          if (state === 'open') announce()
          if (state === 'closed') {
            this.#closeSession(session, 'datachannel_closed').catch(() => {})
          }
        })
      }
      dc.onMessage.subscribe(raw => {
        const text = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8')
        this.#handleClientMessage(session, text).catch(err => {
          session.lastError = err.message
          this.#stats.errors += 1
          this.#sendDc(session, buildError('bridge_error', err.message))
        })
      })
    })

    pc.connectionStateChange.subscribe(state => {
      this.#emit({ type: 'webrtc.state', sessionId: session.id, state })
      if (state === 'failed' || state === 'closed') {
        this.#closeSession(session, `webrtc_${state}`).catch(() => {})
      }
    })

    await pc.setRemoteDescription({ type: 'offer', sdp: offerSdp })
    // CRITICAL SDP ORDER: reuse offer's audio transceiver in place BEFORE createAnswer()
    // so m=audio sendrecv -> m=video recvonly -> m=application stays exact.
    const audioTransceiver = pc.getTransceivers().find(t => t.receiver?.track?.kind === 'audio' || t.kind === 'audio')
    if (this.config.voiceEnabled && audioTransceiver) {
      const outboundAudioTrack = new MediaStreamTrack({ kind: 'audio' })
      if (typeof audioTransceiver.sender?.replaceTrack === 'function') {
        await audioTransceiver.sender.replaceTrack(outboundAudioTrack).catch(() => {})
      }
      try {
        audioTransceiver.direction = 'sendrecv'
      } catch {}
      session.outboundAudioTrack = outboundAudioTrack
      const opusCodec = audioTransceiver.codecs?.find?.(c => String(c.mimeType || '').toLowerCase() === 'audio/opus')
      if (opusCodec?.payloadType != null) {
        session.audioPayloadType = opusCodec.payloadType
      }
    }
    const answer = await pc.createAnswer()
    await pc.setLocalDescription(answer)
    await waitForIceGathering(pc, 2500)

    const finalSdp = pc.localDescription?.sdp || answer.sdp
    if (!hasValidH264VideoAnswer(finalSdp)) {
      await pc.close().catch(() => {})
      throw new Error('Generated Answer SDP does not contain active H264/90000 video')
    }
    session.answerSdp = finalSdp
    this.#sessions.set(session.id, session)
    return session
  }

  #sendDc(session, jsonString) {
    if (session.closed || !session.dc || session.dc.readyState !== 'open') return false
    try {
      session.dc.send(jsonString)
      return true
    } catch {
      return false
    }
  }

  #sendHudLabel(session, text) {
    if (!session.drawingSupported?.length || !session.drawingSupported.includes('label')) return false
    session.batchSeq += 1
    session.activeHudLabel = true
    const payload = buildComputerCommands({
      batchSeq: session.batchSeq,
      commands: [{
        commandId: `hud_${session.batchSeq}`,
        command: buildStatusLabel('dsh_think_hud', text, { x: 40, y: 60, color: '#3b82f6' }),
      }],
    })
    return this.#sendDc(session, payload)
  }

  #clearHudLabel(session) {
    if (!session.activeHudLabel) return false
    session.activeHudLabel = false
    if (!session.drawingSupported?.length) return false
    session.batchSeq += 1
    const payload = buildComputerCommands({
      batchSeq: session.batchSeq,
      commands: [{
        commandId: `clr_${session.batchSeq}`,
        command: buildClearAnnotations(),
      }],
    })
    return this.#sendDc(session, payload)
  }

  #sendTaskActivate(session, taskId, title) {
    if (!session.drawingSupported?.length) return false
    session.batchSeq += 1
    return this.#sendDc(session, buildTaskActivate(taskId, title, { batchSeq: session.batchSeq }))
  }

  #sendTaskFinish(session, taskId, title) {
    if (!session.drawingSupported?.length) return false
    session.batchSeq += 1
    return this.#sendDc(session, buildTaskFinish(taskId, title, { batchSeq: session.batchSeq }))
  }

  async #handleClientMessage(session, rawText) {
    const event = parseClientEvent(rawText)
    this.#emit({ type: 'client.event', sessionId: session.id, eventType: event.type })

    if (event.type === 'computer.command.results') {
      for (const r of event.results) {
        const cmdId = r?.command_id
        if (cmdId && session.pendingAcks.has(cmdId)) {
          const resolver = session.pendingAcks.get(cmdId)
          session.pendingAcks.delete(cmdId)
          this.#stats.commandAcks += 1
          resolver(r)
        }
      }
      return
    }

    if (event.type === 'audio_clear') {
      session.voice?.interrupt?.()
      session.ttsAbort?.abort(new Error('client_audio_clear'))
      this.#emit({ type: 'voice.audio_clear', sessionId: session.id })
      return
    }

    if (event.type === 'input.text.append') {
      this.#dispatchGoal(session, event.text, event.source || 'typed')
    }
  }

  #dispatchGoal(session, rawText, source = 'typed') {
    const rawGoal = String(rawText || '').trim()
    if (!rawGoal) return
    const { cleanGoal, uiHints } = extractUiHints(rawGoal)
    if (!session.memory) {
      session.memory = new WorkingMemory({ goal: cleanGoal || rawGoal, uiHints })
    } else {
      session.memory.steer(rawGoal)
    }
    session.stagnation?.reset?.()
    // Cancel any running turn loop before starting the new user goal.
    session.activeAbort?.abort(new Error('Superseded by new user instruction'))
    const abort = new AbortController()
    session.activeAbort = abort
    this.#sendDc(session, buildInputAccepted())
    this.#emit({ type: 'goal.started', sessionId: session.id, source })
    this.#runGoalLoop(session, cleanGoal || rawGoal, uiHints, abort.signal).catch(err => {
      if (abort.signal.aborted || session.closed) return
      session.lastError = err.message
      this.#stats.errors += 1
      this.#sendDc(session, buildError('turn_error', err.message))
      this.#emit({ type: 'turn.error', sessionId: session.id, error: err.message })
    })
  }

  async #handleVoiceUtterance(session, wav, durationMs) {
    if (session.closed || session.sessionAbort?.signal?.aborted || !this.config.voiceEnabled) return
    const rawText = await this.speechClient.transcribe(wav, { signal: session.sessionAbort.signal })
    if (session.closed || session.sessionAbort?.signal?.aborted || !this.config.voiceEnabled) return
    const verdict = classifyVoiceTranscript(rawText)
    if (verdict.kind === 'ignore') {
      this.#stats.voiceIgnored += 1
      this.#emit({
        type: 'voice.ignored',
        sessionId: session.id,
        text: rawText,
        reason: verdict.reason,
        durationMs,
      })
      return
    }
    if (verdict.kind === 'stop') {
      session.activeAbort?.abort(new Error('voice_stop'))
      session.memory?.recordCancellation?.('voice_stop')
      session.stagnation?.reset?.()
      this.#emit({ type: 'voice.stop', sessionId: session.id, text: verdict.cleanText })
      this.#speak(session, '好的，已停止')
      return
    }
    this.#emit({ type: 'voice.transcript', sessionId: session.id, text: verdict.cleanText, durationMs })
    this.#dispatchGoal(session, verdict.cleanText, 'voice')
  }

  #speak(session, text) {
    const clean = String(text || '').trim().slice(0, 160)
    if (!clean || !this.config.voiceEnabled || !this.config.voiceAutoSpeak) return
    if (!session.voice || !session.outboundAudioTrack || session.closed) return
    session.ttsAbort?.abort(new Error('superseded_tts'))
    const ttsAbort = new AbortController()
    session.ttsAbort = ttsAbort
    const pcmStream = this.speechClient.synthesizeStream(clean, {
      voice: this.config.ttsVoice,
      signal: ttsAbort.signal,
    })
    session.voice.speakPcm24k(pcmStream, { signal: ttsAbort.signal }).catch(err => {
      if (ttsAbort.signal.aborted || session.closed) return
      this.#emit({ type: 'voice.tts_error', sessionId: session.id, error: err?.message || String(err) })
    })
  }

  async #waitForAcks(session, commandIds, signal, timeoutMs = 15000) {
    if (commandIds.length === 0) return []
    return new Promise((resolve, reject) => {
      const received = new Map()
      const cleanup = () => {
        clearTimeout(timer)
        for (const id of commandIds) session.pendingAcks.delete(id)
        if (signal) signal.removeEventListener('abort', onAbort)
      }
      const finish = () => {
        cleanup()
        resolve(commandIds.map(id => received.get(id) || { command_id: id, status: 'unknown' }))
      }
      const onAbort = () => {
        cleanup()
        reject(signal.reason || new Error('Ack wait aborted'))
      }
      const timer = setTimeout(finish, timeoutMs)
      if (signal) {
        if (signal.aborted) return onAbort()
        signal.addEventListener('abort', onAbort, { once: true })
      }
      for (const id of commandIds) {
        session.pendingAcks.set(id, result => {
          received.set(id, result)
          if (received.size >= commandIds.length) finish()
        })
      }
    })
  }

  async #runGoalLoop(session, goal, uiHints, signal) {
    const history = []
    let lastFrameSeq = 0
    let lastTurnFailed = false
    let stagnation = null
    session.taskSeq += 1
    const taskId = `task_${session.taskSeq}`
    this.#sendTaskActivate(session, taskId, goal.slice(0, 60))

    const rawEffort = typeof session.computer?.reasoning_effort === 'string'
      ? session.computer.reasoning_effort
      : session.reasoningEffort

    for (let turn = 1; turn <= this.config.maxTurns; turn++) {
      signal.throwIfAborted()
      if (!session.streamDecoder || turn === 1) {
        session.requestKeyframe()
      }
      const frame = await session.frames.waitForFrame({
        afterSeq: turn === 1 ? 0 : lastFrameSeq,
        timeoutMs: this.config.frameWaitMs,
        signal,
      })
      signal.throwIfAborted()
      lastFrameSeq = frame.seq

      let plan
      if (this.brain.modelFn) {
        plan = await this.brain.planTurn({
          goal,
          frame,
          turn,
          history,
          reasoningEffort: rawEffort,
          signal,
        })
        plan.brainMode = 'system1'
        this.#stats.system1Turns += 1
        this.#stats.totalSystem1Ms += plan.latencyMs || 0
      } else {
        plan = await session.dualBrain.planStep({
          memory: session.memory,
          frame,
          turn,
          speed: session.speed,
          reasoningEffort: session.reasoningEffort,
          stagnation,
          lastTurnFailed,
          uiHints,
          onThinkingDelta: delta => {
            this.#emit({ type: 'brain.thinking', sessionId: session.id, turn, delta })
          },
          signal,
        })
        if (plan.brainMode === 'system2') {
          this.#stats.system2Turns += 1
          this.#stats.totalSystem2Ms += plan.latencyMs || 0
        } else {
          this.#stats.system1Turns += 1
          this.#stats.totalSystem1Ms += plan.latencyMs || 0
        }
      }
      signal.throwIfAborted()
      this.#clearHudLabel(session)
      session.turns += 1
      this.#stats.turnsExecuted += 1
      this.#stats.lastModelMs = plan.latencyMs

      const forbiddenTargets = extractForbiddenTargets(session.memory?.goal || goal)
      const { actions: safeActions, blocked: blockedActions } = applySafetyPolicyWithReport(
        plan.actions,
        this.config.safetyMode,
        { thought: plan.thought, label: plan.label, forbiddenTargets },
      )
      if (blockedActions.length > 0) {
        for (const b of blockedActions) {
          session.memory?.applyPatch?.({ note_failure: `blocked:${b.reason}` })
        }
        this.#emit({ type: 'safety.blocked', sessionId: session.id, turn, blocked: blockedActions })
      }
      const frameDims = { width: frame.width, height: frame.height }
      const compiled = safeActions.map(a => compileActionToSkydiveCommand(a, frameDims, this.config.coordSpace))

      let spokenThisTurn = false
      if (plan.say) {
        this.#speak(session, plan.say)
        spokenThisTurn = true
      }

      if (compiled.length === 0) {
        const explanation = plan.thought || 'no actions'
        this.#sendTaskFinish(session, taskId, explanation)
        this.#sendDc(session, buildSafetyFinished('completed', explanation))
        if (!spokenThisTurn && blockedActions.length === 0 && explanation) {
          this.#speak(session, explanation.slice(0, 60))
        }
        return
      }

      const confirmCmd = compiled.find(c => c.type === 'computer.confirm')
      if (!spokenThisTurn && confirmCmd?.text) {
        this.#speak(session, confirmCmd.text)
        spokenThisTurn = true
      }
      const finishCmd = compiled.find(c => c.type === 'computer.task.finish')
      if (!spokenThisTurn && finishCmd?.title) {
        this.#speak(session, finishCmd.title)
        spokenThisTurn = true
      }

      session.batchSeq += 1
      const batchSeq = session.batchSeq
      const commandEntries = compiled.map((cmd, idx) => ({
        commandId: `cmd_${batchSeq}_${idx + 1}`,
        command: cmd,
      }))
      const payload = buildComputerCommands({
        batchSeq,
        commands: commandEntries,
        inputVideoCaptureNtpMs: frame.capturedAt || Date.now(),
      })
      const sent = this.#sendDc(session, payload)
      if (!sent) throw new Error('DataChannel closed while dispatching commands')
      this.#stats.commandsSent += commandEntries.length
      this.#emit({
        type: 'commands.sent',
        sessionId: session.id,
        turn,
        batchSeq,
        commands: commandEntries,
        thought: plan.thought,
        brainMode: plan.brainMode,
        modelMs: plan.latencyMs,
        frameDims,
      })

      const acks = await this.#waitForAcks(
        session,
        commandEntries.map(e => e.commandId),
        signal,
      )
      const actionFailed = acks.some(a => a.status && a.status !== 'succeeded')
      lastTurnFailed = actionFailed
      const hitTerminal = compiled.some(isTerminalCommand)
      if (hitTerminal || !plan.continue) {
        const hasTaskFinish = compiled.some(c => c.type === 'computer.task.finish')
        if (!hasTaskFinish) {
          this.#sendTaskFinish(session, taskId, plan.thought || '完成')
        }
        session.memory?.recordTurn?.({
          turn,
          mode: plan.brainMode || 'system1',
          thought: plan.thought,
          commands: commandEntries.map(e => e.command.type),
          acks,
          screenChanged: true,
        })
        if (session.memory && session.dualBrain?.triggerCompaction) {
          session.dualBrain.triggerCompaction(session.memory, { signal: session.sessionAbort.signal })
        }
        this.#emit({ type: 'turn.done', sessionId: session.id, turn, reason: hitTerminal ? 'terminal_command' : 'model_stop' })
        return
      }

      const visualWaitMs = session.speed === 'ultrafast' ? 120 : Math.min(220, this.config.settleMs)
      if (this.config.settleMs > 0 && this.config.settleMs <= 50) {
        await sleep(this.config.settleMs, signal)
      } else if (typeof session.frames.waitForVisualChange === 'function' && frame.fingerprint) {
        await session.frames.waitForVisualChange({
          baselineFingerprint: frame.fingerprint,
          afterSeq: lastFrameSeq,
          timeoutMs: visualWaitMs,
          minWaitMs: 40,
          signal,
        }).catch(() => {})
      } else if (this.config.settleMs > 0) {
        await sleep(this.config.settleMs, signal)
      }

      const nextFp = session.frames.latest?.fingerprint || null
      const actionKey = commandEntries.map(e => JSON.stringify(e.command)).join('|')
      stagnation = session.stagnation.observe({
        fingerprint: nextFp,
        actionKey,
        actionFailed,
      })
      if (stagnation?.isStuck) {
        this.#stats.stagnations += 1
        this.#emit({ type: 'brain.stagnation', sessionId: session.id, turn, ...stagnation })
      }
      session.memory?.recordTurn?.({
        turn,
        mode: plan.brainMode || 'system1',
        thought: plan.thought,
        commands: commandEntries.map(e => e.command.type),
        acks,
        screenChanged: stagnation ? stagnation.screenChanged : true,
      })
      if (session.memory && session.dualBrain?.triggerCompaction) {
        session.dualBrain.triggerCompaction(session.memory, { signal: session.sessionAbort.signal })
      }
      history.push({
        turn,
        thought: plan.thought,
        commands: commandEntries.map(e => e.command.type),
        acks: acks.map(a => ({ id: a.command_id, status: a.status })),
      })
    }
    const maxMsg = `Reached maxTurns=${this.config.maxTurns}`
    this.#sendTaskFinish(session, taskId, maxMsg)
    this.#sendDc(session, buildSafetyFinished('max_turns', maxMsg))
  }

  async #closeSession(session, reason = 'normal') {
    if (session.closed) return
    session.closed = true
    this.#sessions.delete(session.id)
    session.activeAbort?.abort(new Error(`Session closed: ${reason}`))
    session.ttsAbort?.abort(new Error(`Session closed: ${reason}`))
    session.sessionAbort?.abort(new Error(`Session closed: ${reason}`))
    const vs = session.voice?.stats
    if (vs) {
      this.#stats.voiceUtterances += vs.utterances || 0
      this.#stats.voiceBargeIns += vs.bargeIns || 0
      this.#stats.voiceTtsCount += vs.ttsUtterances || 0
    }
    try { session.voice?.close?.() } catch {}
    session.voice = null
    session.outboundAudioTrack = null
    const ds = session.dualBrain?.stats
    if (ds) {
      this.#stats.compactions += ds.compactions || 0
      this.#stats.llmCompactions += ds.llmCompactions || 0
      this.#stats.deterministicCompactions += ds.deterministicCompactions || 0
    }
    const dec = session.streamDecoder?.stats
    if (dec) {
      this.#stats.framesDropped += dec.framesDropped || 0
      this.#stats.framesCoalesced += dec.framesCoalesced || 0
    }
    try { session.streamDecoder?.close?.() } catch {}
    session.streamDecoder = null
    for (const resolver of session.pendingAcks.values()) {
      try { resolver({ status: 'cancelled' }) } catch {}
    }
    session.pendingAcks.clear()
    try {
      if (session.dc && session.dc.readyState === 'open') {
        session.dc.send(buildSessionClosed(reason, ''))
      }
    } catch {}
    try { await session.pc.close() } catch {}
    this.#emit({ type: 'session.closed', sessionId: session.id, reason })
  }
}
