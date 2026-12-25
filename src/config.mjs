const CHANNEL_VALUES = new Set(['auto', 'host', 'openai-compatible'])
const COORD_SPACE_VALUES = new Set(['norm1000', 'norm1', 'pixels'])
const SAFETY_VALUES = new Set(['balanced', 'strict', 'off'])
const DECODER_MODE_VALUES = new Set(['stream', 'oneshot'])
const DEEP_THINK_MODE_VALUES = new Set(['auto', 'always', 'off'])
const API_PROTOCOL_VALUES = new Set(['auto', 'messages', 'chat-completions'])
const TTS_VOICE_VALUES = new Set(['stella', 'tide'])
const MODE_VALUES = new Set(['drive', 'dry-run', 'guide', 'stealth'])
const VISION_MODE_VALUES = new Set(['adaptive', 'always', 'tree-only'])
const PHONE_SAFETY_VALUES = new Set(['balanced', 'strict', 'host-only'])

export const DEFAULT_CONFIG = Object.freeze({
  host: '127.0.0.1',
  port: 8787,
  authToken: '',
  channel: 'auto',
  hostProvider: '',
  hostModel: '',
  apiBaseUrl: 'https://api.deepseek.com/v1',
  apiKey: '',
  model: 'deepseek-flash',
  coordSpace: 'norm1000',
  maxTurns: 25,
  maxActionsPerTurn: 6,
  settleMs: 400,
  frameWaitMs: 4000,
  safetyMode: 'balanced',
  decoderMode: 'stream',
  deepThinkMode: 'auto',
  apiProtocol: 'auto',
  voiceEnabled: true,
  ttsVoice: 'stella',
  bargeInEnabled: true,
  voiceAutoSpeak: true,
  vadRmsThreshold: 1800,
  vadNoiseMultiplier: 2.6,
  vadMinSpeechFrames: 6,
  ffmpegPath: '',
  autoStart: false,
  // Option 1: pure dsh-Go 2.3.2 phone VLA plugin settings
  defaultMode: 'drive',
  visionMode: 'adaptive',
  phoneSafetyMode: 'balanced',
  useRunBatch: true,
  instantBypass: true,
  phoneMaxTurns: 8,
  phoneTimeoutMs: 120000,
})

function envDefaults() {
  return {
    ...DEFAULT_CONFIG,
    apiBaseUrl: process.env.DEEPSEEK_BASE_URL || DEFAULT_CONFIG.apiBaseUrl,
    apiKey: process.env.DEEPSEEK_API_KEY || DEFAULT_CONFIG.apiKey,
    model: process.env.DEEPSEEK_VLA_MODEL || DEFAULT_CONFIG.model,
    ffmpegPath: process.env.FFMPEG_PATH || DEFAULT_CONFIG.ffmpegPath,
  }
}

function isIntInRange(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max
}

