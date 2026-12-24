import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { compareFingerprints, computeFrameFingerprint } from './frame-diff.mjs'

let cachedFfmpegPath
const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))

export function resolveFfmpegPath(explicit = '') {
  if (explicit && existsSync(explicit)) return explicit
  if (cachedFfmpegPath && existsSync(cachedFfmpegPath)) return cachedFfmpegPath

  const candidates = [
    process.env.FFMPEG_PATH,
    // Bundled paths inside dsh-Go rootfs (works in both PRoot and Direct Launch mode)
    path.resolve(MODULE_DIR, '../../../../usr/local/bin/ffmpeg'),
    path.resolve(MODULE_DIR, '../../bin/ffmpeg'),
    path.join(os.homedir(), '.local/bin/ffmpeg'),
    '/usr/local/bin/ffmpeg',
    '/opt/homebrew/bin/ffmpeg',
    '/usr/bin/ffmpeg',
  ].filter(Boolean)

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      cachedFfmpegPath = candidate
      return candidate
    }
  }

  const probe = spawnSync('which', ['ffmpeg'], { encoding: 'utf8' })
  if (probe.status === 0 && probe.stdout.trim()) {
    cachedFfmpegPath = probe.stdout.trim().split('\n')[0]
    return cachedFfmpegPath
  }
  return ''
}

/**
 * Pure-Node JPEG SOF0/SOF1/SOF2/SOF3 header parser to read exact pixel dimensions.
 */
export function readJpegDimensions(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) {
    throw new Error('Invalid JPEG header (missing SOI)')
  }
  let offset = 2
  while (offset + 4 <= b.length) {
    if (b[offset] !== 0xff) {
      offset++
      continue
    }
    while (offset < b.length && b[offset] === 0xff) offset++
    if (offset >= b.length) break
    const marker = b[offset++]
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue
    }
    if (offset + 2 > b.length) break
    const segmentLen = b.readUInt16BE(offset)
    if (segmentLen < 2 || offset + segmentLen > b.length) break
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2 || marker === 0xc3) {
      if (segmentLen >= 7) {
        const height = b.readUInt16BE(offset + 3)
        const width = b.readUInt16BE(offset + 5)
        if (width > 0 && height > 0) return { width, height }
      }
    }
    offset += segmentLen
  }
  throw new Error('JPEG SOF dimension marker not found')
}

/**
 * Pure-Node PNG IHDR header parser to read exact pixel dimensions.
 */
export function readPngDimensions(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  if (b.length < 24 || !b.subarray(0, 8).equals(pngSig)) {
    throw new Error('Invalid PNG header (missing signature)')
  }
  const chunkType = b.subarray(12, 16).toString('ascii')
  if (chunkType !== 'IHDR') {
    throw new Error(`Invalid PNG header (expected IHDR, got ${chunkType})`)
  }
  const width = b.readUInt32BE(16)
  const height = b.readUInt32BE(20)
  if (width <= 0 || height <= 0) {
    throw new Error('Invalid PNG dimensions')
  }
  return { width, height }
}

/**
 * Pure-Node image dimension parser supporting both PNG and JPEG (magic bytes first).
 */
export function readImageDimensions(buf, mimeType = '') {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    return readPngDimensions(b)
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    return readJpegDimensions(b)
  }
  const lower = String(mimeType || '').toLowerCase()
  if (lower.includes('png')) return readPngDimensions(b)
  if (lower.includes('jpeg') || lower.includes('jpg')) return readJpegDimensions(b)
  throw new Error(`Unsupported image format (${mimeType || 'unknown'})`)
}

