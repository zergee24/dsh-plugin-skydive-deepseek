import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import test from 'node:test'
import { readImageDimensions, readPngDimensions } from '../src/media/frame-decoder.mjs'
import {
  DshPhoneAdapter,
  TAP_XY_MAX_AGE_POOR_MS,
  parsePhoneScreen,
} from '../src/phone/dsh-phone-adapter.mjs'

function makePngBuffer(width = 360, height = 640) {
  // Minimal valid PNG header + IHDR chunk (enough for dimension parser)
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const len = Buffer.alloc(4)
  len.writeUInt32BE(13, 0)
  const ihdrType = Buffer.from('IHDR', 'ascii')
  const ihdrData = Buffer.alloc(13)
  ihdrData.writeUInt32BE(width, 0)
  ihdrData.writeUInt32BE(height, 4)
  ihdrData[8] = 8 // bit depth
  ihdrData[9] = 2 // RGB
  const crc = Buffer.alloc(4)
  return Buffer.concat([sig, len, ihdrType, ihdrData, crc])
}

function makeJpegHeaderBuffer(width = 480, height = 800) {
  const soi = Buffer.from([0xff, 0xd8])
  const sof0 = Buffer.alloc(11)
  sof0[0] = 0xff
  sof0[1] = 0xc0
  sof0.writeUInt16BE(9, 2)
  sof0[4] = 8
  sof0.writeUInt16BE(height, 5)
  sof0.writeUInt16BE(width, 7)
  sof0[9] = 3
  return Buffer.concat([soi, sof0, Buffer.from([0xff, 0xd9])])
}

const validExec = (runner, tools = null) => ({
  agent: { id: 'sess-1' },
  phoneCaller: { runId: 'run-1', sessionId: 'sess-1' },
  pipelineRunner: runner,
  ...(tools ? { tools } : {}),
})

test('readPngDimensions and readImageDimensions parse PNG and JPEG dimensions accurately', () => {
  const png = makePngBuffer(360, 640)
  assert.deepEqual(readPngDimensions(png), { width: 360, height: 640 })
  assert.deepEqual(readImageDimensions(png, 'image/png'), { width: 360, height: 640 })

  const jpg = makeJpegHeaderBuffer(480, 800)
  assert.deepEqual(readImageDimensions(jpg, 'image/jpeg'), { width: 480, height: 800 })
  assert.deepEqual(readImageDimensions(jpg, ''), { width: 480, height: 800 })
  assert.throws(() => readPngDimensions(Buffer.from('not-a-png')), /Invalid PNG/)
})

test('DshPhoneAdapter strictly rejects missing or mismatched phoneCaller on read and write', async () => {
  const adapter = new DshPhoneAdapter({
    pipelineRunner: async () => ({ content: [{ type: 'text', text: 's1 com.android.settings' }] }),
  })
  const badExecs = [
    {},
    { agent: { id: 'sess-1' } },
    { agent: { id: 'sess-1' }, phoneCaller: { runId: 'r1', sessionId: 'other-sess' } },
    { agent: { id: 'sess-1' }, phoneCaller: { sessionId: 'sess-1' } },
  ]
  for (const bad of badExecs) {
    await assert.rejects(() => adapter.read(bad, { image: false }), /caller-required/)
    await assert.rejects(() => adapter.write(bad, { type: 'key', key: 'back' }, { screenId: 's1' }), /caller-required/)
  }
})

test('parsePhoneScreen parses sN/bN, zones, warn, disabled, secret, poorTree, and PNG dims', () => {
  const pngBase64 = makePngBuffer(360, 640).toString('base64')
  const richText = [
    'b4 com.android.settings 竖屏 树扫描完整',
    '顶部',
    '[1] 文本 设置 @180,66',
    '中部',
    '[2] +按钮 WLAN @[24,156,336,228]',
    '[3] ⚠ 按钮 删除账户 @180,300',
    '[4] 输入框 密码 (禁用) @180,380',
    '底部',
    '[5] 按钮 完成 @180,580',
    '…另有 3 项',
  ].join('\n')
  const screen = parsePhoneScreen(richText, {
    background: true,
    imageBlock: { mimeType: 'image/png', data: pngBase64 },
  })
  assert.equal(screen.screenId, 'b4')
  assert.equal(screen.display, 'background')
  assert.equal(screen.packageName, 'com.android.settings')
  assert.equal(screen.orientation, 'portrait')
  assert.equal(screen.treeComplete, true)
  assert.equal(screen.truncated, true)
  assert.equal(screen.poorTree, false)
  assert.equal(screen.hasSecret, true)
  assert.equal(screen.elements.length, 5)
  assert.equal(screen.elements[1].clickable, true)
  assert.equal(screen.elements[1].x, 180)
  assert.equal(screen.elements[1].y, 192)
  assert.equal(screen.elements[2].warn, true)
  assert.equal(screen.elements[3].disabled, true)
  assert.equal(screen.elements[3].secret, true)
  assert.equal(screen.elements[3].label, '[secret]')
  assert.equal(screen.image.width, 360)
  assert.equal(screen.image.height, 640)
  assert.equal(screen.image.consumed, false)

  const sparse = parsePhoneScreen('s1 com.example.game\n[1] 容器 画布', { background: false })
  assert.equal(sparse.screenId, 's1')
  assert.equal(sparse.poorTree, true)
})

