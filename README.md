# dsh-plugin-skydive-deepseek

面向 `dsh-Go 2.3.2` 的 **DeepSeek V4.1 Flash（`deepseek-flash`）手机 VLA 插件**，同时保留 **Route-B Skydive WebRTC 协议桥 PoC**：

- **方案 1（主力，100% 零改 APK）**：纯插件对接 `dsh-Go 2.3.2` 原生 `mcp__phone__*` 工具，支持**自适应看图**（常规树免图，遇 `poorTree` 或模型请求 `need_vision` 自动抓 PNG/JPEG 截图）、**即时直通（0ms）**、**`mcp__phone__run` 多步批执行**、**多轮闭环（`s1 → s2 → done`）**、**控制流/业务安全解耦**、**结构化 Routine 保存与门控回放**，以及原生面板与红条急停按钮。
- **方案 2 / Route-B（实验 PoC）**：本地 WebRTC + H.264 服务端桥，兼容 `POST /realtime/sd`（HTTP `201 Created`）与 `skydive_v1` DataChannel，供已 Root 或自定义 `sdUrl` 的环境验证。

## 工具清单（8 个）

### 方案 1：纯插件 Phone VLA 工具
| 工具 | 说明 |
| --- | --- |
| `phone_vla_run` | 执行多轮手机 VLA 目标（`drive` / `dry-run` / `guide` / `stealth`，支持 `routineName` 门控回放） |
| `phone_vla_plan` | 只读规划当前屏幕（零写入；`stealth` 自动读取后台屏 `bN`） |
| `phone_vla_abort` | 立即中止当前任务；若写入正在执行，置位粘性 `lastUncertain` 警告 |
| `phone_vla_status` | 查看模式、视觉/安全策略、最近单步耗时与粘性警告 |
| `phone_vla_save_routine` | 将脱敏后的结构化步骤保存为 Routine（不含原始输入文本/密码） |

### 方案 2：Route-B WebRTC 桥工具
| 工具 | 说明 |
| --- | --- |
| `skydive_ds_status` | 查看协议桥状态、`sdUrl`、模型路由与解帧统计 |
| `skydive_ds_start` | 启动本地 `POST /realtime/sd` WebRTC 服务 |
| `skydive_ds_stop` | 停止协议桥并释放会话 |

## 延迟优化要点（方案 1）

1. **`visionMode: 'adaptive'`（默认）**：控件树清晰时免传图（`~1.2–2.2s/步`）；遇 `poorTree`（元素 `< 5`）或模型请求 `need_vision` 才抓图。
2. **`useRunBatch: true`（默认）**：把连续 2 步以上的安全非 `tap_xy` 动作打包为单次 `mcp__phone__run`，中间零模型往返（均摊 `~0.8–1.2s/步`）。
3. **`instantBypass: true`（默认）**：`返回`、`回桌面`、`最近任务`、`下拉通知栏`、`上/下/左/右滑`、`等待 N 秒`、`打开 <App>` 直接 0ms 零 LLM 执行。
4. **固定前缀 Prompt + 精简历史**：仅传当前帧截图与最近 6 轮文本历史，最大化 DeepSeek KV Cache 命中率。

## 快速验证

环境要求：Node `>= 24`、`ffmpeg`（仅 Route-B H.264 解帧需要）、Python `PIL`（仅 PoC 渲染示例图需要）。

```bash
npm install
npm test            # 全量单测与集成测试（Phone Adapter + VLA + WebRTC + 插件生命周期）
npm run poc:phone   # 方案 1 离线 2 屏闭环 PoC（s1 poorTree 看图 → WLAN → s2 确认完成）
npm run poc         # Route-B WebRTC 离线 PoC
```

### 真实 DeepSeek API 实测

```bash
DEEPSEEK_API_KEY="sk-..." \
DEEPSEEK_VLA_MODEL="deepseek-flash" \
npm run poc:phone -- --live
```

### Android `dsh-Go 2.3.2` 安装

```bash
npm pack --dry-run
```

将打包产物或本地目录作为 `dsh` 插件安装到 `dsh-Go 2.3.2`（需启用插件权限与手机控制工具），无需修改或 Root 手机 APK。

## Route-B WebRTC 协议对齐要点

- `POST /realtime/sd` 必须返回 **HTTP `201 Created`**。
- Answer SDP 必须包含活跃的 `m=video <port>`（`port > 0`）与 `a=rtpmap:<pt> H264/90000`。
- `computer.commands` 的坐标为流像素空间 `[0, wireW-1] × [0, wireH-1]`。
- 参考 [docs/dsh-go-patch-sketch.md](docs/dsh-go-patch-sketch.md) 查看自定义 `sdUrl` 最小补丁草案。