export function decodeH264KeyframeToJpeg(
  annexB,
  { ffmpegPath = '', quality = 5, timeoutMs = 4000, signal } = {},
) {
  const bin = resolveFfmpegPath(ffmpegPath)
  if (!bin) {
    return Promise.reject(new Error('ffmpeg binary not found; install ffmpeg or set ffmpegPath'))
  }
  const input = Buffer.isBuffer(annexB) ? annexB : Buffer.from(annexB)
  if (input.length === 0) {
    return Promise.reject(new Error('Empty H.264 Annex-B buffer'))
  }
  const startedAt = performance.now()
  return new Promise((resolve, reject) => {
    const proc = spawn(
      bin,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'h264',
        '-i',
        'pipe:0',
        '-frames:v',
        '1',
        '-f',
        'image2pipe',
        '-vcodec',
        'mjpeg',
        '-q:v',
        String(Math.max(2, Math.min(31, Math.round(quality)))),
        'pipe:1',
      ],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    )

    const chunks = []
    const errChunks = []
    let settled = false

    const cleanup = () => {
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
    }
    const fail = (err) => {
      if (settled) return
      settled = true
      cleanup()
      try { proc.kill('SIGKILL') } catch {}
      reject(err)
    }
    const onAbort = () => fail(signal.reason || new Error('H.264 decode aborted'))
    const timer = setTimeout(() => fail(new Error(`ffmpeg decode timed out after ${timeoutMs}ms`)), timeoutMs)
    if (signal) {
      if (signal.aborted) return onAbort()
      signal.addEventListener('abort', onAbort, { once: true })
    }

    proc.stdout.on('data', chunk => chunks.push(chunk))
    proc.stderr.on('data', chunk => errChunks.push(chunk))
    proc.on('error', err => fail(err))
    proc.stdin.on('error', () => {
      // Ignore EPIPE when ffmpeg exits early after reading 1 keyframe.
    })
    proc.on('close', code => {
      if (settled) return
      settled = true
      cleanup()
      const jpeg = Buffer.concat(chunks)
      if (code !== 0 || jpeg.length < 4) {
        const stderr = Buffer.concat(errChunks).toString('utf8').trim()
        reject(new Error(`ffmpeg exited with code ${code}: ${stderr || 'no JPEG output'}`))
        return
      }
      if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg[jpeg.length - 2] !== 0xff || jpeg[jpeg.length - 1] !== 0xd9) {
        reject(new Error('ffmpeg produced malformed JPEG boundaries'))
        return
      }
      try {
        const { width, height } = readJpegDimensions(jpeg)
        resolve({
          jpeg,
          base64: jpeg.toString('base64'),
          width,
          height,
          decodeMs: Math.round((performance.now() - startedAt) * 100) / 100,
          hash: createHash('sha256').update(jpeg).digest('hex').slice(0, 16),
        })
      } catch (err) {
        reject(err)
      }
    })

    proc.stdin.end(input)
  })
}

export class FrameStore {
  #latest = null
  #seq = 0
  #waiters = new Set()

  get latest() {
    return this.#latest
  }

  get seq() {
    return this.#seq
  }

