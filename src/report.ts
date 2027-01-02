import type { AnalysisResult, RequestContext, TabReport } from './analyze.ts';
import {
  CATEGORIES,
  CATEGORY_LABELS,
  DIAGNOSTIC_EFFECTS,
  type Category,
  type LogicalRequest,
} from './types.ts';

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const c = {
  dim: (s: string) => (useColor ? `\x1b[2m${s}\x1b[0m` : s),
  bold: (s: string) => (useColor ? `\x1b[1m${s}\x1b[0m` : s),
  red: (s: string) => (useColor ? `\x1b[31m${s}\x1b[0m` : s),
  yellow: (s: string) => (useColor ? `\x1b[33m${s}\x1b[0m` : s),
  cyan: (s: string) => (useColor ? `\x1b[36m${s}\x1b[0m` : s),
};

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

export function formatBytes(n: number): string {
  if (n >= 1_048_576) return `${(n / 1_048_576).toFixed(1)}MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${n}B`;
}

function formatClock(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
}

function formatDuration(seconds: number | null): string {
  if (seconds === null) return '—';
  const s = Math.abs(seconds);
  if (s < 60) return `${s.toFixed(1)}s`;
  if (s < 3600) return `${(s / 60).toFixed(1)}m`;
  return `${(s / 3600).toFixed(1)}h`;
}

function formatHops(hops: number): string {
  return `${hops} hop${hops === 1 ? '' : 's'}`;
}

/**
 * Share of a category held by the requests ranked in it.
 *
 * Printed next to every ranking, because "top 10" on its own implies a
 * concentration that most windows do not have.
 */
export function topShare(result: AnalysisResult, cat: Category): number {
  const total = result.totals[cat].total;
  if (total <= 0) return 0;
  return result.rankings[cat].reduce((s, r) => s + r.counts[cat], 0) / total;
}

/** Share of a category held by its single heaviest request. */
export function spikeShare(result: AnalysisResult, cat: Category): number {
  const total = result.totals[cat].total;
  const top = result.rankings[cat][0];
  if (total <= 0 || !top) return 0;
  return top.counts[cat] / total;
}

/**
 * Below this, nothing in the category stands out and a ranking of it is just
 * the top of a flat pile.
 *
 * A share of the whole ranking cannot decide this on its own: ten requests out
 * of twenty hold half a window however evenly it is spread. The heaviest
 * single request can, at any window size. The shape this tool was built on has
 * the diffuse categories topping out below two percent while cache-creation
 * puts eighteen percent in one request. Which category is which is measured
 * every run, never assumed: a window where output spikes must say so instead
 * of repeating what is usually true.
 */
export const SPIKE_SHARE = 0.1;

