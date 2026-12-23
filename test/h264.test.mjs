import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { decodeH264KeyframeToJpeg, readJpegDimensions, resolveFfmpegPath } from '../src/media/frame-decoder.mjs'
import { H264Depacketizer, packetizeAnnexBToRtp } from '../src/media/h264-depacketizer.mjs'

export function generateTestH264AnnexB({ width = 360, height = 640, frames = 2, ffmpegPath = resolveFfmpegPath() } = {}) {
  assert.ok(ffmpegPath, 'ffmpeg must be available for H.264 tests')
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
      '1',
      '-x264-params',
      'repeat-headers=1:annexb=1',
      '-f',
      'h264',
      'pipe:1',
    ],
    { maxBuffer: 8 * 1024 * 1024 },
  )
  assert.equal(res.status, 0, `ffmpeg h264 encode failed: ${res.stderr?.toString('utf8')}`)
  assert.ok(res.stdout.length > 0, 'encoded h264 buffer is empty')
  return res.stdout
}

test('H.264 Annex-B -> RFC 6184 FU-A RTP -> depacketizer -> JPEG decode preserves exact 360x640 dimensions', async () => {
  const annexB = generateTestH264AnnexB({ width: 360, height: 640, frames: 1 })
  // Force FU-A fragmentation with a small MTU (250 bytes)
  const packets = packetizeAnnexBToRtp(annexB, { startSeq: 100, timestamp: 9000, mtu: 250 })
  assert.ok(packets.length > 3, 'expected FU-A fragmentation across multiple RTP packets')
  assert.equal(packets.at(-1).marker, true)

  const units = []
  const depkt = new H264Depacketizer(unit => units.push(unit))
  for (const pkt of packets) depkt.pushPacket(pkt)

  assert.equal(units.length, 1)
  assert.equal(units[0].isKeyframe, true)
  assert.equal(units[0].hasSps, true)
  assert.equal(units[0].hasPps, true)

  const decoded = await decodeH264KeyframeToJpeg(units[0].annexB)
  assert.equal(decoded.width, 360)
  assert.equal(decoded.height, 640)
  assert.deepEqual(readJpegDimensions(decoded.jpeg), { width: 360, height: 640 })
  assert.ok(decoded.base64.length > 100)
})
