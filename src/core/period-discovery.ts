// Bounded, explicit-root snapshot discovery for period usage.
// No default HOME, date-path filter, or implicit roots.
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { isAbsolute, join, parse, relative, resolve } from "node:path";
import {
  extractUsageSource, summarizePeriod, type ExtractedUsage, type PeriodUsage,
  type Provider, type UsageSource,
} from "./period-usage.js";

export interface DiscoveryRoot {
  provider: Provider;
  rootId: string; // explicit opaque caller identity, not a filename
  directory: string;
}
export interface DiscoveryLimits {
  maxEntries: number; // filesystem entries inspected, including dirs/other files
  maxFiles: number; // regular JSONL candidates inspected, including size/read rejects
  maxDepth: number; // root directory has depth 0
  maxFileBytes: number;
  maxTotalBytes: number; // actual bounded file bytes read in this scan
}
export type IssueReason = "root-invalid-or-unreadable" | "directory-changed-or-unreadable" |
  "symlink-skipped" | "entry-unreadable" | "not-regular-file" | "depth-limit" |
  "entry-limit" | "file-limit" | "file-size-limit" | "total-byte-limit" |
  "file-changed-or-unreadable" | "invalid-utf8" | "unsupported-file-open";
export interface CoverageIssue {
  rootId: string;
  sourceId?: string;
  reason: IssueReason;
}
export interface DiscoveryCoverage {
  // Source completeness is not a billing claim; selecting the local period
  // may expose additional ambiguous intervals. Inspect period coverage then.
  scope: "source-evidence" | "local-period";
  rootCount: number;
  limits: DiscoveryLimits;
  scanComplete: boolean;
  attributionComplete: boolean;
  complete: boolean;
  entriesInspected: number;
  candidatesInspected: number;
  bytesRead: number;
  sourcesRead: number;
  exactDuplicateSources: number;
  canonicalSources: number;
  ambiguousSources: number;
  issues: CoverageIssue[];
}
export interface DiscoveredUsage {
  data: ExtractedUsage;
  coverage: DiscoveryCoverage;
}
type Source = UsageSource & {
  provider: Provider;
  rootId: string;
  sourceId: string;
  physicalId: string;
  digest: string;
  bytes: Buffer;
};

