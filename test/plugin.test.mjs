import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from '../src/index.mjs'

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
    assert.equal(stripSpec.spec.visible(), false)

    const pStatus = await registered.get('phone_vla_status').execute({}, { agent: { id: 'sess-a' } })
    assert.equal(pStatus.sessionId, 'sess-a')
    assert.equal(pStatus.visionMode, 'adaptive')

    // Panel mode/vision/safety toggles work cleanly
    panelSpec.spec.actions['mode:stealth']()
    panelSpec.spec.actions['vision:always']()
    panelSpec.spec.actions['safety:strict']()
    const afterToggle = bridge.phoneController.status()
    assert.equal(afterToggle.mode, 'stealth')
    assert.equal(afterToggle.visionMode, 'always')
    assert.equal(afterToggle.safetyMode, 'strict')

    const st0 = await registered.get('skydive_ds_status').execute()
    assert.equal(st0.running, false)
    assert.equal(st0.route.channel, 'host')

    const st1 = await registered.get('skydive_ds_start').execute()
    assert.equal(st1.running, true)
    assert.match(st1.sdUrl, /^http:\/\/127\.0\.0\.1:\d+\/realtime\/sd$/)

    const health = await fetch(`${st1.url}/health`).then(r => r.json())
    assert.equal(health.ok, true)

    const view = panelSpec.spec.view()
    assert.equal(view.type, 'stack')
    assert.equal(view.title, 'Skydive·DS')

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