  update(frame) {
    this.#seq += 1
    const fingerprint = frame.fingerprint || (frame.jpeg ? computeFrameFingerprint(frame.jpeg) : null)
    this.#latest = {
      ...frame,
      fingerprint,
      seq: this.#seq,
      capturedAt: Date.now(),
    }
    for (const waiter of Array.from(this.#waiters)) {
      if (waiter.onFrame) {
        waiter.onFrame(this.#latest)
      } else if (this.#seq > waiter.afterSeq) {
        this.#waiters.delete(waiter)
        waiter.resolve(this.#latest)
      }
    }
    return this.#latest
  }

  waitForFrame({ afterSeq = 0, timeoutMs = 4000, signal } = {}) {
    if (this.#latest && this.#seq > afterSeq) {
      return Promise.resolve(this.#latest)
    }
    if (signal?.aborted) {
      return Promise.reject(signal.reason || new Error('Frame wait aborted'))
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        afterSeq,
        resolve: frame => {
          cleanup()
          resolve(frame)
        },
        reject: err => {
          cleanup()
          reject(err)
        },
      }
      const onAbort = () => waiter.reject(signal.reason || new Error('Frame wait aborted'))
      const timer = setTimeout(() => {
        if (this.#latest) {
          // Return latest cached frame if no newer keyframe arrived before timeout.
          waiter.resolve(this.#latest)
        } else {
          waiter.reject(new Error(`Timed out waiting for H.264 keyframe (${timeoutMs}ms)`))
        }
      }, timeoutMs)
      const cleanup = () => {
        clearTimeout(timer)
        this.#waiters.delete(waiter)
        if (signal) signal.removeEventListener('abort', onAbort)
      }
      this.#waiters.add(waiter)
      if (signal) signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  waitForVisualChange({
    baselineFingerprint = null,
    afterSeq = 0,
    timeoutMs = 300,
    minWaitMs = 40,
    signal,
  } = {}) {
    if (signal?.aborted) {
      return Promise.reject(signal.reason || new Error('Frame wait aborted'))
    }
    const effectiveMinWait = baselineFingerprint ? Math.max(0, Math.min(minWaitMs, timeoutMs)) : 0
    const isChanged = frame => {
      if (!frame || frame.seq <= afterSeq) return false
      if (!baselineFingerprint) return true
      return compareFingerprints(baselineFingerprint, frame.fingerprint).changed === true
    }

    if (effectiveMinWait === 0 && isChanged(this.#latest)) {
      return Promise.resolve(this.#latest)
    }

    return new Promise((resolve, reject) => {
      let settled = false
      let minElapsed = effectiveMinWait === 0
      let minTimer = null
      let timeoutTimer = null

      const cleanup = () => {
        clearTimeout(minTimer)
        clearTimeout(timeoutTimer)
        this.#waiters.delete(waiter)
        if (signal) signal.removeEventListener('abort', onAbort)
      }
      const finishResolve = frame => {
        if (settled) return
        settled = true
        cleanup()
        resolve(frame)
      }
      const finishReject = err => {
        if (settled) return
        settled = true
        cleanup()
        reject(err)
      }
      const onAbort = () => finishReject(signal.reason || new Error('Frame wait aborted'))

      const waiter = {
        afterSeq,
        onFrame: frame => {
          if (minElapsed && isChanged(frame)) {
            finishResolve(frame)
          }
        },
        resolve: finishResolve,
        reject: finishReject,
      }

      if (effectiveMinWait > 0) {
        minTimer = setTimeout(() => {
          minElapsed = true
          if (isChanged(this.#latest)) {
            finishResolve(this.#latest)
          }
        }, effectiveMinWait)
      }

      timeoutTimer = setTimeout(() => {
        if (this.#latest) {
          finishResolve(this.#latest)
        } else {
          finishReject(new Error(`Timed out waiting for visual change (${timeoutMs}ms)`))
        }
      }, timeoutMs)

      this.#waiters.add(waiter)
      if (signal) signal.addEventListener('abort', onAbort, { once: true })
    })
  }
}

const JPEG_SOI = Buffer.from([0xff, 0xd8])
const JPEG_EOI = Buffer.from([0xff, 0xd9])
// H.264 Access Unit Delimiter (AUD) flushes the ffmpeg h264 parser immediately after each AU.
const H264_AUD = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x09, 0xf0])
const MAX_STDOUT_BUFFER_BYTES = 4 * 1024 * 1024
const RESTART_BACKOFF_MS = [150, 500, 1500, 1500, 1500]
const MAX_RESTARTS = 5
const KEYFRAME_REQUEST_COOLDOWN_MS = 500
const DEFAULT_MAX_IN_FLIGHT = 3
const DEFAULT_MAX_STDIN_BYTES = 65536

export class PersistentH264Decoder {
  #ffmpegPath
  #maxWidth
  #quality
  #maxInFlight
  #maxStdinBytes
  #onFrame
  #onError
  #onNeedKeyframe
  #proc = null
  #closed = false
  #synced = false
  #sheddingUntilKeyframe = false
  #inFlight = 0
  #stdoutBuf = Buffer.alloc(0)
  #pushTimes = []
  #lastPushAt = 0
  #lastOutputAt = 0
  #framesDecoded = 0
  #framesDropped = 0
  #framesCoalesced = 0
  #timingSamples = 0
  #restarts = 0
  #lastDecodeMs = 0
  #totalDecodeMs = 0
  #restartTimer = null
  #lastKeyframeRequestAt = 0

  constructor({
    ffmpegPath = '',
    maxWidth = 1056,
    quality = 5,
    maxInFlight = DEFAULT_MAX_IN_FLIGHT,
    maxStdinBytes = DEFAULT_MAX_STDIN_BYTES,
    onFrame = null,
    onError = null,
    onNeedKeyframe = null,
  } = {}) {
    this.#ffmpegPath = ffmpegPath
    this.#maxWidth = Number.isInteger(maxWidth) && maxWidth > 0 ? maxWidth : 0
    this.#quality = Math.max(2, Math.min(31, Math.round(Number(quality) || 5)))
    this.#maxInFlight = Number.isInteger(maxInFlight) && maxInFlight >= 1 ? maxInFlight : DEFAULT_MAX_IN_FLIGHT
    this.#maxStdinBytes = Number.isInteger(maxStdinBytes) && maxStdinBytes > 0 ? maxStdinBytes : DEFAULT_MAX_STDIN_BYTES
    this.#onFrame = onFrame
    this.#onError = onError
    this.#onNeedKeyframe = onNeedKeyframe
  }

  get pid() {
    return this.#proc?.pid ?? null
  }

  get stats() {
    return {
      mode: 'stream',
      framesDecoded: this.#framesDecoded,
      framesDropped: this.#framesDropped,
      framesCoalesced: this.#framesCoalesced,
      inFlight: this.#inFlight,
      restarts: this.#restarts,
      lastDecodeMs: this.#lastDecodeMs,
      avgDecodeMs: this.#timingSamples > 0
        ? Math.round((this.#totalDecodeMs / this.#timingSamples) * 100) / 100
        : 0,
      running: Boolean(this.#proc && !this.#closed && this.#proc.exitCode === null && !this.#proc.killed),
    }
  }

  #resetStreamState() {
    this.#stdoutBuf = Buffer.alloc(0)
    this.#pushTimes = []
    this.#inFlight = 0
    this.#sheddingUntilKeyframe = false
    this.#lastOutputAt = 0
  }

  #requestKeyframe(force = false) {
    if (this.#closed || typeof this.#onNeedKeyframe !== 'function') return
    const now = Date.now()
    if (!force && now - this.#lastKeyframeRequestAt < KEYFRAME_REQUEST_COOLDOWN_MS) return
    this.#lastKeyframeRequestAt = now
    try {
      this.#onNeedKeyframe()
    } catch {
      // Ignore callback failures to keep decoder loop intact.
    }
  }

  #buildArgs() {
    // Use low_delay + probesize=32 + analyzeduration=0 + slice threading (zero frame-reorder delay)
    // WITHOUT -fflags nobuffer: nobuffer drops the initial IDR packet during stream probing,
    // which breaks subsequent P-frame references until the next IDR arrives.
    return [
      '-hide_banner',
      '-loglevel',
      'error',
      '-flags',
      'low_delay',
      '-probesize',
      '32',
      '-analyzeduration',
      '0',
      '-thread_type',
      'slice',
      '-threads',
      '2',
      '-f',
      'h264',
      '-i',
      'pipe:0',
      ...(this.#maxWidth > 0 ? ['-vf', `scale='min(${this.#maxWidth},iw)':-2:flags=fast_bilinear`] : []),
      '-f',
      'image2pipe',
      '-vcodec',
      'mjpeg',
      '-q:v',
      String(this.#quality),
      'pipe:1',
    ]
  }

  #spawn() {
    if (this.#closed || this.#proc) return Boolean(this.#proc)
    const bin = resolveFfmpegPath(this.#ffmpegPath)
    if (!bin) {
      this.#onError?.(new Error('ffmpeg binary not found; install ffmpeg or set ffmpegPath'))
      return false
    }

    const proc = spawn(bin, this.#buildArgs(), { stdio: ['pipe', 'pipe', 'pipe'] })
    this.#proc = proc
    this.#resetStreamState()
    const errChunks = []

    proc.stdout.on('data', chunk => {
      if (this.#closed || this.#proc !== proc) return
      this.#handleStdoutChunk(chunk)
    })

    proc.stderr.on('data', chunk => {
      if (errChunks.length < 16) errChunks.push(chunk)
    })

    proc.stdin.on('error', err => {
      if (err?.code === 'EPIPE' || err?.code === 'ERR_STREAM_DESTROYED' || this.#closed) return
      this.#onError?.(err)
    })

    let handledExit = false
    const onUnexpectedExit = (reason) => {
      if (handledExit) return
      handledExit = true
      if (this.#proc === proc) {
        this.#proc = null
      }
      this.#resetStreamState()
      if (this.#closed) return

      this.#synced = false
      const stderr = Buffer.concat(errChunks).toString('utf8').trim()
      const detail = stderr ? `${reason}: ${stderr}` : reason

      if (this.#restarts < MAX_RESTARTS) {
        const delay = RESTART_BACKOFF_MS[this.#restarts] ?? 1500
        this.#restarts += 1
        this.#onError?.(new Error(`PersistentH264Decoder exited (${detail}); restarting #${this.#restarts} in ${delay}ms`))
        this.#restartTimer = setTimeout(() => {
          this.#restartTimer = null
          if (this.#closed) return
          if (this.#spawn()) {
            this.#requestKeyframe(true)
          }
        }, delay)
        this.#restartTimer.unref?.()
      } else {
        this.#onError?.(new Error(`PersistentH264Decoder exited (${detail}); max restarts (${MAX_RESTARTS}) reached`))
      }
    }

    proc.on('error', err => {
      this.#onError?.(err)
      onUnexpectedExit(err.message || 'spawn error')
    })

    proc.on('close', (code, signal) => {
      onUnexpectedExit(signal ? `signal ${signal}` : `code ${code}`)
    })

    return true
  }

  #handleStdoutChunk(chunk) {
    this.#stdoutBuf = this.#stdoutBuf.length === 0 ? chunk : Buffer.concat([this.#stdoutBuf, chunk])
    const completed = []

    while (this.#stdoutBuf.length > 0) {
      const soi = this.#stdoutBuf.indexOf(JPEG_SOI)
      if (soi === -1) {
        // Keep trailing 0xFF in case 0xD8 arrives at the start of the next chunk.
        this.#stdoutBuf = this.#stdoutBuf[this.#stdoutBuf.length - 1] === 0xff
          ? Buffer.from([0xff])
          : Buffer.alloc(0)
        break
      }
      if (soi > 0) {
        this.#stdoutBuf = this.#stdoutBuf.subarray(soi)
      }
      const eoi = this.#stdoutBuf.indexOf(JPEG_EOI, 2)
      if (eoi === -1) {
        break
      }
      const end = eoi + 2
      completed.push(Buffer.from(this.#stdoutBuf.subarray(0, end)))
      this.#stdoutBuf = this.#stdoutBuf.subarray(end)
    }

    if (completed.length > 0) {
      this.#lastOutputAt = performance.now()
      // Coalesce burst chunks: account for all earlier frames, but only parse & emit the newest JPEG.
      for (let i = 0; i < completed.length - 1; i += 1) {
        if (this.#pushTimes.length > 0) this.#pushTimes.shift()
        this.#inFlight = Math.max(0, this.#inFlight - 1)
        this.#framesDecoded += 1
        this.#framesCoalesced += 1
      }
      this.#emitDecodedJpeg(completed[completed.length - 1])
    }

    if (this.#stdoutBuf.length > MAX_STDOUT_BUFFER_BYTES) {
      const nextSoi = this.#stdoutBuf.indexOf(JPEG_SOI, 2)
      this.#stdoutBuf = nextSoi > 0 ? Buffer.from(this.#stdoutBuf.subarray(nextSoi)) : Buffer.alloc(0)
      this.#onError?.(new Error(`PersistentH264Decoder stdout buffer exceeded ${MAX_STDOUT_BUFFER_BYTES} bytes; resyncing`))
    }
  }

  #emitDecodedJpeg(jpeg) {
    const pushedAt = this.#pushTimes.length > 0 ? this.#pushTimes.shift() : this.#lastPushAt
    this.#inFlight = Math.max(0, this.#inFlight - 1)
    this.#framesDecoded += 1
    try {
      const { width, height } = readJpegDimensions(jpeg)
      const fingerprint = computeFrameFingerprint(jpeg)
      const decodeMs = pushedAt > 0 ? Math.max(0, Math.round((performance.now() - pushedAt) * 100) / 100) : 0
      this.#lastDecodeMs = decodeMs
      this.#totalDecodeMs += decodeMs
      this.#timingSamples += 1
      const frame = {
        jpeg,
        width,
        height,
        decodeMs,
        hash: fingerprint.sha16,
        fingerprint,
      }
      let cachedBase64 = null
      Object.defineProperty(frame, 'base64', {
        enumerable: true,
        configurable: true,
        get() {
          if (cachedBase64 === null) {
            cachedBase64 = jpeg.toString('base64')
          }
          return cachedBase64
        },
      })
      this.#onFrame?.(frame)
    } catch (err) {
      this.#onError?.(err)
    }
  }

  pushAccessUnit(annexB, { isKeyframe = false, hasSps = false, hasPps = false } = {}) {
    if (this.#closed) return false
    const input = Buffer.isBuffer(annexB) ? annexB : Buffer.from(annexB || [])
    if (input.length === 0) return false
    const isCleanIdr = Boolean(isKeyframe && hasSps && hasPps)

    if (!this.#synced) {
      if (!isCleanIdr) {
        this.#requestKeyframe(false)
        return false
      }
      if (!this.#proc && !this.#restartTimer) {
        if (!this.#spawn()) return false
      }
      if (!this.#proc) {
        this.#requestKeyframe(false)
        return false
      }
      this.#synced = true
      this.#sheddingUntilKeyframe = false
    }

    if (!this.#proc || !this.#proc.stdin || this.#proc.stdin.destroyed || this.#proc.stdin.writableEnded) {
      this.#synced = false
      this.#sheddingUntilKeyframe = false
      this.#requestKeyframe(false)
      return false
    }

    const stdinBytes = this.#proc.stdin.writableLength || 0
    const now = performance.now()
    const parserStale = this.#inFlight > 0
      && stdinBytes === 0
      && now - (this.#lastOutputAt || this.#lastPushAt) > 1000
    if (parserStale) {
      // ffmpeg likely dropped a corrupt/incomplete AU without emitting a JPEG; reclaim wedged slots.
      this.#inFlight = 0
      this.#pushTimes = []
    }
    if (this.#sheddingUntilKeyframe) {
      if (isCleanIdr && this.#inFlight <= this.#maxInFlight && stdinBytes <= this.#maxStdinBytes) {
        this.#sheddingUntilKeyframe = false
      } else {
        this.#framesDropped += 1
        this.#requestKeyframe(false)
        return false
      }
    } else if (this.#inFlight >= this.#maxInFlight || stdinBytes > this.#maxStdinBytes) {
      const allowFreshIdr = isCleanIdr && stdinBytes <= this.#maxStdinBytes && this.#inFlight < this.#maxInFlight + 2
      if (!allowFreshIdr) {
        this.#sheddingUntilKeyframe = true
        this.#framesDropped += 1
        this.#requestKeyframe(false)
        return false
      }
    }

    try {
      const payload = Buffer.concat([input, H264_AUD])
      this.#proc.stdin.write(payload)
      this.#lastPushAt = now
      this.#pushTimes.push(now)
      this.#inFlight += 1
      return true
    } catch (err) {
      if (err?.code === 'EPIPE' || err?.code === 'ERR_STREAM_DESTROYED') {
        this.#synced = false
        this.#sheddingUntilKeyframe = false
        this.#requestKeyframe(false)
        return false
      }
      this.#onError?.(err)
      return false
    }
  }

  close() {
    if (this.#closed) return
    this.#closed = true
    this.#synced = false
    if (this.#restartTimer) {
      clearTimeout(this.#restartTimer)
      this.#restartTimer = null
    }
    this.#resetStreamState()
    const proc = this.#proc
    this.#proc = null
    if (proc) {
      try { proc.stdin?.end() } catch {}
      try { proc.kill('SIGTERM') } catch {}
      const killTimer = setTimeout(() => {
        try {
          if (proc.exitCode === null) proc.kill('SIGKILL')
        } catch {}
      }, 200)
      killTimer.unref?.()
      proc.once('exit', () => clearTimeout(killTimer))
    }
  }
}
