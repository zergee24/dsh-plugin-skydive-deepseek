import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { FrameStore, PersistentH264Decoder, readJpegDimensions, resolveFfmpegPath } from '../src/media/frame-decoder.mjs'
import { compareFingerprints, computeFrameFingerprint, StagnationTracker } from '../src/media/frame-diff.mjs'
import { splitAnnexBNals } from '../src/media/h264-depacketizer.mjs'
import { generateTestH264AnnexB } from './h264.test.mjs'

function makeSyntheticJpeg(fillByte, length = 512) {
  const buf = Buffer.alloc(length, fillByte)
  // SOI
  buf[0] = 0xff
  buf[1] = 0xd8
  // Minimal SOS marker (12 bytes total)
  buf[2] = 0xff
  buf[3] = 0xda
  buf.writeUInt16BE(12, 4)
  // EOI
  buf[length - 2] = 0xff
  buf[length - 1] = 0xd9
  return buf
}

test('computeFrameFingerprint and compareFingerprints detect identical vs modified JPEG buffers', () => {
  const a = makeSyntheticJpeg(0x20, 1024)
  const aCopy = Buffer.from(a)
  const b = makeSyntheticJpeg(0xb0, 1024)
  const c = makeSyntheticJpeg(0x20, 1280)

  const fpA = computeFrameFingerprint(a)
  const fpACopy = computeFrameFingerprint(aCopy)
  const fpB = computeFrameFingerprint(b)
  const fpC = computeFrameFingerprint(c)

  assert.equal(fpA.sha16.length, 16)
  assert.equal(fpA.bytes, 1024)
  assert.equal(fpA.buckets.length, 32)
  assert.deepEqual(compareFingerprints(fpA, fpACopy), { changed: false, score: 0 })

  const cmpNull = compareFingerprints(null, fpA)
  assert.deepEqual(cmpNull, { changed: true, score: 1 })

  const cmpModified = compareFingerprints(fpA, fpB)
  assert.equal(cmpModified.changed, true)
  assert.ok(cmpModified.score > 0.1 && cmpModified.score <= 1)

  const cmpResized = compareFingerprints(fpA, fpC)
  assert.equal(cmpResized.changed, true)
  assert.ok(cmpResized.score > 0)
})

test('StagnationTracker tracks unchanged turns, repeated actions, actionFailed, and reset', () => {
  const fp1 = computeFrameFingerprint(makeSyntheticJpeg(0x10, 512))
  const fp2 = computeFrameFingerprint(makeSyntheticJpeg(0x90, 512))
  const tracker = new StagnationTracker({ stuckThreshold: 2 })

  // Turn 1 establishes baseline
  const r1 = tracker.observe({ fingerprint: fp1, actionKey: 'tap:100,200' })
  assert.deepEqual(r1, {
    screenChanged: true,
    unchangedTurns: 0,
    repeatedActionCount: 1,
    isStuck: false,
    reason: null,
  })

  // Turn 2: same screen + same action -> repeated_action stuck
  const r2 = tracker.observe({ fingerprint: fp1, actionKey: 'tap:100,200' })
  assert.equal(r2.screenChanged, false)
  assert.equal(r2.unchangedTurns, 1)
  assert.equal(r2.repeatedActionCount, 2)
  assert.equal(r2.isStuck, true)
  assert.equal(r2.reason, 'repeated_action')

  // Turn 3: same screen + different action -> screen_unchanged stuck
  const r3 = tracker.observe({ fingerprint: fp1, actionKey: 'tap:300,400' })
  assert.equal(r3.screenChanged, false)
  assert.equal(r3.unchangedTurns, 2)
  assert.equal(r3.repeatedActionCount, 1)
  assert.equal(r3.isStuck, true)
  assert.equal(r3.reason, 'screen_unchanged')

  // Turn 4: new screen but action failed -> action_failed stuck
  const r4 = tracker.observe({ fingerprint: fp2, actionKey: 'swipe:1,2', actionFailed: true })
  assert.equal(r4.screenChanged, true)
  assert.equal(r4.unchangedTurns, 0)
  assert.equal(r4.repeatedActionCount, 1)
  assert.equal(r4.isStuck, true)
  assert.equal(r4.reason, 'action_failed')

  // Reset clears all counters and baseline
  tracker.reset()
  const r5 = tracker.observe({ fingerprint: fp2, actionKey: 'swipe:1,2' })
  assert.deepEqual(r5, {
    screenChanged: true,
    unchangedTurns: 0,
    repeatedActionCount: 1,
    isStuck: false,
    reason: null,
  })
})

