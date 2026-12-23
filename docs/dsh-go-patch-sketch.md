# dsh-Go 2.3.2 最小自定义 `sdUrl` 补丁草图

`SkydiveProtocol.kt` 的 `SkydiveHandshakeClient.createSession()` 本身已支持传入 `sdUrl` 参数，默认值为 `https://chatgpt.com/realtime/sd`。待路线 B PoC 验收通过后，若要让真机 `dsh-Go 2.3.2` APK 直连本插件（`http://127.0.0.1:8787/realtime/sd` 或局域网地址），只需以下 3 处极小改动：

## 1. `app/android/.../phone/skydive/SkydiveController.kt`

- 在 `StartParams` 中增加可选字段 `val customSdUrl: String? = null`（并在 `SkydivePlugin.kt:parseStartParams` 解析）。
- 在 `probe()` 与 `connectWebRtcTransport()` 调用 `SkydiveHandshakeClient.createSession(...)` 时传入：

```kotlin
val sdUrl = params.customSdUrl?.trim()?.takeIf { it.isNotEmpty() } ?: DEFAULT_SD_URL
val handshake = SkydiveHandshakeClient.createSession(
    creds = if (sdUrl != DEFAULT_SD_URL && creds.accessToken.isBlank()) {
        SkydiveCredentials(accessToken = "local-poc", accountId = "local")
    } else {
        creds
    },
    offerSdp = offerSdp,
    config = config,
    sdUrl = sdUrl,
)
```

> 安全提示：若允许明文 `http://`，请限制仅放行 `127.0.0.1` / `localhost` / 私有网段（`10.x` / `192.168.x` / `172.16-31.x`），公网地址强制 `https://`；且不向自定义非 `chatgpt.com` 端点转发用户的 ChatGPT OAuth `accessToken`！

## 2. `app/lib/state/skydive_state.dart` & `app/lib/phone/skydive/skydive_channel.dart`

- 增加持久化字段 `customSdUrl`（默认空字符串，为空时保持原版 ChatGPT Skydive 行为）。
- 当 `customSdUrl` 非空时：
  - `runSkydiveExperimentalOperatorTask()` 跳过 `ensureFreshCredentials()` 强制登录校验；
  - `startSession` / `probe` 将 `customSdUrl` 传给原生通道。

## 3. `app/lib/ui/phone/skydive/skydive_lab_page.dart`

- 在 Skydive 实验室高级设置中增加一个可选输入框：「自定义协议桥地址（如 `http://127.0.0.1:8787/realtime/sd`）」，留空走官方 ChatGPT，填写后走 `dsh-plugin-skydive-deepseek`。
