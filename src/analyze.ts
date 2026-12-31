import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  configDir,
  describeCorpus,
  discoverTranscripts,
  readEntries,
  type CorpusSummary,
} from './discover.ts';
import { contract, type ContractedGraph } from './graph.ts';
import { emptyIndex, type Index, indexEntry } from './parse.ts';
import { mergeRequests } from './merge.ts';
import {
  CATEGORIES,
  type AnalysisWindow,
  type Category,
  type CategoryTotal,
  type Diagnostic,
  type LogicalRequest,
  type TabIdentity,
  type ToolResultRef,
  type Transition,
  DIAGNOSTIC_EFFECTS,
} from './types.ts';

export interface AnalyzeOptions {
  window: AnalysisWindow;
  root?: string;
  /** How many requests to rank per category. */
  top: number;
  /** Correlate prompts from ~/.claude/history.jsonl (session-gated). */
  useHistory: boolean;
}

export interface RequestContext {
  /** Nearest user prompt, lineage-first. */
  prompt?: { text: string; source: 'lineage' | 'history'; hops: number | null };
  /** tool_result payloads on the path in from the ancestor. UTF-8 BYTES. */
  precedingToolResults: ToolResultRef[];
  /** Tool calls made by the ancestor request. */
  ancestorToolUses: { name: string; inputBytes: number }[];
  /** Seconds since the ancestor request's event timestamp. */
  idleGapSeconds: number | null;
  /** Lineage hops to the ancestor. Paired with elapsed seconds as "distance". */
  hops: number | null;
  /** True when a diagnostic suppressed this block. */
  suppressed: boolean;
}

export interface AnalysisResult {
  window: AnalysisWindow;
  totals: Record<Category, CategoryTotal>;
  /** Requests inside the window, all statuses. */
  requests: LogicalRequest[];
  rankings: Record<Category, LogicalRequest[]>;
  perTab: TabReport[];
  tabs: Map<string, TabIdentity>;
  contexts: Map<string, RequestContext>;
  transitions: Map<string, Transition>;
  diagnostics: Diagnostic[];
  bucketSummary: { ephemeral5m: number; ephemeral1h: number; unclassified: number; overflow: number };
  /**
   * Present only when the window held no requests, so the report can say which
   * kind of nothing this is. Building it costs a second directory walk, which
   * is why it is not built on the ordinary path.
   */
  corpus?: CorpusSummary;
  stats: {
    filesScanned: number;
    linesRead: number;
    unparseableLines: number;
    entriesIndexed: number;
    usageEntries: number;
    logicalRequests: number;
    requestsInWindow: number;
  };
}

export interface TabReport {
  sessionId: string;
  title: string;
  titleSource: TabIdentity['source'];
  counts: Record<Category, number>;
  requestCount: number;
  top: Record<Category, LogicalRequest | null>;
}

export async function analyze(opts: AnalyzeOptions): Promise<AnalysisResult> {
  const root = opts.root ?? configDir();

  // mtime prefilter only — a file last written before the window opened cannot
  // hold an in-window entry. Real windowing happens after merging.
  const files = await discoverTranscripts({ root, modifiedSince: opts.window.since });

  const index: Index = emptyIndex();
  const readStats = { lines: 0, unparseableLines: 0 };

  for (const f of files) {
    const fallbackSessionId = path.basename(f.filePath, '.jsonl');
    for await (const raw of readEntries(f.filePath, readStats)) {
      indexEntry(index, raw, fallbackSessionId);
    }
  }

  const { requests: allRequests, diagnostics: mergeDiagnostics } = mergeRequests(index.usageEntries);
  const graph: ContractedGraph = contract(index, allRequests);

  // --- Window filtering happens AFTER merging, on logical nodes. ---
  // A multi-line request can straddle a boundary; filtering raw lines first
  // would create partial nodes, false conflicts and lost edges. Each logical
  // request's event timestamp is its EARLIEST member timestamp, and boundaries
  // are inclusive-start, exclusive-end.
  const inWindow = allRequests.filter((r) => {
    if (r.firstTimestamp === null) return false;
    return r.firstTimestamp >= opts.window.since && r.firstTimestamp < opts.window.until;
  });

  const totals = computeTotals(inWindow);
  const rankings = computeRankings(inWindow, opts.top);
  const tabs = resolveTabIdentities(index, inWindow);
  const contexts = buildContexts(index, graph, inWindow, opts, root);
  const perTab = computePerTab(inWindow, tabs);

  const bucketSummary = { ephemeral5m: 0, ephemeral1h: 0, unclassified: 0, overflow: 0 };
  for (const r of inWindow) {
    if (r.accounting === 'excluded-ambiguous') continue;
    bucketSummary.ephemeral5m += r.buckets.ephemeral5m;
    bucketSummary.ephemeral1h += r.buckets.ephemeral1h;
    bucketSummary.unclassified += r.buckets.unclassified;
    bucketSummary.overflow += r.buckets.overflow;
  }

  const windowIds = new Set(inWindow.map((r) => r.id));
  const diagnostics = [...mergeDiagnostics, ...graph.diagnostics].filter((d) =>
    windowIds.has(d.logicalId),
  );

  return {
    window: opts.window,
    totals,
    requests: inWindow,
    rankings,
    perTab,
    tabs,
    contexts: await contexts,
    transitions: graph.transitions,
    diagnostics,
    bucketSummary,
    corpus: inWindow.length === 0 ? await describeCorpus(root) : undefined,
    stats: {
      filesScanned: files.length,
      linesRead: readStats.lines,
      unparseableLines: readStats.unparseableLines,
      entriesIndexed: index.lineage.size,
      usageEntries: index.usageEntries.length,
      logicalRequests: allRequests.length,
      requestsInWindow: inWindow.length,
    },
  };
}

