import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { DeepSeekBrain, SYSTEM_PROMPT } from '../src/brain/deepseek-brain.mjs'
import { validateConfig } from '../src/config.mjs'

const sampleFrame = { seq: 1, width: 360, height: 640, base64: Buffer.from('fake-jpeg').toString('base64') }

test('DeepSeekBrain uses DSH host LLM channel with multimodal image block and falls back if image rejected', async () => {
  let calls = 0
  const ctx = {
    get(name) {
      if (name === 'agentDefaultModel') {
        return { currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-v4.1-flash', reasoningEffort: 'low' }) }
      }
      if (name === 'llm') {
        return {
          async prepareCall(opts) {
            return {
              config: { model: opts.model },
              async *stream(req) {
                calls += 1
                assert.equal(req.system, SYSTEM_PROMPT)
                if (calls === 1) {
                  assert.equal(req.messages[0].content[1].type, 'image')
                  yield { type: 'error', error: { message: 'image unsupported' } }
                  return
                }
                yield { type: 'text-delta', text: '{"thought":"fallback","actions":[{"type":"tap_text","text":"Wi-Fi"}],"continue":false}' }
                yield { type: 'finish', reason: { kind: 'stop' } }
              },
            }
          },
        }
      }
      return undefined
    },
  }
  const { value } = validateConfig({ channel: 'auto', apiKey: '' })
  const brain = new DeepSeekBrain({ ctx, config: value })
  const plan = await brain.planTurn({ goal: '打开 Wi-Fi', frame: sampleFrame, turn: 1 })
  assert.equal(calls, 2)
  assert.equal(plan.channel, 'host')
  assert.equal(plan.actions[0].type, 'tap_text')
  assert.equal(plan.warnings.length, 1)
})

test('DeepSeekBrain openai-compatible channel sends base64 image_url and parses fenced JSON', async () => {
  let receivedBody = null
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      receivedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        choices: [{
          message: {
            content: '```json\n{"thought":"click wifi","actions":[{"type":"click","x":500,"y":300}],"continue":false}\n```',
          },
        }],
      }))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const { value } = validateConfig({
      channel: 'openai-compatible',
      apiBaseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'sk-test-local',
      model: 'deepseek-v4-flash-vision-exp',
    })
    const brain = new DeepSeekBrain({ config: value })
    const plan = await brain.planTurn({ goal: '打开 Wi-Fi', frame: sampleFrame, turn: 1 })
    assert.equal(plan.channel, 'openai-compatible')
    assert.equal(plan.actions[0].type, 'click')
    assert.equal(receivedBody.model, 'deepseek-v4-flash-vision-exp')
    assert.equal(receivedBody.messages[0].content, SYSTEM_PROMPT)
    assert.equal(receivedBody.messages[1].content[1].type, 'image_url')
    assert.ok(receivedBody.messages[1].content[1].image_url.url.startsWith('data:image/jpeg;base64,'))
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

test('DeepSeekBrain reuses dsh-Go deepseekAuth account credentials and endpoint', async () => {
  let received = null
  const fetchImpl = async (url, init) => {
    received = { url, headers: init.headers, body: JSON.parse(init.body) }
    return {
      ok: true,
      async json() {
        return {
          choices: [{ message: { content: '{"thought":"ok","actions":[{"type":"click","x":500,"y":300}],"continue":false}' } }],
        }
      },
    }
  }
  const ctx = {
    get(name) {
      if (name === 'deepseekAuth') {
        return {
          candidates(req) {
            if (req.accepts.includes('account')) {
              return [{
                endpoint: 'https://api.deepseek.com',
                async resolve() {
                  return { credentialHeaders: { 'x-dsh-auth-token': 'tok-account-123' } }
                },
              }]
            }
            return []
          },
        }
      }
      return undefined
    },
  }
  const { value } = validateConfig({ channel: 'auto', apiKey: '' })
  const brain = new DeepSeekBrain({ ctx, config: value, fetchImpl })
  assert.equal(brain.selectChannel().channel, 'dsh-deepseek-vision')
  const plan = await brain.planTurn({ goal: '打开 Wi-Fi', frame: sampleFrame, turn: 1 })
  assert.equal(plan.channel, 'dsh-deepseek-vision')
  assert.equal(received.url, 'https://api.deepseek.com/v1/chat/completions')
  assert.equal(received.headers['x-dsh-auth-token'], 'tok-account-123')
  assert.ok(received.body.messages[1].content[1].image_url.url.startsWith('data:image/jpeg;base64,'))
})