export function renderReport(result: AnalysisResult, opts: { top: number; titles?: boolean }): string {
  const out: string[] = [];
  const w = result.window;

  out.push('');
  out.push(c.bold('  ccspike') + c.dim('  ·  trailing analysis window'));
  out.push(
    c.dim(
      `  ${formatClock(w.since)} → ${formatClock(w.until)} UTC  (inclusive start, exclusive end)`,
    ),
  );
  out.push(
    c.dim(
      `  ${result.stats.requestsInWindow} logical requests in window · ${result.stats.filesScanned} transcripts scanned · ${result.stats.linesRead} lines`,
    ),
  );
  out.push('');

  if (result.stats.requestsInWindow === 0) {
    out.push(...renderEmpty(result));
    return out.join('\n');
  }

  // --- Category totals. Never summed. ---
  out.push(c.bold('  WINDOW TOTALS BY CATEGORY'));
  out.push(c.dim('  These are four separate meters. They bill differently and are never added up.'));
  out.push('');
  out.push(
    c.dim('    category         total      requests   ungrouped   ambiguous(excl)'),
  );
  for (const cat of CATEGORIES) {
    const t = result.totals[cat];
    const amb =
      t.ambiguousRequests > 0
        ? c.yellow(`${t.ambiguousRequests} (${formatTokens(t.excludedTotal)})`)
        : c.dim('0');
    out.push(
      `    ${CATEGORY_LABELS[cat].padEnd(15)} ${formatTokens(t.total).padStart(9)}   ${String(
        t.includedRequests,
      ).padStart(8)}   ${String(t.ungroupedRequests).padStart(9)}   ${amb}`,
    );
  }
  out.push('');

  // --- Cache-creation bucket reconciliation ---
  const b = result.bucketSummary;
  const bucketTotal = result.totals.cacheCreation.total;
  out.push(c.bold('  CACHE-CREATION BUCKET RECONCILIATION'));
  out.push(
    `    5m ephemeral   ${formatTokens(b.ephemeral5m).padStart(9)}` +
      `    1h ephemeral   ${formatTokens(b.ephemeral1h).padStart(9)}`,
  );
  const unclassifiedLine = `    unclassified   ${formatTokens(b.unclassified).padStart(9)}`;
  out.push(
    b.unclassified > 0
      ? unclassifiedLine + c.dim('   (total minus the itemised buckets — surfaced, not discarded)')
      : unclassifiedLine,
  );
  if (b.overflow > 0) {
    out.push(
      c.red(
        `    ⚠ reconciliation: buckets EXCEED cache_creation_input_tokens by ${formatTokens(b.overflow)} across the window`,
      ),
    );
  }
  out.push(c.dim(`    reconciliation total ${formatTokens(bucketTotal)}`));
  out.push('');

  // --- Rankings, per category ---
  for (const cat of CATEGORIES) {
    const ranked = result.rankings[cat];
    if (ranked.length === 0) continue;
    const total = result.totals[cat].total;
    const share = topShare(result, cat);

    out.push(
      c.bold(`  TOP ${Math.min(opts.top, ranked.length)} BY ${CATEGORY_LABELS[cat].toUpperCase()}`) +
        c.dim(
          `   — ${(share * 100).toFixed(1)}% of window ${CATEGORY_LABELS[cat]}` +
            (spikeShare(result, cat) < SPIKE_SHARE ? ', diffuse: ranking not informative' : ''),
        ),
    );
    out.push('');
    ranked.forEach((r, i) => {
      const share = total > 0 ? (r.counts[cat] / total) * 100 : 0;
      const tab = result.tabs.get(r.sessionId);
      const title = tab?.title ?? r.sessionId.slice(0, 8);
      out.push(
        `   ${String(i + 1).padStart(2)}. ${c.cyan(formatTokens(r.counts[cat]).padStart(8))}  ` +
          `${share.toFixed(1).padStart(5)}%  ${c.dim(
            r.firstTimestamp ? formatClock(r.firstTimestamp).slice(11) : '—',
          )}  ${title}`,
      );
      const ctx = result.contexts.get(r.id);
      if (ctx) out.push(...renderContext(ctx, r, cat));
      out.push('');
    });
  }

  // --- Per tab ---
  if (result.perTab.length > 0) {
    out.push(c.bold('  PER TAB'));
    out.push(
      c.dim(
        opts.titles === false
          ? '  Tabs are named by the start of their session id, because --no-prompts hides the titles.'
          : '  Tabs are named by the title Claude Code generates, not by folder: several can share one.',
      ),
    );
    out.push('');
    const sorted = [...result.perTab].sort(
      (a, b2) => b2.counts.cacheCreation - a.counts.cacheCreation,
    );
    out.push(
      c.dim('    cache-create  cache-read     output      reqs   tab'),
    );
    for (const t of sorted) {
      out.push(
        `    ${formatTokens(t.counts.cacheCreation).padStart(11)}  ` +
          `${formatTokens(t.counts.cacheRead).padStart(10)}  ` +
          `${formatTokens(t.counts.output).padStart(9)}  ` +
          `${String(t.requestCount).padStart(8)}   ${renderTabTitle(t)}`,
      );
    }
    out.push('');
  }

  // --- Diagnostics ---
  out.push(...renderDiagnostics(result));

  out.push(
    c.dim(
      '  Everything above is temporal context, not causation. ccspike ranks and surrounds;\n' +
        '  it does not explain why a request was expensive.',
    ),
  );
  out.push('');

  return out.join('\n');
}

function renderTabTitle(t: TabReport): string {
  return t.titleSource === 'ai-title' ? t.title : `${t.title} ${c.dim(`(${t.titleSource})`)}`;
}