/**
 * Per-category totals with explicit included / excluded / ambiguous counts, so
 * the accounting is never silently incomplete.
 */
export function computeTotals(requests: LogicalRequest[]): Record<Category, CategoryTotal> {
  const out = {} as Record<Category, CategoryTotal>;
  for (const cat of CATEGORIES) {
    let total = 0;
    let excludedTotal = 0;
    let included = 0;
    let ungrouped = 0;
    let ambiguous = 0;
    for (const r of requests) {
      const v = r.counts[cat];
      if (r.accounting === 'excluded-ambiguous') {
        ambiguous++;
        excludedTotal += v;
        continue;
      }
      total += v;
      if (r.accounting === 'included-ungrouped') ungrouped++;
      else included++;
    }
    out[cat] = {
      category: cat,
      total,
      includedRequests: included,
      ungroupedRequests: ungrouped,
      ambiguousRequests: ambiguous,
      excludedTotal,
    };
  }
  return out;
}

function computeRankings(requests: LogicalRequest[], top: number): Record<Category, LogicalRequest[]> {
  const out = {} as Record<Category, LogicalRequest[]>;
  const eligible = requests.filter((r) => r.accounting !== 'excluded-ambiguous');
  for (const cat of CATEGORIES) {
    out[cat] = [...eligible]
      .filter((r) => r.counts[cat] > 0)
      .sort((a, b) => b.counts[cat] - a.counts[cat] || (a.firstTimestamp ?? 0) - (b.firstTimestamp ?? 0))
      .slice(0, top);
  }
  return out;
}

/**
 * Tab identity from `ai-title`, falling back to first user message, then slug.
 *
 * `cwd` is deliberately unused: all 17 concurrent sessions report the same
 * directory, so the directory grouping other tools use collapses the entire
 * workload into a single bucket.
 */
export function resolveTabIdentities(
  index: Index,
  requests: LogicalRequest[],
): Map<string, TabIdentity> {
  const out = new Map<string, TabIdentity>();
  const sessions = new Set(requests.map((r) => r.sessionId));
  for (const sessionId of sessions) {
    const aiTitle = index.aiTitles.get(sessionId);
    if (aiTitle) {
      out.set(sessionId, { sessionId, title: aiTitle, source: 'ai-title' });
      continue;
    }
    const prompt = index.firstPrompts.get(sessionId);
    if (prompt) {
      out.set(sessionId, {
        sessionId,
        title: firstLine(prompt.text, 60),
        source: 'first-prompt',
      });
      continue;
    }
    out.set(sessionId, { sessionId, title: sessionId.slice(0, 8), source: 'slug' });
  }
  return out;
}

function firstLine(s: string, max: number): string {
  const line = s.split('\n').find((l) => l.trim()) ?? s;
  const t = line.trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function computePerTab(requests: LogicalRequest[], tabs: Map<string, TabIdentity>): TabReport[] {
  const bySession = new Map<string, LogicalRequest[]>();
  for (const r of requests) {
    if (r.accounting === 'excluded-ambiguous') continue;
    const arr = bySession.get(r.sessionId);
    if (arr) arr.push(r);
    else bySession.set(r.sessionId, [r]);
  }

  const reports: TabReport[] = [];
  for (const [sessionId, rs] of bySession) {
    const counts = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 } as Record<Category, number>;
    const top = { input: null, output: null, cacheRead: null, cacheCreation: null } as Record<
      Category,
      LogicalRequest | null
    >;
    for (const r of rs) {
      for (const cat of CATEGORIES) {
        counts[cat] += r.counts[cat];
        const cur = top[cat];
        if (!cur || r.counts[cat] > cur.counts[cat]) top[cat] = r;
      }
    }
    const id = tabs.get(sessionId);
    reports.push({
      sessionId,
      title: id?.title ?? sessionId.slice(0, 8),
      titleSource: id?.source ?? 'slug',
      counts,
      requestCount: rs.length,
      top,
    });
  }
  return reports;
}

