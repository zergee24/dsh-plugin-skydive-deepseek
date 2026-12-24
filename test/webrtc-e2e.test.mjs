import assert from 'node:assert/strict'
import test from 'node:test'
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