test('DshPhoneAdapter enforces tap_xy single-use & expiry auto-refresh', async () => {
  const calls = []
  let readCount = 0
  const pngBase64 = makePngBuffer(360, 640).toString('base64')
  const adapter = new DshPhoneAdapter({
    pipelineRunner: async (tool, args) => {
      calls.push({ tool, args })
      if (tool === 'mcp__phone__screen') {
        readCount += 1
        return {
          content: [
            { type: 'text', text: `s${readCount} com.example.app\n[1] 容器 canvas` },
            ...(args.image ? [{ type: 'image', mimeType: 'image/png', data: pngBase64 }] : []),
          ],
        }
      }
      return { content: [{ type: 'text', text: 'ok' }] }
    },
  })
  const exec = validExec()
  const s1 = await adapter.read(exec, { image: true })
  assert.equal(s1.image.consumed, false)

  // First tap_xy consumes s1 without extra read
  await adapter.write(exec, { type: 'tap_xy', x: 180, y: 192, observation: 'WLAN' }, s1)
  assert.equal(s1.image.consumed, true)
  assert.equal(readCount, 1)

  // Second tap_xy on same consumed screenshot triggers auto-refresh -> s2
  await adapter.write(exec, { type: 'tap_xy', x: 100, y: 200, observation: 'next' }, s1)
  assert.equal(readCount, 2)
  assert.equal(calls.filter(c => c.tool === 'mcp__phone__tap_xy')[1].args.screen, 's2')

  // Expired poorTree screenshot (>25s old) triggers auto-refresh -> s3
  const oldScreen = await adapter.read(exec, { image: true })
  oldScreen.image.capturedAt = Date.now() - TAP_XY_MAX_AGE_POOR_MS - 1000
  await adapter.write(exec, { type: 'tap_xy', x: 120, y: 220, observation: 'expired' }, oldScreen)
  assert.equal(readCount, 4)
})

test('DshPhoneAdapter discovers optional tools, runs mcp__phone__run batch, and maps staleSnapshot', async () => {
  const calls = []
  const fakeTools = {
    get(name) {
      const present = new Set([
        'mcp__phone__screen',
        'mcp__phone__apps',
        'mcp__phone__tap',
        'mcp__phone__type',
        'mcp__phone__scroll',
        'mcp__phone__key',
        'mcp__phone__tap_xy',
        'mcp__phone__open',
        'mcp__phone__run',
      ])
      return present.has(name) ? { name } : undefined
    },
  }
  const adapter = new DshPhoneAdapter({
    pipelineRunner: async (tool, args) => {
      calls.push({ tool, args })
      if (tool === 'mcp__phone__tap') {
        return { isError: true, content: [{ type: 'text', text: 'staleSnapshot: screen id mismatch' }] }
      }
      return { content: [{ type: 'text', text: 'ok' }] }
    },
  })
  const caps = adapter.capabilities(fakeTools)
  assert.equal(caps.ready, true)
  assert.equal(caps.optional.mcp__phone__open, true)
  assert.equal(caps.optional.mcp__phone__run, true)
  assert.equal(caps.optional.mcp__phone__handoff, false)

  const exec = validExec(null, fakeTools)
  await adapter.runBatch(exec, [
    { type: 'open_app', app: 'Settings' },
    { type: 'tap_text', text: 'WLAN' },
  ], { screenId: 's1', background: false })
  assert.equal(calls[0].tool, 'mcp__phone__run')
  assert.equal(calls[0].args.steps.length, 2)
  assert.deepEqual(calls[0].args.steps[0], { do: 'open', app: 'Settings' })
  assert.deepEqual(calls[0].args.steps[1], { do: 'tap', on: { text: 'WLAN' } })

  await assert.rejects(
    () => adapter.write(exec, { type: 'tap', id: 1 }, { screenId: 's1' }),
    /staleSnapshot/,
  )
  assert.equal(adapter.inFlight, false)
})
