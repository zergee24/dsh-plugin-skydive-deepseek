import assert from 'node:assert/strict'
import test from 'node:test'
import OpusScript from 'opusscript'
import {
  downsample48kTo16k,
  encodeWavPcm16Mono,
  isOpusSilenceKeepalive,
  OpusVoicePipeline,
  upsample24kTo48k,
} from '../src/media/opus-voice.mjs'

function generateSinePcm16(samples, { sampleRate = 48000, freq = 440, amplitude = 8000 } = {}) {
  const pcm = new Int16Array(samples)
  for (let i = 0; i < samples; i += 1) {
    pcm[i] = Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * amplitude)
  }
  return pcm
}

function encodeOpusFrames(encoder, pcm48k) {
  const frameSamples = 960
  const packets = []
  for (let offset = 0; offset + frameSamples <= pcm48k.length; offset += frameSamples) {
    const slice = pcm48k.subarray(offset, offset + frameSamples)
    const buf = Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength)
    packets.push(Buffer.from(encoder.encode(buf, frameSamples)))
  }
  return packets
}

test('isOpusSilenceKeepalive filters empty and <= 3-byte silence packets', () => {
  assert.equal(isOpusSilenceKeepalive(null), true)
  assert.equal(isOpusSilenceKeepalive(Buffer.alloc(0)), true)
  assert.equal(isOpusSilenceKeepalive(Buffer.from([0xf8, 0xff, 0xfe])), true)
  assert.equal(isOpusSilenceKeepalive(Buffer.from([0xf8, 0x01, 0x02, 0x03])), false)
})

test('encodeWavPcm16Mono writes valid 44-byte RIFF/WAVE header', () => {
  const pcm = generateSinePcm16(1600, { sampleRate: 16000, freq: 500, amplitude: 4000 })
  const wav = encodeWavPcm16Mono(pcm, 16000)
  assert.equal(wav.length, 44 + 1600 * 2)
  assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF')
  assert.equal(wav.readUInt32LE(4), 36 + 1600 * 2)
  assert.equal(wav.subarray(8, 12).toString('ascii'), 'WAVE')
  assert.equal(wav.subarray(12, 16).toString('ascii'), 'fmt ')
  assert.equal(wav.readUInt32LE(16), 16)
  assert.equal(wav.readUInt16LE(20), 1)
  assert.equal(wav.readUInt16LE(22), 1)
  assert.equal(wav.readUInt32LE(24), 16000)
  assert.equal(wav.readUInt32LE(28), 32000)
  assert.equal(wav.readUInt16LE(32), 2)
  assert.equal(wav.readUInt16LE(34), 16)
  assert.equal(wav.subarray(36, 40).toString('ascii'), 'data')
  assert.equal(wav.readUInt32LE(40), 1600 * 2)

  // Odd-length Buffer trims trailing byte cleanly
  const oddWav = encodeWavPcm16Mono(Buffer.from([1, 2, 3, 4, 5]), 16000)
  assert.equal(oddWav.readUInt32LE(40), 4)
})

test('downsample48kTo16k and upsample24kTo48k preserve exact ratios and values', () => {
  const down = downsample48kTo16k(new Int16Array([3, 6, 9, -3, -6, -9, 100]))
  assert.deepEqual(Array.from(down), [6, -6])

  const up = upsample24kTo48k(new Int16Array([100, 200, 300]))
  assert.deepEqual(Array.from(up), [100, 150, 200, 250, 300, 300])
})

