import { spawnSync } from 'node:child_process'
import { MediaStreamTrack, RTCPeerConnection, RtpHeader, RtpPacket, useH264, useOPUS } from 'werift'
import { resolveFfmpegPath } from '../src/media/frame-decoder.mjs'
import { packetizeAnnexBToRtp } from '../src/media/h264-depacketizer.mjs'
import { hasValidH264VideoAnswer } from '../src/protocol/skydive.mjs'
import { SkydiveBridgeServer } from '../src/server/skydive-bridge.mjs'

const live = process.argv.includes('--live')
const goalArgIdx = process.argv.indexOf('--goal')
const goal = goalArgIdx >= 0 && process.argv[goalArgIdx + 1]
  ? process.argv[goalArgIdx + 1]
  : live
    ? 'Highlight the WLAN card with a box and click it using visual coordinates (use click, not tap_text)'
    : '找到并点击屏幕中央的 WLAN 按钮，先用框标出再点击'

const WLAN_BOX = { xMin: 24, xMax: 336, yMin: 156, yMax: 228 }

function encodePngToH264(ffmpegPath, pngBuffer) {
  const res = spawnSync(
    ffmpegPath,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'png_pipe',
      '-i',
      'pipe:0',
      '-frames:v',
      '1',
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
    { input: pngBuffer, maxBuffer: 8 * 1024 * 1024 },
  )
  if (res.status !== 0 || !res.stdout.length) {
    throw new Error(`ffmpeg png->h264 encode failed: ${res.stderr?.toString('utf8')}`)
  }
  return res.stdout
}

function makePilSettingsPng(width = 360, height = 640) {
  const py = `
import io, sys
from PIL import Image, ImageDraw, ImageFont

W, H = ${width}, ${height}
img = Image.new("RGB", (W, H), (15, 23, 42))
draw = ImageDraw.Draw(img)

def load_font(size):
    for fp in (
        "/System/Library/Fonts/Helvetica.ttc",
        "/System/Library/Fonts/PingFang.ttc",
        "/System/Library/Fonts/Supplemental/Arial.ttf",
    ):
        try:
            return ImageFont.truetype(fp, size)
        except Exception:
            pass
    return ImageFont.load_default()

title_font = load_font(26)
row_font = load_font(22)
sub_font = load_font(14)

# Header bar: Settings (y=32..100)
draw.rounded_rectangle([16, 32, W - 16, 100], radius=14, fill=(30, 41, 59))
draw.text((34, 52), "Settings", fill=(248, 250, 252), font=title_font)

rows = [
    ("WLAN", "Connected · Office-5G", (29, 78, 216), (255, 255, 255), (219, 234, 254), 156, 228),
    ("Bluetooth", "On · 2 devices", (30, 41, 59), (241, 245, 249), (148, 163, 184), 244, 316),
    ("Display", "Adaptive brightness", (30, 41, 59), (241, 245, 249), (148, 163, 184), 332, 404),
    ("Battery", "86% · Normal", (30, 41, 59), (241, 245, 249), (148, 163, 184), 420, 492),
]

for label, sub, bg, fg, sfg, y0, y1 in rows:
    draw.rounded_rectangle([24, y0, 336, y1], radius=12, fill=bg)
    draw.text((44, y0 + 14), label, fill=fg, font=row_font)
    draw.text((44, y0 + 44), sub, fill=sfg, font=sub_font)
    draw.text((308, y0 + 22), ">", fill=sfg, font=row_font)

buf = io.BytesIO()
img.save(buf, format="PNG")
sys.stdout.buffer.write(buf.getvalue())
`
  const res = spawnSync('python3', ['-c', py], { maxBuffer: 8 * 1024 * 1024 })
  if (res.status !== 0 || !res.stdout.length) return null
  return res.stdout
}