test('DeepSeekBrain reuses dsh-Go credentials store DEEPSEEK_API_KEY', async () => {
  let received = null
  const fetchImpl = async (url, init) => {
    received = { url, headers: init.headers }
    return {
      ok: true,
      async json() {
        return {
          choices: [{ message: { content: '{"thought":"ok","actions":[{"type":"done","summary":"done"}],"continue":false}' } }],
        }
      },
    }
  }
  const ctx = {
    get(name) {
      if (name === 'credentials') {
        return {
          async resolve(envName) {
            return envName === 'DEEPSEEK_API_KEY' ? { value: 'sk-from-dsh-store' } : null
          },
        }
      }
      return undefined
    },
  }
  const { value } = validateConfig({ channel: 'auto', apiKey: '' })
  const brain = new DeepSeekBrain({ ctx, config: value, fetchImpl })
  const plan = await brain.planPhoneTurn({ goal: 'done', observation: { screenId: 's1', elements: [] }, turn: 1 })
  assert.equal(plan.channel, 'dsh-deepseek-vision')
  assert.equal(received.headers.authorization, 'Bearer sk-from-dsh-store')
})

test('DeepSeekBrain falls back to host LLM when credentials store resolves empty', async () => {
  let hostCalls = 0
  const ctx = {
    get(name) {
      if (name === 'credentials') return { async resolve() { return null } }
      if (name === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek', model: 'deepseek-flash' }) }
      if (name === 'llm') {
        return {
          async prepareCall() {
            return {
              config: {},
              async *stream() {
                hostCalls += 1
                yield { type: 'text-delta', text: '{"thought":"host","actions":[{"type":"tap_text","text":"WLAN"}],"continue":false}' }
              },
            }
          },
        }
      }
      return undefined
    },
  }
  const { value } = validateConfig({ channel: 'auto', apiKey: '' })
  const brain = new DeepSeekBrain({ ctx, config: value })
  const plan = await brain.planTurn({ goal: '打开 WLAN', frame: sampleFrame, turn: 1 })
  assert.equal(hostCalls, 1)
  assert.equal(plan.channel, 'host')
  assert.equal(plan.actions[0].type, 'tap_text')
})

test('DeepSeekBrain retries empty length-truncated reasoning response with max_tokens 8192 and thinking disabled', async () => {
  const bodies = []
  const fetchImpl = async (_url, init) => {
    bodies.push(JSON.parse(init.body))
    if (bodies.length === 1) {
      return {
        ok: true,
        async json() {
          return {
            choices: [{
              finish_reason: 'length',
              message: {
                content: '',
                reasoning_content: '{"actions":[{"type":"click","x":1,"y":1}]} '.repeat(10),
              },
            }],
            usage: { completion_tokens: 4096 },
          }
        },
      }
    }
    return {
      ok: true,
      async json() {
        return {
          choices: [{
            finish_reason: 'stop',
            message: {
              content: '{"thought":"ok","actions":[{"type":"task_finish","title":"done"}],"continue":false}',
            },
          }],
        }
      },
    }
  }
  const { value } = validateConfig({
    channel: 'openai-compatible',
    apiBaseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'sk-test',
    model: 'deepseek-flash',
  })
  const brain = new DeepSeekBrain({ config: value, fetchImpl })
  const plan = await brain.planTurn({ goal: '玩一把2048', frame: sampleFrame, turn: 1, reasoningEffort: 'low' })
  assert.equal(bodies.length, 2)
  assert.equal(bodies[0].max_tokens, 4096)
  assert.equal(bodies[0].reasoning_effort, 'low')
  assert.equal(bodies[1].max_tokens, 8192)
  assert.deepEqual(bodies[1].thinking, { type: 'disabled' })
  assert.equal(bodies[1].reasoning_effort, undefined)
  assert.ok(bodies[1].messages[1].content[0].text.includes('compact single-line JSON'))
  assert.equal(plan.actions[0].type, 'task_finish')
  assert.ok(plan.warnings.some(w => w.includes('finish_reason=length')))
})

test('DeepSeekBrain safely falls back when /chat/completions returns HTTP 400 for thinking or reasoning_effort', async () => {
  const bodies = []
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body)
    bodies.push(body)
    if (body.reasoning_effort || body.thinking) {
      return {
        ok: false,
        status: 400,
        async text() { return '{"error":"unsupported parameter"}' },
      }
    }
    return {
      ok: true,
      async json() {
        return {
          choices: [{
            finish_reason: 'stop',
            message: { content: '{"thought":"fallback ok","actions":[{"type":"click","x":500,"y":500}],"continue":false}' },
          }],
        }
      },
    }
  }
  const { value } = validateConfig({
    channel: 'openai-compatible',
    apiBaseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'sk-test',
    model: 'deepseek-flash',
  })
  const brain = new DeepSeekBrain({ config: value, fetchImpl })
  const planLow = await brain.planTurn({ goal: 'tap', frame: sampleFrame, turn: 1, reasoningEffort: 'high' })
  assert.equal(bodies.length, 2)
  assert.equal(bodies[0].reasoning_effort, 'high')
  assert.equal(bodies[1].reasoning_effort, undefined)
  assert.equal(bodies[1].thinking, undefined)
  assert.equal(planLow.actions[0].type, 'click')

  bodies.length = 0
  const planOff = await brain.planTurn({ goal: 'tap', frame: sampleFrame, turn: 1, reasoningEffort: 'off' })
  assert.equal(bodies.length, 2)
  assert.deepEqual(bodies[0].thinking, { type: 'disabled' })
  assert.equal(bodies[1].thinking, undefined)
  assert.equal(planOff.actions[0].type, 'click')
})