function renderContext(ctx: RequestContext, r: LogicalRequest, cat: Category): string[] {
  const lines: string[] = [];
  const indent = '        ';

  if (ctx.suppressed) {
    lines.push(indent + c.yellow('context suppressed (incompatible content variants)'));
    return lines;
  }

  const distance =
    ctx.hops !== null
      ? `${formatHops(ctx.hops)}, ${formatDuration(ctx.idleGapSeconds)}`
      : c.dim('no resolved ancestor');
  lines.push(indent + c.dim(`distance from ancestor: ${distance}`));

  if (ctx.prompt) {
    const src = ctx.prompt.source === 'history' ? ' (history.jsonl, session-matched)' : '';
    lines.push(indent + c.dim(`nearest prompt${src}: `) + `"${ctx.prompt.text}"`);
  }

  if (ctx.ancestorToolUses.length > 0) {
    const names = ctx.ancestorToolUses
      .slice(0, 6)
      .map((t) => `${t.name}(${formatBytes(t.inputBytes)})`)
      .join(', ');
    lines.push(indent + c.dim('ancestor tool calls: ') + names);
  }

  if (ctx.precedingToolResults.length > 0) {
    const top = ctx.precedingToolResults.slice(0, 3);
    const sum = ctx.precedingToolResults.reduce((s, t) => s + t.bytes, 0);
    lines.push(
      indent +
        c.dim('preceding tool_result payloads: ') +
        `${formatBytes(sum)} across ${ctx.precedingToolResults.length}` +
        c.dim(` (largest ${top.map((t) => formatBytes(t.bytes)).join(', ')})`),
    );
  }

  if (cat === 'cacheCreation' && r.buckets.unclassified > 0) {
    lines.push(
      indent + c.dim(`buckets: 5m ${formatTokens(r.buckets.ephemeral5m)}, 1h ${formatTokens(r.buckets.ephemeral1h)}, unclassified ${formatTokens(r.buckets.unclassified)}`),
    );
  }

  const notable = r.diagnostics.filter((d) => !DIAGNOSTIC_EFFECTS[d].benign);
  if (notable.length > 0) {
    lines.push(indent + c.yellow(`diagnostics: ${notable.join(', ')}`));
  }

  return lines;
}

function renderDiagnostics(result: AnalysisResult): string[] {
  const lines: string[] = [];
  const counts = new Map<string, number>();
  for (const d of result.diagnostics) counts.set(d.code, (counts.get(d.code) ?? 0) + 1);
  if (counts.size === 0) {
    lines.push(c.bold('  DIAGNOSTICS') + c.dim('  — none'));
    lines.push('');
    return lines;
  }

  lines.push(c.bold('  DIAGNOSTICS'));
  lines.push(
    c.dim(
      '  Accounting validity is separate from contextualization validity: most anomalies\n' +
        '  do not invalidate an observed usage count, so their tokens stay in the totals.',
    ),
  );
  lines.push('');
  const ordered = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  for (const [code, n] of ordered) {
    const eff = DIAGNOSTIC_EFFECTS[code as keyof typeof DIAGNOSTIC_EFFECTS];
    const effects: string[] = [];
    if (eff.excludesUsage) effects.push(c.red('usage EXCLUDED'));
    if (eff.suppressesMetadata) effects.push('metadata suppressed');
    if (eff.suppressesContext) effects.push('context suppressed');
    if (eff.suppressesTransition) effects.push('transition suppressed');
    if (effects.length === 0) effects.push('flagged only');
    const label = eff.benign ? c.dim(code) : code;
    lines.push(`    ${String(n).padStart(5)}  ${label.padEnd(30)} ${c.dim(effects.join(' · '))}`);
  }
  lines.push('');
  return lines;
}

/**
 * The compact view — the default.
 *
 * The full report prints a ranking per category, but only cache-creation ever
 * concentrates: on live windows its top-10 share runs 34–79% while raw input
 * and cache-read sit near 1–4% with every row tied at the same value. Roughly
 * ninety lines of tied rows above the one section worth reading is not honest
 * output, it is padding. So the compact view leads with per-tab cache-creation
 * and states plainly that the other categories are diffuse.
 *
 * Nothing is hidden — every number remains in --full and --json.
 */