function makeSyntheticPhoneH264(ffmpegPath, width = 360, height = 640) {
  const png = makePilSettingsPng(width, height)
  if (png) {
    return { annexB: encodePngToH264(ffmpegPath, png), renderer: 'python-pil-settings' }
  }
  // Fallback: crisp Android-like Settings cards using ffmpeg lavfi filters
  const vf = [
    `color=c=#0f172a:s=${width}x${height}:r=10:d=0.5`,
    `drawbox=x=24:y=60:w=${width - 48}:h=64:color=#1e293b:t=fill`,
    `drawbox=x=24:y=156:w=${width - 48}:h=72:color=#1d4ed8:t=fill`,
    `drawbox=x=24:y=244:w=${width - 48}:h=72:color=#1e293b:t=fill`,
    `drawbox=x=24:y=332:w=${width - 48}:h=72:color=#1e293b:t=fill`,
  ].join(',')
  const res = spawnSync(
    ffmpegPath,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      vf,
      '-frames:v',
      '1',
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
  if (res.status !== 0 || !res.stdout.length) {
    throw new Error(`ffmpeg encode failed: ${res.stderr?.toString('utf8')}`)
  }
  return { annexB: res.stdout, renderer: 'ffmpeg-drawbox-fallback' }
}

function evaluateGrounding(batches) {
  const allCmds = batches.flatMap(b => b.commands.map(c => c.command))
  const clicks = allCmds.filter(c => c.type === 'computer.click' && c.x && c.y)
  const tapTexts = allCmds.filter(c => c.type === 'computer.tap_text')
  const clickHit = clicks.find(c => {
    const x = c.x.absolute ?? c.x
    const y = c.y.absolute ?? c.y
    return x >= WLAN_BOX.xMin && x <= WLAN_BOX.xMax && y >= WLAN_BOX.yMin && y <= WLAN_BOX.yMax
  })
  const tapTextHit = tapTexts.find(c => String(c.text || '').toLowerCase().includes('wlan'))
  return {
    targetBox: WLAN_BOX,
    clickCoords: clicks.map(c => ({ x: c.x.absolute ?? c.x, y: c.y.absolute ?? c.y })),
    clickHitWlan: Boolean(clickHit),
    tapTextHitWlan: Boolean(tapTextHit),
    passed: Boolean(clickHit || tapTextHit),
  }
}

function waitForIceComplete(pc, timeoutMs = 2500, candidateSettleMs = 150) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve()
  if (pc.localDescription?.sdp?.includes('\na=candidate:') || pc.localDescription?.sdp?.startsWith('a=candidate:')) {
    return new Promise(resolve => setTimeout(resolve, Math.min(candidateSettleMs, timeoutMs)))
  }
  return new Promise(resolve => {
    let done = false
    let settleTimer = null
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (settleTimer) clearTimeout(settleTimer)
      resolve()
    }
    const timer = setTimeout(finish, timeoutMs)
    pc.iceGatheringStateChange?.subscribe?.(s => {
      if (s === 'complete') finish()
    })
    pc.onIceCandidate?.subscribe?.(candidate => {
      if (!done && candidate && !settleTimer) {
        settleTimer = setTimeout(finish, Math.min(candidateSettleMs, timeoutMs))
      }
    })
  })
}

const ffmpegPath = resolveFfmpegPath()
if (!ffmpegPath) throw new Error('ffmpeg not found')

if (live && !process.env.DEEPSEEK_API_KEY) {
  console.error('Missing DEEPSEEK_API_KEY for --live mode. Run without --live for offline deterministic PoC.')
  process.exit(1)
}

const t0 = performance.now()
const activeModel = live ? (process.env.DEEPSEEK_VLA_MODEL || 'deepseek-flash') : 'sd-fast'
const metrics = {
  mode: live ? 'live-deepseek-api' : 'offline-deterministic',
  model: activeModel,
  goal,
  ffmpegPath,
  renderer: null,
  handshakeMs: 0,
  iceMs: 0,
  firstKeyframeDecodeMs: 0,
  modelMs: 0,
  totalMs: 0,
  frameDims: null,
  emittedBatches: [],
  groundingCheck: null,
  errors: [],
}

const bridge = new SkydiveBridgeServer({
  config: {
    port: 0,
    channel: live ? 'openai-compatible' : 'auto',
    model: activeModel,
    maxTurns: 1,
    settleMs: 100,
    safetyMode: 'balanced',
    ffmpegPath,
  },
  modelFn: live
    ? null
    : async () => ({
        thought: 'Located highlighted action card at upper middle',
        actions: [
          { type: 'box', id: 'target_wlan', x: 67, y: 244, width: 866, height: 112, color: '#38bdf8' },
          { type: 'label', id: 'lbl_wlan', x: 80, y: 222, text: 'WLAN (DeepSeek V4.1 Flash)' },
          { type: 'click', x: 500, y: 300, button: 'left' },
        ],
        continue: false,
      }),
  onEvent(evt) {
    if (evt.type === 'frame.decoded' && metrics.firstKeyframeDecodeMs === 0) {
      metrics.firstKeyframeDecodeMs = evt.decodeMs
      metrics.frameDims = `${evt.width}x${evt.height}`
    }
    if (evt.type === 'commands.sent') {
      metrics.modelMs = evt.modelMs
      metrics.emittedBatches.push({
        turn: evt.turn,
        batchSeq: evt.batchSeq,
        thought: evt.thought,
        commands: evt.commands,
      })
    }
    if (evt.type === 'turn.error' || evt.type === 'frame.decode_error' || evt.type === 'error') {
      metrics.errors.push({ type: evt.type, error: evt.error })
    }
  },
})

