import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'
import { COMPACTION_SYSTEM_PROMPT, DeepSeekBrain, SYSTEM_PROMPT, normalizePlan, resolveMessagesEndpoint } from '../src/brain/deepseek-brain.mjs'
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

test('DeepSeekBrain retries empty length-truncated reasoning response with max_tokens 32768 and thinking disabled', async () => {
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
  assert.equal(bodies[0].max_tokens, 8192)
  assert.equal(bodies[0].reasoning_effort, 'low')
  assert.equal(bodies[1].max_tokens, 32768)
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
  assert.equal(bodies[0].max_tokens, 8192)
  assert.equal(bodies[1].max_tokens, 32768)
  assert.deepEqual(bodies[1].thinking, { type: 'disabled' })
  assert.equal(bodies[2].max_tokens, 32768)
  assert.equal(bodies[2].thinking, undefined)
  assert.equal(bodies[2].reasoning_effort, undefined)
})

test('Config maxTurns defaults to 25 and validates range 1..80', () => {
  const def = validateConfig({})
  assert.equal(def.value.maxTurns, 25)
  const ok80 = validateConfig({ maxTurns: 80 })
  assert.equal(ok80.value.maxTurns, 80)
  assert.equal(ok80.issues, undefined)
  const bad81 = validateConfig({ maxTurns: 81 })
  assert.ok(bad81.issues?.some(i => i.message.includes('1 and 80')))
})

test('resolveMessagesEndpoint normalizes DeepSeek and explicit endpoints', () => {
  assert.equal(resolveMessagesEndpoint('https://api.deepseek.com/v1'), 'https://api.deepseek.com/anthropic/v1/messages')
  assert.equal(resolveMessagesEndpoint('https://api.deepseek.com'), 'https://api.deepseek.com/anthropic/v1/messages')
  assert.equal(resolveMessagesEndpoint('https://api.deepseek.com/anthropic/v1'), 'https://api.deepseek.com/anthropic/v1/messages')
  assert.equal(resolveMessagesEndpoint('https://api.deepseek.com/v1', 'https://proxy.example/anthropic'), 'https://proxy.example/anthropic/v1/messages')
  assert.equal(resolveMessagesEndpoint('https://api.deepseek.com/v1', 'https://proxy.example/custom/messages'), 'https://proxy.example/custom/messages')
})

test('normalizePlan extracts memoryPatch, needDeepThink, bounded label, and bounded say', () => {
  const plan = normalizePlan(JSON.stringify({
    thought: 'inspect board',
    actions: [],
    memory_patch: { phase: 'planning', plan: ['merge left'], step_index: 0, add_fact: 'top-left is 128' },
    need_deep_think: true,
    label: 'x'.repeat(120),
    say: 's'.repeat(150),
  }))
  assert.deepEqual(plan.memoryPatch, { phase: 'planning', plan: ['merge left'], step_index: 0, add_fact: 'top-left is 128' })
  assert.equal(plan.needDeepThink, true)
  assert.equal(plan.label.length, 80)
  assert.equal(plan.say.length, 120)
  assert.equal(plan.continue, true)

  const camel = normalizePlan({
    thought: 'ok',
    actions: [{ type: 'click', x: 100, y: 200 }],
    memoryPatch: { phase: 'done' },
    needDeepThink: false,
    label: 'Clicking',
    say: '已完成',
  })
  assert.deepEqual(camel.memoryPatch, { phase: 'done' })
  assert.equal(camel.needDeepThink, false)
  assert.equal(camel.label, 'Clicking')
  assert.equal(camel.say, '已完成')
})

