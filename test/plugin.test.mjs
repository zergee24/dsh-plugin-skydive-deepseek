import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { apply } from '../src/index.mjs'

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

test('Plugin lifecycle registers all 8 tools, starts/stops bridge cleanly, and exposes panel + abort strip', async () => {
  const registered = new Map()
  const cleanups = []
  let panelSpec = null
  let stripSpec = null

  const ctx = {
    get(name) {
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-flash' }) }
      if (name === 'llm') return { prepareCall: async () => ({ config: {}, stream: async function* () {} }) }
      return undefined
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
    },
    tools: {
      register(def) {
        registered.set(def.name, def)
        return () => registered.delete(def.name)
      },
    },
    inject(deps, cb) {
      if (deps.includes('dshGo')) {
        cb({
          dshGo: {
            panel(id, spec) { panelSpec = { id, spec }; return () => { panelSpec = null } },
            strip(id, spec) { stripSpec = { id, spec }; return () => { stripSpec = null } },
            refresh() {},
          },
          effect(fn) {
            const dispose = fn()
            if (typeof dispose === 'function') cleanups.push(dispose)
          },
        })
      }
    },
  }

  const bridge = apply(ctx, { port: 0, autoStart: false })
  try {
    // 5 Option 1 Phone VLA tools + 3 Route-B WebRTC bridge tools
    const expectedTools = [
      'phone_vla_run',
      'phone_vla_plan',
      'phone_vla_abort',
      'phone_vla_status',
      'phone_vla_save_routine',
      'skydive_ds_status',
      'skydive_ds_start',
      'skydive_ds_stop',
    ]
    for (const name of expectedTools) {
      assert.ok(registered.has(name), `missing tool: ${name}`)
    }
    assert.equal(registered.size, 8)
    assert.equal(panelSpec.id, 'skydive-bridge')
    assert.equal(stripSpec.id, 'abort')
    assert.equal(typeof stripSpec.spec, 'function')
    const stripManifest = pkg.dshGo.contributes['composer.strip'][0]
    assert.equal(stripManifest.id, 'abort')
    assert.equal(stripManifest.icon, 'stop')
    assert.equal('text' in stripManifest, false, 'composer.strip[0] must not define static fallback text')
    const stripEmissions = []
    const stripDispose = stripSpec.spec({ sessionId: 'sess-a' }, value => stripEmissions.push(value))
    assert.deepEqual(stripEmissions.at(-1), { text: '' })
    if (typeof stripDispose === 'function') stripDispose()

    const pStatus = await registered.get('phone_vla_status').execute({}, { agent: { id: 'sess-a' } })
    assert.equal(pStatus.sessionId, 'sess-a')
    assert.equal(pStatus.visionMode, 'adaptive')

    // Panel mode/vision/safety toggles work cleanly
    panelSpec.spec.actions.mode({}, { args: { value: 'stealth' } })
    panelSpec.spec.actions.vision({}, { args: { value: 'always' } })
    panelSpec.spec.actions.safety({}, { args: { value: 'strict' } })
    const afterToggle = bridge.phoneController.status()
    assert.equal(afterToggle.mode, 'stealth')
    assert.equal(afterToggle.visionMode, 'always')
    assert.equal(afterToggle.safetyMode, 'strict')

    const st0 = await registered.get('skydive_ds_status').execute()
    assert.equal(st0.running, false)
    assert.equal(st0.route.channel, 'host')
    assert.equal(st0.decoderMode, 'stream')
    assert.equal(st0.system1Turns, 0)
    assert.equal(st0.system2Turns, 0)
    assert.equal(st0.escalations, 0)
    assert.equal(st0.stagnations, 0)
    assert.equal(st0.compactions, 0)
    assert.equal(st0.framesDropped, 0)
    assert.equal(st0.framesCoalesced, 0)
    assert.equal(st0.voiceEnabled, true)
    assert.equal(st0.voiceUtterances, 0)
    assert.equal(st0.voiceIgnored, 0)
    assert.equal(st0.voiceBargeIns, 0)
    assert.equal(st0.voiceTtsCount, 0)
    assert.equal('voiceNoiseFloorRms' in st0, true)
    assert.equal('voiceEffectiveThreshold' in st0, true)
    assert.equal('apiTransport' in st0, true)
    assert.equal('avgDecodeMs' in st0, true)

    const st1 = await registered.get('skydive_ds_start').execute()
    assert.equal(st1.running, true)
    assert.match(st1.sdUrl, /^http:\/\/127\.0\.0\.1:\d+\/realtime\/sd$/)

    const health = await fetch(`${st1.url}/health`).then(r => r.json())
    assert.equal(health.ok, true)
    assert.equal(health.decoderMode, 'stream')
    assert.equal(health.system1Turns, 0)
    assert.equal(health.system2Turns, 0)
    assert.equal(health.compactions, 0)
    assert.equal(health.stats.compactions, 0)

    const view = panelSpec.spec.view()
    assert.equal(view.type, 'stack')
    assert.equal(view.title, 'Skydive·DS')
    const kvKeys = []
    for (const child of view.children) {
      if (child.type === 'keyValue') {
        assert.ok(Array.isArray(child.items), 'keyValue must use items array')
        assert.equal(child.rows, undefined)
        for (const [k] of child.items) kvKeys.push(k)
      }
    }
    assert.ok(kvKeys.includes('解码 / Decoder'))
    assert.ok(kvKeys.includes('语音 / Voice'))
    assert.ok(kvKeys.includes('快慢脑 / S1/S2'))
    assert.ok(kvKeys.includes('升级 / Escalations'))
    assert.ok(kvKeys.includes('平均耗时 / Avg'))

    const st2 = await registered.get('skydive_ds_stop').execute()
    assert.equal(st2.running, false)
  } finally {
    for (const d of cleanups.reverse()) await d()
    await bridge.stop()
  }
  assert.equal(registered.size, 0)
  assert.equal(panelSpec, null)
  assert.equal(stripSpec, null)
})

test('apply() succeeds under strict Cordis proxy that forbids uninjected ctx.dshGo and auto-starts bridge', async () => {
  const registered = new Map()
  const cleanups = []
  const rawCtx = {
    get(name) {
      if (name === 'dshGo') return undefined
      return undefined
    },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
    },
    tools: {
      register(def) {
        registered.set(def.name, def)
        return () => registered.delete(def.name)
      },
    },
    inject() {},
  }
  const strictCtx = new Proxy(rawCtx, {
    get(target, prop, receiver) {
      if (prop === 'dshGo') {
        throw new Error('cannot get property "dshGo" without inject')
      }
      return Reflect.get(target, prop, receiver)
    },
  })

  const bridge = apply(strictCtx, { host: '127.0.0.1', port: 0, autoStart: true })
  try {
    let health = null
    for (let i = 0; i < 40; i++) {
      if (bridge.url) {
        health = await fetch(`${bridge.url}/health`).then(r => r.json())
        break
      }
      await new Promise(r => setTimeout(r, 25))
    }
    assert.ok(health, 'bridge failed to auto-start under strict Cordis proxy')
    assert.equal(health.ok, true)
    assert.equal(health.running, true)
    assert.match(health.sdUrl, /^http:\/\/127\.0\.0\.1:\d+\/realtime\/sd$/)
  } finally {
    for (const d of cleanups.reverse()) await d()
    await bridge.stop()
  }
})
