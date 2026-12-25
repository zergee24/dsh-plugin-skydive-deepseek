export const FROZEN_SYSTEM_PROMPT = [
  'You are an Android phone visual controller bridging DeepSeek V4.1 Flash to the Skydive real-time protocol.',
  'Each turn you receive one current phone screenshot plus a compact JSON state payload (goal, bounded working memory, recent actions, failures, and optional UI hints).',
  'Respond with ONLY a single-line strict JSON object (no prose, no markdown fences):',
  '{"thought":"brief","actions":[...],"memory_patch":{"phase":"...","plan":["..."],"step_index":0,"add_fact":"..."},"label":"short HUD text","say":"","need_deep_think":false,"continue":true|false}',
  'Coordinates use the normalized norm1000 grid: x and y in 0..1000.',
  'Batch deterministic actions into one macro turn when safe (e.g. click + sleep + text + press, or 2-3 certain steps).',
  'If the current frame requires multi-step planning, tricky calculation (e.g. 2048 move), or resolving a confusing UI, set "need_deep_think":true and "actions":[] and "continue":true.',
  'Use memory_patch concisely to maintain phase (<=40 chars), plan (<=6 short steps), step_index, and durable facts (add_fact <=80 chars). Earlier evicted observations and milestones are folded into checkpoint_summary when present. Set label to a brief HUD status note when helpful.',
  'Optional "say" (<=60 chars): spoken aloud ONLY on task finish, confirmation, or important status change — omit or leave empty on routine steps.',
  'During an active in-page game or task, NEVER tap Reset, New Game, the browser tab bar, or the address bar unless explicitly asked by the user.',
  'Supported action objects:',
  '- {"type":"tap_text","text":"exact visible label"} (prefer when visible text is unique and unambiguous)',
  '- {"type":"launch_app","app":"package or app name"}',
  '- {"type":"click","x":500,"y":500,"button":"left"}',
  '- {"type":"long_press","x":500,"y":500,"ms":650}',
  '- {"type":"fling","x":500,"y":750,"dx":0,"dy":-450}',
  '- {"type":"scroll","x":500,"y":500,"dx":0,"dy":-300}',
  '- {"type":"text","text":"non-sensitive input"}',
  '- {"type":"press","key":"back|home|enter|backspace"}',
  '- {"type":"gesture","name":"back|home|recents|notifications"}',
  '- {"type":"box","x":100,"y":100,"width":200,"height":80,"color":"#3b82f6"} (overlay highlight)',
  '- {"type":"label","x":100,"y":90,"text":"short note"} (overlay text)',
  '- {"type":"sleep","ms":400}',
  '- {"type":"confirm","text":"why user confirmation is needed"} (always use before payment/delete/send/credentials)',
  '- {"type":"task_finish","title":"summary of completed goal"}',
  'Never enter passwords, OTPs, or payment info. Set "continue":false once the goal finishes or asks the user.',
].join('\n')

const MAX_STEERS = 3
const MAX_PLAN_STEPS = 6
const MAX_FACTS = 6
const MAX_RECENT_ACTIONS = 6
const MAX_FAILED_ATTEMPTS = 4
const MAX_PHASE_LEN = 40
const MAX_STEP_LEN = 80
const MAX_FACT_LEN = 80
const MAX_GOAL_LEN = 400
const MAX_STEER_LEN = 120
const MAX_FAILURE_LEN = 100
const MAX_THOUGHT_LEN = 80
const MAX_UI_HINTS_LEN = 600
const MAX_CHECKPOINT_LEN = 360
const MAX_PENDING_EVICTIONS = 16
const MAX_EVICTION_ITEM_LEN = 120

function isDurableEviction(item) {
  return item.startsWith('fact:') || item.startsWith('steer:')
}