test('OpusVoicePipeline VAD segments utterance with pre-roll and encodes 16 kHz WAV', () => {
  const encoder = new OpusScript(48000, 1, OpusScript.Application.VOIP)
  const speechEvents = []
  const utterances = []
  const pipeline = new OpusVoicePipeline({
    bargeInFrames: 3,
    silenceEndFrames: 5,
    preRollFrames: 4,
    onSpeechStart: info => speechEvents.push(info),
    onUtterance: u => utterances.push(u),
  })

  try {
    // Keepalive ignored
    assert.equal(pipeline.pushRtpPayload(Buffer.from([0xf8, 0xff, 0xfe])), false)
    assert.equal(pipeline.stats.rxPackets, 0)

    const silence = new Int16Array(960 * 6)
    const voiced = generateSinePcm16(960 * 8, { sampleRate: 48000, freq: 440, amplitude: 8000 })
    const tailSilence = new Int16Array(960 * 6)

    for (const pkt of encodeOpusFrames(encoder, silence)) pipeline.pushRtpPayload(pkt)
    for (const pkt of encodeOpusFrames(encoder, voiced)) pipeline.pushRtpPayload(pkt)
    assert.equal(speechEvents.length, 1)
    assert.equal(speechEvents[0].bargeIn, false)

    for (const pkt of encodeOpusFrames(encoder, tailSilence)) pipeline.pushRtpPayload(pkt)
    assert.equal(utterances.length, 1)
    const { wav, durationMs } = utterances[0]
    assert.equal(wav.subarray(0, 4).toString('ascii'), 'RIFF')
    assert.equal(wav.readUInt32LE(24), 16000)
    // Pre-roll (4) + voiced (8) + silenceEnd (5) = 17 frames * 20ms = 340ms (allow +/-20ms)
    assert.ok(durationMs >= 260 && durationMs <= 420, `unexpected durationMs=${durationMs}`)

    const stats = pipeline.stats
    assert.equal(stats.voiceReady, true)
    assert.equal(stats.utterances, 1)
    assert.equal(stats.bargeIns, 0)
    assert.ok(stats.rxSpeechFrames >= 7)
  } finally {
    pipeline.close()
    encoder.delete()
  }
  assert.equal(pipeline.stats.voiceReady, false)
})

test('OpusVoicePipeline barge-in interrupts active speakPcm24k within 3 voiced frames (<60ms)', async () => {
  const encoder = new OpusScript(48000, 1, OpusScript.Application.VOIP)
  const outbound = []
  let bargeIns = 0
  const speechEvents = []

  const pipeline = new OpusVoicePipeline({
    bargeInFrames: 3,
    bargeInEnabled: true,
    onOutboundRtp: (opus, meta) => outbound.push({ opus, meta }),
    onBargeIn: () => { bargeIns += 1 },
    onSpeechStart: info => speechEvents.push(info),
  })

  try {
    // 1 second of 24 kHz TTS PCM -> 50 paced 20ms Opus frames
    const tts24k = generateSinePcm16(24000, { sampleRate: 24000, freq: 300, amplitude: 5000 })
    const ttsBuf = Buffer.from(tts24k.buffer, tts24k.byteOffset, tts24k.byteLength)
    const speakPromise = pipeline.speakPcm24k(ttsBuf, { frameMs: 20 })

    // Let 2 TTS frames go out, then trigger barge-in with 3 voiced Opus frames
    await new Promise(resolve => setTimeout(resolve, 35))
    assert.equal(pipeline.stats.speaking, true)

    const tBarge = performance.now()
    const voicedPackets = encodeOpusFrames(encoder, generateSinePcm16(960 * 3, { freq: 520, amplitude: 9000 }))
    for (const pkt of voicedPackets) pipeline.pushRtpPayload(pkt)

    const result = await speakPromise
    const stopElapsedMs = performance.now() - tBarge
    assert.equal(result.interrupted, true)
    assert.ok(stopElapsedMs < 60, `expected barge-in stop <60ms, got ${stopElapsedMs.toFixed(1)}ms`)
    assert.equal(bargeIns, 1)
    assert.equal(speechEvents[0].bargeIn, true)
    assert.equal(pipeline.stats.bargeIns, 1)
    assert.equal(pipeline.stats.speaking, false)
    assert.ok(outbound.length >= 1 && outbound.length < 20, `expected early stop, sent ${outbound.length} frames`)
  } finally {
    pipeline.close()
    encoder.delete()
  }
})

