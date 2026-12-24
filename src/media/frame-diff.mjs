import { createHash } from 'node:crypto'

const BUCKET_COUNT = 32
const MAX_SAMPLE_BYTES_EXACT = 2 * 1024 * 1024
const SAMPLES_PER_BUCKET_LARGE = 256
const SCORE_CHANGE_THRESHOLD = 0.015
const BYTE_DELTA_CHANGE_THRESHOLD = 0.02

/**
 * Find the byte range of entropy-coded JPEG scan payload after the SOS header
 * (and before trailing EOI), falling back to the full buffer for synthetic inputs.
 */
function findPayloadRange(buf) {
  const len = buf.length
  if (len < BUCKET_COUNT) {
    return { start: 0, end: len }
  }
  const end = len >= 2 && buf[len - 2] === 0xff && buf[len - 1] === 0xd9 ? len - 2 : len
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2
    while (offset + 4 <= end) {
      if (buf[offset] !== 0xff) {
        offset += 1
        continue
      }
      while (offset < end && buf[offset] === 0xff) offset += 1
      if (offset >= end) break
      const marker = buf[offset++]
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue
      }
      if (offset + 2 > end) break
      const segmentLen = buf.readUInt16BE(offset)
      if (segmentLen < 2 || offset + segmentLen > end) break
      if (marker === 0xda) {
        const scanStart = offset + segmentLen
        if (end - scanStart >= BUCKET_COUNT) {
          return { start: scanStart, end }
        }
        break
      }
      offset += segmentLen
    }
  }
  return { start: 0, end }
}

/**
 * Fast deterministic structural fingerprint over a JPEG buffer (zero extra deps).
 */
export function computeFrameFingerprint(jpegBuffer) {
  const buf = Buffer.isBuffer(jpegBuffer)
    ? jpegBuffer
    : jpegBuffer
      ? Buffer.from(jpegBuffer)
      : Buffer.alloc(0)
  const sha16 = createHash('sha256').update(buf).digest('hex').slice(0, 16)
  const bytes = buf.length
  const buckets = new Array(BUCKET_COUNT).fill(0)

  if (bytes === 0) {
    return { sha16, bytes, buckets }
  }

  const { start, end } = findPayloadRange(buf)
  const payloadLen = Math.max(1, end - start)
  const useExact = payloadLen <= MAX_SAMPLE_BYTES_EXACT

  for (let i = 0; i < BUCKET_COUNT; i += 1) {
    const bStart = start + Math.floor((i * payloadLen) / BUCKET_COUNT)
    const bEnd = start + Math.floor(((i + 1) * payloadLen) / BUCKET_COUNT)
    if (bEnd <= bStart) {
      buckets[i] = Math.round((buf[Math.min(bStart, bytes - 1)] / 255) * 1e6) / 1e6
      continue
    }
    let sum = 0
    let count = 0
    if (useExact) {
      for (let pos = bStart; pos < bEnd; pos += 1) {
        sum += buf[pos]
      }
      count = bEnd - bStart
    } else {
      const span = bEnd - bStart
      const step = Math.max(1, Math.floor(span / SAMPLES_PER_BUCKET_LARGE))
      for (let pos = bStart; pos < bEnd; pos += step) {
        sum += buf[pos]
        count += 1
      }
    }
    buckets[i] = count > 0 ? Math.round((sum / (count * 255)) * 1e6) / 1e6 : 0
  }

  return { sha16, bytes, buckets }
}

/**
 * Compare two frame fingerprints produced by computeFrameFingerprint.
 * Returns normalized change score in [0, 1] and boolean `changed`.
 */
export function compareFingerprints(prev, next) {
  if (!prev || !next) {
    return { changed: true, score: 1 }
  }
  if (prev.sha16 && next.sha16 && prev.sha16 === next.sha16) {
    return { changed: false, score: 0 }
  }

  const prevBuckets = Array.isArray(prev.buckets) ? prev.buckets : []
  const nextBuckets = Array.isArray(next.buckets) ? next.buckets : []
  const bucketLen = Math.min(prevBuckets.length, nextBuckets.length)

  let bucketDelta = 0
  if (bucketLen > 0) {
    let totalDiff = 0
    for (let i = 0; i < bucketLen; i += 1) {
      totalDiff += Math.abs((nextBuckets[i] || 0) - (prevBuckets[i] || 0))
    }
    bucketDelta = totalDiff / bucketLen
  }

  const prevBytes = Number(prev.bytes) || 0
  const nextBytes = Number(next.bytes) || 0
  const maxBytes = Math.max(prevBytes, nextBytes)
  const byteDelta = maxBytes > 0 ? Math.abs(nextBytes - prevBytes) / maxBytes : 0

  const rawScore = bucketLen > 0 ? bucketDelta * 0.7 + byteDelta * 0.3 : byteDelta
  const score = Math.min(1, Math.max(0, Math.round(rawScore * 10000) / 10000))
  const changed = score >= SCORE_CHANGE_THRESHOLD || byteDelta > BYTE_DELTA_CHANGE_THRESHOLD
  return { changed, score }
}

/**
 * Tracks consecutive unchanged screens, repeated identical actions, and failed actions
 * so the controller can escalate or break loops.
 */
export class StagnationTracker {
  #stuckThreshold
  #lastFingerprint = null
  #lastActionKey = ''
  #unchangedTurns = 0
  #repeatedActionCount = 0

  constructor({ stuckThreshold = 2 } = {}) {
    this.#stuckThreshold = Number.isInteger(stuckThreshold) && stuckThreshold >= 1 ? stuckThreshold : 2
  }

  observe({ fingerprint, actionKey = '', actionFailed = false } = {}) {
    let screenChanged = true
    if (this.#lastFingerprint !== null) {
      const cmp = compareFingerprints(this.#lastFingerprint, fingerprint)
      screenChanged = cmp.changed
      if (screenChanged) {
        this.#unchangedTurns = 0
      } else {
        this.#unchangedTurns += 1
      }
    } else {
      this.#unchangedTurns = 0
    }

    if (fingerprint) {
      this.#lastFingerprint = fingerprint
    }

    const normAction = typeof actionKey === 'string' ? actionKey.trim() : ''
    if (normAction) {
      if (normAction === this.#lastActionKey) {
        this.#repeatedActionCount += 1
      } else {
        this.#lastActionKey = normAction
        this.#repeatedActionCount = 1
      }
    } else {
      this.#lastActionKey = ''
      this.#repeatedActionCount = 0
    }

    let isStuck = false
    let reason = null
    if (actionFailed) {
      isStuck = true
      reason = 'action_failed'
    } else if (this.#unchangedTurns >= this.#stuckThreshold) {
      isStuck = true
      reason = 'screen_unchanged'
    } else if (this.#repeatedActionCount >= this.#stuckThreshold) {
      isStuck = true
      reason = 'repeated_action'
    }

    return {
      screenChanged,
      unchangedTurns: this.#unchangedTurns,
      repeatedActionCount: this.#repeatedActionCount,
      isStuck,
      reason,
    }
  }

  reset() {
    this.#lastFingerprint = null
    this.#lastActionKey = ''
    this.#unchangedTurns = 0
    this.#repeatedActionCount = 0
  }
}
