import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { DeepSeekBrain, PHONE_VLA_SYSTEM_PROMPT } from '../src/brain/deepseek-brain.mjs'
import { validateConfig } from '../src/config.mjs'
import { PhoneVlaController } from '../src/phone/controller.mjs'
import { DshPhoneAdapter } from '../src/phone/dsh-phone-adapter.mjs'
import { matchInstantGoal } from '../src/phone/instant.mjs'
import { RoutineStore } from '../src/phone/routine-store.mjs'
import { classifyControlFlow, evaluateBusinessRisk } from '../src/phone/safety.mjs'

function makePngBase64(w = 360, h = 640) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const len = Buffer.alloc(4)
  len.writeUInt32BE(13, 0)
  const type = Buffer.from('IHDR', 'ascii')
  const data = Buffer.alloc(13)
  data.writeUInt32BE(w, 0)
  data.writeUInt32BE(h, 4)
  data[8] = 8
  data[9] = 2
  return Buffer.concat([sig, len, type, data, Buffer.alloc(4)]).toString('base64')
}

function makeExec(runner, tools = null, sessionId = 's-test') {
  return {
    agent: { id: sessionId },
    phoneCaller: { runId: 'run-1', sessionId },
    pipelineRunner: runner,
    ...(tools ? { tools } : {}),
  }
}

test('matchInstantGoal matches unambiguous single-step goals and ignores multi-step goals', () => {
  assert.equal(matchInstantGoal('返回').key, 'back')
  assert.equal(matchInstantGoal('回桌面').key, 'home')
  assert.equal(matchInstantGoal('最近任务').key, 'recents')
  assert.equal(matchInstantGoal('下拉通知栏').key, 'notifications')
  assert.equal(matchInstantGoal('下滑').dir, 'down')
  assert.equal(matchInstantGoal('scroll up').dir, 'up')
  assert.equal(matchInstantGoal('等待 2 秒').ms, 2000)
  assert.equal(matchInstantGoal('打开 设置').app, '设置')
  assert.equal(matchInstantGoal('打开设置然后开启WLAN'), null)
  assert.equal(matchInstantGoal('搜索明天天气'), null)
})

test('Instant Bypass executes with 0ms LLM call', async () => {
  const { value: config } = validateConfig({ channel: 'auto' })
  let llmCalls = 0
  const brain = new DeepSeekBrain({
    config,
    modelFn: async () => { llmCalls += 1; return { actions: [] } },
  })
  const calls = []
  const adapter = new DshPhoneAdapter({
    pipelineRunner: async (tool, args) => {
      calls.push({ tool, args })
      if (tool === 'mcp__phone__screen') {
        return { content: [{ type: 'text', text: 's1 com.android.settings\n[1] 文本 设置\n[2] 按钮 A\n[3] 按钮 B\n[4] 按钮 C\n[5] 按钮 D' }] }
      }
      return { content: [{ type: 'text', text: 'ok' }] }
    },
  })
  const ctrl = new PhoneVlaController({ config, brain, adapter })
  const res = await ctrl.start(makeExec(), { goal: '返回' })
  assert.equal(res.status, 'done')
  assert.equal(res.instant, true)
  assert.equal(llmCalls, 0)
  assert.equal(calls.find(c => c.tool === 'mcp__phone__key').args.key, 'back')
})

test('Adaptive vision auto-upgrades on poorTree and same-turn need_vision', async () => {
  const { value: config } = validateConfig({ visionMode: 'adaptive', instantBypass: false })
  const pngB64 = makePngBase64(360, 640)
  const seenVisionFlags = []
  let stage = 1
  const adapter = new DshPhoneAdapter({
    pipelineRunner: async (tool, args) => {
      if (tool === 'mcp__phone__screen') {
        if (stage === 1) {
          // poorTree (<5 elements) triggers automatic image upgrade
          return {
            content: [
              { type: 'text', text: 's1 com.android.settings\n[1] 容器 主视图' },
              ...(args.image ? [{ type: 'image', mimeType: 'image/png', data: pngB64 }] : []),
            ],
          }
        }
        // Rich tree initially without image -> model requests need_vision
        return {
          content: [
            { type: 'text', text: 's2 com.android.settings\n[1] 文本 A\n[2] 文本 B\n[3] 文本 C\n[4] 文本 D\n[5] 文本 E' },
            ...(args.image ? [{ type: 'image', mimeType: 'image/png', data: pngB64 }] : []),
          ],
        }
      }
      if (tool === 'mcp__phone__tap_xy') {
        stage = 2
        return { content: [{ type: 'text', text: 'ok' }] }
      }
      return { content: [{ type: 'text', text: 'ok' }] }
    },
  })

  const brain = new DeepSeekBrain({
    config,
    modelFn: async ({ visionAttached, turn }) => {
      seenVisionFlags.push({ turn, visionAttached })
      if (turn === 1) {
        assert.equal(visionAttached, true)
        return { thought: 'click WLAN', actions: [{ type: 'tap_xy', x: 500, y: 300, observation: 'WLAN' }], continue: true }
      }
      if (!visionAttached) {
        return { thought: 'need screenshot to verify icon', need_vision: true, actions: [], continue: true }
      }
      return { thought: 'verified on screen', actions: [{ type: 'done', summary: 'WLAN verified' }], continue: false }
    },
  })

  const ctrl = new PhoneVlaController({ config, brain, adapter })
  const res = await ctrl.start(makeExec(), { goal: '检查 WLAN 图标状态' })
  assert.equal(res.status, 'done')
  assert.equal(res.turns.length, 2)
  assert.equal(res.turns[0].usedImage, true)
  assert.equal(res.turns[1].usedImage, true)
  assert.deepEqual(seenVisionFlags, [
    { turn: 1, visionAttached: true },
    { turn: 2, visionAttached: false },
    { turn: 2, visionAttached: true },
  ])
})

