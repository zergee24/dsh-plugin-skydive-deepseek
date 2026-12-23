const START_CODE = Buffer.from([0x00, 0x00, 0x00, 0x01])

/**
 * Splits an H.264 Annex-B byte stream into raw NAL units (without start codes).
 */
export function splitAnnexBNals(annexB) {
  const buf = Buffer.isBuffer(annexB) ? annexB : Buffer.from(annexB)
  const starts = []
  for (let i = 0; i < buf.length - 3; i++) {
    if (buf[i] === 0 && buf[i + 1] === 0) {
      if (buf[i + 2] === 1) {
        starts.push({ pos: i, len: 3 })
        i += 2
      } else if (i < buf.length - 3 && buf[i + 2] === 0 && buf[i + 3] === 1) {
        starts.push({ pos: i, len: 4 })
        i += 3
      }
    }
  }
  const nals = []
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i].pos + starts[i].len
    const end = i + 1 < starts.length ? starts[i + 1].pos : buf.length
    if (end > start) {
      nals.push(buf.subarray(start, end))
    }
  }
  return nals
}

/**
 * Packetizes an H.264 Annex-B access unit into RFC 6184 RTP payloads (Single NAL or FU-A).
 * Returns an array of { payload, marker, sequenceNumber, timestamp }.
 */
export function packetizeAnnexBToRtp(
  annexB,
  {
    startSeq = 1,
    timestamp = 0,
    mtu = 1200,
    markLast = true,
  } = {},
) {
  const nals = splitAnnexBNals(annexB)
  const packets = []
  let seq = startSeq & 0xffff

  for (let n = 0; n < nals.length; n++) {
    const nal = nals[n]
    const isLastNal = n === nals.length - 1
    if (nal.length <= mtu) {
      packets.push({
        payload: Buffer.from(nal),
        marker: markLast && isLastNal,
        sequenceNumber: seq,
        timestamp: timestamp >>> 0,
      })
      seq = (seq + 1) & 0xffff
      continue
    }

    // FU-A fragmentation (NAL type 28)
    const nalHeader = nal[0]
    const nri = nalHeader & 0xe0
    const nalType = nalHeader & 0x1f
    const fuIndicator = nri | 28
    const maxChunk = Math.max(1, mtu - 2)
    let offset = 1
    while (offset < nal.length) {
      const end = Math.min(nal.length, offset + maxChunk)
      const isStart = offset === 1
      const isEnd = end === nal.length
      const fuHeader = (isStart ? 0x80 : 0) | (isEnd ? 0x40 : 0) | nalType
      const payload = Buffer.allocUnsafe(2 + (end - offset))
      payload[0] = fuIndicator
      payload[1] = fuHeader
      nal.copy(payload, 2, offset, end)
      packets.push({
        payload,
        marker: markLast && isLastNal && isEnd,
        sequenceNumber: seq,
        timestamp: timestamp >>> 0,
      })
      seq = (seq + 1) & 0xffff
      offset = end
    }
  }
  return packets
}

/**
 * RFC 6184 H.264 RTP depacketizer.
 * Supports Single NAL (1..23), STAP-A (24), and FU-A (28).
 * Caches latest SPS (7) / PPS (8) and prepends them to IDR keyframes (5) when missing.
 */
export class H264Depacketizer {
  #sps = null
  #pps = null
  #fuBuffer = null
  #fuLastSeq = null
  #auNals = []
  #auTimestamp = null
  #onAccessUnit = null

  constructor(onAccessUnit) {
    this.#onAccessUnit = typeof onAccessUnit === 'function' ? onAccessUnit : null
  }

  get sps() {
    return this.#sps
  }

  get pps() {
    return this.#pps
  }

