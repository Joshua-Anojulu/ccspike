import type { UsageEntry } from './parse.ts';
import type {
  CacheCreationBuckets,
  CategoryCounts,
  Diagnostic,
  DiagnosticCode,
  LogicalRequest,
  RawUsage,
  ToolUseRef,
} from './types.ts';

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

export function countsFromUsage(u: RawUsage): CategoryCounts {
  return {
    input: num(u.input_tokens),
    output: num(u.output_tokens),
    cacheRead: num(u.cache_read_input_tokens),
    cacheCreation: num(u.cache_creation_input_tokens),
  };
}

/**
 * Reconcile the cache-creation buckets without double counting.
 *
 * `cache_creation_input_tokens` is the reconciliation total; the 5m and 1h
 * ephemeral counts are its breakdown. Where they do not sum, the difference is
 * exposed as *unclassified creation* rather than discarded.
 *
 * Binding implementer note from review: if the buckets EXCEED the total, emit a
 * reconciliation diagnostic — never report a negative "unclassified" value.
 */
export function reconcileBuckets(u: RawUsage): CacheCreationBuckets {
  const total = num(u.cache_creation_input_tokens);
  const cc = u.cache_creation ?? {};
  const b5 = num(cc.ephemeral_5m_input_tokens);
  const b1 = num(cc.ephemeral_1h_input_tokens);
  const sum = b5 + b1;
  return {
    ephemeral5m: b5,
    ephemeral1h: b1,
    unclassified: Math.max(0, total - sum),
    overflow: Math.max(0, sum - total),
  };
}

/** Stable comparison of the four billed categories across member lines. */
function usageKey(u: RawUsage): string {
  const c = countsFromUsage(u);
  const b = reconcileBuckets(u);
  return [c.input, c.output, c.cacheRead, c.cacheCreation, b.ephemeral5m, b.ephemeral1h].join('|');
}

/**
 * Deterministic canonical snapshot selection for text/thinking blocks.
 *
 * These blocks carry no stable ids, so a generic union is not available. The
 * rule is strict prefix extension, longest snapshot wins; any variant that is
 * NOT a prefix of the winner is incompatible and sends context to diagnostics.
 *
 * Only called where an output path genuinely needs a canonical snapshot.
 */
export function selectCanonicalText(variants: string[]): {
  winner: string | null;
  incompatible: string[];
} {
  const nonEmpty = variants.filter((v) => v.length > 0);
  if (nonEmpty.length === 0) return { winner: null, incompatible: [] };
  const sorted = [...nonEmpty].sort((a, b) => b.length - a.length);
  const winner = sorted[0]!;
  const incompatible = sorted.slice(1).filter((v) => !winner.startsWith(v));
  return { winner, incompatible };
}

export interface MergeResult {
  requests: LogicalRequest[];
  diagnostics: Diagnostic[];
}

/**
 * Group usage-bearing entries into logical requests and merge member lines by
 * explicit field rules — never a generic union.
 *
 * Dedupe key is (sessionId, requestId). `uuid` is NOT a fallback: measured,
 * 7,571 distinct uuids across 7,829 lines collapses almost nothing.
 */