export function renderCompact(result: AnalysisResult, opts: { command?: string } = {}): string {
  const command = opts.command ?? 'ccspike';
  const out: string[] = [];
  const cc = result.totals.cacheCreation.total;
  const hours = (result.window.until - result.window.since) / 3_600_000;

  out.push('');
  out.push(
    `  ${c.bold('ccspike')}${c.dim(` · trailing ${trimNum(hours)}h · ${result.stats.requestsInWindow} requests · ${result.perTab.length} tab${result.perTab.length === 1 ? '' : 's'}`)}`,
  );
  out.push('');

  if (result.stats.requestsInWindow === 0) {
    out.push(...renderEmpty(result));
    return out.join('\n');
  }

  // --- Per-tab cache-creation: the one table worth glancing at. ---
  const ccRanked = result.rankings.cacheCreation.length;
  out.push(
    `  ${c.bold('CACHE-CREATION')}  ${c.cyan(formatTokens(cc))}` +
      (ccRanked > 0
        ? c.dim(
            `   top ${ccRanked} requests ${(topShare(result, 'cacheCreation') * 100).toFixed(0)}%` +
              (spikeShare(result, 'cacheCreation') < SPIKE_SHARE ? ', nothing stands out' : ''),
          )
        : ''),
  );
  const tabs = [...result.perTab].sort((a, b) => b.counts.cacheCreation - a.counts.cacheCreation);
  for (const t of tabs) {
    const share = cc > 0 ? (t.counts.cacheCreation / cc) * 100 : 0;
    out.push(
      `    ${formatTokens(t.counts.cacheCreation).padStart(8)}  ${`${share.toFixed(0)}%`.padStart(4)}  ` +
        `${truncate(t.title, 42).padEnd(42)} ${c.dim(`${t.requestCount} req`)}`,
    );
  }
  out.push('');

  // --- The single heaviest request, with just enough context to recognise it. ---
  const top = result.rankings.cacheCreation[0];
  if (top) {
    const ctx = result.contexts.get(top.id);
    const tab = result.tabs.get(top.sessionId);
    const share = cc > 0 ? (top.counts.cacheCreation / cc) * 100 : 0;
    out.push(`  ${c.bold('HEAVIEST SINGLE REQUEST')}`);
    out.push(
      `    ${c.cyan(formatTokens(top.counts.cacheCreation))}  ${share.toFixed(0)}%  ` +
        `${c.dim(top.firstTimestamp ? formatClock(top.firstTimestamp).slice(11) : '—')}  ` +
        `${truncate(tab?.title ?? top.sessionId.slice(0, 8), 38)}`,
    );
    if (ctx?.prompt) out.push(`    ${c.dim('prompt:')} "${truncate(ctx.prompt.text, 64)}"`);
    if (ctx?.hops !== null && ctx?.hops !== undefined) {
      out.push(
        c.dim(`    ${formatHops(ctx.hops)}, ${formatDuration(ctx.idleGapSeconds)} from its ancestor`),
      );
    }
    out.push('');
  }

  // --- The other three categories. Which of them is diffuse is measured here,
  // not assumed: usually all three are, but a window where one concentrates
  // must say so instead of repeating the usual case. ---
  const diffuse: string[] = [];
  const concentrated: string[] = [];
  for (const cat of CATEGORIES) {
    if (cat === 'cacheCreation') continue;
    const t = result.totals[cat];
    const ranked = result.rankings[cat];
    if (t.total === 0) {
      diffuse.push(`${CATEGORY_LABELS[cat]} 0`);
      continue;
    }
    const entry =
      `${CATEGORY_LABELS[cat]} ${formatTokens(t.total)} ` +
      c.dim(`(top-${ranked.length} ${(topShare(result, cat) * 100).toFixed(0)}%)`);
    (spikeShare(result, cat) >= SPIKE_SHARE ? concentrated : diffuse).push(entry);
  }
  if (diffuse.length > 0) {
    out.push(c.dim('  diffuse, ranking not informative:  ') + diffuse.join(c.dim(' · ')));
  }
  if (concentrated.length > 0) {
    out.push(c.yellow('  also concentrated, see --full:  ') + concentrated.join(c.dim(' · ')));
  }

  const notable = result.diagnostics.filter((d) => !DIAGNOSTIC_EFFECTS[d.code].benign);
  if (notable.length > 0) {
    out.push(c.yellow(`  ${notable.length} diagnostic${notable.length === 1 ? '' : 's'}`) + c.dim(' — see --full'));
  }
  out.push(c.dim(`  ${command} --full for per-request detail`));
  out.push('');

  return out.join('\n');
}