function summarizeEvictedAction(rec) {
  if (!rec || typeof rec !== 'object') return ''
  const actions = Array.isArray(rec.actions) && rec.actions.length > 0 ? rec.actions.join('+') : 'noop'
  const flags = `${rec.ok === false ? '[fail]' : ''}${rec.changed === false ? '[same]' : ''}`
  const thought = rec.thought ? `(${clipText(rec.thought, 36)})` : ''
  return `t${rec.turn}:${actions}${flags}${thought}`
}

function clipText(value, maxLen) {
  if (typeof value !== 'string') return ''
  const compact = value.replace(/\s+/g, ' ').trim()
  return compact.length > maxLen ? compact.slice(0, maxLen) : compact
}

/**
 * Separate `[Visible controls, ...]` hints appended by SkydiveUiAssist.kt
 * so the goal stays clean and UI hints slot into the volatile turn suffix.
 */
export function extractUiHints(rawText) {
  const text = String(rawText ?? '')
  const marker = /\[Visible controls\b/i.exec(text)
  if (!marker) {
    return { cleanGoal: text.trim(), uiHints: '' }
  }

  const start = marker.index
  let depth = 0
  let end = -1
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '[') depth += 1
    else if (ch === ']') {
      depth -= 1
      if (depth === 0) {
        end = i + 1
        break
      }
    }
  }

  if (end === -1) {
    const cleanGoal = text.slice(0, start).trim()
    const uiHints = text.slice(start).trim()
    return { cleanGoal, uiHints }
  }

  const uiHints = text.slice(start, end).trim()
  const before = text.slice(0, start).trim()
  const after = text.slice(end).trim()
  const cleanGoal = [before, after].filter(Boolean).join('\n').trim()
  return { cleanGoal, uiHints }
}

/**
 * Extract explicit negative UI action targets from a user goal
 * (e.g. "never tap Reset or New Game", "不要点击重置或地址栏").
 */
