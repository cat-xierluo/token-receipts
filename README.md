# token-receipts

> Fork 自 [chrishutchinson/token-receipts](https://github.com/chrishutchinson/token-receipts)，在原版基础上做了多模型适配和本地化改造。

本项目用于把模型用量和费用生成热敏打印机风格的收据。日常通过 Magpie 使用模型时，优先使用下方的 Magpie 日/月账单；原有 Claude Code、Codex CLI 会话收据仍然保留。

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

## Magpie 优先：按日、按月看账单

如果日常通过 [Magpie](https://usemagpie.ai) 使用模型，建议直接使用 Magpie 的用量数据，不必安装 Claude Code / Codex CLI，也不必安装会话结束 hook。先启动自己本机的 Magpie 网关，再在包含本功能的源码检出中执行（Node.js 22+）：

```bash
npm ci
npm run build
# 指定日期（按 Magpie 配置的日界线）
node bin/token-receipts.js magpie-period 2027-01-01
# 指定月份，按 Agent 和供应商/模型分别汇总
node bin/token-receipts.js magpie-period 2027-01 --breakdown
# 机器可读的账单
node bin/token-receipts.js magpie-period 2027-01 --output json
# HTML 小票：显式保存为一个新文件，不会覆盖已有文件
node bin/token-receipts.js magpie-period 2027-01 --output html --out magpie-2027-01.html
```

`magpie-period` 只读取本机网关的已报告摘要，默认端口 3425；可用 `--port` 显式指定实际端口。它不扫描会话日志、不读取 API Key、不安装 hook，也不会自动打开浏览器或打印。金额是 Magpie 有效价格的美元估算，不等于实际扣费、发票或套餐费用；套餐积分另列，数据缺口标为部分账单（退出码 2）。没有已报告的缺口也不证明每次请求均已计量。

需要近 7/30 天滚动区间或已有热敏打印流程时，可以继续用下方的 `magpie` 命令（要求本机 Magpie CLI 可用）。其 CSV 可能包含网关以外的直连或上报记录，不能与 `magpie-period` 的仅网关总计相加。旧 `generate`、`daily`、`monthly` 和 `setup` 保留原有会话日志工作流，不是 Magpie 的前置条件。完整的时间口径、选项及数据边界见 [Magpie 日/月账单说明](docs/MAGPIE-PERIOD.md)。

## 旧会话日志工作流：安装 hook（可选）

以下安装和自动收据流程仅用于原有 Claude Code 会话日志工作流，使用 Magpie 不需要此步骤。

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

账单包含 API 总费用、请求数、输入/输出/缓存 token，以及按 agent 和模型的费用明细。数据来自 `magpie usage <span> --csv`，30 天跨度需要几十秒扫描。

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
- Magpie 日/月摘要：正在运行的本机 Magpie 网关；滚动区间：本机 Magpie CLI
- 旧会话日志工作流（可选）：Claude Code 或 OpenAI Codex CLI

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
