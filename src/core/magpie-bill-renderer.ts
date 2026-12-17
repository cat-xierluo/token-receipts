/**
 * Thermal receipt renderer for magpie usage bills.
 *
 * The HTML uses the same `.receipt` / `.receipt-edge` classes as the session
 * receipts, so MiaoMiaoJiRenderer can screenshot and print it unchanged.
 */

import type { MagpieBill, MagpieModelUsage } from "./magpie-usage.js";

const SPAN_LABEL: Record<MagpieBill["span"], string> = {
  today: "今日",
  "7d": "近 7 天",
  "30d": "近 30 天",
};

const displayAgent = (agent: string): string =>
  agent.toLowerCase() === "dsh" ? "DeepSeek Harness" : agent;

const MAX_AGENTS = 8;
const MAX_MODELS_PER_AGENT = 5;

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/'/g, "&#39;")
    .replace(/"/g, "&quot;");

export const formatUsd = (value: number): string =>
  new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 2,
  }).format(value);

export const formatCompact = (value: number): string => {
  if (value >= 1e9) return `${(value / 1e9).toFixed(2)}B`;
  if (value >= 1e6) return `${(value / 1e6).toFixed(2)}M`;
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}K`;
  return String(Math.round(value));
};

const formatCount = (value: number): string => value.toLocaleString("en-US");

const dateOnly = (iso: string | null): string => (iso ? iso.slice(0, 10) : "");

const rangeLabel = (bill: MagpieBill): string => {
  const from = dateOnly(bill.from);
  const to = dateOnly(bill.to);
  if (!from) return SPAN_LABEL[bill.span];
  if (bill.span === "today") return to;
  return from === to ? from : `${from} ~ ${to}`;
};

const truncate = (value: string, max: number): string => {
  const points = Array.from(value);
  return points.length > max ? `${points.slice(0, max - 1).join("")}…` : value;
};

const statRow = (label: string, value: string): string =>
  `<div class="kv"><span class="k">${escapeHtml(label)}</span><span class="dots"></span><span class="v">${escapeHtml(value)}</span></div>`;

const modelRow = (model: MagpieModelUsage): string =>
  `<div class="model"><span class="name">${escapeHtml(truncate(model.model, 24))}</span><span class="dots"></span><span class="v">${escapeHtml(formatUsd(model.costUsd))}</span></div>`;

const agentBlock = (agent: MagpieBill["agents"][number]): string => {
  const shown = agent.models.slice(0, MAX_MODELS_PER_AGENT);
  const hidden = agent.models.length - shown.length;
  return `<div class="agent">
  <div class="agent-head"><span class="name">${escapeHtml(truncate(displayAgent(agent.agent), 24))}</span><span class="v">${escapeHtml(formatUsd(agent.costUsd))}</span></div>
  ${shown.map(modelRow).join("\n  ")}
  ${hidden > 0 ? `<div class="more">还有 ${hidden} 个模型</div>` : ""}