test('True multi-turn closed loop succeeds across changing screenId s1 -> s2 -> s3', async () => {
  const { value: config } = validateConfig({ visionMode: 'tree-only', instantBypass: false })
  let step = 1
  const screens = {
    1: 's1 com.android.settings\n[1] 按钮 网络\n[2] 按钮 蓝牙\n[3] 按钮 显示\n[4] 按钮 电池\n[5] 按钮 关于',
    2: 's2 com.android.settings\n[1] 按钮 WLAN\n[2] 按钮 移动网络\n[3] 按钮 热点\n[4] 按钮 飞行模式\n[5] 按钮 VPN',
    3: 's3 com.android.settings\n[1] 开关 WLAN · 已开启\n[2] 文本 Office-5G\n[3] 按钮 添加网络\n[4] 按钮 高级\n[5] 按钮 返回',
  }
  const adapter = new DshPhoneAdapter({
    pipelineRunner: async (tool) => {
      if (tool === 'mcp__phone__screen') {
        return { content: [{ type: 'text', text: screens[step] }] }
      }
      step += 1
      return { content: [{ type: 'text', text: 'ok' }] }
    },
  })
  const brain = new DeepSeekBrain({
    config,
    modelFn: async ({ observation }) => {
      if (observation.screenId === 's1') return { thought: 'open network', actions: [{ type: 'tap', id: 1 }], continue: true }
      if (observation.screenId === 's2') return { thought: 'open WLAN', actions: [{ type: 'tap', id: 1 }], continue: true }
      return { thought: 'already on WLAN', actions: [{ type: 'done', summary: 'Entered WLAN' }], continue: false }
    },
  })
  const ctrl = new PhoneVlaController({ config, brain, adapter })
  const res = await ctrl.start(makeExec(), { goal: '进入 WLAN 页面' })
  assert.equal(res.status, 'done')
  assert.deepEqual(res.turns.map(t => t.screenId), ['s1', 's2', 's3'])
})

test('Control-flow and secret guards hold even in host-only mode (no unsupported crashes)', async () => {
  const screen = {
    screenId: 's1',
    hasSecret: false,
    elements: [
      { index: 1, role: '输入框', label: '登录密码', secret: true, disabled: false },
      { index: 2, role: '按钮', label: '已禁用按钮', secret: false, disabled: true },
      { index: 3, role: '按钮', label: '确认支付', warn: true, secret: false, disabled: false },
    ],
  }
  assert.equal(classifyControlFlow({ type: 'ask', text: '确认?' }, screen).kind, 'ask')
  assert.equal(classifyControlFlow({ type: 'handoff', reason: '人工' }, screen).kind, 'handoff')
  assert.equal(classifyControlFlow({ type: 'key', key: 'enter' }, screen).kind, 'execute')
  assert.equal(classifyControlFlow({ type: 'key', key: 'volume_nuke' }, screen).kind, 'handoff')
  assert.equal(classifyControlFlow({ type: 'tap', id: 2 }, screen).kind, 'ask')
  assert.equal(classifyControlFlow({ type: 'tap', id: 99 }, screen).kind, 'ask')

  // Even in host-only, password typing is ALWAYS routed to handoff
  assert.equal(evaluateBusinessRisk({ type: 'type', id: 1, text: '123456' }, screen, '登录', 'host-only').decision, 'handoff')
  // In balanced, warn element routes to handoff
  assert.equal(evaluateBusinessRisk({ type: 'tap', id: 3 }, screen, '付款', 'balanced').decision, 'handoff')
  // In strict, even safe tap asks confirmation
  assert.equal(evaluateBusinessRisk({ type: 'scroll', dir: 'down' }, screen, '看列表', 'strict').decision, 'confirm')
  // In host-only, non-secret business write is allowed
  assert.equal(evaluateBusinessRisk({ type: 'tap', id: 3 }, screen, '付款', 'host-only').decision, 'allow')
})