export function validateConfig(input = {}) {
  const base = envDefaults()
  if (input === undefined || input === null) return { value: base }
  if (typeof input !== 'object' || Array.isArray(input)) {
    return { issues: [{ message: 'Config must be a plain object' }] }
  }
  const issues = []
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(DEFAULT_CONFIG, key)) {
      issues.push({ message: `Unknown config key: ${key}` })
    }
  }
  const value = { ...base, ...input }
  if (typeof value.host !== 'string' || !value.host.trim()) {
    issues.push({ message: 'host must be a non-empty string' })
  }
  if (!isIntInRange(value.port, 0, 65535)) {
    issues.push({ message: 'port must be an integer between 0 and 65535' })
  }
  if (typeof value.authToken !== 'string') {
    issues.push({ message: 'authToken must be a string' })
  }
  if (!CHANNEL_VALUES.has(value.channel)) {
    issues.push({ message: 'channel must be auto, host, or openai-compatible' })
  }
  if (typeof value.hostProvider !== 'string' || typeof value.hostModel !== 'string') {
    issues.push({ message: 'hostProvider and hostModel must be strings' })
  }
  if (typeof value.apiBaseUrl !== 'string' || !/^https?:\/\//i.test(value.apiBaseUrl)) {
    issues.push({ message: 'apiBaseUrl must be an http(s) URL' })
  }
  if (typeof value.apiKey !== 'string') {
    issues.push({ message: 'apiKey must be a string' })
  }
  if (typeof value.model !== 'string' || !value.model.trim()) {
    issues.push({ message: 'model must be a non-empty string' })
  }
  if (!COORD_SPACE_VALUES.has(value.coordSpace)) {
    issues.push({ message: 'coordSpace must be norm1000, norm1, or pixels' })
  }
  if (!isIntInRange(value.maxTurns, 1, 80)) {
    issues.push({ message: 'maxTurns must be an integer between 1 and 80' })
  }
  if (!isIntInRange(value.maxActionsPerTurn, 1, 12)) {
    issues.push({ message: 'maxActionsPerTurn must be an integer between 1 and 12' })
  }
  if (!isIntInRange(value.settleMs, 0, 30000)) {
    issues.push({ message: 'settleMs must be an integer between 0 and 30000' })
  }
  if (!isIntInRange(value.frameWaitMs, 100, 60000)) {
    issues.push({ message: 'frameWaitMs must be an integer between 100 and 60000' })
  }
  if (!SAFETY_VALUES.has(value.safetyMode)) {
    issues.push({ message: 'safetyMode must be balanced, strict, or off' })
  }
  if (!DECODER_MODE_VALUES.has(value.decoderMode)) {
    issues.push({ message: 'decoderMode must be stream or oneshot' })
  }
  if (!DEEP_THINK_MODE_VALUES.has(value.deepThinkMode)) {
    issues.push({ message: 'deepThinkMode must be auto, always, or off' })
  }
  if (!API_PROTOCOL_VALUES.has(value.apiProtocol)) {
    issues.push({ message: 'apiProtocol must be auto, messages, or chat-completions' })
  }
  if (typeof value.voiceEnabled !== 'boolean') {
    issues.push({ message: 'voiceEnabled must be a boolean' })
  }
  if (!TTS_VOICE_VALUES.has(value.ttsVoice)) {
    issues.push({ message: 'ttsVoice must be stella or tide' })
  }
  if (typeof value.bargeInEnabled !== 'boolean') {
    issues.push({ message: 'bargeInEnabled must be a boolean' })
  }
  if (typeof value.voiceAutoSpeak !== 'boolean') {
    issues.push({ message: 'voiceAutoSpeak must be a boolean' })
  }
  if (!isIntInRange(value.vadRmsThreshold, 200, 15000)) {
    issues.push({ message: 'vadRmsThreshold must be an integer between 200 and 15000' })
  }
  if (typeof value.vadNoiseMultiplier !== 'number' || !Number.isFinite(value.vadNoiseMultiplier) || value.vadNoiseMultiplier < 1.0 || value.vadNoiseMultiplier > 10.0) {
    issues.push({ message: 'vadNoiseMultiplier must be a finite number between 1.0 and 10.0' })
  }
  if (!isIntInRange(value.vadMinSpeechFrames, 1, 50)) {
    issues.push({ message: 'vadMinSpeechFrames must be an integer between 1 and 50' })
  }
  if (typeof value.ffmpegPath !== 'string') {
    issues.push({ message: 'ffmpegPath must be a string' })
  }
  if (typeof value.autoStart !== 'boolean') {
    issues.push({ message: 'autoStart must be a boolean' })
  }
  if (!MODE_VALUES.has(value.defaultMode)) {
    issues.push({ message: 'defaultMode must be drive, dry-run, guide, or stealth' })
  }
  if (!VISION_MODE_VALUES.has(value.visionMode)) {
    issues.push({ message: 'visionMode must be adaptive, always, or tree-only' })
  }
  if (!PHONE_SAFETY_VALUES.has(value.phoneSafetyMode)) {
    issues.push({ message: 'phoneSafetyMode must be balanced, strict, or host-only' })
  }
  if (typeof value.useRunBatch !== 'boolean') {
    issues.push({ message: 'useRunBatch must be a boolean' })
  }
  if (typeof value.instantBypass !== 'boolean') {
    issues.push({ message: 'instantBypass must be a boolean' })
  }
  if (!isIntInRange(value.phoneMaxTurns, 1, 20)) {
    issues.push({ message: 'phoneMaxTurns must be an integer between 1 and 20' })
  }
  if (!isIntInRange(value.phoneTimeoutMs, 5000, 300000)) {
    issues.push({ message: 'phoneTimeoutMs must be an integer between 5000 and 300000' })
  }
  if (issues.length > 0) return { issues }
  value.host = value.host.trim()
  value.apiBaseUrl = value.apiBaseUrl.replace(/\/+$/, '')
  value.model = value.model.trim()
  return { value }
}

export const Config = {
  '~standard': {
    version: 1,
    vendor: 'skydive-deepseek',
    validate: validateConfig,
  },
}
