# token-receipts

> Fork 自 [chrishutchinson/token-receipts](https://github.com/chrishutchinson/token-receipts)，在原版基础上做了多模型适配和本地化改造。

原版是个很酷的项目——每次 Claude Code 会话结束，自动生成一张热敏打印机风格的收据，显示 token 用量和费用。

我在日常使用中主要跑 DeepSeek、GLM 这些国产模型，原版只支持 Anthropic 的定价，所以做了一些改动：

- **多模型定价**：内置 64 个模型定价条目，覆盖 Claude/DeepSeek/GLM/MiniMax/OpenAI/Qwen/Kimi 七家供应商
- **双币种**：USD 和 CNY 自动切换，国产模型显示人民币价格
- **供应商 logo**：收据根据模型自动匹配对应供应商的 ASCII logo
- **Codex CLI 支持**：自动解析 Codex 会话（含归档会话），生成带 OpenAI logo 的收据
- **日报/月报**：`daily` 和 `monthly` 命令汇总多个会话，多币种费用统一换算为 CNY
- **Transcript 直读**：直接从 `~/.claude/projects/` 的 JSONL 文件读取 token 数据，不依赖 ccusage
- **喵喵机打印**：支持通过 BLE 蓝牙连接 MXW01 热敏打印机，直接打印收据到纸上
- **自动保存到桌面**：HTML 收据生成后自动保存到 `~/Desktop/`

![示例打印收据照片](thermal-receipt.jpeg)

## 安装

```bash
npx token-receipts setup
```

每次退出 Claude Code 会话时，收据自动生成并在浏览器中打开。

### 手动生成

```bash
npx token-receipts generate
```

## 命令

### `generate`

```bash
# 为最近一次会话生成收据
npx token-receipts generate

# 生成 HTML（自动保存到桌面）
npx token-receipts generate --output html

# 通过 UUID 前缀指定会话
npx token-receipts generate --session 9356d5e2

# 直接指定 transcript JSONL 文件（支持 Claude 和 Codex）
npx token-receipts generate --session ~/.codex/sessions/2026/05/09/rollout-xxx.jsonl

# 通过 BLE 打印到喵喵机
npx token-receipts generate --output bt

# 覆盖位置信息
npx token-receipts generate --location "Paris, France"
```

**选项：**

- `-s, --session <id>` - 通过会话 ID、UUID 前缀或 JSONL 文件路径生成
- `-o, --output <format>` - 输出格式："html"、"console"、"printer" 或 "bt"
- `-l, --location <text>` - 覆盖位置检测
- `-p, --printer <name>` - 打印机接口（例如 "usb"、"tcp://192.168.1.100"）

### `daily`

```bash
# 汇总今天的所有会话
npx token-receipts daily

# 指定日期
npx token-receipts daily --date 2026-05-09

# 昨天的会话
npx token-receipts daily --date yesterday

# 打印到喵喵机
npx token-receipts daily --output bt
```

自动扫描 Claude Code 和 Codex CLI 的会话，汇总当天所有模型的 token 用量和费用。多币种费用统一换算为 CNY 显示。

### `monthly`

```bash
# 本月汇总
npx token-receipts monthly

# 上个月
npx token-receipts monthly --month last-month

# 指定月份
npx token-receipts monthly --month 2026-05

# 打印到喵喵机
npx token-receipts monthly --output bt
```

汇总指定月份所有会话的 token 用量和费用，格式与日报一致。

### `setup`

```bash
npx token-receipts setup       # 安装 hook
npx token-receipts setup --uninstall  # 卸载
```

### `config`

```bash
npx token-receipts config --show
npx token-receipts config --set location="Shanghai, China"
npx token-receipts config --set timezone="Asia/Shanghai"
```

### `magpie`

读取 [magpie](https://usemagpie.ai) 本机 CLI 提供的用量数据，生成独立 HTML 账单和喵喵机热敏小票。此命令需要 `magpie` 在 `PATH` 中，可独立于 Day Card 插件使用。

```bash
# 今日账单（默认 console）
npx token-receipts magpie today

# 近 7 天 / 近 30 天
npx token-receipts magpie 7d
npx token-receipts magpie 30d

# 生成 HTML（保存到 Downloads 和 ~/.token-receipts/magpie/）
npx token-receipts magpie today --output html

# 打印到喵喵机
npx token-receipts magpie today --output bt

# 指定 HTML 输出目录
npx token-receipts magpie 30d --output html --out ~/Desktop
```

账单包含 API 总费用、请求数、输入/输出/缓存 token，以及按 agent 和模型的费用明细。数据来自 `magpie usage <span> --csv`，30 天跨度需要几十秒扫描。账单会拒绝无效的 CSV 数值或重复列名，以及缺失、不符合 Magpie 导出的秒精度 RFC 3339（含时区偏移）或无效公历时间戳（公历与本机显示日期限 0001–9999 年）；任何单条记录无效、或 Magpie 返回非零退出码均不生成小票。账单日期仅显示 CSV 已观察记录的本机时区最早至最晚日期（今日范围跨本机日期也显示两端），并非 Magpie 服务的配置日历起止或完整性的证明。CSV 时间格式依据 [Magpie 官方导出实现](https://github.com/yetone/magpie/blob/6a1d4acd11827a41a86d3bad23ba49f386cb63e2/internal/usage/ledger.go#L861-L912)。费用直接使用 Magpie 导出的 USD 金额，不另行定价；空白金额标为未计价记录，显式零金额仍显示为零。若存在未计价记录，显示已计价小计，而非完整总费用。套餐积分记录另行标注，不跨套餐换算货币。

请求数按 CSV 中的最终请求计算：失败和取消分别标注，成功重试只计一次，转交后续尝试不再增加请求数，但其已知费用和 token 仍计入账单；本地拒绝不计入请求和费用总计。缺少新版请求分类字段的 CSV 仍可读取，但标记为按可见记录统计。Magpie CLI 导出的统计可能包含网关请求、Magpie 已读取的本地会话或上报记录，并非仅指经过网关的调用。

账单另列 CSV 中记录的来源及已知费用（网关、Agent 直连、上报、来源未知），都是上方总计的组成部分，不与另行查询的网关账单金额相加。旧 CSV 缺少来源列或未识别来源值时保留未知，不凭 Agent、账户或型号推断来源。费用明细按实际 CSV 供应商字段与返回型号分组；无返回型号时单列记录型号或请求型号，未知供应商不会按会话登录或上游 URL 补猜。账单不输出 CSV 中的 Key、账户及 host/endpoint 列；疑似敏感或过长的标识也使用独立的有界展示名；仅已知的公开模型命名空间允许单斜杠展示，其他路径形状保留匿名分组。CSV 当前未提供可核实逐请求缓存计量完整性的标记，因此缓存零记录不代表确定未用缓存或免费。 输入、输出、缓存读写的缺失列和空白计数独立标为未知；存在已报告数值时仅显示可见记录小计及未知记录数。显式数字 0 保持为零，不改变 USD 费用汇总或本地拒绝记录的排除口径。

### `print-image`

把任意图片（PNG/JPEG/WEBP/GIF）打印到喵喵机，例如 daycard 导出的账单图：

```bash
npx token-receipts print-image "$HOME/Downloads/magpie 2026-11-18 to 2026-12-17.png" --output bt
```

## 喵喵机 BLE 打印

支持通过蓝牙连接 [MXW01](https://github.com/nicepkg/mxw01-thermal-printer) 热敏打印机（喵喵机），直接将收据打印到 384px 宽的热敏纸上。

### 安装依赖

首次使用需要安装 Playwright 的 Chromium。蓝牙模块由 npm 作为可选依赖安装。

```bash
npx playwright@1.65.1 install chromium
```

macOS 用户如果遇到蓝牙权限问题，需要授予 Node.js 蓝牙访问权限：**系统设置 → 隐私与安全性 → 蓝牙**。

### 使用

```bash
# 打印最近一次会话的收据
npx token-receipts generate --output bt

# 打印某次会话
npx token-receipts generate --session <id> --output bt

# 打印今日汇总
npx token-receipts daily --output bt

# 打印 magpie 今日 AI 账单
npx token-receipts magpie today --output bt
```

打印前请确保：
1. 喵喵机已开机，蓝牙指示灯闪烁
2. 打印机在电脑蓝牙范围内（约 3 米）
3. 首次连接可能需要几秒扫描

## Codex CLI 支持

除了 Claude Code，也支持解析 [OpenAI Codex CLI](https://github.com/openai/codex) 的会话文件。Codex 的 session 存储在 `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`，格式与 Claude 不同，但 token 用量和费用计算方式一致。

Codex 会话归档后移至 `~/.codex/archived_sessions/`，`daily` 和 `monthly` 命令会自动扫描该目录，已归档的会话也会被纳入汇总。

使用方式：
- `--session` 直接指定 Codex JSONL 文件路径，自动检测格式
- `daily` / `monthly` 命令同时扫描 Claude 和 Codex 会话（含归档）并合并汇总

## 工作原理

1. 退出 Claude Code 时 SessionEnd hook 触发
2. 直接从 transcript JSONL 读取 token 用量和模型信息，按模型聚合计算费用
3. 生成带供应商 logo、token 明细、双币种（USD/CNY）的收据
4. HTML 自动保存到桌面 + `~/.token-receipts/projects/`，浏览器自动打开

## 系统要求

- Node.js >= 22.0.0
- Claude Code（或 OpenAI Codex CLI）

## 路线图

- [x] HTML 收据 + 终端 ASCII + 热敏打印
- [x] 多模型支持（7 家供应商，64 个定价条目）
- [x] Transcript 直读 + 双币种 + 供应商 logo
- [x] Codex CLI 会话支持（含归档会话）
- [x] 喵喵机 BLE 蓝牙打印
- [x] 日报/月报汇总 + 多币种统一换算
- [ ] 图片导出（PNG/JPEG）
- [ ] NPM 发布

## 许可证

MIT（原项目作者 Chris Hutchinson）
