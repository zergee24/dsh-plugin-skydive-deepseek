import assert from 'node:assert/strict'
import test from 'node:test'
import OpusScript from 'opusscript'
import { MediaStreamTrack, RTCPeerConnection, RtpHeader, RtpPacket, useH264, useOPUS } from 'werift'
import { packetizeAnnexBToRtp } from '../src/media/h264-depacketizer.mjs'
import { hasValidH264VideoAnswer } from '../src/protocol/skydive.mjs'
import { SkydiveBridgeServer } from '../src/server/skydive-bridge.mjs'
import { generateTestH264AnnexB } from './h264.test.mjs'

function waitForIceComplete(pc, timeoutMs = 2500) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve()
  return new Promise(resolve => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(finish, timeoutMs)
    pc.iceGatheringStateChange.subscribe(s => {
      if (s === 'complete') finish()
    })
  })
}

test('Full WebRTC loopback E2E: HTTP 201 handshake -> H.264 RTP -> JPEG decode -> multi-turn SkydiveCommand & ACK', async () => {
  const seenFrames = []
  const bridge = new SkydiveBridgeServer({
    config: { port: 0, maxTurns: 3, settleMs: 50, frameWaitMs: 4000, safetyMode: 'balanced' },
    async modelFn({ turn, frame }) {
      seenFrames.push({ turn, width: frame.width, height: frame.height, jpegBytes: frame.jpeg.length })
      if (turn === 1) {
        return {
          thought: 'Highlight and tap WLAN',
          actions: [
            { type: 'box', id: 'wlan_box', x: 100, y: 250, width: 800, height: 100, color: '#22c55e' },
            { type: 'click', x: 500, y: 300 },
          ],
          continue: true,
        }
      }
      return {
        thought: 'Done',
        actions: [
          { type: 'label', x: 150, y: 200, text: 'WLAN ready' },
          { type: 'task_finish', title: 'Opened WLAN' },
        ],
        continue: false,
      }
    },
  })

  await bridge.start()
  const clientPc = new RTCPeerConnection({
    codecs: { video: [useH264()], audio: [useOPUS()] },
  })
  const receivedEvents = []
  let streamTimer = null

  try {
    const audioTrack = new MediaStreamTrack({ kind: 'audio' })
    const videoTrack = new MediaStreamTrack({ kind: 'video' })
    clientPc.addTransceiver(audioTrack, { direction: 'sendrecv' })
    const videoTransceiver = clientPc.addTransceiver(videoTrack, { direction: 'sendonly' })
    const dc = clientPc.createDataChannel('skydive_v1')

    const offer = await clientPc.createOffer()
    await clientPc.setLocalDescription(offer)
    await waitForIceComplete(clientPc)

    const resp = await fetch(bridge.sdUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        session: { type: 'skydive', model: 'deepseek-v4.1-flash', computer: { platform: 'macos' } },
        transport: { type: 'webrtc', sdp: clientPc.localDescription.sdp },
      }),
    })
    assert.equal(resp.status, 201, 'Skydive handshake must return HTTP 201 Created')
    const handshake = await resp.json()
    assert.ok(handshake.session.id.startsWith('sd_'))
    assert.equal(hasValidH264VideoAnswer(handshake.transport.sdp), true)

    const annexB = generateTestH264AnnexB({ width: 360, height: 640, frames: 1 })
    const payloadType = videoTransceiver.codecs.find(c => c.mimeType.toLowerCase() === 'video/h264')?.payloadType ?? 96
    let seq = 1
    let ts = 9000
    const sendKeyframe = () => {
      const chunks = packetizeAnnexBToRtp(annexB, { startSeq: seq, timestamp: ts, mtu: 1100 })
      for (const ch of chunks) {
        const header = new RtpHeader({
          payloadType,
          sequenceNumber: ch.sequenceNumber,
          timestamp: ch.timestamp,
          ssrc: 0x12345678,
          marker: ch.marker,
        })
        videoTrack.writeRtp(new RtpPacket(header, ch.payload))
      }
      seq = (seq + chunks.length) & 0xffff
      ts = (ts + 9000) >>> 0
    }

    const donePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('E2E WebRTC test timed out')), 12000)
      dc.stateChanged.subscribe(state => {
        if (state === 'open') {
          sendKeyframe()
          streamTimer = setInterval(sendKeyframe, 200)
        }
      })
      dc.onMessage.subscribe(raw => {
        const msg = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'))
        receivedEvents.push(msg)
        if (msg.type === 'session.created') {
          dc.send(JSON.stringify({
            type: 'input.text.append',
            event_id: 'evt_1',
            submission_id: 'sub_1',
            text: '打开 WLAN 设置',
            source: 'typed',
          }))
        } else if (msg.type === 'computer.commands') {
          const results = msg.updates.map(u => ({
            command_id: u.command_id,
            status: 'succeeded',
            timestamp: Date.now() / 1000,
          }))
          dc.send(JSON.stringify({
            type: 'computer.command.results',
            event_id: `ack_${msg.batch_seq}`,
            results,
          }))
          if (msg.updates.some(u => u.command.type === 'computer.task.finish')) {
            clearTimeout(timer)
            resolve()
          }
        }
      })
    })

    await clientPc.setRemoteDescription({ type: 'answer', sdp: handshake.transport.sdp })
    await donePromise

    assert.equal(seenFrames.length, 2)
    assert.equal(seenFrames[0].width, 360)
    assert.equal(seenFrames[0].height, 640)
    assert.ok(seenFrames[0].jpegBytes > 1000)

    const batches = receivedEvents.filter(e => e.type === 'computer.commands')
    assert.equal(batches.length, 2)
    assert.equal(batches[0].updates[0].command.type, 'computer.box')
    assert.equal(batches[0].updates[1].command.type, 'computer.click')
    assert.deepEqual(batches[0].updates[1].command.x, { absolute: 180 })
    assert.deepEqual(batches[0].updates[1].command.y, { absolute: 192 })
    assert.equal(batches[1].updates[1].command.type, 'computer.task.finish')
    assert.ok(receivedEvents.some(e => e.type === 'session.created'))
    assert.ok(receivedEvents.some(e => e.type === 'input.accepted'))
  } finally {
    if (streamTimer) clearInterval(streamTimer)
    await clientPc.close().catch(() => {})
    await bridge.stop()
  }
})