const HARD_LIMITS: DiscoveryLimits = {
  maxEntries: 100_000, maxFiles: 10_000, maxDepth: 32,
  maxFileBytes: 64 * 1024 * 1024, maxTotalBytes: 256 * 1024 * 1024,
};
const hash = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
const physicalId = (s: BigIntStats): string => `${s.dev}:${s.ino}`;
function sameVersion(a: BigIntStats, b: BigIntStats): boolean {
  return physicalId(a) === physicalId(b) && a.size === b.size &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
function sameObject(a: BigIntStats, b: BigIntStats): boolean {
  return physicalId(a) === physicalId(b);
}
function validate(roots: DiscoveryRoot[], limits: DiscoveryLimits): void {
  if (!Array.isArray(roots) || roots.length === 0 || roots.length > 16) throw new TypeError("one to sixteen explicit roots required");
  const ids = new Set<string>();
  for (const root of roots) {
    if ((root.provider !== "claude" && root.provider !== "codex") ||
        typeof root.rootId !== "string" || !root.rootId.trim() || ids.has(root.rootId) ||
        typeof root.directory !== "string" || !isAbsolute(root.directory) || root.directory !== resolve(root.directory) ||
        resolve(root.directory) === parse(resolve(root.directory)).root) throw new TypeError("explicit distinct root identity, provider and non-filesystem-root absolute path required");
    ids.add(root.rootId);
  }
  for (const key of Object.keys(HARD_LIMITS) as (keyof DiscoveryLimits)[]) {
    const n = limits[key], min = key === "maxDepth" ? 0 : 1;
    if (!Number.isSafeInteger(n) || n < min || n > HARD_LIMITS[key]) throw new RangeError(`invalid bounded discovery limit: ${key}`);
  }
}
function sourceIdentity(root: DiscoveryRoot, base: string, file: string): string {
  // Only opaque diagnostics leave the scan; do not include path/log text.
  return hash(JSON.stringify([root.provider, root.rootId, relative(base, file)]));
}
function withinCanonical(path: string): Promise<boolean> {
  return realpath(path).then(value => value === path);
}

export async function discoverPeriodUsage(roots: DiscoveryRoot[], limits: DiscoveryLimits): Promise<DiscoveredUsage> {
  validate(roots, limits);
  const coverage: DiscoveryCoverage = {
    scope: "source-evidence", rootCount: roots.length, limits: { ...limits }, scanComplete: true, attributionComplete: true, complete: true,
    entriesInspected: 0, candidatesInspected: 0, bytesRead: 0,
    sourcesRead: 0, exactDuplicateSources: 0, canonicalSources: 0, ambiguousSources: 0, issues: [],
  };
  const sources: Source[] = [];
  const issue = (rootId: string, reason: IssueReason, sourceId?: string) => {
    coverage.scanComplete = false;
    coverage.issues.push({ rootId, reason, ...(sourceId ? { sourceId } : {}) });
  };
  let halt: "entry-limit" | "file-limit" | undefined;

  async function readSource(root: DiscoveryRoot, base: string, file: string, expected: BigIntStats): Promise<void> {
    const sourceId = sourceIdentity(root, base, file);
    if (coverage.candidatesInspected >= limits.maxFiles) {
      issue(root.rootId, "file-limit", sourceId); halt = "file-limit"; return;
    }
    coverage.candidatesInspected++;
    if (expected.size > BigInt(limits.maxFileBytes)) { issue(root.rootId, "file-size-limit", sourceId); return; }
    if (expected.size > BigInt(limits.maxTotalBytes - coverage.bytesRead)) { issue(root.rootId, "total-byte-limit", sourceId); return; }
    // O_NOFOLLOW rejects symlinks at the final component, O_NONBLOCK avoids
    // blocking on a path that was unexpectedly replaced with a named pipe.
    // Canonical path + pre/post dev/ino and version checks reject ordinary
    // races. A portable JS path walk is NOT an adversarial openat sandbox.
    if (typeof constants.O_NOFOLLOW !== "number" || constants.O_NOFOLLOW <= 0 ||
        typeof constants.O_NONBLOCK !== "number" || constants.O_NONBLOCK <= 0) {
      issue(root.rootId, "unsupported-file-open", sourceId); return;
    }
    try {
      if (!(await withinCanonical(file))) throw new Error("noncanonical file");
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      let bytes: Buffer;
      try {
        const opened = await handle.stat({ bigint: true });
        if (!opened.isFile() || !sameVersion(expected, opened)) throw new Error("file changed before read");
        bytes = Buffer.alloc(Number(opened.size));
        let offset = 0;
        while (offset < bytes.length) {
          const chunk = await handle.read(bytes, offset, bytes.length - offset, offset);
          coverage.bytesRead += chunk.bytesRead;
          if (chunk.bytesRead === 0) throw new Error("file shrank while reading");
          offset += chunk.bytesRead;
        }
        const final = await handle.stat({ bigint: true });
        const linked = await lstat(file, { bigint: true });
        if (!linked.isFile() || !sameVersion(final, opened) || !sameVersion(linked, opened) ||
            !(await withinCanonical(file))) throw new Error("file changed during read");
      } finally {
        await handle.close();
      }
      let text: string;
      try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
      catch { issue(root.rootId, "invalid-utf8", sourceId); return; }
      const extracted = extractUsageSource(text, root.provider, sourceId);
      sources.push({ ...extracted, provider: root.provider, rootId: root.rootId, sourceId,
        physicalId: physicalId(expected), digest: hash(bytes), bytes });
      coverage.sourcesRead++;
    } catch {
      issue(root.rootId, "file-changed-or-unreadable", sourceId);
    }
  }

  async function walk(root: DiscoveryRoot, base: string, directory: string, expected: BigIntStats, depth: number): Promise<void> {
    if (halt) return;
    if (depth > limits.maxDepth) { issue(root.rootId, "depth-limit"); return; }
    try {
      if (!(await withinCanonical(directory))) throw new Error("noncanonical directory");
      const current = await lstat(directory, { bigint: true });
      if (!current.isDirectory() || !sameObject(current, expected)) throw new Error("directory changed");
      const dir = await opendir(directory, { bufferSize: 1 });
      try {
        while (!halt) {
          if (coverage.entriesInspected >= limits.maxEntries) { issue(root.rootId, "entry-limit"); halt = "entry-limit"; break; }
          const entry = await dir.read();
          if (!entry) break;
          coverage.entriesInspected++;
          const path = join(directory, entry.name);
          let st: BigIntStats;
          try {
            // lstat does not follow the final component; reject paths whose
            // parent was replaced before reading any descendant.
            if (!(await withinCanonical(directory))) throw new Error("directory replaced");
            const parent = await lstat(directory, { bigint: true });
            if (!parent.isDirectory() || !sameObject(parent, expected)) throw new Error("directory replaced");
            st = await lstat(path, { bigint: true });
          } catch {
            issue(root.rootId, "entry-unreadable"); continue;
          }
          if (entry.isSymbolicLink() || st.isSymbolicLink()) {
            issue(root.rootId, "symlink-skipped"); continue;
          }
          if (entry.isDirectory() !== st.isDirectory() || entry.isFile() !== st.isFile()) {
            issue(root.rootId, "entry-unreadable"); continue;
          }
          if (entry.isDirectory() && st.isDirectory()) {
            await walk(root, base, path, st, depth + 1); continue;
          }
          if (entry.name.endsWith(".jsonl")) {
            if (!entry.isFile() || !st.isFile()) { issue(root.rootId, "not-regular-file"); continue; }
            await readSource(root, base, path, st);
          }
        }
      } finally {
        await dir.close();
      }
      // Reject ordinary directory replacement/membership changes observed
      // while scanning. Existing proved events are still partial evidence.
      const final = await lstat(directory, { bigint: true });
      if (!final.isDirectory() || !sameVersion(final, current) || !(await withinCanonical(directory))) {
        issue(root.rootId, "directory-changed-or-unreadable");
      }
    } catch {
      issue(root.rootId, "directory-changed-or-unreadable");
    }
  }

  for (const root of roots) {
    if (halt) { issue(root.rootId, halt); continue; }
    const base = resolve(root.directory);
    let expected: BigIntStats;
    try {
      expected = await lstat(base, { bigint: true });
      if (!expected.isDirectory() || !(await withinCanonical(base))) throw new Error("noncanonical root");
    } catch {
      issue(root.rootId, "root-invalid-or-unreadable"); continue;
    }
    await walk(root, base, base, expected, 0);
  }

  // Deduplicate only verified full-file content for complete, known session
  // identities and the same provider. Byte equality is checked in addition to
  // the digest. Group any remaining overlapping session fragments as pending.
  sources.sort((a, b) => a.sourceId < b.sourceId ? -1 : a.sourceId > b.sourceId ? 1 : 0);
  const ambiguousPhysical = new Set<string>();
  const changedPhysical = new Set<string>();
  const physicalFirst = new Map<string, Source>();
  for (const source of sources) {
    const first = physicalFirst.get(source.physicalId);
    if (!first) { physicalFirst.set(source.physicalId, source); continue; }
    if (first.provider !== source.provider) ambiguousPhysical.add(source.physicalId);
    if (first.digest !== source.digest || !first.bytes.equals(source.bytes)) changedPhysical.add(source.physicalId);
  }
  const unsafePhysical = (source: Source) => ambiguousPhysical.has(source.physicalId) || changedPhysical.has(source.physicalId);
  const byContent = new Map<string, Source[]>();
  const canonical: Source[] = [];
  for (const source of sources) {
    const key = JSON.stringify([source.provider, source.sessionIds, source.digest, source.bytes.length]);
    const candidates = byContent.get(key) ?? [];
    if (!unsafePhysical(source) && source.identityComplete &&
        candidates.some(other => other.identityComplete && !unsafePhysical(other) &&
          other.bytes.equals(source.bytes))) {
      coverage.exactDuplicateSources++;
      continue;
    }
    candidates.push(source); byContent.set(key, candidates); canonical.push(source);
  }
  coverage.canonicalSources = canonical.length;
  const sessionKey = (provider: Provider, sessionId: string): string => JSON.stringify([provider, sessionId]);
  const owners = new Map<string, Set<string>>();
  for (const source of canonical) {
    for (const sid of source.sessionIds) {
      const key = sessionKey(source.provider, sid), set = owners.get(key) ?? new Set<string>();
      set.add(source.sourceId); owners.set(key, set);
    }
  }

  const data: ExtractedUsage = { events: [], unresolved: [] };
  const ambiguous = new Set<string>();
  for (const source of canonical) {
    data.unresolved.push(...source.data.unresolved);
    const evidence = { provider: source.provider, sourceId: source.sourceId, line: 0 };
    if (ambiguousPhysical.has(source.physicalId)) {
      data.unresolved.push({ evidence, reason: "conflicting-source-providers" });
      ambiguous.add(source.sourceId); continue;
    }
    if (changedPhysical.has(source.physicalId)) {
      data.unresolved.push({ evidence, reason: "conflicting-source-versions" });
      ambiguous.add(source.sourceId); continue;
    }
    if (!source.identityComplete) {
      data.unresolved.push({ evidence, reason: "unproved-source-session-identity" });
      ambiguous.add(source.sourceId); continue;
    }
    const overlaps = new Set(source.sessionIds.filter(sid => (owners.get(sessionKey(source.provider, sid))?.size ?? 0) > 1));
    for (const sid of overlaps) {
      data.unresolved.push({ evidence: { ...evidence, sessionId: sid }, reason: "overlapping-session-sources" });
      ambiguous.add(source.sourceId);
    }
    for (const event of source.data.events) {
      if (!event.evidence.sessionId || overlaps.has(event.evidence.sessionId)) continue;
      data.events.push(event);
    }
  }
  coverage.ambiguousSources = ambiguous.size;
  coverage.attributionComplete = data.unresolved.length === 0;
  coverage.complete = coverage.scanComplete && coverage.attributionComplete;
  return { data, coverage };
}

export function summarizeDiscoveredPeriod(discovered: DiscoveredUsage, period: string, timeZone: string):
    { summary: PeriodUsage; coverage: DiscoveryCoverage } {
  const summary = summarizePeriod(discovered.data, period, timeZone);
  const attributionComplete = discovered.coverage.attributionComplete && summary.unresolved.length === 0;
  const coverage: DiscoveryCoverage = { ...discovered.coverage, scope: "local-period", attributionComplete,
    complete: discovered.coverage.scanComplete && attributionComplete };
  return { summary, coverage };
}
