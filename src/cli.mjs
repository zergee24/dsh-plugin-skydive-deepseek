import { SkydiveBridgeServer } from './server/skydive-bridge.mjs'

function parseArgs(argv) {
  const opts = {
    command: argv[0] || 'serve',
    host: '127.0.0.1',
    port: 8787,
    model: process.env.DEEPSEEK_VLA_MODEL || 'deepseek-v4-flash-vision-exp',
    apiBaseUrl: process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1',
    safetyMode: 'balanced',
    coordSpace: 'norm1000',
  }
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]
    const next = argv[i + 1]
    if (arg === '--host' && next) { opts.host = next; i++ }
    else if (arg === '--port' && next) { opts.port = Number(next); i++ }
    else if (arg === '--model' && next) { opts.model = next; i++ }
    else if (arg === '--base-url' && next) { opts.apiBaseUrl = next; i++ }
    else if (arg === '--safety' && next) { opts.safetyMode = next; i++ }
    else if (arg === '--coord-space' && next) { opts.coordSpace = next; i++ }
  }
  return opts
}

const opts = parseArgs(process.argv.slice(2))
if (opts.command !== 'serve') {
  console.error('Usage: node src/cli.mjs serve [--host 127.0.0.1] [--port 8787] [--model ...] [--base-url ...]')
  process.exit(1)
}

const bridge = new SkydiveBridgeServer({
  config: {
    host: opts.host,
    port: opts.port,
    channel: 'openai-compatible',
    model: opts.model,
    apiBaseUrl: opts.apiBaseUrl,
    safetyMode: opts.safetyMode,
    coordSpace: opts.coordSpace,
  },
  onEvent(evt) {
    console.log(JSON.stringify({ at: new Date().toISOString(), ...evt }))
  },
})

const status = await bridge.start()
console.log(`Skydive·DS bridge listening at ${status.sdUrl} (health: ${status.url}/health)`)

const shutdown = async () => {
  await bridge.stop()
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