async function runSafetyFinishedLoopback({ modelFn, maxTurns = 1, reasoningEffort = 'high' }) {
  const seenReasoningEfforts = []
  const bridge = new SkydiveBridgeServer({
    config: { port: 0, maxTurns, settleMs: 10, frameWaitMs: 4000, safetyMode: 'balanced' },
    async modelFn(args) {
      seenReasoningEfforts.push(args.reasoningEffort)
      return modelFn(args)
    },
  })
  await bridge.start()
  const clientPc = new RTCPeerConnection({
    codecs: { video: [useH264()], audio: [useOPUS()] },
  })
  const receivedEvents = []
  let streamTimer = null
  try {
    const audioTrack = new MediaStreamTrack({ kind: 'audio' })
    const videoTrack = new MediaStreamTrack({ kind: 'video' })
    clientPc.addTransceiver(audioTrack, { direction: 'sendrecv' })
    const videoTransceiver = clientPc.addTransceiver(videoTrack, { direction: 'sendonly' })
    const dc = clientPc.createDataChannel('skydive_v1')

    const offer = await clientPc.createOffer()
    await clientPc.setLocalDescription(offer)
    await waitForIceComplete(clientPc)

    const resp = await fetch(bridge.sdUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        session: {
          type: 'skydive',
          model: 'deepseek-flash',
          computer: { platform: 'android', reasoning_effort: reasoningEffort },
        },
        transport: { type: 'webrtc', sdp: clientPc.localDescription.sdp },
      }),
    })
    assert.equal(resp.status, 201)
    const handshake = await resp.json()
    const annexB = generateTestH264AnnexB({ width: 360, height: 640, frames: 1 })
    const payloadType = videoTransceiver.codecs.find(c => c.mimeType.toLowerCase() === 'video/h264')?.payloadType ?? 96
    let seq = 1
    let ts = 9000
    const sendKeyframe = () => {
      const chunks = packetizeAnnexBToRtp(annexB, { startSeq: seq, timestamp: ts, mtu: 1100 })
      for (const ch of chunks) {
        const header = new RtpHeader({
          payloadType,
          sequenceNumber: ch.sequenceNumber,
          timestamp: ch.timestamp,
          ssrc: 0x22334455,
          marker: ch.marker,
        })
        videoTrack.writeRtp(new RtpPacket(header, ch.payload))
      }
      seq = (seq + chunks.length) & 0xffff
      ts = (ts + 9000) >>> 0
    }

    const finishedPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('safety.finished test timed out')), 12000)
      dc.stateChanged.subscribe(state => {
        if (state === 'open') {
          sendKeyframe()
          streamTimer = setInterval(sendKeyframe, 200)
        }
      })
      dc.onMessage.subscribe(raw => {
        const msg = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'))
        receivedEvents.push(msg)
        if (msg.type === 'session.created') {
          dc.send(JSON.stringify({
            type: 'input.text.append',
            event_id: 'evt_sf',
            submission_id: 'sub_sf',
            text: '玩一把2048',
            source: 'typed',
          }))
        } else if (msg.type === 'computer.commands') {
          dc.send(JSON.stringify({
            type: 'computer.command.results',
            event_id: `ack_${msg.batch_seq}`,
            results: msg.updates.map(u => ({ command_id: u.command_id, status: 'succeeded', timestamp: Date.now() / 1000 })),
          }))
        } else if (msg.type === 'computer.safety.finished') {
          clearTimeout(timer)
          resolve(msg)
        } else if (msg.type === 'error') {
          clearTimeout(timer)
          reject(new Error(`Unexpected bridge error: ${msg.code} ${msg.message}`))
        }
      })
    })

    await clientPc.setRemoteDescription({ type: 'answer', sdp: handshake.transport.sdp })
    const safetyFinished = await finishedPromise
    return { safetyFinished, seenReasoningEfforts, receivedEvents }
  } finally {
    if (streamTimer) clearInterval(streamTimer)
    await clientPc.close().catch(() => {})
    await bridge.stop()
  }
}

