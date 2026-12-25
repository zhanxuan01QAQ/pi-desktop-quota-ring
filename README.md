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
- 点击圆环打开详情卡片：带状态色徽标标题、渐变进度条、已用百分比、重置倒计时（每秒刷新）、套餐（Codex 有）、更新时间与「刷新」按钮；`Esc` / 点击外部 / 「关闭」收起
- **只在当前输入框选中的模型属于对应订阅供应商时显示**；切到其他模型自动隐藏，切回 Codex / OpenCode Go 模型时立即显示并强制刷新一次
- 平时每 `refreshSeconds`（默认 60 秒，范围 15–3600，可在插件设置里改）后台刷新一次；窗口重新获得焦点时也会刷新

## 数据来源

| 供应商 | 判定（`pi.models.list()`） | 接口 | 凭据 |
| --- | --- | --- | --- |
| Codex（ChatGPT 订阅） | `providerId` / `providerName` 含 `codex` 或 `chatgpt`（PI-Desktop 内置 `openai-codex`） | `GET https://chatgpt.com/backend-api/wham/usage`（404 时回退 `/backend-api/codex/usage`） | `~/.codex/auth.json`（或 `$CODEX_HOME/auth.json`）里的 `tokens.access_token` / `tokens.account_id` |
| OpenCode Go | `providerId` / `providerName` 含 `opencode`（PI-Desktop 内置 `opencode-go`，名称 `OpenCode Go`） | `GET https://opencode.ai/zen/go/v1/usage` | 插件设置里的 **OpenCode Go API 密钥**（在 opencode.ai/console 的「账户 → 个人 API 密钥」创建） |

- 两类凭据只留在主进程内存里用于请求头，不写日志、不传给渲染层、不修改任何文件。
- 只在 PI-Desktop 里用订阅登录、没有登录过 Codex CLI 的账号读不到 Codex 额度（宿主密钥库不对插件开放）；OpenCode Go 的密钥也不允许插件读取宿主提供的供应商密钥，所以需要在插件设置里单独填一次。
- `manifest.net.domains` 只放行 `chatgpt.com` 与 `opencode.ai`。
- Codex 的访问令牌过期不会自动刷新，需要重新登录 Codex CLI。

## 安装

1. 在 PI-Desktop 插件页（扩展页）选择「安装插件包」，选中 `io.github.zhanxuan01qaq.quota-ring-0.2.0.piplug`（可在本仓库 Releases 下载，或按下面自行打包）。
2. 审阅并授权 `renderer.extension`、`net.fetch`（高风险权限，需显式授权）。
3. 在输入框模型选择器里选任意 `openai-codex` 或 `opencode-go` 模型，左侧栏底部即出现圆环。
4. 用 OpenCode Go 时：打开插件设置，把 OpenCode Go API 密钥填进「OpenCode Go API 密钥」。

## 自行打包

需要 PI-Desktop 的插件开发工具（devkit）：

```bash
pnpm install           # 在 PI-Desktop 仓库中
pnpm pi-plugin check <本仓库目录>
pnpm pi-plugin pack  <本仓库目录>
# → dist/io.github.zhanxuan01qaq.quota-ring-0.2.0.piplug
```

打包出的 `.piplug` 是 store-only ZIP，不要用普通 zip 重打（安装器只接受未压缩归档）。

## 实现要点

| 文件 | 作用 |
| --- | --- |
| `manifest.json` | 清单：`renderer` 模块、`rendererActions: ["plugin.call"]`、`rendererCallMethods: ["quota.get", "quota.refresh"]`、`net.domains: ["chatgpt.com", "opencode.ai"]`、权限 `renderer.extension` / `models.list` / `net.fetch`、设置项 `opencodeApiKey` / `refreshSeconds` |
| `main.js` | 读凭据、`pi.models.list()` 判断当前模型属于哪个订阅供应商、后台请求额度并归一化成 `session` / `week` / `month` 窗口 |
| `renderer/codex-quota.mjs` | 往 `.sidebar-footer` 挂圆环 DOM，读 `.composer-model-thinking-chip .composer-model-thinking-model` 的文本判断当前模型，画提示与详情卡片 |

- `plugin.call` 单次只有 2 秒预算：`quota.get` / `quota.refresh` 永远立即返回快照，真正的网络请求在主进程后台进行，渲染层每秒轮询取回结果。
- 渲染层没有现成的「侧边栏插槽」，所以圆环是用 DOM 挂到 `.sidebar-footer` 末尾的；依赖宿主页面的 `.sidebar-footer` 与 `.composer-model-thinking-chip .composer-model-thinking-model` 两个类名（PI-Desktop 0.25.1 核对）。宿主升级若改类名需要同步更新 `renderer/codex-quota.mjs` 里的选择器。
- 供应商判定只看 `models.list()` 返回的 `providerId` / `providerName`；同一 `models.list()` 里出现同名模型时会优先选订阅供应商。

## 已知限制

- 上游额度接口都是服务商私有接口，非公开契约；结构变化时界面会显示失败原因，不会静默给出错误数字。
- 请求在途时切换模型会正确丢弃旧结果并为新供应商重新取数；但如果旧请求一直不返回，新供应商的刷新要等它超时（12 秒）后才发起。
- 百分比取整规则：整数直接显示，否则保留 1 位小数。

## 许可

[MIT](LICENSE)
