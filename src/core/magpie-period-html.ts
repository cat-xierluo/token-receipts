import type { MagpiePeriodReport } from "./magpie-period.js";
import type { MagpieBreakdown } from "./magpie-breakdown.js";

const escapeHtml = (value: string): string =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
const count = (n: number): string => n.toLocaleString("en-US");
// Keep the source's numeric estimate, including values below one cent.
// Never round a nonzero priced subtotal into a displayed zero.
const usd = (n: number): string => "USD " + String(n);

function row(label: string, value: string): string {
  return `<div class="kv"><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`;
}
function reasonLabel(reason: string): string {
  switch (reason) {
    case "unread-log": return "部分用量日志未读";
    case "unpriced-usage": return "存在未计价记录";
    case "unknown-cache-usage": return "存在未知缓存用量";
    case "breakdown-incomplete": return "分组明细不完整";
    case "missing-section": return "缺少分组数据";
    case "invalid-section": return "分组数据格式无效";
    case "group-limit": return "超出源分组数量限制";
    case "invalid-aggregate": return "分组汇总数值无效";
    case "invalid-groups": return "存在无效或重复分组";
    case "redacted-identifiers": return "部分标识已隐藏";
    case "summary-mismatch": return "分组与网关总计不一致";
    case "row-limit": return "超出明细显示数量限制";
    default: return "其他待核对事项";
  }
}
function sectionStatus(status: string): string {
  switch (status) {
    case "reported": return "REPORTED · 已报告";
    case "partial": return "PARTIAL · 部分数据";
    default: return "UNAVAILABLE · 暂不可用";
  }
}
function reasonsList(reasons: readonly string[]): string {
  return reasons.length ? `<ul class="gaps">${reasons.map(reason => `<li>${escapeHtml(reasonLabel(reason))}</li>`).join("")}</ul>` : "";
}

type Section = MagpieBreakdown["agents"] | MagpieBreakdown["models"];
type Group = NonNullable<Section["rows"]>[number];

function groupBlock(group: Group): string {
  const label = "agent" in group ? group.agent : group.provider + " / " + group.model;
  return `<article class="group">
  <h3>${escapeHtml(label)}</h3>
  <dl>
    ${row("已计价估算小计", usd(group.pricedSubtotalUsd))}
    ${row("未计价记录", count(group.unpricedCalls))}
    ${row("请求数", count(group.calls))}
    ${row("已报告 Token", count(group.reportedTokens))}
    ${row("输入 / 输出", count(group.inputTokens) + " / " + count(group.outputTokens))}
    ${row("缓存读 / 写", count(group.cacheReadTokens) + " / " + count(group.cacheWriteTokens))}
    ${row("推理（不重复加计）", count(group.reasoningTokens))}
  </dl>
</article>`;
}
function groupSection(title: string, section: Section): string {
  const rows = section.rows ?? [];
  return `<section class="receipt-section breakdown">
  <h2>${escapeHtml(title)}</h2>
  <p class="state">${escapeHtml(sectionStatus(section.status))}</p>
  ${reasonsList(section.reasons)}
  ${rows.map(groupBlock).join("\n  ")}
  ${rows.length ? "" : `<p class="note">${section.status === "reported"
    ? "已报告的分组为空；不代表每次请求都已测量。"
    : "没有可展示的分组；不代表零用量。"}</p>`}
  <dl>
    ${section.invalidGroups ? row("无效分组", count(section.invalidGroups)) : ""}
    ${section.redactedGroups ? row("隐藏标识分组", count(section.redactedGroups)) : ""}
    ${section.omittedRows ? row("省略明细", count(section.omittedRows)) : ""}
  </dl>
</section>`;
}

