import assert from 'node:assert/strict'
import test from 'node:test'
import {
  applySafetyPolicy,
  applySafetyPolicyWithReport,
  buildAudioClear,
  buildComputerCommands,
  buildHandshakeResponse,
  compileActionToSkydiveCommand,
  hasValidH264VideoAnswer,
  parseClientEvent,
  parseHandshakeRequest,
  scaleCoord,
} from '../src/protocol/skydive.mjs'

test('hasValidH264VideoAnswer accepts active H264/90000 and rejects inactive or VP8-only SDP', () => {
  const valid = [
    'v=0',
    'm=audio 9 UDP/TLS/RTP/SAVPF 111',
    'a=rtpmap:111 opus/48000/2',
    'm=video 54321 UDP/TLS/RTP/SAVPF 96',
    'a=rtpmap:96 H264/90000',
    'm=application 54322 UDP/DTLS/SCTP webrtc-datachannel',
  ].join('\r\n')
  assert.equal(hasValidH264VideoAnswer(valid), true)

  const portZero = valid.replace('m=video 54321', 'm=video 0')
  assert.equal(hasValidH264VideoAnswer(portZero), false)

  const vp8Only = valid.replace('H264/90000', 'VP8/90000')
  assert.equal(hasValidH264VideoAnswer(vp8Only), false)
})

test('parseHandshakeRequest and buildHandshakeResponse match SkydiveProtocol.kt', () => {
  const req = parseHandshakeRequest(JSON.stringify({
    session: { type: 'skydive', model: 'sd-fast', computer: { platform: 'macos' } },
    transport: { type: 'webrtc', sdp: 'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\n' },
  }))
  assert.equal(req.error, undefined)
  assert.equal(req.model, 'sd-fast')

  const resp = buildHandshakeResponse('sd_abc', 'v=0\r\nanswer')
  assert.deepEqual(resp, {
    session: { id: 'sd_abc' },
    transport: { type: 'webrtc', sdp: 'v=0\r\nanswer' },
  })
})

test('coordinate scaling converts norm1000/norm1/pixels into clamped stream pixel indices', () => {
  assert.equal(scaleCoord(0, 360, 'norm1000'), 0)
  assert.equal(scaleCoord(1000, 360, 'norm1000'), 359)
  assert.equal(scaleCoord(500, 360, 'norm1000'), 180)
  assert.equal(scaleCoord(0.5, 640, 'norm1'), 320)
  assert.equal(scaleCoord(999, 360, 'pixels'), 359)
  assert.equal(scaleCoord(-20, 360, 'pixels'), 0)
})

test('compileActionToSkydiveCommand produces wire-compatible commands and overlay shapes', () => {
  const dims = { width: 360, height: 640 }
  const click = compileActionToSkydiveCommand({ type: 'click', x: 500, y: 250 }, dims, 'norm1000')
  assert.deepEqual(click, {
    type: 'computer.click',
    button: 'left',
    x: { absolute: 180 },
    y: { absolute: 160 },
  })

  const box = compileActionToSkydiveCommand({ type: 'box', id: 'b1', x: 100, y: 200, width: 300, height: 100, color: '#3b82f6' }, dims, 'norm1000')
  assert.deepEqual(box, {
    type: 'computer.box',
    id: 'b1',
    origin: { x: 36, y: 128 },
    size: { width: 108, height: 64 },
    style: { color: '#3b82f6', stroke: '#3b82f6' },
  })

  const fling = compileActionToSkydiveCommand({ type: 'fling', x: 500, y: 750, dx: 0, dy: -400 }, dims, 'norm1000')
  assert.equal(fling.type, 'computer.fling')
  assert.equal(fling.dy.absolute, -256)

  const batch = JSON.parse(buildComputerCommands({ batchSeq: 2, commands: [box, click], inputVideoCaptureNtpMs: 1234 }))
  assert.equal(batch.type, 'computer.commands')
  assert.equal(batch.batch_seq, 2)
  assert.equal(batch.updates[0].op, 'ready')
  assert.equal(batch.updates[0].command_id, 'cmd_2_1')
})

test('applySafetyPolicy gates risky actions in balanced and all mutating actions in strict mode', () => {
  const actions = [
    { type: 'box', x: 100, y: 100, width: 200, height: 60 },
    { type: 'tap_text', text: '立即支付' },
    { type: 'click', x: 500, y: 500 },
  ]
  const balanced = applySafetyPolicy(actions, 'balanced')
  assert.equal(balanced.length, 2)
  assert.equal(balanced[0].type, 'box')
  assert.equal(balanced[1].type, 'confirm')

  const strict = applySafetyPolicy([{ type: 'click', x: 200, y: 200 }], 'strict')
  assert.equal(strict[0].type, 'confirm')

  const off = applySafetyPolicy(actions, 'off')
  assert.equal(off.length, 3)

  const parsed = parseClientEvent(JSON.stringify({ type: 'computer.command.results', results: [{ command_id: 'c1', status: 'succeeded' }] }))
  assert.equal(parsed.type, 'computer.command.results')
  assert.equal(parsed.results[0].command_id, 'c1')
})

test('applySafetyPolicyWithReport enforces forbiddenTargets, catches Reset in thought, and ignores negated reminders', () => {
  assert.deepEqual(JSON.parse(buildAudioClear()), { type: 'audio_clear' })

  const blockedCoord = applySafetyPolicyWithReport(
    [{ type: 'click', x: 900, y: 120 }],
    'balanced',
    { thought: 'I will click Reset button now', forbiddenTargets: ['reset'] },
  )
  assert.equal(blockedCoord.actions.length, 0)
  assert.equal(blockedCoord.blocked.length, 1)
  assert.equal(blockedCoord.blocked[0].reason, 'forbidden_target:reset')

  const blockedDirect = applySafetyPolicyWithReport(
    [{ type: 'tap_text', text: 'New Game' }],
    'balanced',
    { forbiddenTargets: ['new game'] },
  )
  assert.equal(blockedDirect.actions.length, 0)
  assert.equal(blockedDirect.blocked.length, 1)

  const confirmReset = applySafetyPolicyWithReport(
    [{ type: 'click', x: 900, y: 120 }],
    'balanced',
    { thought: 'click Reset to start over' },
  )
  assert.equal(confirmReset.actions.length, 1)
  assert.equal(confirmReset.actions[0].type, 'confirm')

  const negatedReminder = applySafetyPolicyWithReport(
    [{ type: 'fling', x: 500, y: 500, dx: -300, dy: 0 }, { type: 'click', x: 500, y: 500 }],
    'balanced',
    { thought: 'avoid reset and never tap reset, do not click new game; tap board tile instead', forbiddenTargets: ['reset', 'new game'] },
  )
  assert.equal(negatedReminder.blocked.length, 0)
  assert.equal(negatedReminder.actions.length, 2)
  assert.equal(negatedReminder.actions[0].type, 'fling')
  assert.equal(negatedReminder.actions[1].type, 'click')
})