/**
 * Why the window came back empty.
 *
 * "No requests in this window" is the same sentence for a machine that has
 * never run Claude Code, for a mistyped `--config-dir`, and for a real corpus
 * that is simply older than five hours. Only the last one wants a wider
 * window, so the report says which case this is and names the next command.
 */
function renderEmpty(result: AnalysisResult): string[] {
  const out = [c.dim('  No requests in this window.'), ''];
  const corpus = result.corpus;
  if (!corpus) return [...out];

  if (!corpus.rootExists) {
    out.push(`  Nothing at ${corpus.root}`);
    out.push(
      c.dim('  Claude Code keeps its transcripts there. Point at another copy with'),
      c.dim('  --config-dir <dir>, or set CLAUDE_CONFIG_DIR.'),
    );
  } else if (corpus.transcripts === 0) {
    out.push(`  No transcripts under ${corpus.projects}`);
    out.push(
      c.dim('  That directory fills up as Claude Code runs. ccspike reads it and'),
      c.dim('  never writes to it.'),
    );
  } else {
    const newest = corpus.newestMtimeMs!;
    out.push(
      `  ${corpus.transcripts} transcript${corpus.transcripts === 1 ? '' : 's'} under ${corpus.projects},` +
        ` newest written ${formatClock(newest)} UTC.`,
    );
    out.push(
      newest >= result.window.until
        ? c.dim('  That is after this window ended. Drop --until, or move it later.')
        : c.dim(`  The window started ${formatClock(result.window.since)} UTC. Widen it: --since ${suggestSince(newest, result.window.until)}`),
    );
  }

  out.push('');
  return out;
}

/** A `--since` that would reach the newest transcript, rounded up. */
export function suggestSince(newestMtimeMs: number, until: number): string {
  const hours = (until - newestMtimeMs) / 3_600_000;
  if (hours <= 24) return `${Math.max(1, Math.ceil(hours))}h`;
  return `${Math.ceil(hours / 24)}d`;
}

/**
 * The minimum needed to draw a status line.
 *
 * This is what gets cached, NOT the rendered string: the line contains a
 * "here" figure that differs per tab, and with 15–17 concurrent tabs sharing
 * one cache a pre-rendered string would show every tab the first tab's number.
 */
export interface StatusSnapshot {
  computedAt: number;
  windowHours: number;
  cacheCreationTotal: number;
  requestCount: number;
  tabs: { sessionId: string; title: string; cacheCreation: number; requestCount: number }[];
}

export function toStatusSnapshot(result: AnalysisResult, computedAt: number): StatusSnapshot {
  return {
    computedAt,
    windowHours: (result.window.until - result.window.since) / 3_600_000,
    cacheCreationTotal: result.totals.cacheCreation.total,
    requestCount: result.stats.requestsInWindow,
    tabs: result.perTab
      .map((t) => ({
        sessionId: t.sessionId,
        title: t.title,
        cacheCreation: t.counts.cacheCreation,
        requestCount: t.requestCount,
      }))
      .sort((a, b) => b.cacheCreation - a.cacheCreation),
  };
}

const STATUS_SEP = ' · ';
/** Below this, a tab title is unrecognisable and the clause is not worth its width. */
const MIN_TITLE = 6;
const MAX_TITLE = 28;

/**
 * A single line, sized for a status bar. No trailing newline, no ANSI — the
 * host decides styling, and a colour code leaking into a status bar is worse
 * than plain text.
 *
 * `maxWidth` is a hard character budget. There is no single right format,
 * because every user pairs this with a different status line in a different
 * terminal: what fits next to a bare prompt overflows next to a HUD that
 * already spends ninety columns. So the line is assembled from clauses in
 * priority order and degrades to fit whatever room it is given, rather than
 * committing to one layout that is wrong for most people.
 *
 * Priority, least valuable dropped first:
 *   3. total  — often duplicated by whatever status line you already run
 *   2. here   — your tab's share, meaningless if you are not in a tracked tab
 *   1. top    — which tab is actually responsible; the reason the tool exists
 *
 * `sessionId` marks which tab is asking. Claude Code hands the status-line
 * command a JSON blob on stdin containing it.
 */
