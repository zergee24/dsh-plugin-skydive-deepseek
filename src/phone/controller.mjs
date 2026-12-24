import { DshPhoneAdapter } from './dsh-phone-adapter.mjs'
import { RoutineStore } from './routine-store.mjs'
import { runPhoneVla } from './vla-engine.mjs'

const MAX_SESSIONS = 32
const VALID_MODES = new Set(['drive', 'dry-run', 'guide', 'stealth'])
const VALID_VISION_MODES = new Set(['adaptive', 'always', 'tree-only'])
const VALID_SAFETY_MODES = new Set(['balanced', 'strict', 'host-only'])

function safeGet(ctx, key) {
  if (!ctx) return undefined
  if (typeof ctx.get === 'function') {
    try { return ctx.get(key) } catch { return undefined }
  }
  try { return ctx[key] } catch { return undefined }
}

export class PhoneVlaController {
  constructor({ ctx = null, config, brain, adapter = null, routineStore = null } = {}) {
    this.ctx = ctx
    this.config = config
    this.brain = brain
    this.adapter = adapter || new DshPhoneAdapter({ ctx })
    this.routineStore = routineStore || new RoutineStore({
      storage: safeGet(ctx, 'dshGo')?.storage || null,
    })
    this._sessions = new Map()
    this._listeners = new Set()
    this._activeRun = null
    this._disposed = false
  }

  attachStorage(storage) {
    if (storage && this.routineStore) {
      this.routineStore.storage = storage
    }
  }

  _sessionState(sessionId = 'default') {
    const key = String(sessionId || 'default')
    if (this._sessions.has(key)) {
      const existing = this._sessions.get(key)
      // Refresh LRU order
      this._sessions.delete(key)
      this._sessions.set(key, existing)
      return existing
    }
    if (this._sessions.size >= MAX_SESSIONS) {
      const oldestKey = this._sessions.keys().next().value
      this._sessions.delete(oldestKey)
    }
    const created = {
      sessionId: key,
      mode: this.config.defaultMode || 'drive',
      visionMode: this.config.visionMode || 'adaptive',
      safetyMode: this.config.phoneSafetyMode || 'balanced',
      diagnostics: null,
      last: null,
      lastUncertain: null,
    }
    this._sessions.set(key, created)
    return created
  }

  _emit() {
    const snap = this.status()
    for (const fn of this._listeners) {
      try { fn(snap) } catch {}
    }
  }

  subscribe(fn) {
    if (typeof fn !== 'function') return () => {}
    this._listeners.add(fn)
    return () => this._listeners.delete(fn)
  }

  setMode(mode, sessionId = 'default') {
    if (!VALID_MODES.has(mode)) throw new Error(`Invalid mode: ${mode}`)
    const st = this._sessionState(sessionId)
    st.mode = mode
    this._emit()
    return st.mode
  }

  setVisionMode(visionMode, sessionId = 'default') {
    if (!VALID_VISION_MODES.has(visionMode)) throw new Error(`Invalid visionMode: ${visionMode}`)
    const st = this._sessionState(sessionId)
    st.visionMode = visionMode
    this._emit()
    return st.visionMode
  }

  setSafetyMode(safetyMode, sessionId = 'default') {
    if (!VALID_SAFETY_MODES.has(safetyMode)) throw new Error(`Invalid safetyMode: ${safetyMode}`)
    const st = this._sessionState(sessionId)
    st.safetyMode = safetyMode
    this._emit()
    return st.safetyMode
  }

  clearUncertain(sessionId = 'default') {
    const st = this._sessionState(sessionId)
    st.lastUncertain = null
    this._emit()
    return { cleared: true, sessionId: st.sessionId }
  }

  abort() {
    if (!this._activeRun) {
      return { aborted: false, reason: 'no-active-run' }
    }
    const { controller, sessionId } = this._activeRun
    const inFlight = this.adapter.inFlight
    if (inFlight) {
      const st = this._sessionState(sessionId)
      st.lastUncertain = {
        at: new Date().toISOString(),
        reason: '执行中被急停，最后一步结果未知，请先核对手机屏幕',
      }
    }
    controller.abort(new Error('user-aborted'))
    this._emit()
    return { aborted: true, uncertain: inFlight, sessionId }
  }

  async check(exec, { background = false } = {}) {
    const sessionId = exec?.agent?.id || 'default'
    const st = this._sessionState(sessionId)
    const caps = this.adapter.capabilities(exec?.tools)
    let screenOk = false
    let screenId = ''
    let error = null
    try {
      const screen = await this.adapter.read(exec, { background, detail: true, image: false })
      screenOk = true
      screenId = screen.screenId
    } catch (err) {
      error = err.message || String(err)
    }
    st.diagnostics = {
      at: new Date().toISOString(),
      capabilities: caps,
      screenOk,
      screenId,
      error,
    }
    this._emit()
    return st.diagnostics
  }

