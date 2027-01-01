import { discoverPeriodUsage, type DiscoveryLimits, type DiscoveryRoot } from "../core/period-discovery.js";
import { summarizePeriod } from "../core/period-usage.js";
import { makePeriodReport, renderPeriodHtml, renderPeriodText } from "../core/period-report.js";
export interface PeriodOptions {
  root?: string[]; timeZone: string; output: "console" | "json" | "html";
  maxEntries: string; maxFiles: string; maxDepth: string; maxFileBytes: string; maxTotalBytes: string;
}
function integer(value: string): number {
  if (!/^(0|[1-9]\d*)$/.test(value) || !Number.isSafeInteger(Number(value))) throw new TypeError("discovery limits must be nonnegative safe integers");
  return Number(value);
}
export class PeriodCommand {
  async execute(period: string, options: PeriodOptions): Promise<void> {
    summarizePeriod({ events: [], unresolved: [] }, period, options.timeZone);
    if (!Array.isArray(options.root) || options.root.length === 0) throw new TypeError("at least one explicit --root provider=/absolute/directory is required");
    const roots: DiscoveryRoot[] = options.root.map((value, index) => {
      const match = /^(claude|codex)=(.+)$/.exec(value);
      if (!match) throw new TypeError("root must be claude=/absolute/directory or codex=/absolute/directory");
      return { provider: match[1] as DiscoveryRoot["provider"], rootId: "root-" + (index + 1), directory: match[2] };
    });
    const limits: DiscoveryLimits = { maxEntries: integer(options.maxEntries), maxFiles: integer(options.maxFiles),
      maxDepth: integer(options.maxDepth), maxFileBytes: integer(options.maxFileBytes), maxTotalBytes: integer(options.maxTotalBytes) };
    if (!["console", "json", "html"].includes(options.output)) throw new TypeError("invalid period output format");
    const discovered = await discoverPeriodUsage(roots, limits);
    const report = makePeriodReport(discovered, period, options.timeZone);
    const text = options.output === "json" ? JSON.stringify(report, null, 2) + "\n" :
      options.output === "html" ? renderPeriodHtml(report) : renderPeriodText(report);
    process.stdout.write(text);
    if (!report.complete) process.exitCode = 2;
  }
}
