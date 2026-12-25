# 订阅额度圆环（PI-Desktop 插件）

仿 Codex 桌面端的订阅额度指示器：在 **PI-Desktop 左侧边栏底部**（`.sidebar-footer`）显示**一个圆环**。支持 **Codex（ChatGPT 订阅）** 与 **OpenCode Go** 两种订阅供应商。

![订阅额度圆环预览（模拟宿主数据）](docs/preview.jpg)

- 单个 SVG 圆环，外圈分上下两段弧：**上半弧 = 5 小时限额剩余**，**下半弧 = 每周限额剩余**（OpenCode Go 的每月限额在提示与卡片里显示）
- 每段弧各自按剩余比例填充：灰色 = 已消耗部分，主题色（`--ds-accent`）= 剩余部分；对应窗口剩余 ≤25% 变琥珀色、≤10% 变红色
- 环心为四角星标记（Codex 风格），剩余偏低时随之变色
- 数据缺失 / 加载中 / 刷新失败（过期）时环心显示 `--`；悬停提示会注明「上次刷新失败，显示的是缓存读数」，不会自行预测重置
- 悬停弹出提示（每行带状态色点，含各自的重置时间）：
  - Codex：`5 小时限额 · 剩余 77% · 2 小时 24 分后重置` / `每周限额 · 剩余 1% · 3 天 4 小时后重置`
  - OpenCode Go：`5 小时限额 · 剩余 60% · …` / `每周限额 · 剩余 90% · …` / `每月限额 · 剩余 95% · …`
- 点击圆环打开详情卡片：带状态色徽标标题、渐变进度条、已用百分比、重置倒计时（本地每秒更新）、套餐（Codex 有）、更新时间与「刷新」按钮；`Esc` / 点击外部 / 「关闭」收起
- **只在当前输入框选中的模型属于对应订阅供应商时显示**；切到其他模型自动隐藏，切回 Codex / OpenCode Go 模型时立即显示并刷新一次
- 平时在可见状态下按 `refreshSeconds`（默认 60 秒，范围 15–3600，可在插件设置里改）同步一次，过期时由主进程在后台刷新；窗口重新可见时只在数据过期时刷新，不再每次强制联网
- 性能：模型标签变更由 MutationObserver 事件驱动（rAF 合并，另有 15 秒低频兜底），不再每秒轮询 IPC；倒计时只在卡片打开或提示悬停时更新文本节点；窗口隐藏或侧栏折叠时暂停倒计时、轮询与动画；卡片 DOM 原地更新，不每秒重建

## 数据来源

| 供应商 | 判定（`pi.models.list()`） | 接口 | 凭据 |
| --- | --- | --- | --- |
| Codex（ChatGPT 订阅） | `providerId` / `providerName` 含 `codex` 或 `chatgpt`（PI-Desktop 内置 `openai-codex`） | `GET https://chatgpt.com/backend-api/wham/usage`（404 时回退 `/backend-api/codex/usage`） | 固定路径 `~/.codex/auth.json` 里的 `tokens.access_token` / `tokens.account_id`（拒绝符号链接与目录，最多读取 256 KiB；忽略 `CODEX_HOME` 重定向） |
| OpenCode Go | `providerId` / `providerName` 含 `opencode`（PI-Desktop 内置 `opencode-go`，名称 `OpenCode Go`） | `GET https://opencode.ai/zen/go/v1/usage` | 在插件设置里输入一次；Windows 下立即用 DPAPI（当前用户）加密保存到插件数据目录 `opencode-go.key`，设置框自动清空；解密失败或非 Windows 回退环境变量 `OPENCODE_GO_API_KEY` |

- 两类凭据只在主进程内存里用于请求头，不写日志、不传给渲染层；HTTP 响应体最多解析 512 KiB，超限按格式异常处理。
- 只在 PI-Desktop 里用订阅登录、没有登录过 Codex CLI 的账号读不到 Codex 额度（宿主密钥库不对插件开放）；OpenCode Go 的密钥也不允许插件读取宿主提供的供应商密钥。宿主 0.25.1 会拒绝 `secret: true` 的插件设置，所以插件把设置框当作一次性输入：保存后立刻用 Windows DPAPI（当前用户范围）加密写入插件数据目录，并自动调用设置接口清空该字段。DPAPI 绑定当前 Windows 用户，密文复制到其他用户/机器无法解密。
- `manifest.net.domains` 只放行 `chatgpt.com` 与 `opencode.ai`。
- Codex 的访问令牌过期不会自动刷新，需要重新登录 Codex CLI。

## 设置 OpenCode Go 密钥

1. 打开 OpenCode Go 插件设置，在「OpenCode Go API 密钥（输入一次，自动加密保存）」里粘贴 Key 并保存。
2. 约 0.6 秒后插件会用 Windows DPAPI 加密写入插件数据目录的 `opencode-go.key`，并自动清空设置框（看到设置框变空是正常的）。
3. 之后切到 OpenCode Go 模型即可使用；重启 PI-Desktop 会自动解密读取，无需再次输入。要更换 Key 时重新输入一次即可。
4. 旧版插件设置里残留的明文 Key 会在首次加载时自动迁移成加密文件并清空设置框。

非 Windows 或 DPAPI 解密失败时，仍可用环境变量回退（设置后完全重启 PI-Desktop）：

```powershell
$env:OPENCODE_GO_API_KEY = "你的 OpenCode Go API Key"
```

