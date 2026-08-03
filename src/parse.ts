import type {
  EntryContext,
  LineageNode,
  RawEntry,
  RawUsage,
  ToolResultRef,
  ToolUseRef,
} from './types.ts';

/**
 * The result of Phase 1 indexing: two stores, kept separate on purpose.
 *
 * The lineage index covers EVERY entry type. This is mandatory, not defensive:
 * measured on live data, 47% of usage-bearing entries have a parent that is not
 * itself a request (attachments, user turns). A graph built over assistant
 * lines alone loses nearly half its edges.
 *
 * The context store holds only the content fields reporting needs. Keeping it
 * apart stops graph structure from carrying content weight.
 */
export interface Index {
  lineage: Map<string, LineageNode>;
  context: Map<string, EntryContext>;
  /** Usage-bearing entries, grouped later by (sessionId, requestId). */
  usageEntries: UsageEntry[];
  /** sessionId -> generated title, from `ai-title` entries. */
  aiTitles: Map<string, string>;
  /** sessionId -> earliest real user prompt text, for title fallback. */
  firstPrompts: Map<string, { timestamp: number; text: string }>;
  sessions: Set<string>;
}

/** One raw usage-bearing line, before merging. */
export interface UsageEntry {
  uuid: string;
  sessionId: string;
  requestId: string | null;
  timestamp: number | null;
  usage: RawUsage;
  model: string | null;
  stopReason: string | null;
  toolUses: ToolUseRef[];
  /** Text/thinking blocks, retained as-is. No stable ids, so never merged blindly. */
  textBlocks: string[];
}

export function emptyIndex(): Index {
  return {
    lineage: new Map(),
    context: new Map(),
    usageEntries: [],
    aiTitles: new Map(),
    firstPrompts: new Map(),
    sessions: new Set(),
  };
}

/**
 * Does this user turn look like a harness envelope rather than something the
 * human typed?
 *
 * `isMeta` does NOT cover this. Measured over 24h of live transcripts, 443 user
 * text turns included 125 harness-injected ones that `isMeta` left unflagged —
 * 76 `<task-notification>`, 23 `<command-name>`, 22 `<local-command-stdout>`,
 * and bash input/output envelopes. Only `<local-command-caveat>` was marked.
 * Reporting those as "nearest prompt" claims the user wrote text the harness
 * generated, which is exactly the kind of unearned claim this tool refuses.
 *
 * The rule is a generic opening-tag match rather than a fixed blacklist so new
 * envelope types do not leak through as they are introduced. The tradeoff is
 * deliberate: a genuine prompt that opens with a lowercase tag is suppressed
 * and the report simply shows no prompt. Losing a prompt is recoverable;
 * attributing a machine message to the user is not.
 */
export function isHarnessEnvelope(text: string): boolean {
  return /^\s*<[a-z][a-z0-9-]*>/.test(text);
}

function parseTimestamp(v: unknown): number | null {
  if (typeof v !== 'string') return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

/** UTF-8 byte length. Never an estimated token count — v1 has no tokenizer. */
export function utf8Bytes(v: unknown): number {
  if (v === undefined || v === null) return 0;
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return s === undefined ? 0 : Buffer.byteLength(s, 'utf8');
}

/** Ingest one parsed JSONL object into the index. */
export function indexEntry(index: Index, raw: Record<string, unknown>, fallbackSessionId: string): void {
  const e = raw as RawEntry;
  const sessionId = typeof e.sessionId === 'string' ? e.sessionId : fallbackSessionId;
  if (sessionId) index.sessions.add(sessionId);

  // --- ai-title entries carry no uuid; they are tab identity, not lineage. ---
  if (e.type === 'ai-title') {
    if (typeof e.aiTitle === 'string' && e.aiTitle.trim() && sessionId) {
      index.aiTitles.set(sessionId, e.aiTitle.trim());
    }
    return;
  }

  const uuid = typeof e.uuid === 'string' ? e.uuid : null;
  if (!uuid) return; // no identity, cannot participate in the graph

  const timestamp = parseTimestamp(e.timestamp);

  // --- lineage index: EVERY entry type ---
  index.lineage.set(uuid, {
    uuid,
    type: typeof e.type === 'string' ? e.type : 'unknown',
    parentUuid: typeof e.parentUuid === 'string' ? e.parentUuid : null,
    sessionId,
    requestId: typeof e.requestId === 'string' ? e.requestId : null,
    timestamp,
  });

  // --- context store: only what reporting needs ---
  const ctx: EntryContext = { uuid };
  let hasContext = false;

  const content = e.message?.content;

  if (e.type === 'user') {
    if (typeof content === 'string') {
      // isMeta marks only SOME harness-injected turns, so the envelope check
      // carries the rest. Neither is redundant.
      if (!e.isMeta && content.trim() && !isHarnessEnvelope(content)) {
        ctx.promptText = content;
        hasContext = true;
        recordFirstPrompt(index, sessionId, timestamp, content);
      }
    } else if (Array.isArray(content)) {
      const results: ToolResultRef[] = [];
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
        if (b.type === 'tool_result') {
          results.push({
            toolUseId: typeof b.tool_use_id === 'string' ? b.tool_use_id : '',
            bytes: utf8Bytes(b.content),
            isError: b.is_error === true,
          });
        } else if (
          b.type === 'text' &&
          typeof b.text === 'string' &&
          !e.isMeta &&
          b.text.trim() &&
          !isHarnessEnvelope(b.text)
        ) {
          ctx.promptText = b.text;
          recordFirstPrompt(index, sessionId, timestamp, b.text);
          hasContext = true;
        }
      }
      if (results.length) {
        ctx.toolResults = results;
        hasContext = true;
      }
    }
  }

  if (hasContext) index.context.set(uuid, ctx);

  // --- usage-bearing entries ---
  const usage = e.message?.usage;
  if (usage && typeof usage === 'object') {
    const toolUses: ToolUseRef[] = [];
    const textBlocks: string[] = [];
    if (Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
        if (b.type === 'tool_use') {
          toolUses.push({
            id: typeof b.id === 'string' ? b.id : '',
            name: typeof b.name === 'string' ? b.name : '(unnamed)',
            inputBytes: utf8Bytes(b.input),
          });
        } else if (b.type === 'text' && typeof b.text === 'string') {
          textBlocks.push(b.text);
        } else if (b.type === 'thinking' && typeof b.thinking === 'string') {
          textBlocks.push(b.thinking);
        }
      }
    }
    index.usageEntries.push({
      uuid,
      sessionId,
      requestId: typeof e.requestId === 'string' ? e.requestId : null,
      timestamp,
      usage,
      model: typeof e.message?.model === 'string' ? e.message.model : null,
      stopReason:
        typeof e.message?.stop_reason === 'string' ? e.message.stop_reason : null,
      toolUses,
      textBlocks,
    });
  }
}

function recordFirstPrompt(
  index: Index,
  sessionId: string,
  timestamp: number | null,
  text: string,
): void {
  if (!sessionId) return;
  const t = timestamp ?? Number.MAX_SAFE_INTEGER;
  const existing = index.firstPrompts.get(sessionId);
  if (!existing || t < existing.timestamp) {
    index.firstPrompts.set(sessionId, { timestamp: t, text });
  }
}
