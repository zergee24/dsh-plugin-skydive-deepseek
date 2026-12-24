import { FROZEN_SYSTEM_PROMPT } from './context-manager.mjs'

const SYSTEM1_MAX_TOKENS = 4096
const SYSTEM2_LOW_MAX_TOKENS = 16384
const SYSTEM2_HIGH_MAX_TOKENS = 32768
const SYSTEM2_MAX_MAX_TOKENS = 65536

function roundMs(value) {
  return Math.round(value * 100) / 100
}

function resolveDeepProfile(reasoningEffort) {
  if (reasoningEffort === 'xhigh' || reasoningEffort === 'max') {
    return { effort: 'max', maxTokens: SYSTEM2_MAX_MAX_TOKENS }
  }
  if (reasoningEffort === 'high') {
    return { effort: 'high', maxTokens: SYSTEM2_HIGH_MAX_TOKENS }
  }
  return { effort: 'low', maxTokens: SYSTEM2_LOW_MAX_TOKENS }
}

export class DualBrainController {
  #compacting = false
  #pendingCompaction = null

  constructor({ brain, config = {}, onBrainMode = null } = {}) {
    this.brain = brain
    this.config = config
    this.onBrainMode = typeof onBrainMode === 'function' ? onBrainMode : null
    this.system1Turns = 0
    this.system2Turns = 0
    this.escalations = 0
    this.compactions = 0
    this.llmCompactions = 0
    this.deterministicCompactions = 0
    this._system1TotalMs = 0
    this._system2TotalMs = 0
  }

  decideMode({
    turn = 1,
    speed = 'fast',
    reasoningEffort = 'low',
    stagnation = null,
    lastTurnFailed = false,
    forceDeep = false,
    hasPlan = false,
    goal = '',
  } = {}) {
    void goal
    const deepThinkMode = this.config.deepThinkMode || 'auto'
    const { effort: deepEffort, maxTokens: deepMaxTokens } = resolveDeepProfile(reasoningEffort)

    if (deepThinkMode === 'off') {
      return { mode: 'system1', effort: 'off', maxTokens: SYSTEM1_MAX_TOKENS, reason: 'deep_think_off' }
    }
    if (deepThinkMode === 'always') {
      return { mode: 'system2', effort: deepEffort, maxTokens: deepMaxTokens, reason: 'deep_think_always' }
    }

    if (forceDeep) {
      return { mode: 'system2', effort: deepEffort, maxTokens: deepMaxTokens, reason: 'model_requested_deep_think' }
    }
    if (stagnation?.isStuck) {
      const reason = stagnation.reason ? `stagnation:${stagnation.reason}` : 'stagnation'
      return { mode: 'system2', effort: deepEffort, maxTokens: deepMaxTokens, reason }
    }
    if (lastTurnFailed) {
      return { mode: 'system2', effort: deepEffort, maxTokens: deepMaxTokens, reason: 'last_turn_failed' }
    }

    if ((speed === 'ultrafast' || speed === 'fast') && reasoningEffort === 'low') {
      return { mode: 'system1', effort: 'off', maxTokens: SYSTEM1_MAX_TOKENS, reason: 'fast_reflex' }
    }

    if (reasoningEffort === 'medium') {
      if (turn === 1 || !hasPlan) {
        return {
          mode: 'system2',
          effort: 'low',
          maxTokens: SYSTEM2_LOW_MAX_TOKENS,
          reason: turn === 1 ? 'initial_plan' : 'no_plan',
        }
      }
      return { mode: 'system1', effort: 'off', maxTokens: SYSTEM1_MAX_TOKENS, reason: 'executing_plan' }
    }

    if (reasoningEffort === 'high' || reasoningEffort === 'xhigh' || reasoningEffort === 'max') {
      if (turn === 1 || !hasPlan || turn % 3 === 0) {
        const reason = turn === 1 ? 'initial_plan' : (!hasPlan ? 'no_plan' : 'periodic_review')
        return { mode: 'system2', effort: deepEffort, maxTokens: deepMaxTokens, reason }
      }
      return { mode: 'system1', effort: 'off', maxTokens: SYSTEM1_MAX_TOKENS, reason: 'executing_plan' }
    }

    return { mode: 'system1', effort: 'off', maxTokens: SYSTEM1_MAX_TOKENS, reason: 'default_reflex' }
  }

