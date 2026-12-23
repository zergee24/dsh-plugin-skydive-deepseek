import { randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function sanitizeName(name) {
  const cleaned = String(name || 'routine')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return cleaned || 'routine'
}

export function sanitizeRoutineStep(action, screen) {
  const type = String(action?.type || '').toLowerCase()
  const el = action?.id !== undefined
    ? (screen?.elements || []).find(e => e.index === action.id)
    : null
  const base = {
    app: screen?.packageName || '',
    op: type,
  }
  if (type === 'open_app') {
    return { ...base, app: action.app || base.app }
  }
  if (type === 'scroll') {
    return { ...base, direction: action.dir || 'down' }
  }
  if (type === 'key') {
    return { ...base, key: action.key || '' }
  }
  if (type === 'type') {
    return {
      ...base,
      role: el?.role || '',
      label: el?.secret ? '' : (el?.label || action.target_text || ''),
      paramSlot: 'text',
      submit: Boolean(action.submit),
    }
  }
  if (type === 'tap' || type === 'long_press' || type === 'tap_text') {
    return {
      ...base,
      role: el?.role || '',
      label: el?.secret ? '' : (el?.label || action.text || ''),
    }
  }
  return null
}

export function buildMarkdownDraft(routine) {
  const lines = [
    `# ${routine.name}`,
    '',
    `- Goal: ${routine.goal || ''}`,
    `- Created: ${routine.createdAt}`,
    `- App: ${routine.app || 'any'}`,
    '',
    '## Steps',
    '',
  ]
  routine.steps.forEach((s, i) => {
    const desc = [s.op, s.role, s.label, s.direction, s.key, s.paramSlot ? `<${s.paramSlot}>` : '']
      .filter(Boolean)
      .join(' ')
    lines.push(`${i + 1}. ${desc}`)
  })
  return `${lines.join('\n')}\n`
}

/**
 * Gated replay matcher: matches a recorded routine step uniquely by role + label.
 * Returns null if 0 or >1 elements match so caller falls back to VLA planning.
 */
export function resolveRoutineStep(step, screen, params = {}) {
  if (!step || typeof step !== 'object') return null
  if (step.op === 'open_app' && step.app) return { type: 'open_app', app: step.app }
  if (step.op === 'scroll') return { type: 'scroll', dir: step.direction || 'down' }
  if (step.op === 'key' && step.key) return { type: 'key', key: step.key }

  const wantLabel = String(step.label || '').trim()
  if (!wantLabel) return null
  const wantRole = String(step.role || '').trim().toLowerCase()

  const matches = (screen?.elements || []).filter(el => {
    if (el.disabled || el.secret) return false
    const labelOk = String(el.label || '').trim() === wantLabel
    const roleOk = !wantRole || String(el.role || '').toLowerCase() === wantRole
    return labelOk && roleOk
  })

  if (matches.length !== 1) return null
  const target = matches[0]
  if (step.op === 'tap') return { type: 'tap', id: target.index }
  if (step.op === 'long_press') return { type: 'long_press', id: target.index }
  if (step.op === 'tap_text') return { type: 'tap', id: target.index }
  if (step.op === 'type') {
    const value = step.paramSlot ? params[step.paramSlot] : undefined
    if (typeof value !== 'string') return null
    return { type: 'type', id: target.index, text: value, submit: Boolean(step.submit) }
  }
  return null
}

export class RoutineStore {
  constructor({ storage = null, skillsDir = path.join(os.homedir(), 'freefall-skills') } = {}) {
    this.storage = storage
    this.skillsDir = skillsDir
    this._memory = new Map()
  }

  _ensureSafeDir() {
    mkdirSync(this.skillsDir, { recursive: true, mode: 0o700 })
    const st = lstatSync(this.skillsDir)
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Unsafe skills directory: ${this.skillsDir}`)
    }
  }

  async save({ name, goal = '', steps = [] }) {
    const safeName = sanitizeName(name)
    const sanitizedSteps = steps.filter(Boolean)
    const app = sanitizedSteps.find(s => s.app)?.app || ''
    const routine = {
      name: safeName,
      goal: String(goal || '').slice(0, 200),
      app,
      createdAt: new Date().toISOString(),
      steps: sanitizedSteps,
    }
    routine.markdownDraft = buildMarkdownDraft(routine)
    this._memory.set(safeName, routine)

    if (this.storage && typeof this.storage.set === 'function') {
      await this.storage.set(`routine:${safeName}`, JSON.stringify(routine))
      return { name: safeName, storage: 'dshGo.storage', stepCount: sanitizedSteps.length, routine }
    }

    this._ensureSafeDir()
    const suffix = randomBytes(4).toString('hex')
    const jsonPath = path.join(this.skillsDir, `${safeName}-${suffix}.json`)
    const mdPath = path.join(this.skillsDir, `${safeName}-${suffix}.md`)
    writeFileSync(jsonPath, JSON.stringify(routine, null, 2), { mode: 0o600, flag: 'wx' })
    writeFileSync(mdPath, routine.markdownDraft, { mode: 0o600, flag: 'wx' })
    return { name: safeName, storage: 'fs', jsonPath, mdPath, stepCount: sanitizedSteps.length, routine }
  }

  async load(name) {
    const safeName = sanitizeName(name)
    if (this._memory.has(safeName)) return this._memory.get(safeName)
    if (this.storage && typeof this.storage.get === 'function') {
      const raw = await this.storage.get(`routine:${safeName}`)
      if (raw) {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw
        this._memory.set(safeName, parsed)
        return parsed
      }
    }
    // Load explicit JSON path if caller passed one inside skillsDir
    if (typeof name === 'string' && name.endsWith('.json')) {
      const resolved = path.resolve(name)
      if (resolved.startsWith(path.resolve(this.skillsDir) + path.sep)) {
        const st = lstatSync(resolved)
        if (!st.isSymbolicLink() && st.isFile()) {
          return JSON.parse(readFileSync(resolved, 'utf8'))
        }
      }
    }
    return null
  }
}