test('SkydiveBridgeServer emits computer.safety.finished on maxTurns and forwards reasoning_effort', async () => {
  const { safetyFinished, seenReasoningEfforts } = await runSafetyFinishedLoopback({
    maxTurns: 1,
    reasoningEffort: 'high',
    modelFn: () => ({ thought: 'keep playing', actions: [{ type: 'click', x: 500, y: 500 }], continue: true }),
  })
  assert.equal(safetyFinished.type, 'computer.safety.finished')
  assert.equal(safetyFinished.outcome, 'max_turns')
  assert.deepEqual(seenReasoningEfforts, ['high'])
})

test('SkydiveBridgeServer emits computer.safety.finished on zero-action turn', async () => {
  const { safetyFinished, seenReasoningEfforts } = await runSafetyFinishedLoopback({
    maxTurns: 3,
    reasoningEffort: 'off',
    modelFn: () => ({ thought: 'nothing to do', actions: [], continue: false }),
  })
  assert.equal(safetyFinished.type, 'computer.safety.finished')
  assert.equal(safetyFinished.outcome, 'completed')
  assert.equal(safetyFinished.explanation, 'nothing to do')
  assert.deepEqual(seenReasoningEfforts, ['off'])
})

test('SkydiveBridgeServer v2 E2E: stream decoder, DualBrain S1->S2 escalation, HUD lifecycle, WorkingMemory steer, and /health stats', async () => {
  const seenRequests = []
  let callIndex = 0
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body)
    seenRequests.push(body)
    callIndex += 1
    const reply = (jsonObj) => ({
      ok: true,
      headers: { get: () => 'application/json' },
      async json() {
        return {
          choices: [{
            finish_reason: 'stop',
            message: { content: JSON.stringify(jsonObj) },
          }],
        }
      },
    })
    if (callIndex === 1) {
      // System 1 requests same-turn escalation to System 2
      return reply({
        thought: 'need deep think',
        actions: [],
        need_deep_think: true,
        continue: true,
      })
    }
    if (callIndex === 2) {
      // System 2 saves a fact and finishes goal 1
      return reply({
        thought: 'goal 1 done',
        memory_patch: { phase: 'playing', add_fact: 'board=ready', plan: ['swipe'] },
        actions: [{ type: 'click', x: 500, y: 500 }],
        continue: false,
      })
    }
    // Goal 2 (mid-session steer) must still see fact "board=ready" in bounded WorkingMemory!
    return reply({
      thought: 'goal 2 done',
      actions: [],
      continue: false,
    })
  }

  const bridge = new SkydiveBridgeServer({
    config: {
      port: 0,
      decoderMode: 'stream',
      deepThinkMode: 'auto',
      apiProtocol: 'chat-completions',
      channel: 'openai-compatible',
      apiBaseUrl: 'http://127.0.0.1:9/v1',
      apiKey: 'sk-test-v2',
      model: 'deepseek-flash',
      settleMs: 20,
      frameWaitMs: 4000,
    },
    fetchImpl,
  })
  assert.equal(bridge.config.maxTurns, 25)
  await bridge.start()

  const clientPc = new RTCPeerConnection({
    codecs: { video: [useH264()], audio: [useOPUS()] },
  })
  const receivedEvents = []
  let streamTimer = null
  let goal1Done = null
  let resolveGoal1 = null
  let goal2Done = null
  let resolveGoal2 = null
  goal1Done = new Promise(r => { resolveGoal1 = r })
  goal2Done = new Promise(r => { resolveGoal2 = r })

  try {
    const audioTrack = new MediaStreamTrack({ kind: 'audio' })
    const videoTrack = new MediaStreamTrack({ kind: 'video' })
    clientPc.addTransceiver(audioTrack, { direction: 'sendrecv' })
    const videoTransceiver = clientPc.addTransceiver(videoTrack, { direction: 'sendonly' })
    const dc = clientPc.createDataChannel('skydive_v1')

    const offer = await clientPc.createOffer()
    await clientPc.setLocalDescription(offer)
    await waitForIceComplete(clientPc)

    const resp = await fetch(bridge.sdUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        session: { type: 'skydive', model: 'sd-fast', computer: { platform: 'android', reasoning_effort: 'low', drawing: { supported: ['box', 'label'] } } },
        transport: { type: 'webrtc', sdp: clientPc.localDescription.sdp },
      }),
    })
    assert.equal(resp.status, 201)
    const handshake = await resp.json()

    const annexB = generateTestH264AnnexB({ width: 360, height: 640, frames: 2 })
    const payloadType = videoTransceiver.codecs.find(c => c.mimeType.toLowerCase() === 'video/h264')?.payloadType ?? 96
    let seq = 1
    let ts = 9000
    const sendKeyframe = () => {
      const chunks = packetizeAnnexBToRtp(annexB, { startSeq: seq, timestamp: ts, mtu: 1100 })
      for (const ch of chunks) {
        videoTrack.writeRtp(new RtpPacket(new RtpHeader({
          payloadType,
          sequenceNumber: ch.sequenceNumber,
          timestamp: ch.timestamp,
          ssrc: 0x33445566,
          marker: ch.marker,
        }), ch.payload))
      }
      seq = (seq + chunks.length) & 0xffff
      ts = (ts + 9000) >>> 0
    }

    let taskFinishes = 0
    dc.stateChanged.subscribe(state => {
      if (state === 'open') {
        sendKeyframe()
        streamTimer = setInterval(sendKeyframe, 200)
      }
    })
    dc.onMessage.subscribe(raw => {
      const msg = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'))
      receivedEvents.push(msg)
      if (msg.type === 'session.created') {
        dc.send(JSON.stringify({
          type: 'input.text.append',
          event_id: 'evt_g1',
          submission_id: 'sub_g1',
          text: '打开 2048 [Visible controls, screen: Start, Score]',
          source: 'typed',
        }))
      } else if (msg.type === 'computer.commands') {
        dc.send(JSON.stringify({
          type: 'computer.command.results',
          event_id: `ack_${msg.batch_seq}`,
          results: msg.updates.map(u => ({ command_id: u.command_id, status: 'succeeded', timestamp: Date.now() / 1000 })),
        }))
        if (msg.updates.some(u => u.command.type === 'computer.task.finish')) {
          taskFinishes += 1
          if (taskFinishes === 1) resolveGoal1()
          if (taskFinishes === 2) resolveGoal2()
        }
      } else if (msg.type === 'error') {
        throw new Error(`Unexpected bridge error: ${msg.code} ${msg.message}`)
      }
    })

    await clientPc.setRemoteDescription({ type: 'answer', sdp: handshake.transport.sdp })
    await Promise.race([
      goal1Done,
      new Promise((_, rej) => setTimeout(() => rej(new Error('goal 1 timed out')), 12000)),
    ])

    // Send mid-session steer on same open session
    dc.send(JSON.stringify({
      type: 'input.text.append',
      event_id: 'evt_g2',
      submission_id: 'sub_g2',
      text: '继续向上滑',
      source: 'typed',
    }))
    await Promise.race([
      goal2Done,
      new Promise((_, rej) => setTimeout(() => rej(new Error('goal 2 timed out')), 12000)),
    ])

    const allCmdTypes = receivedEvents
      .filter(e => e.type === 'computer.commands')
      .flatMap(e => e.updates.map(u => u.command.type))
    assert.ok(allCmdTypes.includes('computer.task.activate'), 'must emit task.activate')
    assert.ok(allCmdTypes.includes('computer.label'), 'must emit HUD label on S2 escalation')
    assert.ok(allCmdTypes.includes('annotations.clear'), 'must clear HUD label after S2')
    assert.ok(allCmdTypes.includes('computer.task.finish'), 'must emit task.finish')

    // Verify WorkingMemory preserved fact across mid-session steer
    const goal2Prompt = seenRequests[2].messages[1].content[0].text
    assert.ok(goal2Prompt.includes('board=ready'), 'mid-session steer must preserve WorkingMemory facts')

    // Verify /health telemetry
    const health = await fetch(`${bridge.url}/health`).then(r => r.json())
    assert.equal(health.decoderMode, 'stream')
    assert.equal(health.apiTransport, 'chat-completions')
    assert.ok(health.system1Turns >= 1)
    assert.ok(health.system2Turns >= 1)
    assert.ok(health.escalations >= 1)
    assert.equal(typeof health.stats.compactions, 'number')
    assert.ok(health.avgDecodeMs != null)
  } finally {
    if (streamTimer) clearInterval(streamTimer)
    await clientPc.close().catch(() => {})
    await bridge.stop()
  }
})

