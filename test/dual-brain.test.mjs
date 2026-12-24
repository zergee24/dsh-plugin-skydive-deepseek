import assert from 'node:assert/strict'
import test from 'node:test'
import { FROZEN_SYSTEM_PROMPT, WorkingMemory, extractUiHints } from '../src/brain/context-manager.mjs'
import { DualBrainController } from '../src/brain/dual-brain.mjs'

const sampleFrame = { seq: 1, width: 360, height: 640, base64: Buffer.from('fake-jpeg').toString('base64') }

test('FROZEN_SYSTEM_PROMPT is immutable and byte-identical across turns', () => {
  const baseline = Buffer.from(FROZEN_SYSTEM_PROMPT, 'utf8')
  assert.ok(baseline.length > 200)
  assert.ok(FROZEN_SYSTEM_PROMPT.includes('need_deep_think'))
  assert.ok(FROZEN_SYSTEM_PROMPT.includes('memory_patch'))
  assert.ok(FROZEN_SYSTEM_PROMPT.includes('norm1000'))
  assert.ok(FROZEN_SYSTEM_PROMPT.includes('task_finish'))
  assert.deepEqual(Buffer.from(FROZEN_SYSTEM_PROMPT, 'utf8'), baseline)
})

test('extractUiHints splits SkydiveUiAssist visible controls block from goal', () => {
  const raw = '打开 Wi-Fi 设置\n[Visible controls, screen=settings: "WLAN" [on], "Bluetooth" [off]]'
  const { cleanGoal, uiHints } = extractUiHints(raw)
  assert.equal(cleanGoal, '打开 Wi-Fi 设置')
  assert.equal(uiHints, '[Visible controls, screen=settings: "WLAN" [on], "Bluetooth" [off]]')

  const plain = extractUiHints('玩一把 2048')
  assert.equal(plain.cleanGoal, '玩一把 2048')
  assert.equal(plain.uiHints, '')
})

test('WorkingMemory enforces O(1) bounds, preserves facts/plan on steer, and tracks Skydive ACKs', () => {
  const mem = new WorkingMemory({
    goal: '打开设置并开启 WLAN\n[Visible controls, screen=home: "设置"]',
  })
  assert.equal(mem.goal, '打开设置并开启 WLAN')
  assert.ok(mem.uiHints.includes('Visible controls'))

  mem.applyPatch({
    phase: 'x'.repeat(80),
    plan: ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8'],
    step_index: 2,
    add_fact: 'fact-0',
  })
  assert.equal(mem.phase.length, 40)
  assert.equal(mem.plan.length, 6)
  assert.equal(mem.stepIndex, 2)

  for (let i = 1; i <= 10; i += 1) {
    mem.applyPatch({ add_fact: `fact-${i}` })
  }
  assert.equal(mem.facts.length, 6)
  assert.equal(mem.facts[0], 'fact-5')
  assert.equal(mem.facts[5], 'fact-10')

  mem.steer('改为打开蓝牙\n[Visible controls, screen=settings: "蓝牙"]')
  assert.equal(mem.goal, '改为打开蓝牙')
  assert.equal(mem.steers.length, 1)
  assert.equal(mem.steers[0], '打开设置并开启 WLAN')
  assert.equal(mem.facts.length, 6)
  assert.equal(mem.plan.length, 6)
  assert.ok(mem.uiHints.includes('蓝牙'))

  // status === 'succeeded' is success (NOT failure!)
  mem.recordTurn({
    turn: 1,
    mode: 'system1',
    thought: 'tapping wifi',
    commands: [{ command_id: 'c1', command: { type: 'computer.tap_text', text: 'WLAN' } }],
    acks: [{ command_id: 'c1', status: 'succeeded' }],
    screenChanged: true,
  })
  assert.equal(mem.failedAttempts.length, 0)
  assert.equal(mem.stuckCount, 0)

  // Any status !== 'succeeded' or non-empty code counts as failure
  for (let t = 2; t <= 12; t += 1) {
    mem.recordTurn({
      turn: t,
      mode: 'system1',
      thought: `attempt ${t}`,
      commands: [{ command_id: `c${t}`, command: { type: 'computer.click', x: 500, y: 500 } }],
      acks: [{ command_id: `c${t}`, status: 'failed', code: 'NOT_FOUND' }],
      screenChanged: false,
    })
  }
  assert.equal(mem.recentActions.length, 6)
  assert.equal(mem.failedAttempts.length, 4)
  assert.equal(mem.stuckCount, 11)
  assert.ok(mem.failedAttempts[3].includes('t12:'))
  assert.ok(mem.failedAttempts[3].includes('NOT_FOUND'))

  const payload12 = JSON.stringify(mem.toPromptPayload({ turn: 12, frame: sampleFrame, mode: 'system2' }))
  for (let t = 13; t <= 40; t += 1) {
    mem.recordTurn({
      turn: t,
      mode: 'system1',
      thought: `attempt ${t}`,
      commands: [{ command_id: `c${t}`, command: { type: 'computer.click', x: 500, y: 500 } }],
      acks: [{ command_id: `c${t}`, status: 'failed', code: 'TIMEOUT' }],
      screenChanged: false,
    })
  }
  const payload40 = JSON.stringify(mem.toPromptPayload({ turn: 40, frame: sampleFrame, mode: 'system2' }))
  assert.ok(Math.abs(payload40.length - payload12.length) < 60, 'prompt payload size must stay O(1)')
})

