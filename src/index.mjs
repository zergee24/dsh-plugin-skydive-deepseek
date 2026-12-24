import { DeepSeekBrain } from './brain/deepseek-brain.mjs'
import { Config } from './config.mjs'
import { PhoneVlaController } from './phone/controller.mjs'
import { SkydiveBridgeServer } from './server/skydive-bridge.mjs'
import { attachUi } from './ui/panel.mjs'

export { Config, DeepSeekBrain, PhoneVlaController, SkydiveBridgeServer }
export const name = 'dsh-plugin-skydive-deepseek'
export const inject = ['tools']

function jsonOutput(requiredKey = null) {
  return {
    schema: {
      type: 'object',
      properties: requiredKey ? { [requiredKey]: {} } : {},
      ...(requiredKey ? { required: [requiredKey] } : {}),
      additionalProperties: true,
    },
    render: (_, result) => [{ type: 'text', text: JSON.stringify(result) }],
  }
}

export function apply(ctx, input = {}) {
  const { value, issues } = Config['~standard'].validate(input)
  if (issues) {
    throw new Error(`Invalid dsh-plugin-skydive-deepseek config: ${issues.map(i => i.message).join('; ')}`)
  }

  const brain = new DeepSeekBrain({ ctx, config: value })
  const bridge = new SkydiveBridgeServer({ ctx, config: value, brain })
  const phoneController = new PhoneVlaController({ ctx, config: value, brain })
  bridge.phoneController = phoneController

  if (value.autoStart) {
    bridge.start()
      .then(st => {
        ctx.logger?.info?.('dsh-plugin-skydive-deepseek: bridge listening at %s', st.sdUrl)
      })
      .catch(err => {
        ctx.logger?.warn?.('dsh-plugin-skydive-deepseek: bridge autoStart failed: %s', err?.message || String(err))
      })
  }
  ctx.effect(() => () => {
    phoneController.dispose()
    bridge.stop().catch(() => {})
  })

  const toolDefs = [
    // Option 1: Pure dsh-Go 2.3.2 Phone VLA tools
    {
      name: 'phone_vla_run',
      host: 'independent',
      description: 'Execute a multi-turn Android phone goal using dsh-Go 2.3.2 mcp__phone__* tools with adaptive vision, instant bypass, mcp__phone__run batching, and safety gates.',
      parameters: {
        type: 'object',
        properties: {
          goal: { type: 'string', description: 'Natural-language phone task goal' },
          mode: { type: 'string', enum: ['drive', 'dry-run', 'guide', 'stealth'] },
          visionMode: { type: 'string', enum: ['adaptive', 'always', 'tree-only'] },
          safetyMode: { type: 'string', enum: ['balanced', 'strict', 'host-only'] },
          maxTurns: { type: 'integer', minimum: 1, maximum: 80 },
          background: { type: 'boolean' },
          routineName: { type: 'string' },
          params: { type: 'object' },
        },
        required: ['goal'],
        additionalProperties: false,
      },
      output: jsonOutput('status'),
      async execute(args, exec) {
        return phoneController.start(exec || {}, args || {}, false)
      },
    },
    {
      name: 'phone_vla_plan',
      host: 'independent',
      description: 'Read-only planning step for the current phone screen (never performs writes). Honors stealth/background display selection.',
      parameters: {
        type: 'object',
        properties: {
          goal: { type: 'string', description: 'Goal to plan against the live screen' },
          mode: { type: 'string', enum: ['drive', 'dry-run', 'guide', 'stealth'] },
          visionMode: { type: 'string', enum: ['adaptive', 'always', 'tree-only'] },
          background: { type: 'boolean' },
        },
        required: ['goal'],
        additionalProperties: false,
      },
      output: jsonOutput('status'),
      async execute(args, exec) {
        return phoneController.start(exec || {}, args || {}, true)
      },
    },
    {
      name: 'phone_vla_abort',
      host: 'independent',
      description: 'Immediately abort the active phone VLA run and record sticky uncertain state if a write was in flight.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: jsonOutput('aborted'),
      async execute() {
        return phoneController.abort()
      },
    },
    {
      name: 'phone_vla_status',
      host: 'independent',
      description: 'Inspect phone VLA mode, vision/safety strategy, active run, sticky lastUncertain warning, and per-turn latency metrics.',
      parameters: {
        type: 'object',
        properties: {
          sessionId: { type: 'string' },
        },
        additionalProperties: false,
      },
      output: jsonOutput('sessionId'),
      async execute(args, exec) {
        return phoneController.status(args?.sessionId || exec?.agent?.id || 'default')
      },
    },
    {
      name: 'phone_vla_save_routine',
      host: 'independent',
      description: 'Save the latest session actions as a sanitized structured Routine (no raw typed secrets) for gated replay.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          sessionId: { type: 'string' },
        },
        required: ['name'],
        additionalProperties: false,
      },
      output: jsonOutput('saved'),
      async execute(args, exec) {
        return phoneController.saveRoutine(args?.sessionId || exec?.agent?.id || 'default', args?.name)
      },
    },

    // Route-B: WebRTC Skydive bridge tools (preserved)
    {
      name: 'skydive_ds_status',
      host: 'independent',
      description: 'Inspect the DeepSeek V4.1 Flash Skydive WebRTC bridge status, sdUrl, model route, and frame telemetry.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: { type: 'object', properties: { running: { type: 'boolean' } }, required: ['running'], additionalProperties: true },
        render: (_, result) => [{ type: 'text', text: JSON.stringify(result) }],
      },
      async execute() {
        return bridge.status()
      },
    },
    {
      name: 'skydive_ds_start',
      host: 'independent',
      description: 'Start the local Skydive WebRTC bridge HTTP endpoint (POST /realtime/sd) backed by DeepSeek V4.1 Flash.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: { type: 'object', properties: { running: { type: 'boolean' } }, required: ['running'], additionalProperties: true },
        render: (_, result) => [{ type: 'text', text: JSON.stringify(result) }],
      },
      async execute() {
        return bridge.start()
      },
    },
    {
      name: 'skydive_ds_stop',
      host: 'independent',
      description: 'Stop the Skydive WebRTC bridge and close active sessions.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      output: {
        schema: { type: 'object', properties: { running: { type: 'boolean' } }, required: ['running'], additionalProperties: true },
        render: (_, result) => [{ type: 'text', text: JSON.stringify(result) }],
      },
      async execute() {
        return bridge.stop()
      },
    },
  ]

  for (const def of toolDefs) {
    ctx.effect(() => ctx.tools.register(def))
  }
  try {
    ctx.inject?.(['dshGo'], native => {
      try {
        phoneController.attachStorage?.(native.dshGo?.storage)
        attachUi(native, { bridge, phoneController })
      } catch (err) {
        ctx.logger?.warn?.('dsh-plugin-skydive-deepseek: UI attach failed: %s', err?.message || String(err))
      }
    })
  } catch (err) {
    ctx.logger?.warn?.('dsh-plugin-skydive-deepseek: dshGo inject failed: %s', err?.message || String(err))
  }
  return bridge
}
