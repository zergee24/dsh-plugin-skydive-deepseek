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
