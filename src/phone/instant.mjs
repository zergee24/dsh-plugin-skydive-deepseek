const BACK_RE = /^(返回|后退|退回|back|go\s+back)[。！!.]*$/i
const HOME_RE = /^(回桌面|回到桌面|返回桌面|主屏幕|主页|home|go\s+home)[。！!.]*$/i
const RECENTS_RE = /^(最近任务|多任务|任务切换|recents|recent\s+apps)[。！!.]*$/i
const NOTIFICATIONS_RE = /^(下拉通知栏|打开通知栏|通知栏|notifications|notification\s+shade)[。！!.]*$/i
const SCROLL_ZH_RE = /^(向上滑动?|上滑|向下滑动?|下滑|向左滑动?|左滑|向右滑动?|右滑)[。！!.]*$/
const SCROLL_EN_RE = /^scroll\s+(up|down|left|right)[.!]?$/i
const WAIT_ZH_RE = /^等待?\s*(\d+(?:\.\d+)?)\s*(秒|s|毫秒|ms)[。！!.]*$/i
const WAIT_EN_RE = /^wait\s+(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|ms)[.!]?$/i
const OPEN_ZH_RE = /^(?:打开|启动)\s*([^\n，,。；;]{1,32})[。！!.]*$/
const OPEN_EN_RE = /^(?:open|launch)\s+([^\n,;]{1,32})[.!]?$/i
const MULTI_STEP_HINT_RE = /(然后|接着|再|并|并且|之后|完成后|同时|查看|搜索|输入|点击|发消息|发送|购买|付款|then|and\s+then|after\s+that)/i

/**
 * 0ms deterministic bypass for unambiguous single-step commands.
 * Returns null for any multi-step or ambiguous request so the VLA model handles it.
 */
export function matchInstantGoal(goal) {
  const text = String(goal || '').trim()
  if (!text || text.length > 48) return null
  if (MULTI_STEP_HINT_RE.test(text)) return null

  if (BACK_RE.test(text)) return { type: 'key', key: 'back', label: 'instant:back' }
  if (HOME_RE.test(text)) return { type: 'key', key: 'home', label: 'instant:home' }
  if (RECENTS_RE.test(text)) return { type: 'key', key: 'recents', label: 'instant:recents' }
  if (NOTIFICATIONS_RE.test(text)) return { type: 'key', key: 'notifications', label: 'instant:notifications' }

  if (SCROLL_ZH_RE.test(text)) {
    if (/上/.test(text)) return { type: 'scroll', dir: 'up', label: 'instant:scroll:up' }
    if (/下/.test(text)) return { type: 'scroll', dir: 'down', label: 'instant:scroll:down' }
    if (/左/.test(text)) return { type: 'scroll', dir: 'left', label: 'instant:scroll:left' }
    if (/右/.test(text)) return { type: 'scroll', dir: 'right', label: 'instant:scroll:right' }
  }
  const sen = text.match(SCROLL_EN_RE)
  if (sen) {
    const dir = sen[1].toLowerCase()
    return { type: 'scroll', dir, label: `instant:scroll:${dir}` }
  }

  const wz = text.match(WAIT_ZH_RE) || text.match(WAIT_EN_RE)
  if (wz) {
    const n = Number.parseFloat(wz[1])
    const unit = wz[2].toLowerCase()
    const ms = unit.startsWith('ms') || unit === '毫秒' ? Math.round(n) : Math.round(n * 1000)
    return { type: 'wait', ms: Math.max(100, Math.min(30_000, ms)), label: `instant:wait:${ms}ms` }
  }

  const oz = text.match(OPEN_ZH_RE) || text.match(OPEN_EN_RE)
  if (oz) {
    const app = oz[1].trim()
    if (app && !/[的了啊呢吗]/.test(app)) {
      return { type: 'open_app', app, label: `instant:open:${app}` }
    }
  }

  return null
}