test('DeepSeekBrain parses Native Messages API SSE thinking_delta and text_delta', async () => {
  const calls = []
  const thinkingChunks = []
  const sseChunks = [
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"output_tokens":0}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"analyze "}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"board"}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"{\\"thought\\":\\"move left\\","}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"\\"actions\\":[{\\"type\\":\\"fling\\",\\"x\\":700,\\"y\\":500,\\"dx\\":-400,\\"dy\\":0}],\\"continue\\":true}"}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":42}}\n\n',
    'data: [DONE]\n\n',
  ]
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) })
    const encoder = new TextEncoder()
    const stream = new ReadableStream({
      start(controller) {
        for (const chunk of sseChunks) controller.enqueue(encoder.encode(chunk))
        controller.close()
      },
    })
    return {
      ok: true,
      headers: new Headers({ 'content-type': 'text/event-stream; charset=utf-8' }),
      body: stream,
    }
  }
  const { value } = validateConfig({
    channel: 'openai-compatible',
    apiBaseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-msg-test',
    model: 'deepseek-flash',
  })
  const brain = new DeepSeekBrain({ config: { ...value, apiProtocol: 'messages' }, fetchImpl })
  const plan = await brain.planTurn({
    goal: 'play 2048',
    frame: sampleFrame,
    turn: 1,
    thinkingMode: 'enabled',
    reasoningEffort: 'high',
    maxTokens: 6144,
    onThinkingDelta: delta => thinkingChunks.push(delta),
  })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://api.deepseek.com/anthropic/v1/messages')
  assert.equal(calls[0].headers['anthropic-version'], '2023-06-01')
  assert.equal(calls[0].headers.accept, 'text/event-stream')
  assert.equal(calls[0].headers['x-api-key'], 'sk-msg-test')
  assert.equal(calls[0].body.stream, true)
  assert.equal(calls[0].body.max_tokens, 6144)
  assert.deepEqual(calls[0].body.thinking, { type: 'enabled' })
  assert.deepEqual(calls[0].body.output_config, { effort: 'high' })
  assert.equal(calls[0].body.temperature, undefined)
  assert.equal(calls[0].body.messages[0].content[0].type, 'image')
  assert.equal(thinkingChunks.join(''), 'analyze board')
  assert.equal(brain.lastTransport, 'messages')
  assert.equal(plan.actions[0].type, 'fling')
})

test('DeepSeekBrain auto-falls back from Messages API HTTP 404 to /chat/completions and caches host', async () => {
  const urls = []
  const fetchImpl = async (url, init) => {
    urls.push(url)
    if (url.includes('/anthropic/v1/messages')) {
      return {
        ok: false,
        status: 404,
        async text() { return 'not found' },
      }
    }
    const body = JSON.parse(init.body)
    assert.ok(body.messages[1].content[1].type === 'image_url')
    return {
      ok: true,
      async json() {
        return {
          choices: [{ message: { content: '{"thought":"ok","actions":[{"type":"click","x":100,"y":100}],"continue":false}' } }],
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
                  return { credentialHeaders: { 'x-dsh-auth-token': 'tok-123' } }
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
  const brain = new DeepSeekBrain({ ctx, config: { ...value, apiProtocol: 'auto' }, fetchImpl })
  const plan1 = await brain.planTurn({ goal: 'tap', frame: sampleFrame, turn: 1 })
  assert.equal(plan1.actions[0].type, 'click')
  assert.equal(brain.lastTransport, 'chat-completions')
  assert.deepEqual(urls, [
    'https://api.deepseek.com/anthropic/v1/messages',
    'https://api.deepseek.com/v1/chat/completions',
  ])

  urls.length = 0
  await brain.planTurn({ goal: 'tap again', frame: sampleFrame, turn: 2 })
  assert.deepEqual(urls, ['https://api.deepseek.com/v1/chat/completions'])
})

test('DeepSeekBrain explicit apiProtocol=messages throws on HTTP error without falling back', async () => {
  const urls = []
  const fetchImpl = async (url) => {
    urls.push(url)
    return {
      ok: false,
      status: 404,
      async text() { return 'endpoint missing' },
    }
  }
  const { value } = validateConfig({
    channel: 'openai-compatible',
    apiBaseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-msg-err',
    model: 'deepseek-flash',
    apiProtocol: 'messages',
  })
  const brain = new DeepSeekBrain({ config: value, fetchImpl })
  await assert.rejects(
    () => brain.planTurn({ goal: 'tap', frame: sampleFrame, turn: 1 }),
    /Messages API HTTP 404/,
  )
  assert.deepEqual(urls, ['https://api.deepseek.com/anthropic/v1/messages'])
})

test('DeepSeekBrain maps effort=max natively on Messages API and to high with HTTP 400 max_tokens clamp on chat-completions', async () => {
  const msgBodies = []
  const msgFetch = async (_url, init) => {
    msgBodies.push(JSON.parse(init.body))
    const encoder = new TextEncoder()
    return {
      ok: true,
      headers: new Headers({ 'content-type': 'text/event-stream' }),
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"{\\"thought\\":\\"max\\",\\"actions\\":[{\\"type\\":\\"task_finish\\",\\"title\\":\\"ok\\"}],\\"continue\\":false}"}}\n\n'))
          controller.close()
        },
      }),
    }
  }
  const { value: msgCfg } = validateConfig({
    channel: 'openai-compatible',
    apiBaseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-max',
    model: 'deepseek-flash',
    apiProtocol: 'messages',
  })
  const msgBrain = new DeepSeekBrain({ config: msgCfg, fetchImpl: msgFetch })
  await msgBrain.planTurn({ goal: 'solve', frame: sampleFrame, turn: 1, thinkingMode: 'enabled', reasoningEffort: 'max', maxTokens: 65536 })
  assert.equal(msgBodies[0].max_tokens, 65536)
  assert.deepEqual(msgBodies[0].output_config, { effort: 'max' })

  const chatBodies = []
  const chatFetch = async (_url, init) => {
    const body = JSON.parse(init.body)
    chatBodies.push(body)
    if (body.max_tokens > 8192) {
      return { ok: false, status: 400, async text() { return '{"error":"max_tokens too large"}' } }
    }
    return {
      ok: true,
      async json() {
        return {
          choices: [{ message: { content: '{"thought":"clamped","actions":[{"type":"click","x":10,"y":20}],"continue":false}' } }],
        }
      },
    }
  }
  const { value: chatCfg } = validateConfig({
    channel: 'openai-compatible',
    apiBaseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'sk-clamp',
    model: 'deepseek-flash',
    apiProtocol: 'chat-completions',
  })
  const chatBrain = new DeepSeekBrain({ config: chatCfg, fetchImpl: chatFetch })
  const plan = await chatBrain.planTurn({ goal: 'solve', frame: sampleFrame, turn: 1, thinkingMode: 'enabled', reasoningEffort: 'max', maxTokens: 65536 })
  assert.equal(plan.actions[0].type, 'click')
  assert.equal(chatBodies[0].max_tokens, 65536)
  assert.equal(chatBodies[0].reasoning_effort, 'high')
  assert.equal(chatBodies[chatBodies.length - 1].max_tokens, 8192)
})