test('SkydiveBridgeServer triggers overflow compaction on long session and reports stats.compactions in /health', async () => {
  let turnCall = 0
  let compactionCalls = 0
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body)
    if (body.max_tokens === 256) {
      compactionCalls += 1
      return {
        ok: true,
        headers: { get: () => 'application/json' },
        async json() {
          return {
            choices: [{
              finish_reason: 'stop',
              message: { content: 'Early steps completed; cheapest=1999 noted.' },
            }],
          }
        },
      }
    }
    turnCall += 1
    const done = turnCall >= 11
    return {
      ok: true,
      headers: { get: () => 'application/json' },
      async json() {
        return {
          choices: [{
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                thought: `step ${turnCall}`,
                memory_patch: { add_fact: `fact_${turnCall}=${turnCall}` },
                actions: done ? [] : [{ type: 'click', x: 500, y: 500 }],
                continue: !done,
              }),
            },
          }],
        }
      },
    }
  }

  const bridge = new SkydiveBridgeServer({
    config: {
      port: 0,
      maxTurns: 15,
      decoderMode: 'stream',
      deepThinkMode: 'off',
      apiProtocol: 'chat-completions',
      channel: 'openai-compatible',
      apiBaseUrl: 'http://127.0.0.1:9/v1',
      apiKey: 'sk-test-compact',
      model: 'deepseek-flash',
      settleMs: 5,
      frameWaitMs: 4000,
    },
    fetchImpl,
  })
  await bridge.start()

  const clientPc = new RTCPeerConnection({
    codecs: { video: [useH264()], audio: [useOPUS()] },
  })
  let streamTimer = null
  try {
    clientPc.addTransceiver(new MediaStreamTrack({ kind: 'audio' }), { direction: 'sendrecv' })
    const videoTrack = new MediaStreamTrack({ kind: 'video' })
    const videoTransceiver = clientPc.addTransceiver(videoTrack, { direction: 'sendonly' })
    const dc = clientPc.createDataChannel('skydive_v1')

    const offer = await clientPc.createOffer()
    await clientPc.setLocalDescription(offer)
    await waitForIceComplete(clientPc)

    const resp = await fetch(bridge.sdUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        session: { type: 'skydive', model: 'sd-fast', computer: { platform: 'android', reasoning_effort: 'low', drawing: { supported: ['label'] } } },
        transport: { type: 'webrtc', sdp: clientPc.localDescription.sdp },
      }),
    })
    assert.equal(resp.status, 201)
    const handshake = await resp.json()

    const annexB = generateTestH264AnnexB({ width: 360, height: 640, frames: 1 })
    const payloadType = videoTransceiver.codecs.find(c => c.mimeType.toLowerCase() === 'video/h264')?.payloadType ?? 96
    let seq = 1
    let ts = 9000
    const sendKeyframe = () => {
      const chunks = packetizeAnnexBToRtp(annexB, { startSeq: seq, timestamp: ts, mtu: 1100 })
      for (const ch of chunks) {
        videoTrack.writeRtp(new RtpPacket(new RtpHeader({
          payloadType,
          sequenceNumber: ch.sequenceNumber,
          timestamp: ch.timestamp,
          ssrc: 0x44556677,
          marker: ch.marker,
        }), ch.payload))
      }
      seq = (seq + chunks.length) & 0xffff
      ts = (ts + 9000) >>> 0
    }

    const donePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('compaction E2E timed out')), 15000)
      dc.stateChanged.subscribe(state => {
        if (state === 'open') {
          sendKeyframe()
          streamTimer = setInterval(sendKeyframe, 80)
        }
      })
      dc.onMessage.subscribe(raw => {
        const msg = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'))
        if (msg.type === 'session.created') {
          dc.send(JSON.stringify({
            type: 'input.text.append',
            event_id: 'evt_c1',
            submission_id: 'sub_c1',
            text: '执行多步任务触发压缩',
            source: 'typed',
          }))
        } else if (msg.type === 'computer.commands') {
          dc.send(JSON.stringify({
            type: 'computer.command.results',
            event_id: `ack_${msg.batch_seq}`,
            results: msg.updates.map(u => ({ command_id: u.command_id, status: 'succeeded', timestamp: Date.now() / 1000 })),
          }))
          if (msg.updates.some(u => u.command.type === 'computer.task.finish')) {
            clearTimeout(timer)
            resolve()
          }
        } else if (msg.type === 'error') {
          clearTimeout(timer)
          reject(new Error(`Unexpected bridge error: ${msg.code} ${msg.message}`))
        }
      })
    })

    await clientPc.setRemoteDescription({ type: 'answer', sdp: handshake.transport.sdp })
    await donePromise
    await new Promise(r => setTimeout(r, 150))

    const health = await fetch(`${bridge.url}/health`).then(r => r.json())
    assert.ok(compactionCalls >= 1, `expected background LLM compaction call, got ${compactionCalls}`)
    assert.ok(health.stats.compactions >= 1, `expected stats.compactions >= 1, got ${health.stats.compactions}`)
    assert.ok(health.compactions >= 1)
  } finally {
    if (streamTimer) clearInterval(streamTimer)
    await clientPc.close().catch(() => {})
    await bridge.stop()
  }
})