test('OpusVoicePipeline speakPcm24k streams AsyncIterable chunks with odd-byte splits and round-trips Opus', async () => {
  const decoder = new OpusScript(48000, 1, OpusScript.Application.VOIP)
  const outbound = []
  const pipeline = new OpusVoicePipeline({
    onOutboundRtp: (opus, meta) => outbound.push({ opus, meta }),
  })

  try {
    // 1000 samples @ 24kHz = 2000 bytes -> 2000 samples @ 48kHz -> ceil(2000/960) = 3 Opus packets
    const tts24k = generateSinePcm16(1000, { sampleRate: 24000, freq: 440, amplitude: 6000 })
    const fullBytes = Buffer.from(tts24k.buffer, tts24k.byteOffset, tts24k.byteLength)

    async function* oddChunks() {
      yield fullBytes.subarray(0, 333) // odd split
      yield fullBytes.subarray(333, 1000) // odd split
      yield fullBytes.subarray(1000, 1501) // odd split
      yield fullBytes.subarray(1501)
    }

    const res = await pipeline.speakPcm24k(oddChunks(), { frameMs: 0 })
    assert.equal(res.interrupted, false)
    assert.equal(res.packetsSent, 3)
    assert.equal(outbound.length, 3)
    assert.equal(pipeline.stats.ttsUtterances, 1)
    assert.equal(pipeline.stats.txPackets, 3)
    assert.equal(pipeline.stats.speaking, false)

    for (const pkt of outbound) {
      assert.equal(pkt.meta.timestampIncrement, 960)
      const pcmOut = decoder.decode(pkt.opus)
      assert.equal(pcmOut.length, 960 * 2)
    }

    // interrupt() when idle returns false
    assert.equal(pipeline.interrupt(), false)
  } finally {
    pipeline.close()
    decoder.delete()
  }
})

test('OpusVoicePipeline adaptive noise floor ignores ~1200 and ~2000 RMS room noise while detecting loud speech', () => {
  const encoder = new OpusScript(48000, 1, OpusScript.Application.VOIP)
  const utterances = []
  const pipeline = new OpusVoicePipeline({
    bargeInFrames: 3,
    silenceEndFrames: 5,
    minSpeechFrames: 6,
    onUtterance: u => utterances.push(u),
  })

  try {
    // 25 frames (~500ms) of ~1200 RMS room noise (sine amplitude 1700 -> RMS ~1202)
    const noise1200 = generateSinePcm16(960 * 25, { sampleRate: 48000, freq: 300, amplitude: 1700 })
    for (const pkt of encodeOpusFrames(encoder, noise1200)) pipeline.pushRtpPayload(pkt)
    assert.equal(utterances.length, 0)
    assert.ok(pipeline.stats.noiseFloorRms > 800, `expected tracked noiseFloorRms, got ${pipeline.stats.noiseFloorRms}`)
    assert.ok(pipeline.stats.effectiveVadThreshold >= 1800)

    // 30 frames (~600ms) of louder ~2000 RMS room noise (sine amplitude 2830 -> RMS ~2001)
    const noise2000 = generateSinePcm16(960 * 30, { sampleRate: 48000, freq: 300, amplitude: 2830 })
    for (const pkt of encodeOpusFrames(encoder, noise2000)) pipeline.pushRtpPayload(pkt)
    assert.equal(utterances.length, 0)

    // Subsequent loud speech (amplitude 9000 -> RMS ~6364) segments cleanly
    const speech = generateSinePcm16(960 * 10, { sampleRate: 48000, freq: 440, amplitude: 9000 })
    const tailSilence = new Int16Array(960 * 6)
    for (const pkt of encodeOpusFrames(encoder, speech)) pipeline.pushRtpPayload(pkt)
    for (const pkt of encodeOpusFrames(encoder, tailSilence)) pipeline.pushRtpPayload(pkt)

    assert.equal(utterances.length, 1)
    assert.equal(pipeline.stats.utterances, 1)
    assert.equal(pipeline.stats.droppedShortUtterances, 0)
  } finally {
    pipeline.close()
    encoder.delete()
  }
})