test('DeepSeekBrain.compactMemory sends text-only request with thinking disabled and never throws', async () => {
  const bodies = []
  const fetchImpl = async (_url, init) => {
    bodies.push(JSON.parse(init.body))
    return {
      ok: true,
      async json() {
        return {
          choices: [{ message: { content: '  fact:item=499; steer:buy cheapest; fail:coupon expired  ' } }],
        }
      },
    }
  }
  const { value } = validateConfig({
    channel: 'openai-compatible',
    apiBaseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'sk-compact',
    model: 'deepseek-flash',
    apiProtocol: 'chat-completions',
  })
  const brain = new DeepSeekBrain({ config: value, fetchImpl })
  const summary = await brain.compactMemory({
    goal: 'compare headphones',
    existingSummary: 'opened shop',
    evictedItems: ['fact:item=499', 'steer:buy cheapest', 'fail:coupon expired'],
    phase: 'compare',
    currentFacts: ['color=black'],
  })
  assert.equal(summary, 'fact:item=499; steer:buy cheapest; fail:coupon expired')
  assert.equal(bodies.length, 1)
  assert.equal(bodies[0].max_tokens, 256)
  assert.deepEqual(bodies[0].thinking, { type: 'disabled' })
  assert.equal(bodies[0].messages[0].content, COMPACTION_SYSTEM_PROMPT)
  assert.equal(typeof bodies[0].messages[1].content, 'string')

  // Returns null on HTTP error instead of throwing
  const failBrain = new DeepSeekBrain({
    config: value,
    fetchImpl: async () => ({ ok: false, status: 500, async text() { return 'boom' } }),
  })
  assert.equal(await failBrain.compactMemory({ evictedItems: ['fact:a'] }), null)

  // Returns null when custom modelFn is set
  const customBrain = new DeepSeekBrain({ config: value, modelFn: async () => ({ actions: [] }) })
  assert.equal(await customBrain.compactMemory({ evictedItems: ['fact:a'] }), null)
})