  async start(exec, input = {}, planOnly = false) {
    if (this._disposed) {
      throw new Error('controller-disposed')
    }
    const sessionId = exec?.agent?.id || input.sessionId || 'default'
    const st = this._sessionState(sessionId)
    if (this._activeRun && !planOnly) {
      return {
        status: 'busy',
        summary: '已有正在执行的手机 VLA 任务，请先等待结束或急停',
        uncertain: Boolean(st.lastUncertain),
        turns: [],
      }
    }

    const mode = input.mode || st.mode || this.config.defaultMode || 'drive'
    const effectivePlanOnly = Boolean(planOnly || mode === 'dry-run' || mode === 'guide')
    const effectiveBackground = Boolean(input.background || mode === 'stealth')
    const visionMode = input.visionMode || st.visionMode || this.config.visionMode || 'adaptive'
    const safetyMode = input.safetyMode || st.safetyMode || this.config.phoneSafetyMode || 'balanced'

    const abortController = new AbortController()
    if (exec?.signal) {
      if (exec.signal.aborted) {
        abortController.abort(exec.signal.reason || new Error('upstream-aborted'))
      } else {
        exec.signal.addEventListener('abort', () => abortController.abort(exec.signal.reason || new Error('upstream-aborted')), { once: true })
      }
    }

    const runCtx = {
      ...exec,
      signal: abortController.signal,
    }

    const active = !effectivePlanOnly
      ? {
          sessionId,
          mode,
          startedAt: Date.now(),
          step: 0,
          controller: abortController,
        }
      : null

    if (active) {
      this._activeRun = active
      this._emit()
    }

    try {
      const result = await runPhoneVla({
        brain: this.brain,
        adapter: this.adapter,
        config: this.config,
        run: runCtx,
        input: {
          ...input,
          mode,
          planOnly: effectivePlanOnly,
          background: effectiveBackground,
          visionMode,
          safetyMode,
        },
        routineStore: this.routineStore,
        notify: progress => {
          if (active && Number.isInteger(progress.turn)) {
            active.step = progress.turn
            this._emit()
          }
        },
      })

      st.last = result
      if (result.uncertain) {
        st.lastUncertain = {
          at: new Date().toISOString(),
          reason: result.summary || '动作执行期间被中止，结果未知',
        }
      } else if (!effectivePlanOnly && result.status === 'done' && !result.instant && st.lastUncertain) {
        // Keep sticky warning until explicitly cleared via clearUncertain()
      }
      // Always echo sticky lastUncertain on reads/plans so it is never silently lost
      if (st.lastUncertain && !result.uncertain) {
        return { ...result, lastUncertain: st.lastUncertain }
      }
      return result
    } finally {
      if (active && this._activeRun === active) {
        this._activeRun = null
        this._emit()
      }
    }
  }

  async saveRoutine(sessionId = 'default', name = '') {
    const st = this._sessionState(sessionId)
    const steps = st.last?.recordedSteps || []
    if (steps.length === 0) {
      return { saved: false, reason: '当前会话尚无可保存的操作步骤' }
    }
    const saved = await this.routineStore.save({
      name: name || st.last?.goal || 'phone-routine',
      goal: st.last?.goal || '',
      steps,
    })
    return { saved: true, ...saved }
  }

  status(sessionId = 'default') {
    const st = this._sessionState(sessionId)
    let route = { channel: 'unavailable', model: '' }
    try {
      const sel = this.brain.selectChannel()
      route = { channel: sel.channel, model: sel.model }
    } catch {
      // Leave unavailable
    }
    const active = this._activeRun
      ? {
          sessionId: this._activeRun.sessionId,
          mode: this._activeRun.mode,
          step: this._activeRun.step,
          elapsedSec: Math.round((Date.now() - this._activeRun.startedAt) / 100) / 10,
        }
      : null
    const lastTurns = st.last?.turns || []
    const lastTurn = lastTurns.length > 0 ? lastTurns[lastTurns.length - 1] : null

    return {
      sessionId: st.sessionId,
      mode: st.mode,
      visionMode: st.visionMode,
      safetyMode: st.safetyMode,
      useRunBatch: Boolean(this.config.useRunBatch),
      instantBypass: Boolean(this.config.instantBypass),
      route,
      active,
      lastUncertain: st.lastUncertain,
      diagnostics: st.diagnostics,
      last: st.last
        ? {
            status: st.last.status,
            mode: st.last.mode,
            display: st.last.display,
            goal: st.last.goal,
            summary: st.last.summary,
            turnCount: lastTurns.length,
            totalMs: st.last.totalMs,
            lastTurnLatency: lastTurn
              ? {
                  readMs: lastTurn.readMs,
                  modelMs: lastTurn.modelMs,
                  execMs: lastTurn.execMs,
                  usedImage: lastTurn.usedImage,
                  batched: lastTurn.batched,
                }
              : null,
            recordedStepsCount: st.last.recordedSteps?.length || 0,
          }
        : null,
    }
  }

  dispose() {
    this._disposed = true
    if (this._activeRun) {
      try { this._activeRun.controller.abort(new Error('plugin-disposed')) } catch {}
      this._activeRun = null
    }
    this._listeners.clear()
  }
}