test('DualBrainController.decideMode covers off, always, and auto escalation matrix', () => {
  const offCtrl = new DualBrainController({ config: { deepThinkMode: 'off' } })
  assert.deepEqual(offCtrl.decideMode({ turn: 1, reasoningEffort: 'high', forceDeep: true }), {
    mode: 'system1',
    effort: 'off',
    maxTokens: 4096,
    reason: 'deep_think_off',
  })

  const alwaysCtrl = new DualBrainController({ config: { deepThinkMode: 'always' } })
  assert.deepEqual(alwaysCtrl.decideMode({ turn: 2, speed: 'ultrafast', reasoningEffort: 'low' }), {
    mode: 'system2',
    effort: 'low',
    maxTokens: 16384,
    reason: 'deep_think_always',
  })
  assert.deepEqual(alwaysCtrl.decideMode({ turn: 2, speed: 'fast', reasoningEffort: 'high' }), {
    mode: 'system2',
    effort: 'high',
    maxTokens: 32768,
    reason: 'deep_think_always',
  })
  assert.deepEqual(alwaysCtrl.decideMode({ turn: 2, speed: 'fast', reasoningEffort: 'xhigh' }), {
    mode: 'system2',
    effort: 'max',
    maxTokens: 65536,
    reason: 'deep_think_always',
  })

  const auto = new DualBrainController({ config: { deepThinkMode: 'auto' } })
  assert.equal(auto.decideMode({ turn: 1, speed: 'ultrafast', reasoningEffort: 'low' }).mode, 'system1')
  assert.equal(auto.decideMode({ turn: 2, speed: 'fast', reasoningEffort: 'low' }).mode, 'system1')
  assert.equal(auto.decideMode({ turn: 1, reasoningEffort: 'medium', hasPlan: false }).mode, 'system2')
  assert.equal(auto.decideMode({ turn: 2, reasoningEffort: 'medium', hasPlan: true }).mode, 'system1')
  assert.equal(auto.decideMode({ turn: 2, reasoningEffort: 'medium', hasPlan: false }).mode, 'system2')
  assert.equal(auto.decideMode({ turn: 1, reasoningEffort: 'high', hasPlan: false }).mode, 'system2')
  assert.equal(auto.decideMode({ turn: 1, reasoningEffort: 'high', hasPlan: false }).maxTokens, 32768)
  assert.equal(auto.decideMode({ turn: 2, reasoningEffort: 'high', hasPlan: true }).mode, 'system1')
  assert.equal(auto.decideMode({ turn: 3, reasoningEffort: 'high', hasPlan: true }).mode, 'system2')
  assert.equal(auto.decideMode({ turn: 3, reasoningEffort: 'xhigh', hasPlan: true }).effort, 'max')
  assert.equal(auto.decideMode({ turn: 3, reasoningEffort: 'xhigh', hasPlan: true }).maxTokens, 65536)
  assert.equal(auto.decideMode({ turn: 2, speed: 'fast', reasoningEffort: 'low', lastTurnFailed: true }).mode, 'system2')
  assert.equal(auto.decideMode({ turn: 2, speed: 'fast', reasoningEffort: 'low', stagnation: { isStuck: true, reason: 'screen_unchanged' } }).reason, 'stagnation:screen_unchanged')
  assert.equal(auto.decideMode({ turn: 2, speed: 'fast', reasoningEffort: 'high', forceDeep: true }).effort, 'high')
  assert.equal(auto.decideMode({ turn: 2, speed: 'fast', reasoningEffort: 'xhigh', forceDeep: true }).effort, 'max')
})

