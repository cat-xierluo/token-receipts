import { basename, dirname } from "node:path";
import { getModelPrice } from "../utils/model-pricing.js";
import type { ModelUsageSummary } from "../types/transcript.js";
import type {
  DailySummary,
  DailySessionEntry,
} from "../types/daily.js";
import { TranscriptParser } from "./transcript-parser.js";
import { CodexParser } from "./codex-parser.js";

export class DailyAggregator {
  private claudeParser = new TranscriptParser();
  private codexParser = new CodexParser();

  async aggregate(filePaths: string[], targetDate: string, exchangeRate: number = 7.25): Promise<DailySummary> {
    const sessions: DailySessionEntry[] = [];
    const modelMap = new Map<string, ModelUsageSummary>();
    const seenCodexSnapshots = new Set<string>();

    for (const fp of filePaths) {
      try {
        const isCodex = fp.includes("/.codex/sessions/") || fp.includes("/.codex/archived_sessions/");
        const { transcript: parsed, snapshotKey } = isCodex
          ? await this.codexParser.parseForAggregation(fp)
          : { transcript: await this.claudeParser.parseTranscript(fp), snapshotKey: undefined };

        // Only include sessions that overlap with the target date
        if (!this.overlapsDate(parsed.startTime, parsed.endTime, targetDate)) continue;

        // Dedupe only byte-identical Codex snapshots with a stable session identity.
        // Different copies of a session are not assumed to describe the same usage.
        if (snapshotKey) {
          if (seenCodexSnapshots.has(snapshotKey)) continue;
          seenCodexSnapshots.add(snapshotKey);
        }

        sessions.push({
          sessionId: basename(fp, ".jsonl"),
          sessionSlug: parsed.sessionSlug,
          projectDir: basename(dirname(fp)),
          firstPrompt: parsed.firstPrompt,
          startTime: parsed.startTime,
          endTime: parsed.endTime,
          totalCost: parsed.totalCost,
          totalTokens: parsed.totalTokens,
          modelsUsed: parsed.modelsUsed,
        });

        // Merge model summaries
        for (const ms of parsed.modelSummaries) {
          const existing = modelMap.get(ms.modelName);
          if (existing) {
            existing.messageCount += ms.messageCount;
            existing.inputTokens += ms.inputTokens;
            existing.outputTokens += ms.outputTokens;
            existing.cacheCreationTokens += ms.cacheCreationTokens;
            existing.cacheReadTokens += ms.cacheReadTokens;
            existing.totalTokens += ms.totalTokens;
            existing.estimatedCost += ms.estimatedCost;
          } else {
            modelMap.set(ms.modelName, { ...ms });
          }
        }
      } catch {
        // Skip unreadable/parsable files
      }
    }

    const modelSummaries = [...modelMap.values()].sort(
      (a, b) => b.estimatedCost - a.estimatedCost
    );

    const totalCost = modelSummaries.reduce((s, m) => s + m.estimatedCost, 0);

    // Convert all costs to CNY for unified total
    let hasUsdModel = false;
    const totalCostCNY = modelSummaries.reduce((s, m) => {
      const pricing = getModelPrice(m.modelName);
      const isUsd = pricing?.currency === "USD";
      if (isUsd) hasUsdModel = true;
      return s + (isUsd ? m.estimatedCost * exchangeRate : m.estimatedCost);
    }, 0);
    const totalTokens = modelSummaries.reduce((s, m) => s + m.totalTokens, 0);
    const totalInputTokens = modelSummaries.reduce(
      (s, m) => s + m.inputTokens,
      0
    );
    const totalOutputTokens = modelSummaries.reduce(
      (s, m) => s + m.outputTokens,
      0
    );
    const totalCacheCreationTokens = modelSummaries.reduce(
      (s, m) => s + m.cacheCreationTokens,
      0
    );
    const totalCacheReadTokens = modelSummaries.reduce(
      (s, m) => s + m.cacheReadTokens,
      0
    );
    const totalUserMessages = sessions.reduce(
      (s, ses) => s + (ses.totalTokens > 0 ? 1 : 0),
      0
    );

    const earliestStart = sessions.length
      ? sessions.reduce(
          (min, s) => (s.startTime < min ? s.startTime : min),
          sessions[0].startTime
        )
      : new Date(targetDate);
    const latestEnd = sessions.length
      ? sessions.reduce(
          (max, s) => (s.endTime > max ? s.endTime : max),
          sessions[0].endTime
        )
      : new Date(targetDate);

    return {
      date: targetDate,
      sessions: sessions.sort(
        (a, b) => a.startTime.getTime() - b.startTime.getTime()
      ),
      sessionCount: sessions.length,
      earliestStart,
      latestEnd,
      modelSummaries,
      totalCost,
      totalTokens,
      totalInputTokens,
      totalOutputTokens,
      totalCacheCreationTokens,
      totalCacheReadTokens,
      totalUserMessages: sessions.length,
      totalAssistantMessages: sessions.length,
      allModelsUsed: [...new Set(sessions.flatMap((s) => s.modelsUsed))],
      totalCostCNY,
      exchangeRate,
      hasUsdModel,
    };
  }

  private toLocalDateStr(d: Date): string {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  /** Check if a session's time range overlaps with the target date or month (local time) */
  private overlapsDate(start: Date, end: Date, targetDate: string): boolean {
    const parts = targetDate.split("-").map(Number);
    if (parts.length === 2) {
      // YYYY-MM — monthly mode
      const [y, m] = parts;
      const monthStart = new Date(y, m - 1, 1);
      const monthEnd = new Date(y, m, 0, 23, 59, 59, 999); // last day of month
      return end >= monthStart && start <= monthEnd;
    }
    // YYYY-MM-DD — daily mode
    const [y, m, d] = parts;
    const dayStart = new Date(y, m - 1, d);
    const dayEnd = new Date(y, m - 1, d, 23, 59, 59, 999);
    return end >= dayStart && start <= dayEnd;
  }
}