test('SkydiveBridgeServer voice SDP keeps sendrecv audio before video, handles audio_clear, and blocks forbidden Reset click', async () => {
  const events = []
  const bridge = new SkydiveBridgeServer({
    config: {
      port: 0,
      voiceEnabled: true,
      voiceAutoSpeak: false,
      decoderMode: 'stream',
      settleMs: 10,
      frameWaitMs: 4000,
    },
    async modelFn() {
      return {
        thought: 'click Reset button',
        actions: [{ type: 'click', x: 900, y: 120 }],
        continue: false,
      }
    },
    onEvent: e => events.push(e),
  })
  await bridge.start()

  const clientPc = new RTCPeerConnection({
    codecs: { video: [useH264()], audio: [useOPUS()] },
  })
  let streamTimer = null
  try {
    clientPc.addTransceiver(new MediaStreamTrack({ kind: 'audio' }), { direction: 'sendrecv' })
    const videoTrack = new MediaStreamTrack({ kind: 'video' })
    const videoTransceiver = clientPc.addTransceiver(videoTrack, { direction: 'sendonly' })
    const dc = clientPc.createDataChannel('skydive_v1')

    const offer = await clientPc.createOffer()
    await clientPc.setLocalDescription(offer)
    await waitForIceComplete(clientPc)

    const resp = await fetch(bridge.sdUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        session: { type: 'skydive', model: 'sd-fast', computer: { platform: 'android', drawing: { supported: ['label'] } } },
        transport: { type: 'webrtc', sdp: clientPc.localDescription.sdp },
      }),
    })
    assert.equal(resp.status, 201)
    const handshake = await resp.json()
    const sdp = handshake.transport.sdp
    const audioIdx = sdp.indexOf('m=audio ')
    const videoIdx = sdp.indexOf('m=video ')
    const appIdx = sdp.indexOf('m=application ')
    assert.ok(audioIdx >= 0 && videoIdx > audioIdx && appIdx > videoIdx, 'SDP m-line order must stay audio -> video -> application')
    const audioSection = sdp.slice(audioIdx, videoIdx)
    assert.ok(audioSection.includes('a=sendrecv'), `expected a=sendrecv in audio section, got:\n${audioSection}`)

    const annexB = generateTestH264AnnexB({ width: 360, height: 640, frames: 1 })
    const payloadType = videoTransceiver.codecs.find(c => c.mimeType.toLowerCase() === 'video/h264')?.payloadType ?? 96
    let seq = 1
    let ts = 9000
    const sendKeyframe = () => {
      const chunks = packetizeAnnexBToRtp(annexB, { startSeq: seq, timestamp: ts, mtu: 1100 })
      for (const ch of chunks) {
        videoTrack.writeRtp(new RtpPacket(new RtpHeader({
          payloadType,
          sequenceNumber: ch.sequenceNumber,
          timestamp: ch.timestamp,
          ssrc: 0x55667788,
          marker: ch.marker,
        }), ch.payload))
      }
      seq = (seq + chunks.length) & 0xffff
      ts = (ts + 9000) >>> 0
    }

    const donePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('voice+reset guard E2E timed out')), 12000)
      dc.stateChanged.subscribe(state => {
        if (state === 'open') {
          sendKeyframe()
          streamTimer = setInterval(sendKeyframe, 150)
        }
      })
      dc.onMessage.subscribe(raw => {
        const msg = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'))
        if (msg.type === 'session.created') {
          dc.send(JSON.stringify({ type: 'audio_clear' }))
          dc.send(JSON.stringify({
            type: 'input.text.append',
            event_id: 'evt_v1',
            submission_id: 'sub_v1',
            text: 'play 2048. never tap Reset',
            source: 'typed',
          }))
        } else if (msg.type === 'computer.safety.finished') {
          clearTimeout(timer)
          resolve(msg)
        } else if (msg.type === 'error') {
          clearTimeout(timer)
          reject(new Error(`Unexpected bridge error: ${msg.code} ${msg.message}`))
        }
      })
    })

    await clientPc.setRemoteDescription({ type: 'answer', sdp })
    await donePromise
    await new Promise(r => setTimeout(r, 50))

    assert.ok(events.some(e => e.type === 'voice.audio_clear'), 'audio_clear event must be handled')
    assert.ok(events.some(e => e.type === 'safety.blocked'), 'forbidden Reset click must be blocked')
    assert.equal(events.filter(e => e.type === 'commands.sent').length, 0, 'blocked Reset click must not be dispatched')

    const health = await fetch(`${bridge.url}/health`).then(r => r.json())
    assert.equal(health.voiceEnabled, true)
    assert.equal(typeof health.voiceUtterances, 'number')
    assert.equal(typeof health.voiceBargeIns, 'number')
    assert.equal(typeof health.voiceTtsCount, 'number')
  } finally {
    if (streamTimer) clearInterval(streamTimer)
    await clientPc.close().catch(() => {})
    await bridge.stop()
  }
})

