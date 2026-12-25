const MODE_LABELS = {
  'dry-run': '演练',
  guide: '指路',
  stealth: '后台',
  drive: '接管',
}

const VISION_LABELS = {
  adaptive: '自适应看图',
  always: '始终看图',
  'tree-only': '仅控件树',
}

const SAFETY_LABELS = {
  balanced: '平衡',
  strict: '严格',
  'host-only': '仅宿主',
}

export function buildPanelView(bridgeStatus, phoneStatus = null) {
  const children = []

  if (phoneStatus) {
    if (phoneStatus.lastUncertain) {
      children.push({
        type: 'keyValue',
        items: [
          ['⚠ 未知状态警告', phoneStatus.lastUncertain.reason || '最后一次动作结果未知'],
        ],
      })
      children.push({
        type: 'actions',
        items: [{ label: '清除未知警告', action: 'clear_uncertain' }],
      })
    }

    const lastLat = phoneStatus.last?.lastTurnLatency
    const latText = lastLat
      ? `读 ${lastLat.readMs}ms · 模型 ${lastLat.modelMs}ms · 执行 ${lastLat.execMs}ms${lastLat.usedImage ? ' (看图)' : ' (纯树)'}${lastLat.batched ? ' [run批]' : ''}`
      : '—'

    children.push({
      type: 'keyValue',
      items: [
        ['手机 VLA 状态', phoneStatus.active ? `执行中 · 第 ${phoneStatus.active.step} 步 (${phoneStatus.active.elapsedSec}s)` : (phoneStatus.last ? `${phoneStatus.last.status} · ${phoneStatus.last.summary}` : '空闲 / Idle')],
        ['运行模式 / Mode', MODE_LABELS[phoneStatus.mode] || phoneStatus.mode],
        ['视觉策略 / Vision', VISION_LABELS[phoneStatus.visionMode] || phoneStatus.visionMode],
        ['安全策略 / Safety', SAFETY_LABELS[phoneStatus.safetyMode] || phoneStatus.safetyMode],
        ['模型通道 / Route', phoneStatus.route?.channel === 'unavailable' ? '未配置' : `${phoneStatus.route?.channel} · ${phoneStatus.route?.model}`],
        ['最近单步耗时', latText],
      ],
    })

    children.push({
      type: 'actions',
      items: [
        ...Object.entries(MODE_LABELS).map(([id, label]) => ({
          label: phoneStatus.mode === id ? `● ${label}` : label,
          action: { id: 'mode', args: { value: id } },
        })),
      ],
    })

    children.push({
      type: 'actions',
      items: [
        ...Object.entries(VISION_LABELS).map(([id, label]) => ({
          label: phoneStatus.visionMode === id ? `● ${label}` : label,
          action: { id: 'vision', args: { value: id } },
        })),
      ],
    })

    children.push({
      type: 'actions',
      items: [
        ...Object.entries(SAFETY_LABELS).map(([id, label]) => ({
          label: phoneStatus.safetyMode === id ? `● ${label}` : label,
          action: { id: 'safety', args: { value: id } },
        })),
      ],
    })

    children.push({
      type: 'actions',
      items: [
        { label: '立即停止', action: 'abort' },
        { label: '保存 Routine', action: 'save_routine' },
      ],
    })
  }

  // Compact Route-B WebRTC bridge section
  const s1 = bridgeStatus.system1Turns ?? 0
  const s2 = bridgeStatus.system2Turns ?? 0
  const esc = bridgeStatus.escalations ?? 0
  const avgS1 = bridgeStatus.avgSystem1Ms != null ? `${Math.round(bridgeStatus.avgSystem1Ms)}ms` : '—'
  const avgS2 = bridgeStatus.avgSystem2Ms != null ? `${Math.round(bridgeStatus.avgSystem2Ms)}ms` : '—'
  const avgDec = bridgeStatus.avgDecodeMs != null ? `${Math.round(bridgeStatus.avgDecodeMs)}ms` : '—'
  children.push({
    type: 'keyValue',
    items: [
      ['WebRTC 桥 / Route-B', bridgeStatus.running ? '运行中 / Running' : '已停止 / Stopped'],
      ['端点 / sdUrl', bridgeStatus.sdUrl || '—'],
      ['ffmpeg', bridgeStatus.ffmpegPath ? '已就绪 / Ready' : '缺失 / Missing'],
      ['解码 / Decoder', `${bridgeStatus.decoderMode || 'stream'} · ${bridgeStatus.apiTransport || 'auto'} (丢${bridgeStatus.framesDropped ?? 0}/合${bridgeStatus.framesCoalesced ?? 0})`],
      ['语音 / Voice', `${bridgeStatus.voiceEnabled === false ? '关闭' : '已就绪'} (听${bridgeStatus.voiceUtterances ?? 0}/滤${bridgeStatus.voiceIgnored ?? 0}/打断${bridgeStatus.voiceBargeIns ?? 0}/播${bridgeStatus.voiceTtsCount ?? 0})`],
      ['快慢脑 / S1/S2', `${s1} / ${s2}`],
      ['升级 / Escalations', `${esc} (停滞 ${bridgeStatus.stagnations ?? 0} · 压缩 ${bridgeStatus.compactions ?? 0})`],
      ['平均耗时 / Avg', `S1 ${avgS1} · S2 ${avgS2} · 解码 ${avgDec}`],
      ['会话 / 关键帧 / 指令', `${bridgeStatus.activeSessions} / ${bridgeStatus.stats.keyframesDecoded} / ${bridgeStatus.stats.commandsSent}`],
    ],
  })

  children.push({
    type: 'actions',
    items: [
      {
        label: bridgeStatus.running ? '停止协议桥' : '启动协议桥',
        action: bridgeStatus.running ? 'stop' : 'start',
      },
      {
        label: '刷新状态',
        action: 'refresh',
      },
    ],
  })

  return {
    type: 'stack',
    title: 'Skydive·DS',
    children,
  }
}