/**
 * Assemble temporal context for each request.
 *
 * Every association here is TEMPORAL CONTEXT, never cause. Two causal
 * hypotheses were falsified before this tool existed — the largest observed
 * event had no preceding tool call and landed 36 seconds after the previous
 * request — so the report ranks and surrounds, and explains nothing.
 */
async function buildContexts(
  index: Index,
  graph: ContractedGraph,
  requests: LogicalRequest[],
  opts: AnalyzeOptions,
  root: string,
): Promise<Map<string, RequestContext>> {
  const historyBySession = opts.useHistory ? await loadHistory(root) : new Map();
  const out = new Map<string, RequestContext>();

  for (const r of requests) {
    const suppressed = r.diagnostics.some((d) => DIAGNOSTIC_EFFECTS[d].suppressesContext);
    const ctx: RequestContext = {
      precedingToolResults: [],
      ancestorToolUses: [],
      idleGapSeconds: null,
      hops: null,
      suppressed,
    };

    if (suppressed) {
      out.set(r.id, ctx);
      continue;
    }

    const transition = graph.transitions.get(r.id);
    if (transition) {
      ctx.hops = transition.hops;
      ctx.idleGapSeconds = transition.elapsedSeconds;
      const ancestor = graph.byId.get(transition.fromLogicalId);
      if (ancestor) {
        ctx.ancestorToolUses = ancestor.toolUses.map((t) => ({
          name: t.name,
          inputBytes: t.inputBytes,
        }));
      }
    }

    // tool_result payloads sitting on the path in from the ancestor.
    ctx.precedingToolResults = collectPrecedingToolResults(index, r);

    // --- Prompt correlation is LINEAGE-FIRST. ---
    const lineagePrompt = findLineagePrompt(index, r);
    if (lineagePrompt) {
      ctx.prompt = { text: firstLine(lineagePrompt.text, 160), source: 'lineage', hops: lineagePrompt.hops };
    } else if (opts.useHistory) {
      // history.jsonl is used ONLY where the entry carries a matching
      // sessionId. With 15–17 concurrent tabs, temporal proximity alone would
      // routinely attach another tab's prompt.
      const candidates = historyBySession.get(r.sessionId);
      if (candidates && r.firstTimestamp !== null) {
        let best: { timestamp: number; display: string } | null = null;
        for (const h of candidates) {
          if (h.timestamp > r.firstTimestamp) continue;
          if (!best || h.timestamp > best.timestamp) best = h;
        }
        if (best) ctx.prompt = { text: firstLine(best.display, 160), source: 'history', hops: null };
      }
    }

    out.set(r.id, ctx);
  }

  return out;
}

function collectPrecedingToolResults(index: Index, r: LogicalRequest): ToolResultRef[] {
  const results: ToolResultRef[] = [];
  const members = new Set(r.memberUuids);
  const visited = new Set<string>();

  for (const uuid of r.memberUuids) {
    let cur = index.lineage.get(uuid)?.parentUuid ?? null;
    let steps = 0;
    while (cur !== null && steps < 20) {
      if (visited.has(cur) || members.has(cur)) break;
      visited.add(cur);
      const node = index.lineage.get(cur);
      if (!node) break;
      if (node.logicalId !== undefined && node.logicalId !== r.id) break; // reached the ancestor request
      const ctx = index.context.get(cur);
      if (ctx?.toolResults) results.push(...ctx.toolResults);
      cur = node.parentUuid;
      steps++;
    }
  }

  return results.sort((a, b) => b.bytes - a.bytes);
}

function findLineagePrompt(
  index: Index,
  r: LogicalRequest,
): { text: string; hops: number } | null {
  const visited = new Set<string>();
  for (const uuid of r.memberUuids) {
    let cur = index.lineage.get(uuid)?.parentUuid ?? null;
    let hops = 1;
    while (cur !== null && hops < 60) {
      if (visited.has(cur)) break;
      visited.add(cur);
      const node = index.lineage.get(cur);
      if (!node) break;
      const ctx = index.context.get(cur);
      if (ctx?.promptText) return { text: ctx.promptText, hops };
      cur = node.parentUuid;
      hops++;
    }
  }
  return null;
}

interface HistoryEntry {
  timestamp: number;
  display: string;
}

async function loadHistory(root: string): Promise<Map<string, HistoryEntry[]>> {
  const out = new Map<string, HistoryEntry[]>();
  let text: string;
  try {
    text = await fs.readFile(path.join(root, 'history.jsonl'), 'utf8');
  } catch {
    return out;
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const o = JSON.parse(line) as Record<string, unknown>;
      const sessionId = o.sessionId;
      const timestamp = o.timestamp;
      const display = o.display;
      // Session gate: an entry without a sessionId is unusable, full stop.
      if (typeof sessionId !== 'string' || typeof timestamp !== 'number') continue;
      if (typeof display !== 'string' || !display.trim()) continue;
      const arr = out.get(sessionId);
      if (arr) arr.push({ timestamp, display });
      else out.set(sessionId, [{ timestamp, display }]);
    } catch {
      /* skip */
    }
  }
  return out;
}
