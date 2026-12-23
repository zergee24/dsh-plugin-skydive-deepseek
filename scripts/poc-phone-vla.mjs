import { spawnSync } from 'node:child_process'
import { DeepSeekBrain } from '../src/brain/deepseek-brain.mjs'
import { validateConfig } from '../src/config.mjs'
import { PhoneVlaController } from '../src/phone/controller.mjs'
import { DshPhoneAdapter } from '../src/phone/dsh-phone-adapter.mjs'

const live = process.argv.includes('--live')
const goal = live
  ? 'Open the WLAN settings page (tap the WLAN card visually using tap_xy on screen s1), then confirm WLAN is turned on and connected to Office-5G on screen s2.'
  : '打开 WLAN 页面并确认已连接 Office-5G'

const WIDTH = 360
const HEIGHT = 640
const WLAN_BOX = { xMin: 24, xMax: 336, yMin: 156, yMax: 228 }

function renderPng(screenName) {
  const py = `
import io, sys
from PIL import Image, ImageDraw, ImageFont

W, H = ${WIDTH}, ${HEIGHT}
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

if "${screenName}" == "s1":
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
else:
    draw.rounded_rectangle([16, 32, W - 16, 100], radius=14, fill=(30, 41, 59))
    draw.text((34, 52), "< WLAN Details", fill=(248, 250, 252), font=title_font)
    draw.rounded_rectangle([24, 156, 336, 228], radius=12, fill=(22, 101, 52))
    draw.text((44, 170), "WLAN", fill=(255, 255, 255), font=row_font)
    draw.text((44, 200), "ON", fill=(187, 247, 208), font=sub_font)
    draw.rounded_rectangle([24, 244, 336, 316], radius=12, fill=(29, 78, 216))
    draw.text((44, 258), "Office-5G", fill=(255, 255, 255), font=row_font)
    draw.text((44, 288), "Connected · Strong signal", fill=(219, 234, 254), font=sub_font)

buf = io.BytesIO()
img.save(buf, format="PNG")
sys.stdout.buffer.write(buf.getvalue())
`
  const res = spawnSync('python3', ['-c', py], { maxBuffer: 8 * 1024 * 1024 })
  if (res.status !== 0 || !res.stdout.length) {
    throw new Error(`PIL render failed: ${res.stderr?.toString('utf8')}`)
  }
  return res.stdout
}

if (live && !process.env.DEEPSEEK_API_KEY) {
  console.error('Missing DEEPSEEK_API_KEY for --live mode. Run without --live for offline deterministic PoC.')
  process.exit(1)
}

const s1Png = renderPng('s1').toString('base64')
const s2Png = renderPng('s2').toString('base64')

let currentScreen = 's1'
const tapXyCoords = []

const screenText = {
  // Intentionally poorTree (<5 elements) on s1 so Adaptive Vision upgrades to PNG screenshot!
  s1: 's1 com.android.settings 竖屏\n顶部\n[1] 容器 SettingsHost',
  // Rich tree on s2 so Turn 2 confirms completion cleanly without extra image round-trip.
  s2: [
    's2 com.android.settings 竖屏 树扫描完整',
    '顶部',
    '[1] 按钮 返回 @40,66',
    '[2] 文本 WLAN 详情 @180,66',
    '中部',
    '[3] 开关 WLAN · 已开启 @180,192',
    '[4] 文本 Office-5G · 已连接 @180,280',
    '[5] 按钮 添加网络 @180,368',
  ].join('\n'),
}

const pipelineRunner = async (tool, args) => {
  if (tool === 'mcp__phone__screen') {
    const png = currentScreen === 's1' ? s1Png : s2Png
    return {
      content: [
        { type: 'text', text: screenText[currentScreen] },
        ...(args.image ? [{ type: 'image', mimeType: 'image/png', data: png }] : []),
      ],
    }
  }
  if (tool === 'mcp__phone__tap_xy') {
    tapXyCoords.push({ x: args.x, y: args.y, screen: args.screen, action: args.action })
    const hit = args.x >= WLAN_BOX.xMin && args.x <= WLAN_BOX.xMax && args.y >= WLAN_BOX.yMin && args.y <= WLAN_BOX.yMax
    if (currentScreen === 's1' && hit) {
      currentScreen = 's2'
    }
    return { content: [{ type: 'text', text: hit ? 'tap_xy dispatched (hit WLAN)' : 'tap_xy dispatched' }] }
  }
  if (tool === 'mcp__phone__tap' || tool === 'mcp__phone__tap_text') {
    if (currentScreen === 's1') currentScreen = 's2'
    return { content: [{ type: 'text', text: 'tap dispatched' }] }
  }
  return { content: [{ type: 'text', text: 'ok' }] }
}

const { value: config } = validateConfig({
  channel: live ? 'openai-compatible' : 'auto',
  model: process.env.DEEPSEEK_VLA_MODEL || 'deepseek-flash',
  apiBaseUrl: process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1',
  apiKey: process.env.DEEPSEEK_API_KEY || '',
  visionMode: 'adaptive',
  phoneSafetyMode: 'balanced',
  instantBypass: false,
  phoneMaxTurns: 4,
})

const brain = new DeepSeekBrain({
  config,
  modelFn: live
    ? null
    : async ({ observation, visionAttached }) => {
        if (observation.screenId === 's1') {
          if (!visionAttached) {
            return { thought: 'need screenshot', need_vision: true, actions: [], continue: true }
          }
          return {
            thought: 'WLAN card center is (500, 300) in norm1000',
            actions: [{ type: 'tap_xy', action: 'tap', x: 500, y: 300, observation: 'WLAN card' }],
            continue: true,
          }
        }
        return {
          thought: 'WLAN is on and connected to Office-5G',
          actions: [{ type: 'done', summary: 'WLAN is ON and connected to Office-5G' }],
          continue: false,
        }
      },
})

const adapter = new DshPhoneAdapter({ pipelineRunner })
const controller = new PhoneVlaController({ config, brain, adapter })

const exec = {
  agent: { id: 'poc-phone-session' },
  phoneCaller: { runId: 'poc-run-1', sessionId: 'poc-phone-session' },
  pipelineRunner,
}

const result = await controller.start(exec, { goal })

const clickHitWlan = tapXyCoords.some(c =>
  c.x >= WLAN_BOX.xMin && c.x <= WLAN_BOX.xMax && c.y >= WLAN_BOX.yMin && c.y <= WLAN_BOX.yMax,
)

const report = {
  mode: live ? 'live-deepseek-api' : 'offline-deterministic',
  model: live ? config.model : 'offline-mock-vla',
  goal,
  status: result.status,
  summary: result.summary,
  totalMs: result.totalMs,
  finalScreen: currentScreen,
  turns: result.turns.map(t => ({
    turn: t.turn,
    screenId: t.screenId,
    usedImage: t.usedImage,
    batched: t.batched,
    readMs: t.readMs,
    modelMs: t.modelMs,
    execMs: t.execMs,
    actions: t.actions,
    outcome: t.outcome,
  })),
  groundingCheck: {
    targetBox: WLAN_BOX,
    tapXyCoords,
    clickHitWlan,
    reachedS2: currentScreen === 's2',
    passed: result.status === 'done' && clickHitWlan && currentScreen === 's2',
  },
}

console.log('=== dsh-plugin-skydive-deepseek Option 1 Phone VLA PoC ===')
console.log(JSON.stringify(report, null, 2))
if (!report.groundingCheck.passed) {
  process.exit(1)
}