  #recordTiming(mode, elapsedMs) {
    if (mode === 'system2') {
      this.system2Turns += 1
      this._system2TotalMs += elapsedMs
    } else {
      this.system1Turns += 1
      this._system1TotalMs += elapsedMs
    }
  }

  async planStep({
    memory,
    frame,
    turn = 1,
    speed = 'fast',
    reasoningEffort = 'low',
    stagnation = null,
    lastTurnFailed = false,
    uiHints = '',
    onThinkingDelta = null,
    signal,
  } = {}) {
    const goal = memory?.goal || ''
    const hasPlan = Array.isArray(memory?.plan) && memory.plan.length > 0
    const coordSpace = this.config.coordSpace || 'norm1000'

    let decision = this.decideMode({
      turn,
      speed,
      reasoningEffort,
      stagnation,
      lastTurnFailed,
      forceDeep: false,
      hasPlan,
      goal,
    })

    this.onBrainMode?.({
      turn,
      mode: decision.mode,
      effort: decision.effort,
      reason: decision.reason,
      escalated: false,
    })

    const buildUserText = (mode) => {
      if (typeof memory?.toPromptPayload === 'function') {
        return JSON.stringify(memory.toPromptPayload({ turn, coordSpace, frame, mode, stagnation, uiHints }))
      }
      return JSON.stringify({ goal, turn, coordSpace, mode, frame: frame ? { width: frame.width, height: frame.height, seq: frame.seq } : null })
    }

    const start1 = performance.now()
    let plan = await this.brain.planTurn({
      goal,
      frame,
      turn,
      history: Array.isArray(memory?.recentActions) ? memory.recentActions : [],
      thinkingMode: decision.mode === 'system1' ? 'disabled' : 'enabled',
      reasoningEffort: decision.effort,
      maxTokens: decision.maxTokens,
      systemPrompt: FROZEN_SYSTEM_PROMPT,
      userTextOverride: buildUserText(decision.mode),
      onThinkingDelta,
      signal,
    })
    this.#recordTiming(decision.mode, Number.isFinite(plan?.latencyMs) ? plan.latencyMs : (performance.now() - start1))

    if (
      decision.mode === 'system1'
      && plan?.needDeepThink
      && (!Array.isArray(plan.actions) || plan.actions.length === 0)
    ) {
      const escalatedDecision = this.decideMode({
        turn,
        speed,
        reasoningEffort,
        stagnation,
        lastTurnFailed,
        forceDeep: true,
        hasPlan,
        goal,
      })
      if (escalatedDecision.mode === 'system2') {
        decision = { ...escalatedDecision, reason: 'model_requested_deep_think' }
        this.escalations += 1
        this.onBrainMode?.({
          turn,
          mode: 'system2',
          effort: decision.effort,
          reason: decision.reason,
          escalated: true,
        })
        const start2 = performance.now()
        plan = await this.brain.planTurn({
          goal,
          frame,
          turn,
          history: Array.isArray(memory?.recentActions) ? memory.recentActions : [],
          thinkingMode: 'enabled',
          reasoningEffort: decision.effort,
          maxTokens: decision.maxTokens,
          systemPrompt: FROZEN_SYSTEM_PROMPT,
          userTextOverride: buildUserText('system2'),
          onThinkingDelta,
          signal,
        })
        this.#recordTiming('system2', Number.isFinite(plan?.latencyMs) ? plan.latencyMs : (performance.now() - start2))
      }
    }

    if (plan?.memoryPatch && typeof memory?.applyPatch === 'function') {
      memory.applyPatch(plan.memoryPatch)
    }

    return {
      ...plan,
      brainMode: decision.mode,
      brainEffort: decision.effort,
      escalationReason: decision.reason,
    }
  }

  triggerCompaction(memory, { signal, minBatch = 4, timeoutMs = 3000 } = {}) {
    if (!memory || typeof memory.shouldCompact !== 'function') return null

    if (this.#compacting) {
      if (
        Array.isArray(memory.pendingEvictions)
        && memory.pendingEvictions.length >= 8
        && typeof memory.compactDeterministic === 'function'
      ) {
        memory.compactDeterministic()
        this.compactions += 1
        this.deterministicCompactions += 1
      }
      return this.#pendingCompaction
    }

    if (!memory.shouldCompact({ minBatch })) return null
    const snapshot = typeof memory.snapshotEvictions === 'function'
      ? memory.snapshotEvictions({ minBatch })
      : null
    if (!snapshot) return null

    if (typeof this.brain?.compactMemory !== 'function') {
      if (typeof memory.compactDeterministic === 'function') {
        memory.compactDeterministic()
        this.compactions += 1
        this.deterministicCompactions += 1
      }
      return null
    }

    const baseCompactionCount = Number.isFinite(memory.compactionCount) ? memory.compactionCount : 0
    this.#compacting = true
    const promise = (async () => {
      try {
        const summary = await this.brain.compactMemory({
          goal: snapshot.goal,
          existingSummary: snapshot.existingSummary,
          evictedItems: snapshot.evictedItems,
          phase: snapshot.phase,
          currentFacts: snapshot.currentFacts,
          timeoutMs,
          signal,
        })
        if (typeof summary === 'string' && summary.trim()) {
          if (memory.compactionCount === baseCompactionCount) {
            memory.applyCompactedSummary(summary, { consumedCount: snapshot.consumedCount })
            this.compactions += 1
            this.llmCompactions += 1
            return { kind: 'llm', summary: memory.checkpointSummary }
          }
          return null
        }
        if (Array.isArray(memory.pendingEvictions) && memory.pendingEvictions.length > 0 && typeof memory.compactDeterministic === 'function') {
          const folded = memory.compactDeterministic()
          this.compactions += 1
          this.deterministicCompactions += 1
          return { kind: 'deterministic', summary: folded }
        }
        return null
      } catch {
        if (Array.isArray(memory.pendingEvictions) && memory.pendingEvictions.length > 0 && typeof memory.compactDeterministic === 'function') {
          const folded = memory.compactDeterministic()
          this.compactions += 1
          this.deterministicCompactions += 1
          return { kind: 'deterministic', summary: folded }
        }
        return null
      } finally {
        this.#compacting = false
        this.#pendingCompaction = null
      }
    })()

    this.#pendingCompaction = promise
    return promise
  }

  maybeCompact(memory, opts) {
    return this.triggerCompaction(memory, opts)
  }

  async waitForPendingCompaction() {
    if (!this.#pendingCompaction) return null
    return this.#pendingCompaction
  }

  get stats() {
    return {
      system1Turns: this.system1Turns,
      system2Turns: this.system2Turns,
      escalations: this.escalations,
      compactions: this.compactions,
      llmCompactions: this.llmCompactions,
      deterministicCompactions: this.deterministicCompactions,
      avgSystem1Ms: this.system1Turns > 0 ? roundMs(this._system1TotalMs / this.system1Turns) : 0,
      avgSystem2Ms: this.system2Turns > 0 ? roundMs(this._system2TotalMs / this.system2Turns) : 0,
    }
  }
}