test('Multi-step safe actions batch into mcp__phone__run when available', async () => {
  const { value: config } = validateConfig({ visionMode: 'tree-only', useRunBatch: true, instantBypass: false })
  const calls = []
  const fakeTools = { get: n => (n === 'mcp__phone__run' ? { name: n } : undefined) }
  const adapter = new DshPhoneAdapter({
    pipelineRunner: async (tool, args) => {
      calls.push({ tool, args })
      if (tool === 'mcp__phone__screen') {
        return { content: [{ type: 'text', text: 's1 com.example.shop\n[1] 输入框 搜索\n[2] 按钮 搜索\n[3] 文本 首页\n[4] 文本 分类\n[5] 文本 我的' }] }
      }
      return { content: [{ type: 'text', text: 'ok' }] }
    },
  })
  const brain = new DeepSeekBrain({
    config,
    modelFn: async () => ({
      thought: 'type and submit in one batch',
      actions: [
        { type: 'type', id: 1, text: '耳机', submit: false },
        { type: 'key', key: 'enter' },
      ],
      continue: false,
    }),
  })
  const ctrl = new PhoneVlaController({ config, brain, adapter })
  const res = await ctrl.start(makeExec(null, fakeTools), { goal: '查找耳机' })
  assert.equal(res.status, 'done')
  assert.equal(res.turns[0].batched, true)
  assert.equal(calls.find(c => c.tool === 'mcp__phone__run').args.steps.length, 2)
})

test('stealth + phone_vla_plan reads background display bN and performs zero writes', async () => {
  const { value: config } = validateConfig({ visionMode: 'tree-only', instantBypass: false })
  const screenArgs = []
  const writeTools = []
  const adapter = new DshPhoneAdapter({
    pipelineRunner: async (tool, args) => {
      if (tool === 'mcp__phone__screen') {
        screenArgs.push(args)
        return { content: [{ type: 'text', text: `${args.background ? 'b9' : 's9'} com.android.settings\n[1] 文本 A\n[2] 文本 B\n[3] 文本 C\n[4] 文本 D\n[5] 文本 E` }] }
      }
      writeTools.push(tool)
      return { content: [{ type: 'text', text: 'ok' }] }
    },
  })
  const brain = new DeepSeekBrain({
    config,
    modelFn: async () => ({ thought: 'would tap 1', actions: [{ type: 'tap', id: 1 }], continue: true }),
  })
  const ctrl = new PhoneVlaController({ config, brain, adapter })
  const res = await ctrl.start(makeExec(), { goal: '查看后台设置', mode: 'stealth' }, true)
  assert.equal(res.status, 'planned')
  assert.equal(res.display, 'background')
  assert.equal(res.screenId, 'b9')
  assert.equal(screenArgs[0].background, true)
  assert.equal(writeTools.length, 0)
})

test('Abort during in-flight write sets sticky lastUncertain until explicitly cleared', async () => {
  const { value: config } = validateConfig({ visionMode: 'tree-only', instantBypass: false })
  let releaseWrite
  const writeStarted = new Promise(resolve => { releaseWrite = resolve })
  const adapter = new DshPhoneAdapter({
    pipelineRunner: async (tool, _args, exec) => {
      if (tool === 'mcp__phone__screen') {
        return { content: [{ type: 'text', text: 's1 com.example.app\n[1] 按钮 A\n[2] 按钮 B\n[3] 按钮 C\n[4] 按钮 D\n[5] 按钮 E' }] }
      }
      releaseWrite()
      await new Promise((_resolve, reject) => {
        exec.signal.addEventListener('abort', () => reject(exec.signal.reason || new Error('aborted')), { once: true })
      })
    },
  })
  const brain = new DeepSeekBrain({
    config,
    modelFn: async () => ({ thought: 'tap A', actions: [{ type: 'tap', id: 1 }], continue: true }),
  })
  const ctrl = new PhoneVlaController({ config, brain, adapter })
  const runPromise = ctrl.start(makeExec(), { goal: '点击 A 按钮' })
  await writeStarted
  const ab = ctrl.abort()
  assert.equal(ab.aborted, true)
  assert.equal(ab.uncertain, true)
  const runRes = await runPromise
  assert.equal(runRes.status, 'aborted')
  assert.equal(runRes.uncertain, true)

  // Sticky across subsequent status() and plan calls
  assert.ok(ctrl.status('s-test').lastUncertain)
  const planAfter = await ctrl.start(makeExec(), { goal: '看看当前页' }, true)
  assert.ok(planAfter.lastUncertain)

  ctrl.clearUncertain('s-test')
  assert.equal(ctrl.status('s-test').lastUncertain, null)
})