test('FrameStore.waitForVisualChange resolves early on changed frame and falls back on timeout', async () => {
  const store = new FrameStore()
  const jpg1 = makeSyntheticJpeg(0x20, 600)
  const jpg2 = makeSyntheticJpeg(0xc0, 600)

  const f1 = store.update({ jpeg: jpg1, width: 100, height: 200 })
  assert.ok(f1.fingerprint)
  assert.equal(f1.fingerprint.bytes, 600)

  // Unchanged echo frame followed by changed frame should resolve early with f3
  const started = Date.now()
  setTimeout(() => {
    store.update({ jpeg: Buffer.from(jpg1), width: 100, height: 200 })
  }, 15)
  setTimeout(() => {
    store.update({ jpeg: jpg2, width: 100, height: 200 })
  }, 45)

  const changed = await store.waitForVisualChange({
    baselineFingerprint: f1.fingerprint,
    afterSeq: f1.seq,
    timeoutMs: 400,
    minWaitMs: 30,
  })
  const elapsed = Date.now() - started
  assert.equal(changed.seq, 3)
  assert.ok(elapsed < 300, `expected early resolve, took ${elapsed}ms`)

  // Timeout fallback returns latest frame
  const fallback = await store.waitForVisualChange({
    baselineFingerprint: changed.fingerprint,
    afterSeq: changed.seq,
    timeoutMs: 80,
    minWaitMs: 20,
  })
  assert.equal(fallback.seq, changed.seq)

  // Empty store rejects on timeout
  const emptyStore = new FrameStore()
  await assert.rejects(
    emptyStore.waitForVisualChange({ timeoutMs: 40, minWaitMs: 10 }),
    /Timed out waiting for visual change/,
  )
})

const START_CODE = Buffer.from([0x00, 0x00, 0x00, 0x01])

function splitAnnexBToUnits(annexB) {
  const nals = splitAnnexBNals(annexB)
  const units = []
  let current = []
  let hasSlice = false

  const flush = () => {
    if (current.length === 0) return
    const nalTypes = current.map(n => n[0] & 0x1f)
    units.push({
      annexB: Buffer.concat(current.flatMap(n => [START_CODE, n])),
      isKeyframe: nalTypes.includes(5),
      hasSps: nalTypes.includes(7),
      hasPps: nalTypes.includes(8),
      nalTypes,
    })
    current = []
    hasSlice = false
  }

  for (const nal of nals) {
    const type = nal[0] & 0x1f
    if (type === 9) {
      flush()
      continue
    }
    const isVcl = type === 1 || type === 5
    const isFirstMbZero = isVcl && nal.length >= 2 && (nal[1] & 0x80) !== 0
    if (hasSlice && (type === 7 || type === 8 || type === 6 || isFirstMbZero)) {
      flush()
    }
    current.push(nal)
    if (isVcl) hasSlice = true
  }
  flush()
  return units
}

function generateIdrAndPFramesAnnexB({ width = 640, height = 480, frames = 5, ffmpegPath = resolveFfmpegPath() } = {}) {
  const res = spawnSync(
    ffmpegPath,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      `testsrc2=size=${width}x${height}:rate=10:duration=${Math.max(0.2, frames / 10)}`,
      '-frames:v',
      String(frames),
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-tune',
      'zerolatency',
      '-profile:v',
      'baseline',
      '-pix_fmt',
      'yuv420p',
      '-g',
      '30',
      '-x264-params',
      'repeat-headers=1:annexb=1:sliced-threads=0:slices=1:aud=1',
      '-f',
      'h264',
      'pipe:1',
    ],
    { maxBuffer: 8 * 1024 * 1024 },
  )
  assert.equal(res.status, 0, `ffmpeg h264 encode failed: ${res.stderr?.toString('utf8')}`)
  return res.stdout
}

