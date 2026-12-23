import { scaleCoord } from '../protocol/skydive.mjs'
import { matchInstantGoal } from './instant.mjs'
import { resolveRoutineStep, sanitizeRoutineStep } from './routine-store.mjs'
import { classifyControlFlow, evaluateBusinessRisk } from './safety.mjs'

const BATCHABLE_TYPES = new Set(['open_app', 'tap', 'long_press', 'tap_text', 'type', 'scroll', 'key', 'wait'])

function roundMs(ms) {
  return Math.round(ms * 100) / 100
}

function actionKey(action) {
  return JSON.stringify({
    t: action?.type,
    id: action?.id,
    tx: action?.text,
    d: action?.dir,
    k: action?.key,
    x: action?.x,
    y: action?.y,
  })
}

function scaleTapXy(action, screen, coordSpace = 'norm1000') {
  const width = screen?.image?.width || 0
  const height = screen?.image?.height || 0
  if (width <= 0 || height <= 0) {
    return { ...action }
  }
  const scaled = {
    ...action,
    x: scaleCoord(action.x, width, coordSpace),
    y: scaleCoord(action.y, height, coordSpace),
  }
  if (action.action === 'swipe') {
    scaled.x2 = scaleCoord(action.x2 ?? action.x, width, coordSpace)
    scaled.y2 = scaleCoord(action.y2 ?? action.y, height, coordSpace)
  }
  return scaled
}

function isAbortError(err, signal) {
  return Boolean(signal?.aborted || err?.name === 'AbortError' || /abort|cancel/i.test(err?.message || ''))
}

