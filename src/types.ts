/**
 * Core types for ccspike.
 *
 * Design note, load-bearing: token categories are NEVER summed. There is no
 * "billed tokens" field anywhere in this file, and there must never be one.
 * Raw input, output, cache-read and cache-creation bill differently, so every
 * total, share and ranking is qualified by category.
 */

/** The four token categories. Reported separately, always. */
export const CATEGORIES = ['input', 'output', 'cacheRead', 'cacheCreation'] as const;
export type Category = (typeof CATEGORIES)[number];

export const CATEGORY_LABELS: Record<Category, string> = {
  input: 'raw input',
  output: 'output',
  cacheRead: 'cache-read',
  cacheCreation: 'cache-creation',
};

/** Per-category token counts for one request. Deliberately has no total. */
export interface CategoryCounts {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
}

/**
 * Cache-creation bucket breakdown. `cacheCreation` (the category count) is the
 * reconciliation total; 5m + 1h are its breakdown. Where they do not sum, the
 * difference surfaces as `unclassified` rather than being discarded.
 */
export interface CacheCreationBuckets {
  ephemeral5m: number;
  ephemeral1h: number;
  /** total - (5m + 1h), floored at 0. Never negative — see `overflow`. */
  unclassified: number;
  /** (5m + 1h) - total when the buckets EXCEED the total. Diagnostic condition. */
  overflow: number;
}

/** A raw JSONL line, minimally typed. Unknown fields are preserved. */
export interface RawEntry {
  type?: string;
  uuid?: string;
  parentUuid?: string | null;
  sessionId?: string;
  requestId?: string;
  timestamp?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  aiTitle?: string;
  cwd?: string;
  message?: {
    id?: string;
    model?: string;
    stop_reason?: string | null;
    role?: string;
    content?: unknown;
    usage?: RawUsage;
  };
  [k: string]: unknown;
}

export interface RawUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_creation?: {
    ephemeral_5m_input_tokens?: number;
    ephemeral_1h_input_tokens?: number;
  };
  [k: string]: unknown;
}

/** One node in the lineage index. Covers ALL entry types, not just requests. */
export interface LineageNode {
  uuid: string;
  type: string;
  parentUuid: string | null;
  sessionId: string;
  requestId: string | null;
  timestamp: number | null;
  /** Set once contraction runs: id of the logical request this uuid belongs to. */
  logicalId?: string;
}

/** Context payload for one entry — content fields reporting actually needs. */
export interface EntryContext {
  uuid: string;
  /** User prompt text, if this entry is a real (non-meta) user prompt. */
  promptText?: string;
  /** tool_result payloads on this entry, sized in UTF-8 bytes. */
  toolResults?: ToolResultRef[];
  /** tool_use blocks on this entry. */
  toolUses?: ToolUseRef[];
}

export interface ToolResultRef {
  toolUseId: string;
  /** UTF-8 BYTES. Never an estimated token count. */
  bytes: number;
  isError: boolean;
}

export interface ToolUseRef {
  id: string;
  name: string;
  /** UTF-8 BYTES of the serialized input. */
  inputBytes: number;
}

/** How a logical request participates in accounting. */
export type AccountingStatus =
  /** Normal: grouped by (sessionId, requestId), usage agreed across members. */
  | 'included'
  /** Lacks requestId: carried, counted, flagged possibly-duplicate. */
  | 'included-ungrouped'
  /** Members disagreed on usage: excluded from totals, counted as ambiguous. */
  | 'excluded-ambiguous';

export type DiagnosticCode =
  // --- accounting-affecting ---
  | 'usage-conflict'
  | 'missing-request-id'
  | 'cache-bucket-overflow'
  // --- metadata-affecting (usage retained) ---
  | 'model-disagreement'
  | 'stop-reason-disagreement'
  // --- context-affecting (usage retained) ---
  | 'content-variant-incompatible'
  // --- lineage / transition-affecting (usage retained) ---
  | 'lineage-root'
  | 'lineage-dangling-parent'
  | 'lineage-cycle'
  | 'lineage-cross-session'
  | 'lineage-ambiguous';

export interface Diagnostic {
  code: DiagnosticCode;
  /** Logical request id this diagnostic attaches to. */
  logicalId: string;
  detail: string;
}

/**
 * Effects of each diagnostic. Accounting validity is SEPARATE from
 * contextualization validity: most anomalies do not invalidate an observed
 * usage count, and must not silently delete it from the totals.
 */
