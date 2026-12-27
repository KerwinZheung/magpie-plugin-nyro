# magpie-plugin-nyro

magpie provider 插件，对接 [NyroAPI（sapi.nyro.lol）](https://sapi.nyro.lol/keys)。Sub2API 架构的 OpenAI 兼容网关。

## 功能

- **邮箱密码登录**：用邮箱和密码换面板 JWT；是否出现验证码或官方验证由站点当时行为决定（本插件不保证始终无需验证码，遇官方验证请按页面提示人工处理）。
- **复用已有 key**：登录时拉取账号下所有可用 key 并逐个真探 `/v1/models`，有可用 key 就全部复用；账号下一把可用 key 都没有时才尝试自动创建 `magpie-1`，失败会提示先去面板确认。
- **key 名称作别名**：模型名显示成 `Nyro-<key名称>-<实际模型>`，例如 `Nyro-主力-gpt-4o`、`Nyro-公益-gpt-5.6`。同名模型在不同 key 下各自独立展示，靠别名区分。
- **按 key 路由**：模型 id 内带别名，请求时 `loader` 还原成真实模型名并切换到对应 key。
- **每日签到**：签到页 `/custom/sub2api-ext-checkin`，实际接口 `GET/POST /checkin/api/*`，用面板 JWT。已接入 magpie `auth.checkin`，开启自动签到后每个北京时间日自动签到。
- **人工验证入口**：签到或续期遇到 Cloudflare 挑战时不自动解题、不误报成功/过期，转为人工提示；卡片提供固定官方签到页按钮。
- **余额走势与今日已用**：现代宿主用顶层余额激活原生余额走势；今日已用与并发显示在当前周期展开卡片的操作按钮上，点击明细在页面底部状态条短暂显示；旧宿主提供文字降级。

## 用量与余额卡（按 Magpie v0.1.7829 源码契约）

### 现代宿主（`input.magpie.cardActions === true`）

- `auth.usage` 返回顶层 `kind: "balance"`、`balance: "12.34 USD"`、`windows: []`（以及稳定的 `user` 和 `actions`）。
  - **原生余额走势**：Magpie 只对 `balance` 非空且没有任何 window 的卡记录余额点（`noteCardHistory` → `balance-history.json` → `Balance over time`）。
  - **首次历史**：从升级后第一次成功读数开始记录，不能回填旧数据。少于 2 个点不画线；拟合虚线需至少 3 个点且首尾跨度 ≥24 小时。读取失败/沿用旧读数、退回文本降级卡时不记点。
  - **不写动态 `plan`**：避免 Magpie 每次读数改写 `logins.json` 的账户 plan 并触发套餐钩子；最终输出中不包含 `plan` 字段。
- **卡片按钮**（宿主在用户点击时调用 `auth.action`，插件不会自动执行）：
  - `打开签到页`：返回固定官方 `https://sapi.nyro.lol/custom/sub2api-ext-checkin`，不带令牌/查询参数，由宿主用系统浏览器打开。
  - `今日已用 $1.23 · 并发 5`（无数据时显示 `今日已用 不可用 · 并发 5`）：**金额长期显示在当前周期、已展开的账户卡片按钮上**。点击后由宿主在**页面底部状态条**短暂显示该账号当日实际扣费、数据来源、时区口径、读取时刻与未获取原因（v0.1.7829 默认约 3.5 秒，按文字长度延长、最长约 15 秒，悬停暂停），随后宿主重新读取卡片；明细不会持久写进卡片。只读取当前账号，不修改账号或付款。并发数保留在按钮文案里；不伪造额度窗口，也不是宿主原生的每日用量柱图。
- **按钮显示条件（宿主 UI 规则，v0.1.7829 源码核对）**：
  - 金额就在当前周期展开后的账户卡片按钮上；多账户时非当前展示账户为简略卡，需先展开对应账户才会渲染按钮；若正在看过去周期的历史视图（Past cycle），按钮不渲染，请切回当前周期（Cycle）视图。
  - **曲线开关不能为 Off**：用量页顶部 Trends / 走势选择器选 `Off` 时，Magpie 不画任何曲线（包括原生余额走势 `Balance over time` 与额度走势）；请保持默认 `Cycle` 或选择 `2 days` / `7 days` / `30 days` 等。首次历史仍需至少 2 次成功读数才会出现实线。
- **今日已用数据来源**（同源面板接口）：
  1. 主接口 `GET {panelBase}/usage/stats?start_date=D&end_date=D&timezone=IANA` → `data.total_actual_cost`（按请求时区 `[D 00:00, D+1 00:00)` 的当天实际扣费）。
  2. 失败时回退 `GET {panelBase}/usage/dashboard/stats` → `data.today_actual_cost`（**Nyro 服务器时区**当天，可能与本机时区不一致；明细里会明确标注）。
  3. 不使用 `total_cost` / `today_cost`（标准计费，不是实际扣除），不用余额差、充值或签到推算消费。接口失败/字段缺失/负数时明确显示“不可用”，不显示推测金额或 0。
  4. 主接口缺字段且备用接口失败时，明细会同时说明两边原因（例如“主接口未返回当日用量；备用接口暂时不可用（HTTP 503）”）。普通网络失败或字段缺失只列原因并提示稍后刷新卡片重试，**不会引导用户去验证或签到**；只有真实遇站点验证挑战（如续期被挑战）才提示验证，且非官方 `baseUrl` 不会指向官方验证/官方签到页。
- **时区**：默认由插件检测本机有效 IANA 时区（如 `Asia/Shanghai`），可用插件选项 `timeZone` 指定；回退接口无法保证本机时区，明细中如实说明。
- **余额缺失**：不返回假余额（不伪造 0），改用文字行显示今日已用、并发上限与说明，仍保留卡片按钮。
- **认证读取故障**：`/auth/me` 或 `/auth/refresh` 遇 Cloudflare 挑战、网络异常、5xx 或普通 HTML 时，不显示“登录已过期”，卡片给出可读提示与按钮；只有明确 401/403 且续期被拒才保留原来的过期返回值。

### 旧宿主（未声明 `cardActions`）

- 不传 `actions`（旧宿主不会调用 `auth.action`）。
- `auth.usage` 改为可见文字行：`今日已用`、`余额净变动`（仅今日数据不可用且有上次真实读数时）、`余额走势`（插件自有真实余额采样生成的 Unicode 文本图，24 小时窗口，含首尾金额/次数/时间范围）、`并发上限`、`说明`（当前版本无卡片按钮，以上为文字统计，非原生余额曲线）。
- 这些文字窗口会阻断宿主原生余额走势，旧宿主只用插件文本走势，不冒充原生曲线。
- 旧宿主的文字降级需要持久化插件自有余额采样（只存账号哈希、币种、时间、金额，不存 token/邮箱/key）；路径见“回滚与状态文件”。现代宿主不读写该采样文件。

## 人工验证签到（Cloudflare）

- 触发识别：响应头 `cf-mitigated: challenge`，或状态码 200/403/429/503 的挑战 HTML（Just a moment、cf-turnstile、challenge-platform 等）。普通 403/5xx、维护 HTML、畸形 JSON 仍按普通失败处理，不弹人工入口、不误报成功。
- 返回语义（按 `input.magpie.checkinActionRequired` 能力）：
  - 新宿主：`outcome: "action_required"`，卡片显示需用户处理；手动点“Check in now/签到”会立即重新调用插件。
  - 旧宿主：`outcome: "inactive"`（不使用会在 Nyro 上锁死当天手动重试的 `captcha`），手动重试仍可重新调用。
- 人工步骤：点卡片“打开签到页”（或复制消息里的固定官方短链）在官方页面完成验证并签到 → 回到 Magpie 点“Check in now/签到”。**验证状态可能不与插件共享**；插件每次先 GET 状态复核，已签直接返回 `done`，未签才最多提交一次 POST，不会在挑战后循环重发。
- 续期遇挑战：签到的 `ensureAuth` 识别续期响应里的挑战后直接转人工入口，不带旧令牌继续请求；`auth.refresh` 钩子遇挑战返回未更新（不报账号过期），普通 400/401/403 仍按过期处理。
- 自动打开开关：`manualCheckinOpen` 默认 `true`，遇挑战时以系统默认浏览器 detached 打开固定官方签到页，同一账号冷却 12 小时（`manualCheckinCooldownMs` 可调）。设为 `false` 关闭自动打开，仍可用卡片按钮/短链。自动打开是插件运行时兜底，不属于 Magpie 宿主契约，跨平台真实桌面行为未在本环境实测。
- 不自动过挑战、不读取/导出/注入/复用浏览器会话或 Cookie、不向打开地址传认证信息；打开目标永远是源码固定官方页，绝不采用响应头/正文/跳转里给出的 URL。
- **非官方 `baseUrl`**：不启用内置官方签到与“打开签到页”按钮，不向 `sapi.nyro.lol` 发送该账号信息；用量接口只请求你配置的 `baseUrl`。

## 插件选项

| 选项 | 默认 | 说明 |
| --- | --- | --- |
| `manualCheckinOpen` | `true` | 遇 Cloudflare 时是否尝试用系统浏览器打开固定官方签到页 |
| `manualCheckinCooldownMs` | `43200000`（12h） | 自动打开的账号级冷却时长（毫秒） |
| `timeZone` | 本机有效 IANA 时区 | 今日已用查询与展示时区 |
| `baseUrl` | `https://sapi.nyro.lol` | 自定义站点；非官方值时禁用内置官方签到入口 |
| `contextWindow` / `outputWindow` / `contexts` | 见下 | 原有上下文默认设置 |

## 上下文窗口

默认 200K。优先级：Magpie 单模型 > Magpie 整站 > 插件 contexts[真实模型名] > contextWindow > 200000。

在模型设置里直接修改，或执行（将 MODEL_ID 换成列表中的完整显示 ID）：

```powershell
magpie model context "nyro/*" 300k
magpie model context "nyro/MODEL_ID" 1m
magpie model spec "nyro/MODEL_ID"
```

宿主未传窗口设置时，插件在构建模型列表时从 XDG_CONFIG_HOME（默认 ~/.config）下的 magpie/providers.json 只读提取本站 contexts。整站修改若仍显示旧值，请重新加载插件或重启 Magpie。设置不改变上游实际接受的最大长度。

## 安装

```bash
magpie plugin add github:KerwinZheung/magpie-plugin-nyro
```

登录按需执行（已有登录态可跳过）：

```bash
magpie plugin login nyro
```

也可在 Magpie「插件 → Add a plugin / 添加插件」中**手工选择同时包含 `package.json` 和 `index.mjs` 的插件目录**。安装/重载按 Magpie 提示手动执行。

## 签到开关

在 magpie 设置里开启该 provider 的自动签到（`pluginCheckins.nyro`）。

## 回滚与状态文件

- 回滚：保留旧版本插件文件夹副本，替换当前文件夹后按 Magpie 要求重新加载/重启插件宿主（或对旧目录重新执行 `magpie plugin add`）。
- 旧宿主文字走势的插件自有采样文件（现代宿主不创建）。查找优先级：
  1. 环境变量 `NYRO_USAGE_STATE`（若设置，直接作为完整文件路径）；
  2. `XDG_STATE_HOME`（若设置，**任何平台都优先于下列系统目录**）：`$XDG_STATE_HOME/magpie-nyro/usage-samples.json`；
  3. Windows：`%LOCALAPPDATA%\magpie-nyro\usage-samples.json`；
  4. macOS：`~/Library/Application Support/magpie-nyro/usage-samples.json`；
  5. Linux：`~/.local/state/magpie-nyro/usage-samples.json`。
- 需要清除采样历史时先备份再删除该文件即可；不会影响 Magpie 宿主自己的 `balance-history.json`。

## 已知限制 / 未验证

- 离线验证可复现：在插件目录运行 `node --test test/checkin.test.mjs test/usage.test.mjs test/integration.test.mjs`（Node 24；使用模拟 fetch 与模拟 opener，不访问真实接口、不打开浏览器），并对照固定版本 Magpie（v0.1.7829）上游源码；以上仅为离线边界，**未运行真实 Magpie 二进制/GUI**，卡片按钮在真实界面的视觉位置、底部状态条时长、曲线选择器 Off/历史视图/多账户展开行为未截图实测。
- 未发真实 API 请求；真实 Nyro 的 Cloudflare 响应特征与真实用量接口字段来自公开 Sub2API 源码/契约推断，未在线抓包验证。
- 未执行 Go 宿主测试（环境无 Go）；旧版 Magpie 的逐版本降级行为按文档推断，未逐版本实测。
- 自动打开系统浏览器为插件兜底能力，未在真实桌面/无桌面环境验证。
- 若账号开启两步验证（2FA），账号密码登录不支持，请改用「API key」方式；API key 方式不提供面板用量卡片按钮（保持原来的空窗口返回）。
- 账号下必须至少有一个可用 key（或自动创建成功），否则无法登录。
