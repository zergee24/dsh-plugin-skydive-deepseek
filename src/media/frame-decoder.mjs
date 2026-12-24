import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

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
    this.#latest = {
      ...frame,
      seq: this.#seq,
      capturedAt: Date.now(),
    }
    for (const waiter of Array.from(this.#waiters)) {
      if (this.#seq > waiter.afterSeq) {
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
}