await bridge.start()
const clientPc = new RTCPeerConnection({
  codecs: { video: [useH264()], audio: [useOPUS()] },
})
let streamTimer = null
let runError = null

try {
  const audioTrack = new MediaStreamTrack({ kind: 'audio' })
  const videoTrack = new MediaStreamTrack({ kind: 'video' })
  clientPc.addTransceiver(audioTrack, { direction: 'sendrecv' })
  const videoTx = clientPc.addTransceiver(videoTrack, { direction: 'sendonly' })
  const dc = clientPc.createDataChannel('skydive_v1')

  const offer = await clientPc.createOffer()
  await clientPc.setLocalDescription(offer)
  await waitForIceComplete(clientPc)

  const tHandshake = performance.now()
  const resp = await fetch(bridge.sdUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      session: { type: 'skydive', model: activeModel, computer: { platform: 'macos' } },
      transport: { type: 'webrtc', sdp: clientPc.localDescription.sdp },
    }),
  })
  const handshake = await resp.json()
  metrics.handshakeMs = Math.round((performance.now() - tHandshake) * 100) / 100
  if (resp.status !== 201 || !hasValidH264VideoAnswer(handshake.transport?.sdp)) {
    throw new Error(`Invalid handshake response: status=${resp.status}`)
  }

  const { annexB, renderer } = makeSyntheticPhoneH264(ffmpegPath, 360, 640)
  metrics.renderer = renderer
  const pt = videoTx.codecs.find(c => c.mimeType.toLowerCase() === 'video/h264')?.payloadType ?? 96
  let seq = 1
  let ts = 9000
  const sendFrame = () => {
    const packets = packetizeAnnexBToRtp(annexB, { startSeq: seq, timestamp: ts, mtu: 1100 })
    for (const p of packets) {
      videoTrack.writeRtp(new RtpPacket(new RtpHeader({
        payloadType: pt,
        sequenceNumber: p.sequenceNumber,
        timestamp: p.timestamp,
        ssrc: 0x20261223,
        marker: p.marker,
      }), p.payload))
    }
    seq = (seq + packets.length) & 0xffff
    ts = (ts + 9000) >>> 0
  }

  const tIce = performance.now()
  const finished = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('PoC timed out after 30s')), 30000)
    dc.stateChanged.subscribe(state => {
      if (state === 'open') {
        metrics.iceMs = Math.round((performance.now() - tIce) * 100) / 100
        sendFrame()
        streamTimer = setInterval(sendFrame, 250)
      }
    })
    dc.onMessage.subscribe(raw => {
      const msg = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'))
      if (msg.type === 'session.created') {
        dc.send(JSON.stringify({
          type: 'input.text.append',
          event_id: 'poc_evt_1',
          submission_id: 'poc_sub_1',
          text: goal,
          source: 'typed',
        }))
      } else if (msg.type === 'computer.commands') {
        dc.send(JSON.stringify({
          type: 'computer.command.results',
          event_id: `poc_ack_${msg.batch_seq}`,
          results: msg.updates.map(u => ({
            command_id: u.command_id,
            status: 'succeeded',
            timestamp: Date.now() / 1000,
          })),
        }))
        clearTimeout(timer)
        resolve()
      } else if (msg.type === 'error') {
        clearTimeout(timer)
        const err = new Error(`Bridge error [${msg.code || 'unknown'}]: ${msg.message || ''}`)
        metrics.errors.push({ type: 'datachannel.error', code: msg.code, message: msg.message })
        reject(err)
      } else if (msg.type === 'computer.safety.finished') {
        clearTimeout(timer)
        resolve()
      }
    })
  })

  await clientPc.setRemoteDescription({ type: 'answer', sdp: handshake.transport.sdp })
  await finished
} catch (err) {
  runError = err
} finally {
  if (streamTimer) clearInterval(streamTimer)
  await clientPc.close().catch(() => {})
  await bridge.stop()
}

metrics.totalMs = Math.round((performance.now() - t0) * 100) / 100
metrics.groundingCheck = evaluateGrounding(metrics.emittedBatches)

console.log('=== dsh-plugin-skydive-deepseek Route-B PoC ===')
console.log(JSON.stringify(metrics, null, 2))
if (runError) {
  console.error(`PoC FAILED: ${runError.message}`)
  process.exit(1)
}