function sleep(ms, signal) {
  if (ms <= 0) return Promise.resolve()
  if (signal?.aborted) return Promise.reject(signal.reason || new Error('aborted'))
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason || new Error('aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Pure dsh-Go 2.3.2 VLA multi-turn phone engine.
 */
export async function runPhoneVla({
  brain,
  adapter,
  config,
  run,
  input = {},
  routineStore = null,
  notify = () => {},
} = {}) {
  const startedAt = performance.now()
  const goal = String(input.goal || '').trim()
  const mode = input.mode || config.defaultMode || 'drive'
  const planOnly = Boolean(input.planOnly || mode === 'dry-run' || mode === 'guide')
  const background = Boolean(input.background || mode === 'stealth')
  const visionMode = input.visionMode || config.visionMode || 'adaptive'
  const safetyMode = input.safetyMode || config.phoneSafetyMode || 'balanced'
  const maxTurns = Number.isInteger(input.maxTurns) ? input.maxTurns : (config.phoneMaxTurns || 8)
  const timeoutMs = Number.isInteger(input.timeoutMs) ? input.timeoutMs : (config.phoneTimeoutMs || 120_000)
  const coordSpace = config.coordSpace || 'norm1000'
  const useRunBatch = input.useRunBatch !== undefined ? Boolean(input.useRunBatch) : Boolean(config.useRunBatch)
  const instantBypass = input.instantBypass !== undefined ? Boolean(input.instantBypass) : Boolean(config.instantBypass)

  const deadline = Date.now() + timeoutMs
  const turns = []
  const history = []
  const recordedSteps = []
  let uncertain = false
  let lastScreen = null
  let forceVisionNext = false
  let lastSigAction = ''
  let repeatCount = 0
  let visionRefreshedOnStuck = false

  const emitProgress = (status, extra = {}) => {
    notify({ status, mode, step: turns.length, elapsedMs: roundMs(performance.now() - startedAt), ...extra })
  }

  const finish = (status, summary, extra = {}) => ({
    status,
    mode,
    display: background ? 'background' : 'main',
    visionMode,
    safetyMode,
    goal,
    summary,
    uncertain,
    turns,
    recordedSteps,
    totalMs: roundMs(performance.now() - startedAt),
    ...extra,
  })

  // 1) Instant Bypass (0ms zero-LLM) for unambiguous single-step commands
  if (instantBypass && !planOnly && !input.routineName) {
    const instant = matchInstantGoal(goal)
    if (instant) {
      try {
        if (instant.type === 'wait') {
          await sleep(instant.ms, run.signal)
          turns.push({ turn: 0, screenId: '', display: background ? 'background' : 'main', usedImage: false, batched: false, readMs: 0, modelMs: 0, execMs: instant.ms, actions: [instant], outcome: 'instant' })
          return finish('done', `已等待 ${instant.ms}ms`, { instant: true })
        }
        const readStart = performance.now()
        const screen = await adapter.read(run, { background, detail: true, image: false })
        const readMs = roundMs(performance.now() - readStart)
        lastScreen = screen
        const cf = classifyControlFlow(instant, screen)
        const risk = evaluateBusinessRisk(instant, screen, goal, safetyMode, cf.targetElement)
        if (cf.kind !== 'execute') {
          return finish(cf.kind === 'handoff' ? 'handoff' : 'ask', cf.reason)
        }
        if (risk.decision !== 'allow') {
          return finish(risk.decision === 'handoff' ? 'handoff' : 'ask', risk.reason)
        }
        const execStart = performance.now()
        await adapter.write(run, instant, screen)
        const execMs = roundMs(performance.now() - execStart)
        recordedSteps.push(sanitizeRoutineStep(instant, screen))
        turns.push({
          turn: 0,
          screenId: screen.screenId,
          display: screen.display,
          usedImage: false,
          batched: false,
          readMs,
          modelMs: 0,
          execMs,
          actions: [instant],
          outcome: 'instant',
        })
        return finish('done', `即时执行完成：${instant.label}`, { instant: true })
      } catch (err) {
        if (isAbortError(err, run.signal)) {
          uncertain = adapter.inFlight
          return finish('aborted', '执行被中止', { uncertain })
        }
        return finish('error', err.message || String(err))
      }
    }
  }

  // 2) Optional gated routine replay (falls back to VLA on any mismatch)
  if (input.routineName && !planOnly && routineStore) {
    const routine = await routineStore.load(input.routineName)
    if (routine?.steps?.length) {
      let replayOk = true
      for (let i = 0; i < routine.steps.length; i++) {
        if (run.signal?.aborted) {
          uncertain = adapter.inFlight
          return finish('aborted', 'Routine 回放被中止', { uncertain })
        }
        const readStart = performance.now()
        const screen = await adapter.read(run, { background, detail: true, image: false })
        const readMs = roundMs(performance.now() - readStart)
        lastScreen = screen
        const action = resolveRoutineStep(routine.steps[i], screen, input.params || {})
        if (!action) {
          replayOk = false
          history.push({ note: `routine-mismatch at step ${i + 1}; falling back to VLA` })
          break
        }
        const cf = classifyControlFlow(action, screen)
        const risk = evaluateBusinessRisk(action, screen, goal, safetyMode, cf.targetElement)
        if (cf.kind !== 'execute' || risk.decision !== 'allow') {
          return finish(cf.kind === 'handoff' || risk.decision === 'handoff' ? 'handoff' : 'ask', cf.reason || risk.reason)
        }
        const execStart = performance.now()
        await adapter.write(run, action, screen)
        const execMs = roundMs(performance.now() - execStart)
        recordedSteps.push(sanitizeRoutineStep(action, screen))
        turns.push({
          turn: i + 1,
          screenId: screen.screenId,
          display: screen.display,
          usedImage: false,
          batched: false,
          readMs,
          modelMs: 0,
          execMs,
          actions: [action],
          outcome: 'routine',
        })
      }
      if (replayOk) {
        return finish('done', `Routine ${routine.name} 回放完成（${routine.steps.length} 步）`, { replayed: true })
      }
    }
  }

  // 3) True multi-turn VLA closed loop
  for (let turn = 1; turn <= maxTurns; turn++) {
    if (run.signal?.aborted) {
      uncertain = adapter.inFlight
      return finish('aborted', '任务已中止', { uncertain })
    }
    if (Date.now() > deadline) {
      return finish('timeout', `达到超时上限（${timeoutMs}ms）`)
    }

    emitProgress('reading', { turn })
    let wantImage = false
    if (visionMode === 'always') {
      wantImage = !lastScreen?.hasSecret
    } else if (visionMode === 'adaptive') {
      // Read text tree first unless a previous step explicitly requested vision / stalled.
      // Current screen will auto-upgrade below if it turns out to be poorTree.
      wantImage = Boolean(forceVisionNext) && !lastScreen?.hasSecret
    }
    forceVisionNext = false

    let readMs = 0
    let screen
    try {
      const readStart = performance.now()
      screen = await adapter.read(run, { background, detail: true, image: wantImage })
      readMs = roundMs(performance.now() - readStart)
      // Adaptive upgrade on current turn if tree turned out poor and we didn't capture image yet
      if (visionMode === 'adaptive' && !wantImage && screen.poorTree && !screen.hasSecret) {
        const upStart = performance.now()
        screen = await adapter.read(run, { background, detail: true, image: true })
        readMs = roundMs(readMs + (performance.now() - upStart))
        wantImage = true
      }
    } catch (err) {
      if (isAbortError(err, run.signal)) {
        uncertain = adapter.inFlight
        return finish('aborted', '读屏被中止', { uncertain })
      }
      return finish('error', `读屏失败：${err.message || String(err)}`)
    }
    lastScreen = screen
    let visionAttached = Boolean(wantImage && screen.image?.base64 && !screen.hasSecret)

    emitProgress('planning', { turn, screenId: screen.screenId, visionAttached })
    let plan
    let modelMs = 0
    try {
      plan = await brain.planPhoneTurn({
        goal,
        observation: screen,
        turn,
        history,
        visionAttached,
        signal: run.signal,
      })
      modelMs = roundMs(plan.latencyMs || 0)

      // Same-turn need_vision re-read (at most once, zero writes consumed)
      if (plan.needVision && !visionAttached && !screen.hasSecret && visionMode !== 'tree-only') {
        const upStart = performance.now()
        screen = await adapter.read(run, { background, detail: true, image: true })
        readMs = roundMs(readMs + (performance.now() - upStart))
        lastScreen = screen
        visionAttached = Boolean(screen.image?.base64 && !screen.hasSecret)
        plan = await brain.planPhoneTurn({
          goal,
          observation: screen,
          turn,
          history,
          visionAttached,
          signal: run.signal,
        })
        modelMs = roundMs(modelMs + (plan.latencyMs || 0))
      }
    } catch (err) {
      if (isAbortError(err, run.signal)) {
        uncertain = adapter.inFlight
        return finish('aborted', '规划被中止', { uncertain })
      }
      return finish('error', `模型规划失败：${err.message || String(err)}`)
    }

    const actions = Array.isArray(plan.actions) ? plan.actions : []

    if (planOnly) {
      turns.push({
        turn,
        screenId: screen.screenId,
        display: screen.display,
        usedImage: visionAttached,
        batched: false,
        readMs,
        modelMs,
        execMs: 0,
        thought: plan.thought,
        actions,
        outcome: 'planned',
      })
      return finish('planned', plan.thought || '已完成只读规划（未执行写入）', {
        screenId: screen.screenId,
        plannedActions: actions,
      })
    }

    if (actions.length === 0) {
      if (plan.needVision && visionMode === 'tree-only') {
        return finish('ask', '当前为仅控件树模式，但模型请求看图以确认目标')
      }
      turns.push({
        turn,
        screenId: screen.screenId,
        display: screen.display,
        usedImage: visionAttached,
        batched: false,
        readMs,
        modelMs,
        execMs: 0,
        thought: plan.thought,
        actions: [],
        outcome: 'no-op',
      })
      return finish(plan.continue ? 'ask' : 'done', plan.thought || '无可执行动作')
    }

    // Classify control-flow & business risk before touching the phone
    const executable = []
    let terminalResult = null
    for (const rawAct of actions) {
      const cf = classifyControlFlow(rawAct, screen)
      if (cf.kind === 'skip') continue
      if (cf.kind === 'done') {
        terminalResult = { status: 'done', summary: cf.summary }
        break
      }
      if (cf.kind === 'ask') {
        terminalResult = { status: 'ask', summary: cf.reason }
        break
      }
      if (cf.kind === 'handoff') {
        await adapter.handoff(run, cf.reason).catch(() => {})
        terminalResult = { status: 'handoff', summary: cf.reason }
        break
      }
      if (cf.kind === 'need_vision') {
        forceVisionNext = true
        break
      }
      if (cf.kind === 'wait') {
        executable.push({ type: 'wait', ms: cf.ms })
        continue
      }
      const normalized = cf.normalized || rawAct
      const risk = evaluateBusinessRisk(normalized, screen, goal, safetyMode, cf.targetElement)
      if (risk.decision === 'handoff') {
        await adapter.handoff(run, risk.reason).catch(() => {})
        terminalResult = { status: 'handoff', summary: risk.reason }
        break
      }
      if (risk.decision === 'confirm') {
        terminalResult = { status: 'ask', summary: risk.reason }
        break
      }
      executable.push(normalized)
    }

    if (executable.length === 0 && terminalResult) {
      turns.push({
        turn,
        screenId: screen.screenId,
        display: screen.display,
        usedImage: visionAttached,
        batched: false,
        readMs,
        modelMs,
        execMs: 0,
        thought: plan.thought,
        actions,
        outcome: terminalResult.status,
      })
      return finish(terminalResult.status, terminalResult.summary)
    }

    if (executable.length === 0 && forceVisionNext) {
      turns.push({
        turn,
        screenId: screen.screenId,
        display: screen.display,
        usedImage: visionAttached,
        batched: false,
        readMs,
        modelMs,
        execMs: 0,
        thought: plan.thought,
        actions,
        outcome: 'refresh-vision',
      })
      continue
    }

    // Anti-stuck check
    const sigKey = `${screen.signature}:${executable.map(actionKey).join('|')}`
    if (sigKey === lastSigAction) {
      repeatCount += 1
      if (repeatCount === 1 && !visionRefreshedOnStuck && !screen.hasSecret && visionMode !== 'tree-only') {
        forceVisionNext = true
        visionRefreshedOnStuck = true
        turns.push({
          turn,
          screenId: screen.screenId,
          display: screen.display,
          usedImage: visionAttached,
          batched: false,
          readMs,
          modelMs,
          execMs: 0,
          thought: plan.thought,
          actions: executable,
          outcome: 'stuck-vision-refresh',
        })
        continue
      }
      return finish('stuck', '检测到重复画面与相同动作，已停止以避免死循环')
    }
    lastSigAction = sigKey
    repeatCount = 0
    visionRefreshedOnStuck = false

    // Execute via mcp__phone__run batch when >=2 consecutive safe non-tap_xy actions
    let batched = false
    let execMs = 0
    let outcome = 'executed'
    const execStart = performance.now()
    const canBatch = useRunBatch
      && adapter.has('run', run.tools)
      && executable.length >= 2
      && executable.every(a => BATCHABLE_TYPES.has(String(a.type || '').toLowerCase()))

    emitProgress('executing', { turn, screenId: screen.screenId, count: executable.length, batched: canBatch })
    try {
      if (canBatch) {
        batched = true
        await adapter.runBatch(run, executable, screen)
        for (const a of executable) {
          const step = sanitizeRoutineStep(a, screen)
          if (step) recordedSteps.push(step)
        }
      } else {
        for (const act of executable) {
          if (act.type === 'wait') {
            await sleep(act.ms, run.signal)
            continue
          }
          const toRun = act.type === 'tap_xy' ? scaleTapXy(act, screen, coordSpace) : act
          const writeOut = await adapter.write(run, toRun, screen)
          if (writeOut?.refreshedScreen) {
            screen = writeOut.refreshedScreen
            lastScreen = screen
          }
          const step = sanitizeRoutineStep(toRun, screen)
          if (step) recordedSteps.push(step)
        }
      }
      execMs = roundMs(performance.now() - execStart)
    } catch (err) {
      execMs = roundMs(performance.now() - execStart)
      if (err?.message === 'staleSnapshot') {
        outcome = 'stale_retry'
        turns.push({
          turn,
          screenId: screen.screenId,
          display: screen.display,
          usedImage: visionAttached,
          batched,
          readMs,
          modelMs,
          execMs,
          thought: plan.thought,
          actions: executable,
          outcome,
        })
        history.push({ turn, screenId: screen.screenId, note: 'staleSnapshot; refreshed without replaying' })
        continue
      }
      if (isAbortError(err, run.signal)) {
        uncertain = true
        turns.push({
          turn,
          screenId: screen.screenId,
          display: screen.display,
          usedImage: visionAttached,
          batched,
          readMs,
          modelMs,
          execMs,
          thought: plan.thought,
          actions: executable,
          outcome: 'aborted-inflight',
        })
        return finish('aborted', '动作执行期间被中止，结果未知，请核对手机屏幕', { uncertain: true })
      }
      forceVisionNext = visionMode === 'adaptive'
      outcome = 'exec-error'
      turns.push({
        turn,
        screenId: screen.screenId,
        display: screen.display,
        usedImage: visionAttached,
        batched,
        readMs,
        modelMs,
        execMs,
        thought: plan.thought,
        actions: executable,
        outcome,
        error: err.message || String(err),
      })
      return finish('error', `动作执行失败：${err.message || String(err)}`)
    }

    turns.push({
      turn,
      screenId: screen.screenId,
      display: screen.display,
      usedImage: visionAttached,
      batched,
      readMs,
      modelMs,
      execMs,
      thought: plan.thought,
      actions: executable,
      outcome,
    })
    history.push({
      turn,
      screenId: screen.screenId,
      thought: plan.thought,
      actions: executable.map(a => a.type === 'type' ? { type: 'type', id: a.id, redacted: true } : a),
    })

    if (terminalResult) {
      return finish(terminalResult.status, terminalResult.summary)
    }
    if (!plan.continue) {
      return finish('done', plan.thought || '已完成')
    }
  }

  return finish('max-turns', `达到最大步数上限（${maxTurns} 步）`)
}