export function mergeRequests(entries: UsageEntry[]): MergeResult {
  const groups = new Map<string, UsageEntry[]>();
  const diagnostics: Diagnostic[] = [];

  for (const e of entries) {
    // A line lacking requestId is NOT dropped. It is carried as an explicitly
    // ungrouped, possibly-duplicate request so accounting is never silently
    // incomplete.
    const id = e.requestId ? `${e.sessionId} ${e.requestId}` : `ungrouped:${e.uuid}`;
    const bucket = groups.get(id);
    if (bucket) bucket.push(e);
    else groups.set(id, [e]);
  }

  const requests: LogicalRequest[] = [];

  for (const [id, members] of groups) {
    const first = members[0]!;
    const codes = new Set<DiagnosticCode>();
    const ungrouped = first.requestId === null;

    if (ungrouped) {
      codes.add('missing-request-id');
      diagnostics.push({
        code: 'missing-request-id',
        logicalId: id,
        detail: `entry ${first.uuid} has no requestId; carried ungrouped and flagged possibly-duplicate`,
      });
    }

    // --- usage: must be identical across members. Conflict is a diagnostic,
    //     never silently resolved. ---
    const keys = new Set(members.map((m) => usageKey(m.usage)));
    const usageConflict = keys.size > 1;
    if (usageConflict) {
      codes.add('usage-conflict');
      diagnostics.push({
        code: 'usage-conflict',
        logicalId: id,
        detail: `${keys.size} distinct usage vectors across ${members.length} member lines: ${[...keys].join(' vs ')}`,
      });
    }

    const counts = countsFromUsage(first.usage);
    const buckets = reconcileBuckets(first.usage);

    if (buckets.overflow > 0) {
      codes.add('cache-bucket-overflow');
      diagnostics.push({
        code: 'cache-bucket-overflow',
        logicalId: id,
        detail: `ephemeral buckets (${buckets.ephemeral5m} + ${buckets.ephemeral1h}) exceed cache_creation_input_tokens (${counts.cacheCreation}) by ${buckets.overflow}`,
      });
    }

    // --- model / stop_reason: must agree; disagreement suppresses metadata
    //     but retains the usage. ---
    const models = new Set(members.map((m) => m.model).filter((m): m is string => !!m));
    let model: string | null = models.size === 1 ? [...models][0]! : null;
    if (models.size > 1) {
      codes.add('model-disagreement');
      model = null;
      diagnostics.push({
        code: 'model-disagreement',
        logicalId: id,
        detail: `members disagree on model: ${[...models].join(', ')}`,
      });
    }

    const stops = new Set(members.map((m) => m.stopReason).filter((s): s is string => !!s));
    let stopReason: string | null = stops.size === 1 ? [...stops][0]! : null;
    if (stops.size > 1) {
      codes.add('stop-reason-disagreement');
      stopReason = null;
      diagnostics.push({
        code: 'stop-reason-disagreement',
        logicalId: id,
        detail: `members disagree on stop_reason: ${[...stops].join(', ')}`,
      });
    }

    // --- tool_use: extracted DIRECTLY from all member lines, keyed by id.
    //     Reporting needs tool names and ids, so this must not be gated on
    //     solving general content merging. ---
    const toolMap = new Map<string, ToolUseRef>();
    for (const m of members) {
      for (const t of m.toolUses) {
        const key = t.id || `${t.name}:${t.inputBytes}`;
        const prev = toolMap.get(key);
        // Same id across members: keep the largest observed input payload.
        if (!prev || t.inputBytes > prev.inputBytes) toolMap.set(key, t);
      }
    }

    // --- text/thinking: retained as-is. The canonical-snapshot rule only runs
    //     to detect incompatibility; no output path in v1 needs the winner. ---
    if (members.length > 1) {
      const blockCount = Math.max(...members.map((m) => m.textBlocks.length));
      for (let i = 0; i < blockCount; i++) {
        const variants = members
          .map((m) => m.textBlocks[i])
          .filter((v): v is string => typeof v === 'string');
        if (variants.length < 2) continue;
        const { incompatible } = selectCanonicalText(variants);
        if (incompatible.length > 0) {
          codes.add('content-variant-incompatible');
          diagnostics.push({
            code: 'content-variant-incompatible',
            logicalId: id,
            detail: `block ${i}: ${incompatible.length} variant(s) are not a prefix of the longest snapshot; context suppressed`,
          });
          break;
        }
      }
    }

    // --- timestamp: retain first and last; never average. ---
    const times = members
      .map((m) => m.timestamp)
      .filter((t): t is number => typeof t === 'number');
    const firstTimestamp = times.length ? Math.min(...times) : null;
    const lastTimestamp = times.length ? Math.max(...times) : null;

    const accounting = usageConflict
      ? 'excluded-ambiguous'
      : ungrouped
        ? 'included-ungrouped'
        : 'included';

    requests.push({
      id,
      sessionId: first.sessionId,
      requestId: first.requestId,
      memberUuids: members.map((m) => m.uuid),
      counts,
      buckets,
      firstTimestamp,
      lastTimestamp,
      model,
      stopReason,
      toolUses: [...toolMap.values()],
      accounting,
      diagnostics: [...codes],
    });
  }

  return { requests, diagnostics };
}