export function renderStatusLine(
  snap: StatusSnapshot,
  sessionId: string | null,
  maxWidth?: number,
): string {
  // ABSENT means unconstrained. ZERO means there is no room left — usually
  // because a composing wrapper measured an existing status line that already
  // filled the row. Conflating the two prints a full-width segment into a bar
  // with nothing left in it, which is exactly the overflow this is meant to
  // prevent.
  const budget = maxWidth === undefined ? Infinity : Math.max(0, maxWidth);
  if (budget === 0) return '';

  if (snap.requestCount === 0) {
    const empty = `cc 0/${trimNum(snap.windowHours)}h`;
    return empty.length <= budget ? empty : '';
  }

  const total = `cc ${formatTokens(snap.cacheCreationTotal)}/${trimNum(snap.windowHours)}h`;

  const hereTab = sessionId ? snap.tabs.find((t) => t.sessionId === sessionId) : undefined;
  const here = hereTab
    ? `here ${formatTokens(hereTab.cacheCreation)} ${
        snap.cacheCreationTotal > 0
          ? Math.round((hereTab.cacheCreation / snap.cacheCreationTotal) * 100)
          : 0
      }%`
    : null;

  // Naming the heaviest tab only helps when it is not the one you are in.
  const worst = snap.tabs[0];
  const showTop = worst !== undefined && worst.sessionId !== sessionId;

  // Richest first. Each entry is the fixed clauses plus whether `top` is included;
  // `top` is elastic because its tab title can be truncated to fit.
  const ladder: { fixed: string[]; withTop: boolean }[] = [
    { fixed: [total, ...(here ? [here] : [])], withTop: showTop },
    { fixed: here ? [here] : [total], withTop: showTop },
    { fixed: [], withTop: showTop },
    { fixed: here ? [here] : [total], withTop: false },
    { fixed: [total], withTop: false },
  ];

  for (const rung of ladder) {
    const line = assemble(rung.fixed, rung.withTop ? worst : undefined, budget);
    if (line !== null) return line;
  }
  return '';
}

/**
 * Fit `fixed` clauses plus an optional `top` clause into `budget`, spending any
 * leftover room on a longer tab title rather than leaving it unused.
 */
