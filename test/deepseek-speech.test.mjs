import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DeepSeekSpeechClient,
  classifyVoiceTranscript,
  isActionableVoiceTranscript,
  isVoiceStopCommand,
} from '../src/brain/deepseek-speech.mjs'

test('isVoiceStopCommand detects concise Chinese and English stop commands ignoring punctuation', () => {
  for (const phrase of ['停', '停止。', '暂停！', '取消?', '别动', '不要动', '别点了', 'stop', 'STOP!', 'Cancel.', 'abort', 'pause...']) {
    assert.equal(isVoiceStopCommand(phrase), true, `expected stop command: ${phrase}`)
  }
  for (const phrase of ['', '继续', '帮我打开设置', 'stop the car in the photo', '不要点重置', 'keep playing 2048']) {
    assert.equal(isVoiceStopCommand(phrase), false, `expected non-stop: ${phrase}`)
  }
})

test('DeepSeekSpeechClient.transcribe posts FormData WAV to /v1/tools/asr using explicit apiKey first', async () => {
  let captured = null
  const fetchImpl = async (url, init) => {
    captured = { url, init }
    return {
      ok: true,
      async json() { return { text: '  打开 Wi-Fi  ' } },
    }
  }
  const ctx = {
    get() {
      throw new Error('should not query host services when explicit apiKey is set')
    },
  }
  const client = new DeepSeekSpeechClient({
    ctx,
    config: { apiBaseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-explicit-speech' },
    fetchImpl,
  })
  const wav = Buffer.from('RIFFfakewave')
  const text = await client.transcribe(wav)
  assert.equal(text, '打开 Wi-Fi')
  assert.equal(captured.url, 'https://api.deepseek.com/v1/tools/asr')
  assert.equal(captured.init.method, 'POST')
  assert.equal(captured.init.headers.authorization, 'Bearer sk-explicit-speech')
  assert.ok(captured.init.body instanceof FormData)
  const file = captured.init.body.get('file')
  assert.ok(file instanceof Blob)
  assert.equal(file.type, 'audio/wav')
  assert.equal(file.name, 'speech.wav')
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), wav)
})