async function waitFor(predicate, timeoutMs = 4000, intervalMs = 20) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, intervalMs))
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`)
}

test('PersistentH264Decoder decodes multi-frame H.264 stream with maxWidth scaling and closes cleanly', async () => {
  const ffmpegPath = resolveFfmpegPath()
  assert.ok(ffmpegPath, 'ffmpeg must be available')

  const annexB = generateTestH264AnnexB({ width: 640, height: 480, frames: 5, ffmpegPath })
  const units = splitAnnexBToUnits(annexB)
  assert.ok(units.length >= 2, `expected multiple access units, got ${units.length}`)

  const frames = []
  const errors = []
  let needKeyframeCalls = 0
  const decoder = new PersistentH264Decoder({
    ffmpegPath,
    maxWidth: 320,
    quality: 5,
    onFrame: frame => frames.push(frame),
    onError: err => errors.push(err),
    onNeedKeyframe: () => { needKeyframeCalls += 1 },
  })

  try {
    // Non-keyframe before sync must be ignored and trigger rate-limited onNeedKeyframe
    const ignored = decoder.pushAccessUnit(units[0].annexB, { isKeyframe: false, hasSps: false, hasPps: false })
    assert.equal(ignored, false)
    assert.equal(needKeyframeCalls, 1)

    // Repeated non-keyframe immediately should be rate-limited
    decoder.pushAccessUnit(units[0].annexB, { isKeyframe: false, hasSps: false, hasPps: false })
    assert.equal(needKeyframeCalls, 1)

    // Push all access units (keyframe + subsequent frames)
    for (const unit of units) {
      decoder.pushAccessUnit(unit.annexB, {
        isKeyframe: unit.isKeyframe,
        hasSps: unit.hasSps,
        hasPps: unit.hasPps,
      })
    }

    await waitFor(() => frames.length >= 1, 5000)

    const stats = decoder.stats
    assert.equal(stats.mode, 'stream')
    assert.ok(stats.framesDecoded >= 1)
    assert.equal(stats.running, true)
    assert.equal(stats.restarts, 0)
    assert.ok(stats.lastDecodeMs >= 0)
    assert.ok(stats.avgDecodeMs >= 0)
    assert.equal(errors.length, 0, `unexpected decoder errors: ${errors.map(e => e.message).join('; ')}`)

    const first = frames[0]
    assert.equal(first.width, 320)
    assert.equal(first.height, 240)
    assert.deepEqual(readJpegDimensions(first.jpeg), { width: 320, height: 240 })
    assert.ok(first.base64.length > 100)
    assert.equal(first.hash, first.fingerprint.sha16)
    assert.equal(first.fingerprint.buckets.length, 32)
  } finally {
    decoder.close()
  }

  assert.equal(decoder.stats.running, false)
  assert.equal(
    decoder.pushAccessUnit(units[0].annexB, { isKeyframe: true, hasSps: true, hasPps: true }),
    false,
  )
})

test('PersistentH264Decoder recovers from unexpected ffmpeg crash with restart and onNeedKeyframe', async () => {
  const ffmpegPath = resolveFfmpegPath()
  assert.ok(ffmpegPath, 'ffmpeg must be available')

  const annexB = generateTestH264AnnexB({ width: 360, height: 640, frames: 5, ffmpegPath })
  const units = splitAnnexBToUnits(annexB)
  assert.ok(units.length >= 2)

  const frames = []
  let needKeyframeCalls = 0
  const decoder = new PersistentH264Decoder({
    ffmpegPath,
    maxWidth: 360,
    quality: 5,
    onFrame: frame => frames.push(frame),
    onNeedKeyframe: () => { needKeyframeCalls += 1 },
  })

  try {
    for (const unit of units) {
      decoder.pushAccessUnit(unit.annexB, {
        isKeyframe: unit.isKeyframe,
        hasSps: unit.hasSps,
        hasPps: unit.hasPps,
      })
    }
    await waitFor(() => frames.length >= 1, 5000)

    const initialPid = decoder.pid
    assert.ok(initialPid, 'expected running ffmpeg PID')
    const keyframesBeforeCrash = needKeyframeCalls
    const framesBeforeCrash = frames.length

    // Kill the spawned ffmpeg process to simulate crash
    process.kill(initialPid, 'SIGKILL')

    await waitFor(
      () => decoder.stats.restarts >= 1 && decoder.stats.running && needKeyframeCalls > keyframesBeforeCrash,
      4000,
    )
    assert.notEqual(decoder.pid, initialPid)

    // After restart, decoder is unsynced so pushing a non-keyframe should be ignored
    const afterCrashNonKey = decoder.pushAccessUnit(units[0].annexB, {
      isKeyframe: false,
      hasSps: false,
      hasPps: false,
    })
    assert.equal(afterCrashNonKey, false)

    // Re-syncing with SPS+PPS+IDR resumes decoding on the restarted ffmpeg
    for (const unit of units) {
      decoder.pushAccessUnit(unit.annexB, {
        isKeyframe: unit.isKeyframe,
        hasSps: unit.hasSps,
        hasPps: unit.hasPps,
      })
    }
    await waitFor(() => frames.length > framesBeforeCrash, 5000)
    assert.ok(decoder.stats.restarts >= 1)
  } finally {
    decoder.close()
  }
})

test('PersistentH264Decoder decodes IDR followed by P-frames continuously without dropping initial IDR', async () => {
  const ffmpegPath = resolveFfmpegPath()
  assert.ok(ffmpegPath, 'ffmpeg must be available')

  const annexB = generateIdrAndPFramesAnnexB({ width: 640, height: 480, frames: 5, ffmpegPath })
  const units = splitAnnexBToUnits(annexB)
  assert.equal(units.length, 5)
  assert.equal(units[0].isKeyframe, true)
  assert.equal(units[0].hasSps, true)
  assert.equal(units[0].hasPps, true)
  assert.ok(units.slice(1).every(u => !u.isKeyframe), 'expected subsequent units to be P-frames')

  const frames = []
  const errors = []
  const decoder = new PersistentH264Decoder({
    ffmpegPath,
    maxWidth: 320,
    quality: 5,
    maxInFlight: 3,
    onFrame: frame => frames.push(frame),
    onError: err => errors.push(err),
  })

  try {
    // Pace like a real WebRTC stream (~33fps) so inFlight stays below maxInFlight.
    for (const unit of units) {
      const accepted = decoder.pushAccessUnit(unit.annexB, {
        isKeyframe: unit.isKeyframe,
        hasSps: unit.hasSps,
        hasPps: unit.hasPps,
      })
      assert.equal(accepted, true)
      await new Promise(resolve => setTimeout(resolve, 35))
    }
    await waitFor(() => frames.length >= 3, 5000)
    assert.equal(errors.length, 0, `unexpected errors: ${errors.map(e => e.message).join('; ')}`)
    assert.equal(frames[0].width, 320)
    assert.equal(frames[0].height, 240)
    assert.equal(frames[1].width, 320)
    assert.equal(frames[1].height, 240)
    assert.equal(decoder.stats.framesDropped, 0)
    assert.ok(decoder.stats.inFlight <= 3)

    // Verify lazy base64 getter is enumerable and caches its result
    const desc = Object.getOwnPropertyDescriptor(frames[0], 'base64')
    assert.equal(typeof desc?.get, 'function')
    assert.equal(desc?.enumerable, true)
    const b64First = frames[0].base64
    const b64Second = frames[0].base64
    assert.equal(b64First, frames[0].jpeg.toString('base64'))
    assert.equal(b64First, b64Second)

    // Verify consecutive decoded frames from real video have valid distinct fingerprints
    const cmp = compareFingerprints(frames[0].fingerprint, frames[1].fingerprint)
    assert.equal(cmp.changed, true, `expected visual change between frames, got score=${cmp.score}`)
  } finally {
    decoder.close()
  }
})

test('PersistentH264Decoder burst backpressure sheds to next clean IDR with bounded inFlight', async () => {
  const ffmpegPath = resolveFfmpegPath()
  assert.ok(ffmpegPath, 'ffmpeg must be available')

  const annexB = generateIdrAndPFramesAnnexB({ width: 640, height: 480, frames: 5, ffmpegPath })
  const units = splitAnnexBToUnits(annexB)
  const idr = units[0]
  const pFrames = units.slice(1)

  const frames = []
  const errors = []
  let needKeyframeCalls = 0
  const decoder = new PersistentH264Decoder({
    ffmpegPath,
    maxWidth: 320,
    quality: 7,
    maxInFlight: 3,
    onFrame: frame => frames.push(frame),
    onError: err => errors.push(err),
    onNeedKeyframe: () => { needKeyframeCalls += 1 },
  })

  try {
    // Push 25 rapid AUs synchronously: IDR + 24 P-frames
    let accepted = 0
    let dropped = 0
    for (let i = 0; i < 25; i += 1) {
      const unit = i === 0 ? idr : pFrames[(i - 1) % pFrames.length]
      const ok = decoder.pushAccessUnit(unit.annexB, {
        isKeyframe: unit.isKeyframe,
        hasSps: unit.hasSps,
        hasPps: unit.hasPps,
      })
      if (ok) accepted += 1
      else dropped += 1
    }
    assert.equal(accepted, 3, `expected maxInFlight=3 accepted, got ${accepted}`)
    assert.equal(dropped, 22)
    assert.ok(decoder.stats.framesDropped >= 22)
    assert.ok(decoder.stats.inFlight <= 3)
    assert.ok(needKeyframeCalls >= 1, 'expected PLI keyframe request when shedding')

    // Wait for initial burst to drain at least 1 decoded frame (parser may hold 1-2 frames in flight).
    await waitFor(() => decoder.stats.inFlight <= 2 && frames.length >= 1, 5000)
    const afterDrainDropped = decoder.stats.framesDropped
    assert.equal(
      decoder.pushAccessUnit(pFrames[0].annexB, { isKeyframe: false, hasSps: false, hasPps: false }),
      false,
    )
    assert.equal(decoder.stats.framesDropped, afterDrainDropped + 1)

    // Clean SPS+PPS+IDR resumes decoding immediately
    const framesBeforeResume = frames.length
    assert.equal(
      decoder.pushAccessUnit(idr.annexB, { isKeyframe: true, hasSps: true, hasPps: true }),
      true,
    )
    await new Promise(resolve => setTimeout(resolve, 35))
    assert.equal(
      decoder.pushAccessUnit(pFrames[0].annexB, { isKeyframe: false, hasSps: false, hasPps: false }),
      true,
    )
    await new Promise(resolve => setTimeout(resolve, 35))
    assert.equal(
      decoder.pushAccessUnit(pFrames[1].annexB, { isKeyframe: false, hasSps: false, hasPps: false }),
      true,
    )
    await waitFor(() => frames.length > framesBeforeResume, 5000)
    assert.equal(errors.length, 0, `unexpected errors: ${errors.map(e => e.message).join('; ')}`)
  } finally {
    decoder.close()
  }
})

function makeValidJpegWithDims(width, height, fillByte, size = 128) {
  const buf = Buffer.alloc(size, fillByte)
  // SOI
  buf[0] = 0xff
  buf[1] = 0xd8
  // SOF0 marker (length 11: 1 precision + 2 height + 2 width + 1 components + 3 comp info)
  buf[2] = 0xff
  buf[3] = 0xc0
  buf.writeUInt16BE(11, 4)
  buf[6] = 8
  buf.writeUInt16BE(height, 7)
  buf.writeUInt16BE(width, 9)
  buf[11] = 1
  buf[12] = 1
  buf[13] = 0x11
  buf[14] = 0
  // SOS marker
  buf[15] = 0xff
  buf[16] = 0xda
  buf.writeUInt16BE(8, 17)
  // EOI
  buf[size - 2] = 0xff
  buf[size - 1] = 0xd9
  return buf
}

test('PersistentH264Decoder coalesces multi-JPEG stdout burst chunk and emits only newest frame with lazy base64', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'skydive-coalesce-'))
  const stubPath = path.join(tmpDir, 'fake-ffmpeg.mjs')
  const j1 = makeValidJpegWithDims(100, 100, 0x11, 160)
  const j2 = makeValidJpegWithDims(200, 200, 0x22, 180)
  const j3 = makeValidJpegWithDims(320, 240, 0x33, 200)
  const burstBase64 = Buffer.concat([j1, j2, j3]).toString('base64')

  writeFileSync(
    stubPath,
    `#!/usr/bin/env node