/** A standalone receipt for the validated gateway summary; no raw API fields or device operations. */
export function renderMagpiePeriodHtml(report: MagpiePeriodReport): string {
  const { requests: r, usage: u, range } = report;
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
  <title>Magpie 网关用量小票 · ${escapeHtml(report.period)}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; color: #111; background: #eee; font: 14px/1.5 system-ui, sans-serif; }
    .receipt { width: min(100%, 400px); margin: 0 auto; background: #fff; padding: 12px 14px; }
    .receipt-edge { height: 12px; background: repeating-linear-gradient(90deg, #111 0 8px, #fff 8px 16px); }
    header { text-align: center; padding: 10px 0; }
    h1 { margin: 4px 0; font-size: 22px; }
    h2 { margin: 0 0 8px; font-size: 16px; }
    h3 { margin: 0 0 4px; font: 700 13px/1.4 ui-monospace, monospace; overflow-wrap: anywhere; }
    p { margin: 5px 0; overflow-wrap: anywhere; }
    .receipt-section { border-top: 1px dashed #111; padding: 12px 0; }
    .amount { font: 700 32px/1.15 ui-monospace, monospace; overflow-wrap: anywhere; margin: 5px 0; }
    .cost { text-align: center; }
    .state { font-weight: 700; }
    .alert { border: 2px solid #111; padding: 6px 8px; }
    .note { font-size: 12px; }
    .gaps { padding-left: 20px; margin: 5px 0; }
    dl { margin: 0; }
    .kv { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 8px; padding: 3px 0; }
    dt { overflow-wrap: anywhere; }
    dd { margin: 0; text-align: right; font-family: ui-monospace, monospace; overflow-wrap: anywhere; }
    .group { border-bottom: 1px dotted #777; margin-bottom: 8px; padding: 4px 0 8px; break-inside: avoid; }
    footer { text-align: center; padding: 9px 0; font-size: 12px; }
    @media screen and (min-width: 480px) { body { padding: 24px 0; } .receipt { box-shadow: 0 4px 18px #0002; } }
    @media print { body { background: #fff; padding: 0; } .receipt { margin: 0; width: 100%; padding: 6px; } }
  </style>
</head>
<body>
<main class="receipt magpie-period-bill">
  <div class="receipt-edge"></div>
  <header>
    <h1>Magpie 网关用量小票</h1>
    <p>Gateway-only · Magpie configured calendar</p>
    <p>${escapeHtml(range.from)} — ${escapeHtml(range.through)}（含首尾日期）</p>
    <p class="note">网关报告起点：${escapeHtml(range.since)}</p>
    <p class="note">采用 Magpie 配置的日历与时区，不转换成本机日历。</p>
  </header>
  <section class="receipt-section cost">
    <p class="state${report.status === "partial" ? " alert" : ""}">${escapeHtml(sectionStatus(report.status))}</p>
    <h2>已计价估算小计</h2>
    <p class="amount">${escapeHtml(usd(report.pricedSubtotalUsd))}</p>
    <p class="note">按 Magpie 有效价格估算，不是实际扣费、发票或订阅费用。</p>
    <p class="note">未计价记录不是零费用；小计不代表完整成本。</p>
  </section>
  <section class="receipt-section">
    <h2>请求</h2>
    <dl>
      ${row("总请求", count(r.total))}
      ${row("已回答", count(r.answered))}
      ${row("最终失败", count(r.failed))}
      ${row("取消", count(r.canceled))}
      ${row("重试后回答（已含）", count(r.answeredAfterRetry))}
    </dl>
  </section>
  <section class="receipt-section">
    <h2>已报告 Token</h2>
    <dl>
      ${row("Token 合计", count(u.reportedTokens))}
      ${row("输入", count(u.inputTokens))}
      ${row("输出", count(u.outputTokens))}
      ${row("缓存读取", count(u.cacheReadTokens))}
      ${row("缓存写入", count(u.cacheWriteTokens))}
      ${row("1 小时缓存写入（已含）", count(u.cacheWrite1hTokens))}
      ${row("推理（不重复加计）", count(u.reasoningTokens))}
      ${row("缓存用量未知 Token", count(u.cacheUnknownTokens))}
      ${row("缓存用量未知记录", count(u.cacheUnknownCalls))}
    </dl>
    <p class="note">缓存时长及推理子集不重复加计。</p>
  </section>
  <section class="receipt-section">
    <h2>费用与数据边界</h2>
    <dl>
      ${row("未计价记录", count(report.unpricedCalls))}
      ${row("计划积分（非 USD）", report.credits ? String(report.credits.amount) : "未报告")}
      ${report.credits ? row("已报告积分记录", count(report.credits.reportedRecords)) : ""}
    </dl>
    <p class="note">积分可能代表不同计划单位，不能与美元相加。</p>
    ${reasonsList(report.partialReasons)}
    <p class="note">每次请求是否缺失用量无法从网关摘要核实；不包括 Agent 直接会话日志。</p>
  </section>
  ${report.breakdown ? `<p class="note alert">Agent 与供应商 / 模型是同一网关摘要的两个视角，不能相加；总计以网关摘要为准。</p>
  ${groupSection("按 Agent", report.breakdown.agents)}
  ${groupSection("按供应商 / 模型（Magpie 分组）", report.breakdown.models)}` : ""}
  <footer>token-receipts · Magpie 网关摘要</footer>
  <div class="receipt-edge"></div>
</main>
</body>
</html>
`;
}