test('OpusVoicePipeline drops 3-frame transient burst shorter than minSpeechFrames silently', () => {
  const encoder = new OpusScript(48000, 1, OpusScript.Application.VOIP)
  const utterances = []
  const pipeline = new OpusVoicePipeline({
    bargeInFrames: 3,
    minSpeechFrames: 6,
    silenceEndFrames: 5,
    onUtterance: u => utterances.push(u),
  })

  try {
    // Feed 3 voiced frames (triggers onset at frame 3, total voiced < minSpeechFrames=6)
    // followed by pure zero silence (note: ring-down adds <=1 voiced frame, so total stays <=4 < 6).
    const burst = generateSinePcm16(960 * 3, { sampleRate: 48000, freq: 440, amplitude: 9000 })
    const silence = new Int16Array(960 * 8)
    for (const pkt of encodeOpusFrames(encoder, burst)) pipeline.pushRtpPayload(pkt)
    for (const pkt of encodeOpusFrames(encoder, silence)) pipeline.pushRtpPayload(pkt)

    assert.equal(utterances.length, 0)
    assert.equal(pipeline.stats.utterances, 0)
    assert.equal(pipeline.stats.droppedShortUtterances, 1)
  } finally {
    pipeline.close()
    encoder.delete()
  }
})

test('OpusVoicePipeline ignores ~2200 RMS speaker echo bleed during TTS but allows strong speech barge-in (<60ms)', async () => {
  const encoder = new OpusScript(48000, 1, OpusScript.Application.VOIP)
  let bargeIns = 0
  const pipeline = new OpusVoicePipeline({
    bargeInFrames: 3,
    bargeInEnabled: true,
    onBargeIn: () => { bargeIns += 1 },
  })

  try {
    const tts24k = generateSinePcm16(24000, { sampleRate: 24000, freq: 300, amplitude: 5000 })
    const ttsBuf = Buffer.from(tts24k.buffer, tts24k.byteOffset, tts24k.byteLength)
    const speakPromise = pipeline.speakPcm24k(ttsBuf, { frameMs: 20 })

    await new Promise(resolve => setTimeout(resolve, 35))
    assert.equal(pipeline.stats.speaking, true)

    // Speaker echo bleed (~2200 RMS -> amplitude 3110) must NOT trigger false barge-in
    const echoBleed = generateSinePcm16(960 * 6, { sampleRate: 48000, freq: 300, amplitude: 3110 })
    for (const pkt of encodeOpusFrames(encoder, echoBleed)) pipeline.pushRtpPayload(pkt)
    assert.equal(pipeline.stats.speaking, true)
    assert.equal(bargeIns, 0)
    assert.equal(pipeline.stats.bargeIns, 0)

    // Strong user speech (amplitude 9000 -> RMS ~6364) still barges in within <60ms
    const tBarge = performance.now()
    const strongSpeech = generateSinePcm16(960 * 3, { sampleRate: 48000, freq: 520, amplitude: 9000 })
    for (const pkt of encodeOpusFrames(encoder, strongSpeech)) pipeline.pushRtpPayload(pkt)

    const result = await speakPromise
    const elapsedMs = performance.now() - tBarge
    assert.equal(result.interrupted, true)
    assert.ok(elapsedMs < 60, `expected barge-in stop <60ms, got ${elapsedMs.toFixed(1)}ms`)
    assert.equal(bargeIns, 1)
    assert.equal(pipeline.stats.bargeIns, 1)
    assert.equal(pipeline.stats.speaking, false)
  } finally {
    pipeline.close()
    encoder.delete()
  }
})