export interface DiagnosticEffect {
  /** Does this remove the request's usage from totals and rankings? */
  excludesUsage: boolean;
  /** Does this suppress the request's metadata (model / stop_reason)? */
  suppressesMetadata: boolean;
  /** Does this suppress the surrounding context block? */
  suppressesContext: boolean;
  /** Does this suppress the inbound transition (ancestor link)? */
  suppressesTransition: boolean;
  /** Is this an ordinary structural fact rather than an anomaly? */
  benign: boolean;
}

export const DIAGNOSTIC_EFFECTS: Record<DiagnosticCode, DiagnosticEffect> = {
  'usage-conflict': {
    excludesUsage: true,
    suppressesMetadata: true,
    suppressesContext: true,
    suppressesTransition: true,
    benign: false,
  },
  'missing-request-id': {
    excludesUsage: false,
    suppressesMetadata: false,
    suppressesContext: false,
    suppressesTransition: false,
    benign: false,
  },
  'cache-bucket-overflow': {
    excludesUsage: false,
    suppressesMetadata: false,
    suppressesContext: false,
    suppressesTransition: false,
    benign: false,
  },
  'model-disagreement': {
    excludesUsage: false,
    suppressesMetadata: true,
    suppressesContext: false,
    suppressesTransition: false,
    benign: false,
  },
  'stop-reason-disagreement': {
    excludesUsage: false,
    suppressesMetadata: true,
    suppressesContext: false,
    suppressesTransition: false,
    benign: false,
  },
  'content-variant-incompatible': {
    excludesUsage: false,
    suppressesMetadata: false,
    suppressesContext: true,
    suppressesTransition: false,
    benign: false,
  },
  // A root node legitimately has no parent. This is NOT the same condition as
  // a parent uuid that is referenced but absent from the corpus, and the two
  // must never share a diagnostic.
  'lineage-root': {
    excludesUsage: false,
    suppressesMetadata: false,
    suppressesContext: false,
    suppressesTransition: true,
    benign: true,
  },
  'lineage-dangling-parent': {
    excludesUsage: false,
    suppressesMetadata: false,
    suppressesContext: false,
    suppressesTransition: true,
    benign: false,
  },
  'lineage-cycle': {
    excludesUsage: false,
    suppressesMetadata: false,
    suppressesContext: false,
    suppressesTransition: true,
    benign: false,
  },
  'lineage-cross-session': {
    excludesUsage: false,
    suppressesMetadata: false,
    suppressesContext: false,
    suppressesTransition: true,
    benign: false,
  },
  'lineage-ambiguous': {
    excludesUsage: false,
    suppressesMetadata: false,
    suppressesContext: false,
    suppressesTransition: true,
    benign: false,
  },
};

/**
 * A logical request: one or more JSONL lines sharing (sessionId, requestId),
 * merged by explicit field rules. Retains its FULL member uuid set — no
 * canonical uuid is ever chosen.
 */
export interface LogicalRequest {
  /** `${sessionId} ${requestId}` or `ungrouped:${uuid}` when requestId is absent. */
  id: string;
  sessionId: string;
  requestId: string | null;
  /** Every member uuid. Load-bearing for contraction; never reduced to one. */
  memberUuids: string[];
  counts: CategoryCounts;
  buckets: CacheCreationBuckets;
  /** Earliest member timestamp. The documented event timestamp for windowing. */
  firstTimestamp: number | null;
  /** Latest member timestamp. Never averaged with the first. */
  lastTimestamp: number | null;
  model: string | null;
  stopReason: string | null;
  toolUses: ToolUseRef[];
  accounting: AccountingStatus;
  diagnostics: DiagnosticCode[];
}

/** A resolved inbound edge from the nearest ancestor request. */
export interface Transition {
  fromLogicalId: string;
  toLogicalId: string;
  /** Lineage hops traversed. Half of the distance unit. */
  hops: number;
  /** Elapsed seconds between the two event timestamps. The other half. */
  elapsedSeconds: number | null;
}

export interface TabIdentity {
  sessionId: string;
  title: string;
  source: 'ai-title' | 'first-prompt' | 'slug';
}

export interface AnalysisWindow {
  /** Inclusive. */
  since: number;
  /** Exclusive. */
  until: number;
}

/** Per-category accounting completeness. Never silently incomplete. */
export interface CategoryTotal {
  category: Category;
  total: number;
  includedRequests: number;
  ungroupedRequests: number;
  ambiguousRequests: number;
  /** Usage that was excluded from `total` because members disagreed. */
  excludedTotal: number;
}