export function attachUi(ctx, { bridge, phoneController = null }) {
  const ui = ctx.dshGo
  if (!ui) return
  const disposers = []

  const actions = {
    start: async () => {
      const st = await bridge.start()
      ui.refresh?.('skydive-bridge')
      return { toast: st.sdUrl ? `已启动 ${st.sdUrl}` : '已启动' }
    },
    stop: async () => {
      await bridge.stop()
      ui.refresh?.('skydive-bridge')
      return { toast: '已停止协议桥' }
    },
    refresh: () => {
      ui.refresh?.('skydive-bridge')
      return { toast: '已刷新' }
    },
  }

  if (phoneController) {
    const readActionValue = event => event?.args?.value ?? event?.value?.value ?? event?.value
    actions.mode = (_scope, event) => {
      const id = readActionValue(event)
      if (!MODE_LABELS[id]) return { toast: `无效模式：${String(id)}` }
      phoneController.setMode(id)
      ui.refresh?.('skydive-bridge')
      return { toast: `已切换模式：${MODE_LABELS[id]}` }
    }
    actions.vision = (_scope, event) => {
      const id = readActionValue(event)
      if (!VISION_LABELS[id]) return { toast: `无效视觉策略：${String(id)}` }
      phoneController.setVisionMode(id)
      ui.refresh?.('skydive-bridge')
      return { toast: `已切换视觉：${VISION_LABELS[id]}` }
    }
    actions.safety = (_scope, event) => {
      const id = readActionValue(event)
      if (!SAFETY_LABELS[id]) return { toast: `无效安全策略：${String(id)}` }
      phoneController.setSafetyMode(id)
      ui.refresh?.('skydive-bridge')
      return { toast: `已切换安全：${SAFETY_LABELS[id]}` }
    }
    actions.abort = () => {
      const res = phoneController.abort()
      ui.refresh?.('skydive-bridge')
      return { toast: res.aborted ? (res.uncertain ? '已急停（结果未知，请核对屏幕）' : '已急停') : '当前无运行中任务' }
    }
    actions.clear_uncertain = () => {
      phoneController.clearUncertain()
      ui.refresh?.('skydive-bridge')
      return { toast: '已清除未知状态警告' }
    }
    actions.save_routine = async () => {
      const res = await phoneController.saveRoutine()
      ui.refresh?.('skydive-bridge')
      return { toast: res.saved ? `已保存 Routine：${res.name}` : res.reason }
    }

    if (typeof ui.on === 'function') {
      disposers.push(ui.on('abort', actions.abort))
    }
    if (typeof ui.strip === 'function') {
      disposers.push(ui.strip('abort', (_scope, emit) => {
        const render = () => {
          const act = phoneController.status().active
          if (!act) {
            emit({ text: '' })
            return
          }
          const modeLabel = MODE_LABELS[act.mode] || act.mode
          emit({
            text: `${modeLabel} · 第${act.step}步 · ${act.elapsedSec}s · 急停`,
            icon: 'stop',
            tone: 'bad',
          })
        }
        render()
        return phoneController.subscribe(render)
      }))
    }

    disposers.push(phoneController.subscribe(() => {
      ui.refresh?.('skydive-bridge')
    }))
  }

  if (typeof ui.panel === 'function') {
    disposers.push(ui.panel('skydive-bridge', {
      data: (_scope, emit) => emit({}),
      view: () => buildPanelView(bridge.status(), phoneController ? phoneController.status() : null),
      actions,
    }))
  }

  ctx.effect(() => () => {
    for (const d of disposers.reverse()) {
      if (typeof d === 'function') d()
    }
  })
}