test('DeepSeekBrain throws enriched EMPTY_MODEL_RESPONSE after all 3 attempts return empty', async () => {
  const bodies = []
  const fetchImpl = async (_url, init) => {
    bodies.push(JSON.parse(init.body))
    return {
      ok: true,
      async json() {
        return {
          choices: [{
            finish_reason: 'length',
            message: { content: '   ', reasoning_content: 'thinking...'.repeat(20) },
          }],
          usage: { completion_tokens: 8192 },
        }
      },
    }
  }
  const { value } = validateConfig({
    channel: 'openai-compatible',
    apiBaseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'sk-test',
    model: 'deepseek-flash',
  })
  const brain = new DeepSeekBrain({ config: value, fetchImpl })
  await assert.rejects(
    () => brain.planTurn({ goal: '玩一把2048', frame: sampleFrame, turn: 1 }),
    err => {
      assert.equal(err.code, 'EMPTY_MODEL_RESPONSE')
      assert.equal(err.finishReason, 'length')
      assert.equal(err.reasoningChars, 220)
      assert.match(err.message, /finish_reason=length/)
      assert.match(err.message, /reasoning_chars=220/)
      assert.match(err.message, /completion_tokens=8192/)
      return true
    },
  )
  assert.equal(bodies.length, 3)
  assert.equal(bodies[0].max_tokens, 4096)
  assert.equal(bodies[1].max_tokens, 8192)
  assert.deepEqual(bodies[1].thinking, { type: 'disabled' })
  assert.equal(bodies[2].max_tokens, 8192)
  assert.equal(bodies[2].thinking, undefined)
  assert.equal(bodies[2].reasoning_effort, undefined)
})

test('Config maxTurns defaults to 20 and validates range 1..60', () => {
  const def = validateConfig({})
  assert.equal(def.value.maxTurns, 20)
  const ok60 = validateConfig({ maxTurns: 60 })
  assert.equal(ok60.value.maxTurns, 60)
  assert.equal(ok60.issues, undefined)
  const bad61 = validateConfig({ maxTurns: 61 })
  assert.ok(bad61.issues?.some(i => i.message.includes('1 and 60')))
})