const burst = Buffer.from(${JSON.stringify(burstBase64)}, 'base64');
let emitted = false;
process.stdin.on('data', () => {
  if (!emitted) {
    emitted = true;
    process.stdout.write(burst);
  }
});
process.stdin.on('end', () => process.exit(0));
setInterval(() => {}, 1000);
`,
  )
  chmodSync(stubPath, 0o755)

  const frames = []
  const decoder = new PersistentH264Decoder({
    ffmpegPath: stubPath,
    maxWidth: 320,
    maxInFlight: 5,
    onFrame: frame => frames.push(frame),
  })

  try {
    const fakeAu = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88])
    assert.equal(decoder.pushAccessUnit(fakeAu, { isKeyframe: true, hasSps: true, hasPps: true }), true)
    assert.equal(decoder.pushAccessUnit(fakeAu, { isKeyframe: false, hasSps: false, hasPps: false }), true)
    assert.equal(decoder.pushAccessUnit(fakeAu, { isKeyframe: false, hasSps: false, hasPps: false }), true)

    await waitFor(() => frames.length === 1, 3000)
    await new Promise(resolve => setTimeout(resolve, 40))

    assert.equal(frames.length, 1, 'expected only newest JPEG from burst chunk to trigger onFrame')
    assert.equal(frames[0].width, 320)
    assert.equal(frames[0].height, 240)
    assert.deepEqual(frames[0].jpeg, j3)

    const stats = decoder.stats
    assert.equal(stats.framesDecoded, 3)
    assert.equal(stats.framesCoalesced, 2)
    assert.equal(stats.inFlight, 0)

    // Lazy base64 getter computes only on access and caches identical string
    const desc = Object.getOwnPropertyDescriptor(frames[0], 'base64')
    assert.equal(typeof desc?.get, 'function')
    const expectedB64 = j3.toString('base64')
    assert.equal(frames[0].base64, expectedB64)
    assert.equal(frames[0].base64, expectedB64)
  } finally {
    decoder.close()
    rmSync(tmpDir, { recursive: true, force: true })
  }
})