test('RoutineStore saves sanitized steps (no secrets/raw text) and supports gated replay with fallback', async () => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'skydive-routine-'))
  try {
    const store = new RoutineStore({ skillsDir: tmpDir })
    const { value: config } = validateConfig({ visionMode: 'tree-only', instantBypass: false })
    let screenMode = 'normal'
    let llmCalls = 0
    const adapter = new DshPhoneAdapter({
      pipelineRunner: async (tool) => {
        if (tool === 'mcp__phone__screen') {
          if (screenMode === 'normal') {
            return { content: [{ type: 'text', text: 's1 com.example.app\n[1] 按钮 搜索\n[2] 输入框 关键词\n[3] 文本 首页\n[4] 文本 分类\n[5] 文本 我的' }] }
          }
          // Duplicate button forces gated replay mismatch -> VLA fallback
          return { content: [{ type: 'text', text: 's2 com.example.app\n[1] 按钮 搜索\n[2] 按钮 搜索\n[3] 文本 首页\n[4] 文本 分类\n[5] 文本 我的' }] }
        }
        return { content: [{ type: 'text', text: 'ok' }] }
      },
    })
    const brain = new DeepSeekBrain({
      config,
      modelFn: async () => {
        llmCalls += 1
        return {
          thought: 'tap then done',
          actions: screenMode === 'normal'
            ? [{ type: 'type', id: 2, text: 'private-query-xyz', submit: true }]
            : [{ type: 'done', summary: 'fallback ok' }],
          continue: false,
        }
      },
    })
    const ctrl = new PhoneVlaController({ config, brain, adapter, routineStore: store })
    await ctrl.start(makeExec(), { goal: '在搜索框查找内容' })
    const saved = await ctrl.saveRoutine('s-test', 'search-flow')
    assert.equal(saved.saved, true)
    assert.equal(saved.stepCount, 1)
    assert.equal(JSON.stringify(saved.routine).includes('private-query-xyz'), false)
    assert.equal(saved.routine.steps[0].paramSlot, 'text')

    // Gated replay on matching screen uses 0 LLM calls
    llmCalls = 0
    const replayOk = await ctrl.start(makeExec(), {
      goal: '回放搜索',
      routineName: 'search-flow',
      params: { text: '蓝牙耳机' },
    })
    assert.equal(replayOk.status, 'done')
    assert.equal(replayOk.replayed, true)
    assert.equal(llmCalls, 0)

    // Gated replay on ambiguous duplicate screen falls back to VLA
    screenMode = 'ambiguous'
    const replayFallback = await ctrl.start(makeExec(), {
      goal: '回放搜索',
      routineName: 'search-flow',
      params: { text: '蓝牙耳机' },
    })
    assert.equal(replayFallback.status, 'done')
    assert.equal(llmCalls, 1)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('DeepSeekBrain.planPhoneTurn passes exact PNG mimeType and strips image when hasSecret', async () => {
  const bodies = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      bodies.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        choices: [{ message: { content: '{"thought":"ok","actions":[{"type":"done","summary":"ok"}],"continue":false}' } }],
      }))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const { value } = validateConfig({
      channel: 'openai-compatible',
      apiBaseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'sk-test',
    })
    const brain = new DeepSeekBrain({ config: value })
    const pngB64 = makePngBase64(360, 640)
    await brain.planPhoneTurn({
      goal: 'tap WLAN',
      visionAttached: true,
      observation: {
        screenId: 's1',
        display: 'main',
        hasSecret: false,
        elements: [],
        image: { mimeType: 'image/png', base64: pngB64, width: 360, height: 640 },
      },
    })
    await brain.planPhoneTurn({
      goal: 'login',
      visionAttached: true,
      observation: {
        screenId: 's2',
        display: 'main',
        hasSecret: true,
        elements: [{ index: 1, label: 'pwd', secret: true }],
        image: { mimeType: 'image/png', base64: pngB64, width: 360, height: 640 },
      },
    })
    assert.equal(bodies[0].messages[0].content, PHONE_VLA_SYSTEM_PROMPT)
    assert.ok(bodies[0].messages[1].content[1].image_url.url.startsWith('data:image/png;base64,'))
    // When hasSecret is true, content MUST be text-only string (image stripped!)
    assert.equal(typeof bodies[1].messages[1].content, 'string')
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})