  pushPacket(packet) {
    const payload = packet?.payload
    if (!payload || payload.length < 1) return null
    const seq = packet.sequenceNumber ?? packet.header?.sequenceNumber
    const timestamp = (packet.timestamp ?? packet.header?.timestamp ?? 0) >>> 0
    const marker = Boolean(packet.marker ?? packet.header?.marker)

    // Timestamp rollover completes the previous access unit.
    let emitted = null
    if (this.#auTimestamp !== null && timestamp !== this.#auTimestamp && this.#auNals.length > 0) {
      emitted = this.#flushAccessUnit(this.#auTimestamp)
    }
    this.#auTimestamp = timestamp

    const header = payload[0]
    const nalType = header & 0x1f

    if (nalType >= 1 && nalType <= 23) {
      this.#fuBuffer = null
      this.#fuLastSeq = null
      this.#addNal(Buffer.from(payload))
    } else if (nalType === 24) {
      // STAP-A aggregation packet
      this.#fuBuffer = null
      this.#fuLastSeq = null
      let offset = 1
      while (offset + 2 <= payload.length) {
        const size = payload.readUInt16BE(offset)
        offset += 2
        if (size <= 0 || offset + size > payload.length) break
        this.#addNal(Buffer.from(payload.subarray(offset, offset + size)))
        offset += size
      }
    } else if (nalType === 28) {
      // FU-A fragmentation unit
      if (payload.length < 2) return emitted
      const fuHeader = payload[1]
      const startBit = (fuHeader & 0x80) !== 0
      const endBit = (fuHeader & 0x40) !== 0
      const origType = fuHeader & 0x1f
      const reconstructedHeader = (header & 0xe0) | origType
      const fragment = payload.subarray(2)

      if (startBit) {
        this.#fuBuffer = [Buffer.from([reconstructedHeader]), Buffer.from(fragment)]
        this.#fuLastSeq = typeof seq === 'number' ? seq & 0xffff : null
      } else if (this.#fuBuffer) {
        const expectedSeq = this.#fuLastSeq === null ? null : (this.#fuLastSeq + 1) & 0xffff
        if (typeof seq === 'number' && expectedSeq !== null && (seq & 0xffff) !== expectedSeq) {
          // Drop corrupted FU-A assembly on sequence discontinuity.
          this.#fuBuffer = null
          this.#fuLastSeq = null
        } else {
          this.#fuBuffer.push(Buffer.from(fragment))
          if (typeof seq === 'number') this.#fuLastSeq = seq & 0xffff
          if (endBit) {
            this.#addNal(Buffer.concat(this.#fuBuffer))
            this.#fuBuffer = null
            this.#fuLastSeq = null
          }
        }
      }
    }

    if (marker && this.#auNals.length > 0) {
      emitted = this.#flushAccessUnit(timestamp) || emitted
    }
    return emitted
  }

  #addNal(nal) {
    if (!nal || nal.length === 0) return
    const type = nal[0] & 0x1f
    if (type === 7) this.#sps = nal
    if (type === 8) this.#pps = nal
    this.#auNals.push(nal)
  }

  #flushAccessUnit(rtpTimestamp) {
    const nals = this.#auNals
    this.#auNals = []
    this.#auTimestamp = null
    if (nals.length === 0) return null

    const nalTypes = nals.map(n => n[0] & 0x1f)
    const hasIdr = nalTypes.includes(5)
    const hasSps = nalTypes.includes(7)
    const hasPps = nalTypes.includes(8)
    const isKeyframe = hasIdr

    const chunks = []
    if (hasIdr && !hasSps && this.#sps) {
      chunks.push(START_CODE, this.#sps)
    }
    if (hasIdr && !hasPps && this.#pps) {
      chunks.push(START_CODE, this.#pps)
    }
    for (const nal of nals) {
      chunks.push(START_CODE, nal)
    }

    const unit = {
      annexB: Buffer.concat(chunks),
      isKeyframe,
      rtpTimestamp,
      nalTypes,
      hasSps: hasSps || (hasIdr && Boolean(this.#sps)),
      hasPps: hasPps || (hasIdr && Boolean(this.#pps)),
      receivedAt: Date.now(),
    }
    if (this.#onAccessUnit) {
      this.#onAccessUnit(unit)
    }
    return unit
  }
}