test('SkydiveBridgeServer ignores ASR noise/hallucinations during active goal loop without aborting turns', async () => {
  const events = []
  const transcripts = ['嗯', '...', '谢谢观看']
  let asrIdx = 0
  let turnsCompleted = 0
  const encoder = new OpusScript(48000, 1, OpusScript.Application.VOIP)
  const makeTone = (amp, freq = 350) => {
    const pcm = new Int16Array(960)
    for (let i = 0; i < 960; i++) {
      pcm[i] = Math.round(amp * Math.sin((2 * Math.PI * freq * i) / 48000))
    }
    return Buffer.from(encoder.encode(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength), 960))
  }
  const loudOpus = makeTone(9000)
  const silenceOpus = Buffer.from([0xf8, 0xff, 0xfe])

  const bridge = new SkydiveBridgeServer({
    config: {
      port: 0,
      maxTurns: 5,
      voiceEnabled: true,
      voiceAutoSpeak: false,
      decoderMode: 'stream',
      settleMs: 120,
      frameWaitMs: 4000,
    },
    speechClient: {
      async transcribe() {
        const text = transcripts[asrIdx % transcripts.length]
        asrIdx += 1
        return text
      },
      async *synthesizeStream() {},
    },
    async modelFn({ turn }) {
      // Wait briefly on turns 1..2 so ambient noise utterances arrive while the goal loop is live.
      if (turn <= 2) {
        await new Promise(r => setTimeout(r, 180))
      }
      turnsCompleted = turn
      if (turn < 3) {
        return { thought: `turn ${turn}`, actions: [{ type: 'click', x: 500, y: 500 }], continue: true }
      }
      return { thought: 'all 3 turns done', actions: [{ type: 'task_finish', title: 'ok' }], continue: false }
    },
    onEvent: e => events.push(e),
  })
  await bridge.start()

  const clientPc = new RTCPeerConnection({
    codecs: { video: [useH264()], audio: [useOPUS()] },
  })
  let streamTimer = null
  try {
    const audioTrack = new MediaStreamTrack({ kind: 'audio' })
    const audioTransceiver = clientPc.addTransceiver(audioTrack, { direction: 'sendrecv' })
    const videoTrack = new MediaStreamTrack({ kind: 'video' })
    const videoTransceiver = clientPc.addTransceiver(videoTrack, { direction: 'sendonly' })
    const dc = clientPc.createDataChannel('skydive_v1')

    const offer = await clientPc.createOffer()
    await clientPc.setLocalDescription(offer)
    await waitForIceComplete(clientPc)

    const resp = await fetch(bridge.sdUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        session: { type: 'skydive', model: 'sd-fast', computer: { platform: 'android', drawing: { supported: ['label'] } } },
        transport: { type: 'webrtc', sdp: clientPc.localDescription.sdp },
      }),
    })
    assert.equal(resp.status, 201)
    const handshake = await resp.json()

    const annexB = generateTestH264AnnexB({ width: 360, height: 640, frames: 1 })
    const videoPt = videoTransceiver.codecs.find(c => c.mimeType.toLowerCase() === 'video/h264')?.payloadType ?? 96
    const audioPt = audioTransceiver.codecs.find(c => c.mimeType.toLowerCase() === 'audio/opus')?.payloadType ?? 111
    let vSeq = 1
    let vTs = 9000
    let aSeq = 1
    let aTs = 960
    const sendKeyframe = () => {
      const chunks = packetizeAnnexBToRtp(annexB, { startSeq: vSeq, timestamp: vTs, mtu: 1100 })
      for (const ch of chunks) {
        videoTrack.writeRtp(new RtpPacket(new RtpHeader({
          payloadType: videoPt,
          sequenceNumber: ch.sequenceNumber,
          timestamp: ch.timestamp,
          ssrc: 0x66778899,
          marker: ch.marker,
        }), ch.payload))
      }
      vSeq = (vSeq + chunks.length) & 0xffff
      vTs = (vTs + 9000) >>> 0
    }
    const sendUtterance = () => {
      for (let i = 0; i < 10; i++) {
        audioTrack.writeRtp(new RtpPacket(new RtpHeader({
          payloadType: audioPt,
          sequenceNumber: aSeq,
          timestamp: aTs,
          ssrc: 0x778899aa,
          marker: i === 0,
        }), loudOpus))
        aSeq = (aSeq + 1) & 0xffff
        aTs = (aTs + 960) >>> 0
      }
      for (let i = 0; i < 32; i++) {
        audioTrack.writeRtp(new RtpPacket(new RtpHeader({
          payloadType: audioPt,
          sequenceNumber: aSeq,
          timestamp: aTs,
          ssrc: 0x778899aa,
          marker: false,
        }), silenceOpus))
        aSeq = (aSeq + 1) & 0xffff
        aTs = (aTs + 960) >>> 0
      }
    }

    const donePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ASR noise ignore E2E timed out')), 15000)
      dc.stateChanged.subscribe(state => {
        if (state === 'open') {
          sendKeyframe()
          streamTimer = setInterval(sendKeyframe, 150)
        }
      })
      dc.onMessage.subscribe(raw => {
        const msg = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'))
        if (msg.type === 'session.created') {
          dc.send(JSON.stringify({
            type: 'input.text.append',
            event_id: 'evt_n1',
            submission_id: 'sub_n1',
            text: '完成三步测试',
            source: 'typed',
          }))
          // Inject 3 noisy utterances spaced while the 3-turn goal runs.
          setTimeout(sendUtterance, 80)
          setTimeout(sendUtterance, 300)
          setTimeout(sendUtterance, 520)
        } else if (msg.type === 'computer.commands') {
          dc.send(JSON.stringify({
            type: 'computer.command.results',
            event_id: `ack_${msg.batch_seq}`,
            results: msg.updates.map(u => ({ command_id: u.command_id, status: 'succeeded', timestamp: Date.now() / 1000 })),
          }))
          if (msg.updates.some(u => u.command.type === 'computer.task.finish')) {
            clearTimeout(timer)
            resolve()
          }
        } else if (msg.type === 'error') {
          clearTimeout(timer)
          reject(new Error(`Unexpected bridge error: ${msg.code} ${msg.message}`))
        }
      })
    })

    await clientPc.setRemoteDescription({ type: 'answer', sdp: handshake.transport.sdp })
    await donePromise
    await new Promise(r => setTimeout(r, 250))

    assert.equal(turnsCompleted, 3, 'active goal must finish all 3 turns without restart')
    assert.equal(events.filter(e => e.type === 'goal.started').length, 1, 'hallucinations must not restart goal loop')
    assert.equal(events.filter(e => e.type === 'voice.transcript').length, 0, 'ignored ASR must not emit voice.transcript')
    const ignored = events.filter(e => e.type === 'voice.ignored')
    assert.ok(ignored.length >= 3, `expected >= 3 voice.ignored events, got ${ignored.length}`)

    const health = await fetch(`${bridge.url}/health`).then(r => r.json())
    assert.ok(health.voiceIgnored >= 3, `expected health.voiceIgnored >= 3, got ${health.voiceIgnored}`)
    assert.equal(health.stats.voiceIgnored, health.voiceIgnored)
    assert.equal('voiceNoiseFloorRms' in health, true)
    assert.equal('voiceEffectiveThreshold' in health, true)
  } finally {
    if (streamTimer) clearInterval(streamTimer)
    encoder.delete()
    await clientPc.close().catch(() => {})
    await bridge.stop()
  }
})