## 安装

1. 在 PI-Desktop 插件页（扩展页）选择「安装插件包」，选中 `io.github.zhanxuan01qaq.quota-ring-0.6.0.piplug`（可在本仓库 Releases 下载，或按下面自行打包）。
2. 审阅并授权 `renderer.extension`、`net.fetch`（高风险权限，需显式授权）。
3. 在输入框模型选择器里选任意 `openai-codex` 或 `opencode-go` 模型，左侧栏底部即出现圆环。
4. 用 OpenCode Go 时：在插件设置里输入一次 API 密钥（见上一节）。

## 自行打包

需要 PI-Desktop 的插件开发工具（devkit）：

```bash
pnpm install           # 在 PI-Desktop 仓库中
pnpm pi-plugin check <本仓库目录>
pnpm pi-plugin pack  <本仓库目录>
# → dist/io.github.zhanxuan01qaq.quota-ring-0.6.0.piplug
```

打包出的 `.piplug` 是 store-only ZIP，不要用普通 zip 重打（安装器只接受未压缩归档）。

## 实现要点

| 文件 | 作用 |
| --- | --- |
| `manifest.json` | 清单：`renderer` 模块、`rendererActions: ["plugin.call"]`、`rendererCallMethods: ["quota.get", "quota.refresh"]`、`net.domains: ["chatgpt.com", "opencode.ai"]`、权限 `renderer.extension` / `models.list` / `net.fetch`、设置项 `opencodeApiKey`（保存后加密并清空）/ `refreshSeconds` |
| `main.js` | 读凭据（固定路径 Codex auth.json / DPAPI 加密的 OpenCode 密钥）、`pi.models.list()` 判断当前模型属于哪个订阅供应商、后台请求额度并归一化成 `session` / `week` / `month` 窗口 |
| `renderer/codex-quota.mjs` | 往 `.sidebar-footer` 挂圆环 DOM，读 `.composer-model-thinking-chip .composer-model-thinking-model` 的文本判断当前模型，画提示与详情卡片 |

- `plugin.call` 单次只有 2 秒预算：`quota.get` / `quota.refresh` 永远立即返回快照，真正的网络请求在主进程后台进行。渲染层不再每秒轮询：模型切换由 MutationObserver + rAF 合并触发同步，可见时按 `refreshSeconds` 同步、刷新在途期间才用 1–4 秒退避重试，另有 15 秒低频 DOM 兜底。
- 主进程通过 `plugin:settingsChanged` 事件接收刚输入的 OpenCode 密钥（600ms 防抖后 DPAPI 加密写入并调用 `setSettings` 清空设置框），并更新 `refreshSeconds` 缓存；模型列表缓存 30 秒、最多 1024 条；`plugin:settingsChanged` 在卸载时解绑，卸载/重载后清空缓存、取消计时器/DPAPI 子进程并丢弃在途请求结果。
- 安全加固：Codex 凭据只从固定路径 `~/.codex/auth.json` 读取，先 `lstat` 拒绝符号链接/目录，再用同一文件描述符校验并最多读取 256 KiB；OpenCode 密钥密文用 `lstat` 校验为普通文件、限 16 KiB、只接受 Base64，DPAPI 解密失败则忽略；响应解析限 512 KiB。解密/加密子进程设置 8 秒超时、隐藏窗口，输入只走 stdin，不进入命令行或日志。
- 渲染层没有现成的「侧边栏插槽」，所以圆环是用 DOM 挂到 `.sidebar-footer` 末尾的；依赖宿主页面的 `.sidebar-footer` 与 `.composer-model-thinking-chip .composer-model-thinking-model` 两个类名（PI-Desktop 0.25.1 核对）。宿主升级若改类名需要同步更新 `renderer/codex-quota.mjs` 里的选择器。
- 供应商判定只看 `models.list()` 返回的 `providerId` / `providerName`；同一 `models.list()` 里出现同名模型时会优先选订阅供应商。

## 已知限制

- Codex 凭据必须是 `~/.codex/auth.json` 普通文件（不跟随符号链接，不支持 `CODEX_HOME` 改路径）；如果你的 auth.json 是符号链接，需要改成实际文件。
- 宿主 0.25.1 不支持插件设置 `secret: true`，宿主密钥库也不向插件开放供应商 Key；OpenCode Go 的 DPAPI 加密保存依赖 Windows 与 `powershell.exe`，非 Windows 只能使用环境变量 `OPENCODE_GO_API_KEY`（设置后需重启 PI-Desktop）。
- DPAPI 密文绑定当前 Windows 用户；重装系统、迁移到其他用户或删除用户配置文件后需要重新输入一次 Key。加密保存失败时明文输入会留在宿主插件设置中，下次启动会重试迁移。
- 上游额度接口都是服务商私有接口，非公开契约；结构变化时界面会显示失败原因，不会静默给出错误数字。
- 宿主 `pi.net.fetch` 不提供 AbortSignal，无法真正中止已经发出的 HTTP 请求；插件卸载/重载时会清理计时器、观察器和监听器，并丢弃在途请求返回的结果，不再继续同步或重试。
- 请求在途时切换模型会正确丢弃旧结果并为新供应商重新取数；但如果旧请求一直不返回，新供应商的刷新要等它超时（12 秒）后才发起。
- 百分比取整规则：整数直接显示，否则保留 1 位小数。

## 许可

[MIT](LICENSE)
