/**
 * Thermal receipt renderer for magpie usage bills.
 *
 * The HTML uses the same `.receipt` / `.receipt-edge` classes as the session
 * receipts, so MiaoMiaoJiRenderer can screenshot and print it unchanged.
 */

import type { MagpieBill, MagpieModelUsage, MagpieSource, MagpieSourceUsage, MagpieTokenMetric } from "./magpie-usage.js";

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

export const formatUsd = (value: number): string => {
  // The exported amounts retain six decimal USD places. Preserve them
  // through display, and distinguish smaller legacy amounts from zero.
  if (value > 0 && value < 0.000001) return "<$0.000001";
  if (value < 0 && value > -0.000001) return ">-$0.000001";
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: 6,
  }).format(value === 0 ? 0 : value);
};

export const formatMagpieAmount = (value: number, pricedRows: number, unpricedRows: number): string =>
  pricedRows === 0 && unpricedRows > 0 ? "未计价" : formatUsd(value);

const totalLabel = (bill: MagpieBill): string =>
  bill.unpricedCalls > 0 ? "API 已计价小计" : "API 总费用";

const groupedAmount = (usage: Pick<MagpieModelUsage, "costUsd" | "pricedRows" | "unpricedRows">): string => {
  const amount = formatMagpieAmount(usage.costUsd, usage.pricedRows, usage.unpricedRows);
  return usage.pricedRows > 0 && usage.unpricedRows > 0
    ? amount + " + " + usage.unpricedRows + " 条未计价"
    : amount;
};

const LEGACY_NOTICE = "旧版 CSV 缺少完整的请求分类字段，次数仅按可见记录统计。";
const LEGACY_SOURCE_NOTICE = "旧版 CSV 未提供来源字段，所有来源记为未知。";
const SOURCE_NOTICE = "来源明细已包含于上方总计，不与单独网关账单相加。";
const CACHE_NOTICE = "逐请求缓存计量完整性无法核实（当前 CSV 无可核实标记），零记录不代表未用缓存或免费。";
const SOURCE_LABEL: Record<MagpieSource, string> = {
  gateway: "网关",
  direct: "Agent 直连",
  reported: "上报",
  unknown: "来源未知",
};