test('DualBrainController.planStep escalates same-turn from System 1 to System 2 when need_deep_think is true', async () => {
  const brainCalls = []
  const modeEvents = []
  const fakeBrain = {
    async planTurn(req) {
      brainCalls.push(req)
      if (brainCalls.length === 1) {
        return {
          thought: 'tricky 2048 board',
          actions: [],
          needDeepThink: true,
          memoryPatch: null,
          label: '',
          continue: true,
          latencyMs: 120,
        }
      }
      return {
        thought: 'calculated best swipe up',
        actions: [{ type: 'fling', x: 500, y: 700, dx: 0, dy: -400 }],
        needDeepThink: false,
        memoryPatch: { phase: 'playing', plan: ['swipe up', 'merge 64'], step_index: 0, add_fact: 'corner 64' },
        label: '向上合并',
        continue: true,
        latencyMs: 850,
      }
    },
  }
  const ctrl = new DualBrainController({
    brain: fakeBrain,
    config: { deepThinkMode: 'auto', coordSpace: 'norm1000' },
    onBrainMode: evt => modeEvents.push(evt),
  })
  const mem = new WorkingMemory({ goal: '玩 2048' })
  const res = await ctrl.planStep({ memory: mem, frame: sampleFrame, turn: 2, speed: 'fast', reasoningEffort: 'low' })

  assert.equal(brainCalls.length, 2)
  assert.equal(brainCalls[0].systemPrompt, FROZEN_SYSTEM_PROMPT)
  assert.equal(brainCalls[1].systemPrompt, FROZEN_SYSTEM_PROMPT)
  assert.equal(brainCalls[0].thinkingMode, 'disabled')
  assert.equal(brainCalls[0].maxTokens, 4096)
  assert.equal(brainCalls[1].thinkingMode, 'enabled')
  assert.equal(brainCalls[1].reasoningEffort, 'low')
  assert.equal(brainCalls[1].maxTokens, 16384)

  assert.equal(modeEvents.length, 2)
  assert.equal(modeEvents[0].mode, 'system1')
  assert.equal(modeEvents[0].escalated, false)
  assert.equal(modeEvents[1].mode, 'system2')
  assert.equal(modeEvents[1].escalated, true)
  assert.equal(modeEvents[1].reason, 'model_requested_deep_think')

  assert.equal(res.brainMode, 'system2')
  assert.equal(res.brainEffort, 'low')
  assert.equal(res.escalationReason, 'model_requested_deep_think')
  assert.equal(res.actions[0].type, 'fling')
  assert.equal(mem.phase, 'playing')
  assert.deepEqual(mem.facts, ['corner 64'])

  assert.deepEqual(ctrl.stats, {
    system1Turns: 1,
    system2Turns: 1,
    escalations: 1,
    avgSystem1Ms: 120,
    avgSystem2Ms: 850,
  })
})
