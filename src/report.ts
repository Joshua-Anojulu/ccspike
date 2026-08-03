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

export function renderReport(result: AnalysisResult, opts: { top: number }): string {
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
    const topShare = total > 0 ? ranked.reduce((s, r) => s + r.counts[cat], 0) / total : 0;

    out.push(
      c.bold(`  TOP ${Math.min(opts.top, ranked.length)} BY ${CATEGORY_LABELS[cat].toUpperCase()}`) +
        c.dim(
          `   — ${(topShare * 100).toFixed(1)}% of window ${CATEGORY_LABELS[cat]}`,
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
      c.dim('  Tab identity comes from the generated ai-title, not cwd — every tab shares one cwd.'),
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
      ? `${ctx.hops} hop${ctx.hops === 1 ? '' : 's'}, ${formatDuration(ctx.idleGapSeconds)}`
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
          ancestorToolUses: ctx.ancestorToolUses,
          precedingToolResultBytes: ctx.precedingToolResults.reduce((s, t) => s + t.bytes, 0),
          precedingToolResultCount: ctx.precedingToolResults.length,
          suppressed: ctx.suppressed,
        }
      : null,
  };
}

function redact(s: string): string {
  return s ? `[redacted ${s.length} chars]` : '';
}