export const formatCompact = (value: number): string => {
  if (value >= 1e9) return `${(value / 1e9).toFixed(2)}B`;
  if (value >= 1e6) return `${(value / 1e6).toFixed(2)}M`;
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}K`;
  return String(Math.round(value));
};

const formatCount = (value: number): string => value.toLocaleString("en-US");

const DISPLAYED_TOKEN_METRICS = [
  ["输入", "inputTokens"], ["输出", "outputTokens"],
  ["缓存写入", "cacheWriteTokens"], ["缓存读取", "cacheReadTokens"],
] as const satisfies readonly (readonly [string, MagpieTokenMetric])[];
const TOKEN_UNKNOWN_NOTICE = "Token 缺失不等于零；已报告数值仅为可见记录小计。";
const hasUnknownTokenCounts = (bill: MagpieBill): boolean =>
  DISPLAYED_TOKEN_METRICS.some(([, metric]) => bill.tokenUnknownRows[metric] > 0);
const tokenAmount = (bill: MagpieBill, metric: MagpieTokenMetric): string => {
  const unknown = bill.tokenUnknownRows[metric];
  if (!unknown) return formatCompact(bill[metric]);
  // Every included row is either priced or unpriced; rejected rows are absent.
  const count = bill.pricedRows + bill.unpricedCalls;
  return unknown === count ? `未知（${formatCount(unknown)} 条）`
    : `已报告 ${formatCompact(bill[metric])}（${formatCount(unknown)} 条未知）`;
};

const accountingStats = (bill: MagpieBill): [string, string][] => {
  const rows: [string, string][] = [
    ["请求数", formatCount(bill.totalCalls)],
    ...DISPLAYED_TOKEN_METRICS.map(([label, metric]): [string, string] => [label, tokenAmount(bill, metric)]),
  ];
  for (const [label, count] of [
    ["失败请求", bill.failedCalls],
    ["取消请求", bill.canceledCalls],
    ["重试成功", bill.retriedCalls],
    ["转交尝试", bill.handedOnAttempts],
    ["本地拒绝", bill.rejectedCalls],
    ["状态未明请求", bill.unknownOutcomeCalls],
    ["未计价记录", bill.unpricedCalls],
    ["积分记录", bill.creditedRows],
  ] as const) {
    if (count > 0) rows.push([label, formatCount(count)]);
  }
  return rows;
};

const dateOnly = (iso: string | null): string => (iso ? iso.slice(0, 10) : "");

const rangeLabel = (bill: MagpieBill): string => {
  const from = dateOnly(bill.from);
  const to = dateOnly(bill.to);
  if (!from) return "记录日期（本机时区）：无记录";
  return "记录日期（本机时区）：" + (from === to ? from : `${from} ~ ${to}`);
};

const sourceLine = (value: MagpieSourceUsage): string =>
  SOURCE_LABEL[value.source] + "  请求 " + formatCount(value.calls) + " · 记录 " +
  formatCount(value.pricedRows + value.unpricedRows) + " · " + groupedAmount(value) +
  (value.handedOnAttempts > 0 ? " · 转交尝试 " + formatCount(value.handedOnAttempts) : "");

const modelLabel = (model: MagpieModelUsage): string => {
  const basis = model.modelBasis === "recorded" ? "[记录型号] "
    : model.modelBasis === "requested" ? "[请求型号] " : "";
  return (model.provider ?? "未知供应商") + " · " + basis + model.model;
};

const statRow = (label: string, value: string): string =>
  `<div class="kv"><span class="k">${escapeHtml(label)}</span><span class="dots"></span><span class="v">${escapeHtml(value)}</span></div>`;

const modelRow = (model: MagpieModelUsage): string =>
  `<div class="model"><span class="name">${escapeHtml(modelLabel(model))}</span><span class="dots"></span><span class="v">${escapeHtml(groupedAmount(model))}</span></div>`;

const agentBlock = (agent: MagpieBill["agents"][number]): string => {
  const shown = agent.models.slice(0, MAX_MODELS_PER_AGENT);
  const hidden = agent.models.length - shown.length;
  return `<div class="agent">
  <div class="agent-head"><span class="name">${escapeHtml(displayAgent(agent.agent))}</span><span class="v">${escapeHtml(groupedAmount(agent))}</span></div>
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
    .accounting-note { font-size: 13px; margin-top: 4px; }
    .source-row { font-size: 14px; overflow-wrap: anywhere; }
    .kv { display: flex; align-items: baseline; margin: 2px 0; font-size: 17px; }
    .kv .k { white-space: nowrap; }
    .kv .dots {
      flex: 1;
      border-bottom: 1px dotted #000;
      margin: 0 5px;
      transform: translateY(-4px);
    }
    .kv .v { min-width: 0; overflow-wrap: anywhere; text-align: right; }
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
    .agent-head .v { text-align: right; overflow-wrap: anywhere; }
    .model .dots {
      flex: 1;
      border-bottom: 1px dotted #000;
      margin: 0 4px;
      transform: translateY(-3px);
    }
    .model .v { text-align: right; overflow-wrap: anywhere; }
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

    <div class="total-label">${totalLabel(bill)}</div>
    <div class="bill-total">${escapeHtml(formatMagpieAmount(bill.totalCostUsd, bill.pricedRows, bill.unpricedCalls))}</div>
    <div class="total-note">按 API 价格估算 · 非发票</div>

    <div class="separator"></div>

    ${accountingStats(bill).map(([label, value]) => statRow(label, value)).join("\n    ")}
    ${hasUnknownTokenCounts(bill) ? '<div class="accounting-note">' + escapeHtml(TOKEN_UNKNOWN_NOTICE) + '</div>' : ""}
    ${bill.legacyOutcomeColumns ? '<div class="accounting-note">' + escapeHtml(LEGACY_NOTICE) + '</div>' : ""}
    ${bill.creditedRows > 0 ? '<div class="accounting-note">积分按各自套餐计量，不折算 USD。</div>' : ""}

    <div class="separator"></div>

    <div class="section-title"><span>来源 / 已知费用</span></div>
    ${bill.sources.map(value => '<div class="source-row">' + escapeHtml(sourceLine(value)) + '</div>').join("\n    ")}
    ${!bill.sourceColumnPresent ? '<div class="accounting-note">' + escapeHtml(LEGACY_SOURCE_NOTICE) + '</div>' : ""}
    <div class="accounting-note">${escapeHtml(SOURCE_NOTICE)} ${escapeHtml(CACHE_NOTICE)}</div>

    <div class="separator"></div>

    <div class="section-title"><span>AGENT / 供应商 / 型号</span><span>费用</span></div>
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
  lines.push(`${totalLabel(bill)}  ${formatMagpieAmount(bill.totalCostUsd, bill.pricedRows, bill.unpricedCalls)}`);
  lines.push("按 Magpie 导出的 USD 金额估算 · 非发票");
  for (const [label, value] of accountingStats(bill)) lines.push(`${label}    ${value}`);
  if (hasUnknownTokenCounts(bill)) lines.push(TOKEN_UNKNOWN_NOTICE);
  if (bill.legacyOutcomeColumns) lines.push(LEGACY_NOTICE);
  if (bill.creditedRows > 0) lines.push("积分按各自套餐计量，不折算 USD。");
  lines.push("");
  lines.push("来源 / 已知费用");
  for (const value of bill.sources) lines.push(sourceLine(value));
  if (!bill.sourceColumnPresent) lines.push(LEGACY_SOURCE_NOTICE);
  lines.push(SOURCE_NOTICE);
  lines.push(CACHE_NOTICE);
  lines.push("");
  for (const agent of bill.agents) {
    lines.push(`${displayAgent(agent.agent)}  ${groupedAmount(agent)}`);
    for (const model of agent.models.slice(0, MAX_MODELS_PER_AGENT)) {
      lines.push(`  ${modelLabel(model)}  ${groupedAmount(model)}`);
    }
  }
  return lines.join("\n");
}