</div>`;
};

/**
 * Standalone thermal HTML. The `.magpie-bill` class outranks the print-time
 * CSS injected by MiaoMiaoJiRenderer (font size and padding).
 */
export function renderMagpieBillHtml(bill: MagpieBill, icon?: Buffer): string {
  const shownAgents = bill.agents.slice(0, MAX_AGENTS);
  const hiddenAgents = bill.agents.length - shownAgents.length;
  const generatedAt = new Date();
  const pad = (value: number): string => String(value).padStart(2, "0");
  const stamp = `${generatedAt.getFullYear()}-${pad(generatedAt.getMonth() + 1)}-${pad(generatedAt.getDate())} ${pad(generatedAt.getHours())}:${pad(generatedAt.getMinutes())}`;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>AI 账单 · ${escapeHtml(rangeLabel(bill))}</title>
  <style>
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: #fff;
      font-family: "Courier New", Courier, monospace;
      color: #000;
    }
    .receipt {
      width: min(100%, 384px);
      margin: 0 auto;
      background: #fff;
      color: #000;
      font-weight: bold;
    }
    .receipt.magpie-bill {
      padding: 26px 10px 22px !important;
      font-size: 18px !important;
      line-height: 1.6 !important;
    }
    .receipt-edge {
      width: 100%;
      height: 15px;
      background: repeating-linear-gradient(90deg, #000 0 10px, #fff 10px 20px);
    }
    .bill-head { text-align: center; margin: 10px 0 6px; }
    .magpie-logo {
      display: block;
      width: 64px;
      height: 64px;
      margin: 0 auto 8px;
    }
    .receipt.magpie-bill img.magpie-logo { display: block !important; }
    .bill-title { font-size: 32px; letter-spacing: 4px; }
    .bill-sub { font-size: 15px; margin-top: 4px; }
    .bill-range { font-size: 15px; margin-top: 3px; }
    .separator { border-top: 2px dashed #000; margin: 12px 0; }
    .total-label { text-align: center; font-size: 16px; letter-spacing: 1px; }
    .bill-total {
      text-align: center;
      font-size: 44px;
      line-height: 1.15;
      margin: 2px 0;
      letter-spacing: -1px;
    }
    .total-note { text-align: center; font-size: 13px; margin-bottom: 4px; }
    .kv { display: flex; align-items: baseline; margin: 2px 0; font-size: 17px; }
    .kv .k { white-space: nowrap; }
    .kv .dots {
      flex: 1;
      border-bottom: 1px dotted #000;
      margin: 0 5px;
      transform: translateY(-4px);
    }
    .kv .v { white-space: nowrap; }
    .section-title {
      display: flex;
      justify-content: space-between;
      font-size: 15px;
      margin: 2px 0 4px;
      border-bottom: 1px solid #000;
      padding-bottom: 3px;
    }
    .agent { margin-top: 10px; }
    .agent-head {
      display: flex;
      gap: 8px;
      justify-content: space-between;
      font-size: 20px;
      border-bottom: 1px solid #000;
      padding-bottom: 2px;
      margin-bottom: 4px;
    }
    .model {
      display: flex;
      align-items: baseline;
      font-size: 17px;
      padding-left: 8px;
      margin: 2px 0;
    }
    .agent-head .name, .model .name { min-width: 0; overflow-wrap: anywhere; }
    .agent-head .v { flex-shrink: 0; white-space: nowrap; }
    .model .dots {
      flex: 1;
      border-bottom: 1px dotted #000;
      margin: 0 4px;
      transform: translateY(-3px);
    }
    .model .v { white-space: nowrap; }
    .more { padding-left: 8px; font-size: 14px; margin-top: 3px; }
    .footer {
      margin-top: 16px;
      text-align: center;
      font-size: 13px;
      line-height: 1.7;
    }
    .footer .brand { font-size: 15px; letter-spacing: 1px; }
    .magpie-wordmark { text-align: center; font: 700 16px system-ui, sans-serif; }
    @media screen and (min-width: 500px) {
      body { padding: 40px 24px; background: #eaf0ed; }
      .receipt {
        width: min(100%, 540px);
        color: #172720;
        box-shadow: 0 16px 45px #17272022;
      }
      .receipt.magpie-bill { padding: 28px 30px !important; }
      .bill-total { font-size: 52px; color: #1b5841; }
      .magpie-wordmark { color: #1b5841; }
      .receipt-edge {
        background: repeating-linear-gradient(90deg, #1b5841 0 10px, #fff 10px 20px);
      }
    }
  </style>
</head>
<body>
  <div class="receipt magpie-bill">
    <div class="receipt-edge receipt-edge-top"></div>

    <div class="bill-head">
      ${icon
        ? `<img class="magpie-logo" src="data:image/png;base64,${icon.toString("base64")}" alt="magpie">`
        : `<div class="magpie-wordmark">magpie</div>`}
      <div class="bill-title">AI 账单</div>
      <div class="bill-sub">经 magpie 统计 · ${escapeHtml(SPAN_LABEL[bill.span])}</div>
      <div class="bill-range">${escapeHtml(rangeLabel(bill))}</div>
    </div>

    <div class="separator"></div>

    <div class="total-label">API 总费用</div>
    <div class="bill-total">${escapeHtml(formatUsd(bill.totalCostUsd))}</div>
    <div class="total-note">按 API 价格估算 · 非发票</div>

    <div class="separator"></div>

    ${statRow("请求数", formatCount(bill.totalCalls))}
    ${statRow("输入", formatCompact(bill.inputTokens))}
    ${statRow("输出", formatCompact(bill.outputTokens))}
    ${statRow("缓存读取", formatCompact(bill.cacheReadTokens))}
    ${bill.failedCalls > 0 ? statRow("失败请求", `${formatCount(bill.failedCalls)} 次`) : ""}
    ${bill.unpricedCalls > 0 ? statRow("未计价请求", `${formatCount(bill.unpricedCalls)} 次`) : ""}

    <div class="separator"></div>

    <div class="section-title"><span>AGENT / 模型</span><span>费用</span></div>
    ${shownAgents.map(agentBlock).join("\n")}
    ${hiddenAgents > 0 ? `<div class="more">还有 ${hiddenAgents} 个 agent</div>` : ""}

    <div class="separator"></div>

    <div class="footer">
      <div class="brand">token-receipts × magpie</div>
      <div>${stamp}</div>
    </div>

    <div class="receipt-edge receipt-edge-bottom"></div>
  </div>
</body>
</html>`;
}

/**
 * Plain-text summary for the console output.
 */
export function renderMagpieBillText(bill: MagpieBill): string {
  const lines: string[] = [];
  lines.push("AI 账单");
  lines.push(`${SPAN_LABEL[bill.span]} · ${rangeLabel(bill)}`);
  lines.push("");
  lines.push(`API 总费用  ${formatUsd(bill.totalCostUsd)}`);
  lines.push(`请求数      ${formatCount(bill.totalCalls)}`);
  lines.push(`输入        ${formatCompact(bill.inputTokens)}`);
  lines.push(`输出        ${formatCompact(bill.outputTokens)}`);
  lines.push(`缓存读取    ${formatCompact(bill.cacheReadTokens)}`);
  if (bill.failedCalls > 0) lines.push(`失败请求    ${formatCount(bill.failedCalls)}`);
  if (bill.unpricedCalls > 0) lines.push(`未计价      ${formatCount(bill.unpricedCalls)}`);
  lines.push("");
  for (const agent of bill.agents) {
    lines.push(`${displayAgent(agent.agent)}  ${formatUsd(agent.costUsd)}`);
    for (const model of agent.models.slice(0, MAX_MODELS_PER_AGENT)) {
      lines.push(`  ${model.model}  ${formatUsd(model.costUsd)}`);
    }
  }
  return lines.join("\n");
}