export function extractForbiddenTargets(goal) {
  const text = String(goal ?? '')
  if (!text.trim()) return []
  const patterns = [
    /(?:\b(?:never|do\s+not|don['’]?t)\s+(?:tap|click|press|hit|touch|open)\s+)(?:the\s+|a\s+)?([^,;.\n!?。；，！？]+)/gi,
    /(?:不要|禁止|别|切勿|不能)(?:去)?(?:点(?:击)?|按|触碰|打开)\s*([^,;.\n!?。；，！？]+)/g,
  ]
  const found = []
  const seen = new Set()
  const addToken = (raw) => {
    const cleaned = String(raw ?? '')
      .trim()
      .replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, '')
      .replace(/^(?:the|a|an)\s+/i, '')
      .replace(/\s+(?:button|btn|tab|bar|icon|link)$/i, '')
      .replace(/(?:按钮|标签页?)$/, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase()
    if (!cleaned || cleaned.length > 40) return
    if (!seen.has(cleaned)) {
      seen.add(cleaned)
      found.push(cleaned)
    }
  }
  for (const re of patterns) {
    re.lastIndex = 0
    let match
    while ((match = re.exec(text)) !== null) {
      const clause = match[1] || ''
      const parts = clause.split(/\s*(?:\band\b|\bor\b|以及|或者|或|和|\/|\||、)\s*/i)
      for (const part of parts) addToken(part)
    }
  }
  return found
}

function summarizeCommand(cmd) {
  if (!cmd || typeof cmd !== 'object') return ''
  const inner = cmd.command && typeof cmd.command === 'object' ? cmd.command : cmd
  const rawType = String(inner.type || '').replace(/^computer\./, '')
  if (!rawType) return ''
  if (inner.text) return `${rawType}:${clipText(String(inner.text), 24)}`
  if (inner.app) return `${rawType}:${clipText(String(inner.app), 24)}`
  if (inner.key) return `${rawType}:${clipText(String(inner.key), 16)}`
  if (inner.name) return `${rawType}:${clipText(String(inner.name), 16)}`
  if (Number.isFinite(inner.x) && Number.isFinite(inner.y)) {
    const base = `${rawType}(${Math.round(inner.x)},${Math.round(inner.y)})`
    if (Number.isFinite(inner.dx) || Number.isFinite(inner.dy)) {
      return `${base}->(${Math.round(inner.dx || 0)},${Math.round(inner.dy || 0)})`
    }
    return base
  }
  if (Number.isFinite(inner.ms)) return `${rawType}:${Math.round(inner.ms)}ms`
  return rawType
}

export class WorkingMemory {
  constructor({ goal = '', uiHints = '' } = {}) {
    const parsed = extractUiHints(goal)
    this.goal = clipText(parsed.cleanGoal, MAX_GOAL_LEN)
    this.uiHints = clipText(uiHints || parsed.uiHints, MAX_UI_HINTS_LEN)
    this.steers = []
    this.phase = ''
    this.plan = []
    this.stepIndex = 0
    this.facts = []
    this.recentActions = []
    this.failedAttempts = []
    this.stuckCount = 0
    this.turnCount = 0
    this.checkpointSummary = ''
    this.compactionCount = 0
    this.pendingEvictions = []
  }

  #enqueueEviction(entry) {
    const clean = clipText(entry, MAX_EVICTION_ITEM_LEN)
    if (!clean) return
    if (this.pendingEvictions.includes(clean)) return
    if (this.pendingEvictions.length >= MAX_PENDING_EVICTIONS) {
      const nonDurableIdx = this.pendingEvictions.findIndex(item => !isDurableEviction(item))
      if (nonDurableIdx >= 0) {
        this.pendingEvictions.splice(nonDurableIdx, 1)
      } else {
        this.pendingEvictions.shift()
      }
    }
    this.pendingEvictions.push(clean)
  }

  steer(newText) {
    const parsed = extractUiHints(newText)
    const nextGoal = clipText(parsed.cleanGoal, MAX_GOAL_LEN)
    if (parsed.uiHints) {
      this.uiHints = clipText(parsed.uiHints, MAX_UI_HINTS_LEN)
    }
    if (nextGoal && nextGoal !== this.goal) {
      if (this.goal) {
        const prev = clipText(this.goal, MAX_STEER_LEN)
        if (prev && this.steers[this.steers.length - 1] !== prev) {
          this.steers.push(prev)
          if (this.steers.length > MAX_STEERS) {
            const evicted = this.steers.slice(0, this.steers.length - MAX_STEERS)
            for (const item of evicted) this.#enqueueEviction(`steer:${item}`)
            this.steers = this.steers.slice(-MAX_STEERS)
          }
        }
      }
      this.goal = nextGoal
    }
  }

  applyPatch(patch) {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return

    if (typeof patch.phase === 'string') {
      this.phase = clipText(patch.phase, MAX_PHASE_LEN)
    }

    if (Array.isArray(patch.plan)) {
      this.plan = patch.plan
        .filter(item => typeof item === 'string')
        .map(item => clipText(item, MAX_STEP_LEN))
        .filter(Boolean)
        .slice(0, MAX_PLAN_STEPS)
    }

    const rawStep = patch.step_index !== undefined ? patch.step_index : patch.stepIndex
    if (typeof rawStep === 'number' && Number.isFinite(rawStep)) {
      this.stepIndex = Math.max(0, Math.trunc(rawStep))
    }

    if (patch.clear_facts === true || patch.clearFacts === true) {
      this.facts = []
    }

    const addFact = patch.add_fact !== undefined ? patch.add_fact : patch.addFact
    if (typeof addFact === 'string') {
      const fact = clipText(addFact, MAX_FACT_LEN)
      if (fact && !this.facts.includes(fact)) {
        this.facts.push(fact)
        if (this.facts.length > MAX_FACTS) {
          const evicted = this.facts.slice(0, this.facts.length - MAX_FACTS)
          for (const item of evicted) this.#enqueueEviction(`fact:${item}`)
          this.facts = this.facts.slice(-MAX_FACTS)
        }
      }
    }

    const checkpointPatch = patch.checkpoint_summary !== undefined
      ? patch.checkpoint_summary
      : patch.checkpointSummary
    if (typeof checkpointPatch === 'string') {
      this.checkpointSummary = clipText(checkpointPatch, MAX_CHECKPOINT_LEN)
    }

    const noteFailure = patch.note_failure !== undefined ? patch.note_failure : patch.noteFailure
    if (typeof noteFailure === 'string') {
      const note = clipText(noteFailure, MAX_FAILURE_LEN)
      if (note) this.#pushFailure(note)
    }
  }

  #pushFailure(entry) {
    const clean = clipText(entry, MAX_FAILURE_LEN)
    if (!clean) return
    this.failedAttempts.push(clean)
    if (this.failedAttempts.length > MAX_FAILED_ATTEMPTS) {
      const evicted = this.failedAttempts.slice(0, this.failedAttempts.length - MAX_FAILED_ATTEMPTS)
      for (const item of evicted) this.#enqueueEviction(`fail:${item}`)
      this.failedAttempts = this.failedAttempts.slice(-MAX_FAILED_ATTEMPTS)
    }
  }

  recordCancellation(reason = 'user_cancelled') {
    const note = clipText(String(reason || 'user_cancelled'), 60) || 'user_cancelled'
    this.plan = []
    this.stepIndex = 0
    this.phase = 'cancelled'
    this.#pushFailure(`cancelled:${note}`)
  }

  recordTurn({ turn, mode = 'system1', thought = '', commands = [], acks = [], screenChanged = true } = {}) {
    const effectiveTurn = Number.isFinite(turn) ? Math.trunc(turn) : this.turnCount + 1
    this.turnCount = Math.max(this.turnCount, effectiveTurn)

    const cmdList = Array.isArray(commands) ? commands : []
    const ackList = Array.isArray(acks) ? acks : []
    const cmdById = new Map()
    for (const cmd of cmdList) {
      const id = cmd?.command_id || cmd?.commandId
      if (id) cmdById.set(String(id), cmd)
    }

    let hadFailure = false
    for (const ack of ackList) {
      if (!ack || typeof ack !== 'object') continue
      const status = typeof ack.status === 'string' ? ack.status : ''
      const code = ack.code != null && ack.code !== '' ? String(ack.code) : ''
      if ((status && status !== 'succeeded') || code) {
        hadFailure = true
        const matched = ack.command_id ? cmdById.get(String(ack.command_id)) : null
        const target = summarizeCommand(matched) || String(ack.command_id || 'cmd')
        const detail = code ? `${status || 'error'}(${code})` : status
        this.#pushFailure(`t${effectiveTurn}:${target}:${detail}`)
      }
    }

    if (!screenChanged || hadFailure) {
      this.stuckCount += 1
    } else {
      this.stuckCount = 0
    }

    const actions = cmdList
      .slice(0, 4)
      .map(summarizeCommand)
      .filter(Boolean)

    this.recentActions.push({
      turn: effectiveTurn,
      mode: mode === 'system2' ? 'system2' : 'system1',
      thought: clipText(thought, MAX_THOUGHT_LEN),
      actions,
      ok: !hadFailure,
      changed: Boolean(screenChanged),
    })
    if (this.recentActions.length > MAX_RECENT_ACTIONS) {
      const evicted = this.recentActions.slice(0, this.recentActions.length - MAX_RECENT_ACTIONS)
      for (const rec of evicted) {
        const line = summarizeEvictedAction(rec)
        if (line) this.#enqueueEviction(line)
      }
      this.recentActions = this.recentActions.slice(-MAX_RECENT_ACTIONS)
    }
  }

  shouldCompact({ minBatch = 4 } = {}) {
    return this.pendingEvictions.length >= minBatch
  }

  snapshotEvictions({ minBatch = 4 } = {}) {
    if (this.pendingEvictions.length < minBatch) return null
    return {
      existingSummary: this.checkpointSummary,
      evictedItems: this.pendingEvictions.slice(),
      consumedCount: this.pendingEvictions.length,
      goal: this.goal,
      phase: this.phase,
      currentFacts: this.facts.slice(),
    }
  }

  applyCompactedSummary(summaryText, { consumedCount = 0 } = {}) {
    if (typeof summaryText === 'string' && summaryText.trim()) {
      this.checkpointSummary = clipText(summaryText, MAX_CHECKPOINT_LEN)
    }
    if (Number.isFinite(consumedCount) && consumedCount > 0) {
      const count = Math.min(this.pendingEvictions.length, Math.trunc(consumedCount))
      this.pendingEvictions.splice(0, count)
    }
    this.compactionCount += 1
    return this.checkpointSummary
  }

  compactDeterministic() {
    const existingParts = this.checkpointSummary
      ? this.checkpointSummary.split(';').map(s => s.trim()).filter(Boolean)
      : []
    const durable = []
    const other = []
    const seen = new Set()
    const pushUnique = (raw) => {
      const item = clipText(raw, MAX_EVICTION_ITEM_LEN)
      if (!item || seen.has(item)) return
      seen.add(item)
      if (isDurableEviction(item)) durable.push(item)
      else other.push(item)
    }
    for (const part of existingParts) pushUnique(part)
    for (const item of this.pendingEvictions) pushUnique(item)

    const ordered = [...durable, ...other]
    const kept = []
    let used = 0
    for (const item of ordered) {
      const sep = kept.length > 0 ? 2 : 0
      if (used + sep + item.length <= MAX_CHECKPOINT_LEN) {
        kept.push(item)
        used += sep + item.length
      } else if (kept.length === 0) {
        kept.push(item.slice(0, MAX_CHECKPOINT_LEN))
        break
      }
    }
    this.checkpointSummary = clipText(kept.join('; '), MAX_CHECKPOINT_LEN)
    this.pendingEvictions = []
    this.compactionCount += 1
    return this.checkpointSummary
  }

  toPromptPayload({ turn = 1, coordSpace = 'norm1000', frame = null, mode = 'system1', stagnation = null, uiHints = '' } = {}) {
    const hints = clipText(uiHints || this.uiHints, MAX_UI_HINTS_LEN)
    const payload = {
      goal: this.goal,
      turn,
      coordSpace,
      mode,
      frame: frame ? { width: frame.width, height: frame.height, seq: frame.seq } : null,
      memory: {
        phase: this.phase,
        plan: this.plan.slice(0, MAX_PLAN_STEPS),
        step_index: this.stepIndex,
        facts: this.facts.slice(-MAX_FACTS),
        steers: this.steers.slice(-MAX_STEERS),
        ...(this.checkpointSummary ? { checkpoint_summary: this.checkpointSummary } : {}),
        ...(this.compactionCount > 0 ? { compactions: this.compactionCount } : {}),
      },
      recent_actions: this.recentActions.slice(-MAX_RECENT_ACTIONS),
      failed_attempts: this.failedAttempts.slice(-MAX_FAILED_ATTEMPTS),
      stuck_count: this.stuckCount,
    }
    if (stagnation && typeof stagnation === 'object') {
      payload.stagnation = {
        isStuck: Boolean(stagnation.isStuck),
        unchangedTurns: Number.isFinite(stagnation.unchangedTurns) ? stagnation.unchangedTurns : 0,
        repeatedActionCount: Number.isFinite(stagnation.repeatedActionCount) ? stagnation.repeatedActionCount : 0,
        ...(stagnation.reason ? { reason: String(stagnation.reason) } : {}),
      }
    }
    if (hints) {
      payload.ui_hints = hints
    }
    return payload
  }
}