function assemble(
  fixed: string[],
  worst: StatusSnapshot['tabs'][number] | undefined,
  budget: number,
): string | null {
  if (!worst) {
    if (fixed.length === 0) return null;
    const line = fixed.join(STATUS_SEP);
    return line.length <= budget ? line : null;
  }

  const tokens = formatTokens(worst.cacheCreation);
  const prefix = fixed.length ? fixed.join(STATUS_SEP) + STATUS_SEP : '';
  // "top " + title + " " + tokens
  const overhead = prefix.length + 4 + 1 + tokens.length;
  const room = budget === Infinity ? MAX_TITLE : budget - overhead;
  if (room < MIN_TITLE) return null;

  const titleWidth = Math.min(MAX_TITLE, Math.floor(room), worst.title.length);
  return `${prefix}top ${truncate(worst.title, titleWidth)} ${tokens}`;
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function trimNum(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

export function toJson(result: AnalysisResult, opts: { includePrompts: boolean }): unknown {
  return {
    schema: 'ccspike/v1',
    window: {
      since: new Date(result.window.since).toISOString(),
      until: new Date(result.window.until).toISOString(),
      boundaries: 'inclusive-start, exclusive-end',
      note: 'trailing analysis window; NOT a reproduction of the Anthropic usage block',
    },
    stats: result.stats,
    totalsByCategory: Object.fromEntries(
      CATEGORIES.map((cat) => [
        cat,
        {
          label: CATEGORY_LABELS[cat],
          total: result.totals[cat].total,
          includedRequests: result.totals[cat].includedRequests,
          ungroupedRequests: result.totals[cat].ungroupedRequests,
          ambiguousRequests: result.totals[cat].ambiguousRequests,
          excludedTotal: result.totals[cat].excludedTotal,
        },
      ]),
    ),
    cacheCreationBuckets: result.bucketSummary,
    // Present only on an empty window, so a caller can tell "nothing here" from
    // "nothing recent". The paths are local and go the way of the prompts.
    corpus: result.corpus
      ? {
          ...result.corpus,
          root: opts.includePrompts ? result.corpus.root : redact(result.corpus.root),
          projects: opts.includePrompts ? result.corpus.projects : redact(result.corpus.projects),
        }
      : null,
    rankings: Object.fromEntries(
      CATEGORIES.map((cat) => [
        cat,
        result.rankings[cat].map((r) => serializeRequest(r, cat, result, opts.includePrompts)),
      ]),
    ),
    perTab: result.perTab.map((t) => ({
      sessionId: t.sessionId,
      title: opts.includePrompts ? t.title : redact(t.title),
      titleSource: t.titleSource,
      requestCount: t.requestCount,
      countsByCategory: t.counts,
    })),
    diagnostics: result.diagnostics.map((d) => ({
      code: d.code,
      logicalId: d.logicalId,
      detail: d.detail,
      effects: DIAGNOSTIC_EFFECTS[d.code],
    })),
  };
}

function serializeRequest(
  r: LogicalRequest,
  cat: Category,
  result: AnalysisResult,
  includePrompts: boolean,
) {
  const ctx = result.contexts.get(r.id);
  const tab = result.tabs.get(r.sessionId);
  return {
    id: r.id,
    sessionId: r.sessionId,
    requestId: r.requestId,
    tabTitle: includePrompts ? (tab?.title ?? null) : redact(tab?.title ?? ''),
    memberLineCount: r.memberUuids.length,
    category: cat,
    tokens: r.counts[cat],
    countsByCategory: r.counts,
    cacheCreationBuckets: r.buckets,
    eventTimestamp: r.firstTimestamp ? new Date(r.firstTimestamp).toISOString() : null,
    lastTimestamp: r.lastTimestamp ? new Date(r.lastTimestamp).toISOString() : null,
    model: r.model,
    stopReason: r.stopReason,
    accounting: r.accounting,
    diagnostics: r.diagnostics,
    temporalContext: ctx
      ? {
          note: 'temporal context, never cause',
          distance: { hops: ctx.hops, elapsedSeconds: ctx.idleGapSeconds },
          nearestPrompt: includePrompts && ctx.prompt ? ctx.prompt : null,
          ancestorToolUses: includePrompts ? ctx.ancestorToolUses : ctx.ancestorToolUses.map(withoutServer),
          precedingToolResultBytes: ctx.precedingToolResults.reduce((s, t) => s + t.bytes, 0),
          precedingToolResultCount: ctx.precedingToolResults.length,
          suppressed: ctx.suppressed,
        }
      : null,
  };
}

/**
 * The same result for a report that somebody else will read. Prompts go, titles and local paths
 * become something that says nothing, and the numbers stay. Tabs keep telling themselves apart.
 */
export function withoutPrompts(result: AnalysisResult): AnalysisResult {
  const name = (sessionId: string) => `tab ${sessionId.slice(0, 8)}`;
  return {
    ...result,
    corpus: result.corpus && { ...result.corpus, root: '(path hidden)', projects: '(path hidden)' },
    perTab: result.perTab.map((t) => ({ ...t, title: name(t.sessionId), titleSource: 'ai-title' })),
    tabs: new Map(
      [...result.tabs].map(([id, t]) => [id, { ...t, title: name(id), source: 'ai-title' as const }]),
    ),
    contexts: new Map(
      [...result.contexts].map(([id, { prompt: _, ...rest }]) => [
        id,
        { ...rest, ancestorToolUses: rest.ancestorToolUses.map(withoutServer) },
      ]),
    ),
  };
}

/** `mcp__acme__query` names the server somebody has set up, and that can be a client's. */
function withoutServer<T extends { name: string }>(use: T): T {
  return use.name.startsWith('mcp__') ? { ...use, name: 'mcp__(hidden)' } : use;
}

function redact(s: string): string {
  return s ? `[redacted ${s.length} chars]` : '';
}