test('DeepSeekSpeechClient uses deepseekAuth account credentials when no explicit apiKey is set', async () => {
  let seenDestination = null
  let captured = null
  const ctx = {
    get(name) {
      if (name === 'deepseekAuth') {
        return {
          candidates(req) {
            seenDestination = req.destination
            if (req.accepts.includes('account')) {
              return [{
                endpoint: 'https://speech.deepseek.com/proxy',
                async resolve() {
                  return { credentialHeaders: { 'x-dsh-auth-token': 'tok-speech-99' } }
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
  const client = new DeepSeekSpeechClient({
    ctx,
    config: { apiBaseUrl: 'https://api.deepseek.com/v1', apiKey: '' },
    fetchImpl: async (url, init) => {
      captured = { url, headers: init.headers, body: init.body }
      return {
        ok: true,
        async json() { return { text: '你好' } },
      }
    },
  })
  const text = await client.transcribe(Buffer.from('wav'))
  assert.equal(text, '你好')
  assert.deepEqual(seenDestination, { path: '/v1/tools/asr' })
  assert.equal(captured.url, 'https://speech.deepseek.com/v1/tools/asr')
  assert.equal(captured.headers['x-dsh-auth-token'], 'tok-speech-99')
})

test('DeepSeekSpeechClient.synthesizeStream streams PCM chunks, validates voice_id, and surfaces HTTP errors', async () => {
  const requests = []
  const chunkA = Buffer.from([1, 2, 3, 4])
  const chunkB = Buffer.from([5, 6, 7])
  const client = new DeepSeekSpeechClient({
    config: { apiBaseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-tts' },
    fetchImpl: async (url, init) => {
      const body = JSON.parse(init.body)
      requests.push({ url, headers: init.headers, body })
      if (body.text === 'FAIL') {
        return { ok: false, status: 502, async text() { return 'tts upstream down' } }
      }
      return {
        ok: true,
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(chunkA)
            controller.enqueue(chunkB)
            controller.close()
          },
        }),
      }
    },
  })

  const out = []
  for await (const chunk of client.synthesizeStream('好的，已完成', { voice: 'tide' })) {
    out.push(chunk)
  }
  assert.equal(requests.length, 1)
  assert.equal(requests[0].url, 'https://api.deepseek.com/v1/tools/tts')
  assert.equal(requests[0].headers.authorization, 'Bearer sk-tts')
  assert.deepEqual(requests[0].body, {
    text: '好的，已完成',
    voice_id: 'tide',
    format: 'pcm',
    filter_markdown: true,
  })
  assert.deepEqual(Buffer.concat(out), Buffer.concat([chunkA, chunkB]))

  // Default voice is stella
  const outDefault = []
  for await (const chunk of client.synthesizeStream(' hi ')) outDefault.push(chunk)
  assert.equal(requests[1].body.voice_id, 'stella')
  assert.equal(requests[1].body.text, 'hi')

  // Invalid voice throws
  await assert.rejects(async () => {
    for await (const _ of client.synthesizeStream('hi', { voice: 'invalid' })) { /* noop */ }
  }, /Invalid TTS voice/)

  // HTTP error throws
  await assert.rejects(async () => {
    for await (const _ of client.synthesizeStream('FAIL', { voice: 'stella' })) { /* noop */ }
  }, /DeepSeek TTS HTTP 502/)
})

test('DeepSeekSpeechClient falls back to res.arrayBuffer when body is null and skips empty text', async () => {
  let called = 0
  const client = new DeepSeekSpeechClient({
    config: { apiBaseUrl: 'https://api.deepseek.com', apiKey: 'sk-buf' },
    fetchImpl: async () => {
      called += 1
      return {
        ok: true,
        body: null,
        async arrayBuffer() { return Uint8Array.from([9, 8, 7, 6]).buffer },
      }
    },
  })
  const empty = []
  for await (const c of client.synthesizeStream('   ')) empty.push(c)
  assert.equal(empty.length, 0)
  assert.equal(called, 0)

  const chunks = []
  for await (const c of client.synthesizeStream('hello')) chunks.push(c)
  assert.equal(called, 1)
  assert.deepEqual(Buffer.concat(chunks), Buffer.from([9, 8, 7, 6]))
})

test('classifyVoiceTranscript handles stop commands, bracket tags, empty, hallucinations, short noise, and real commands', () => {
  // Stop commands (including bracketed noise tags and 1-char "停")
  for (const input of ['停', 'stop!', '[噪音] 停。', '（背景音） 暂停！', '<noise> cancel?']) {
    const res = classifyVoiceTranscript(input)
    assert.equal(res.kind, 'stop', `expected stop for ${input}`)
    assert.equal(res.reason, 'stop_command')
    assert.equal(isActionableVoiceTranscript(input), true)
  }
  assert.equal(classifyVoiceTranscript('[噪音] 停。').cleanText, '停')

  // Empty, punctuation-only, bracket-tag-only
  for (const input of ['', '   ', '。。。！？', '[音乐]', '(笑声)', '【掌声】', '（噪音）', '<noise>', '♪ background music ♪', '♪']) {
    const res = classifyVoiceTranscript(input)
    assert.deepEqual(res, { kind: 'ignore', reason: 'empty', cleanText: '' }, `expected empty ignore for ${input}`)
    assert.equal(isActionableVoiceTranscript(input), false)
  }

  // Hallucinations & filler sounds (Chinese + English)
  for (const input of [
    '字幕', '字幕组', '谢谢', '谢谢观看。', '感谢观看', '谢谢大家', '请不吝点赞', '订阅', '关注',
    '拜拜', '再见', '嗯', '嗯嗯', '啊', '啊啊', '哦', '呃', '唉', '哈', '哈哈', '哈哈哈', '嘿', '喂', '嘶', '咳',
    'uh', 'UM', 'ah', 'oh', 'hm', 'hmm', 'mm', 'mhm', 'eh', 'er', 'you', 'Thank You!', 'thanks',
    'thank you for watching', 'thanks for watching', 'Subtitles', 'subtitles by', 'bye', 'music', 'applause', 'laughter',
    '[音乐] 谢谢观看！',
  ]) {
    const res = classifyVoiceTranscript(input)
    assert.equal(res.kind, 'ignore', `expected ignore for hallucination ${input}`)
    assert.equal(res.reason, 'hallucination', `expected hallucination reason for ${input}`)
    assert.equal(isActionableVoiceTranscript(input), false)
  }

  // Short noise vs valid short commands
  for (const input of ['a', 'x', '12', '好', '玩', 'Z', '9']) {
    const res = classifyVoiceTranscript(input)
    assert.equal(res.kind, 'ignore', `expected too_short for ${input}`)
    assert.equal(res.reason, 'too_short')
    assert.equal(isActionableVoiceTranscript(input), false)
  }
  for (const input of ['点A', '2048', '向上', 'open wifi', '[音乐] 打开设置！', '（笑声） swipe left.']) {
    const res = classifyVoiceTranscript(input)
    assert.equal(res.kind, 'command', `expected command for ${input}`)
    assert.equal(res.reason, 'actionable')
    assert.equal(isActionableVoiceTranscript(input), true)
  }
  assert.equal(classifyVoiceTranscript('[音乐] 打开设置！').cleanText, '打开设置')
  assert.equal(classifyVoiceTranscript('（笑声） swipe left.').cleanText, 'swipe left')
})
