/**
 * Synthetic fixture builders.
 *
 * No real transcript may ever be committed to this repo: transcripts contain
 * full prompts and generated titles. Everything here is fabricated.
 */

let counter = 0;
export function uid(prefix = 'u'): string {
  counter += 1;
  return `${prefix}-${String(counter).padStart(4, '0')}`;
}

export function resetIds(): void {
  counter = 0;
}

export interface UsageSpec {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheCreation?: number;
  ephemeral5m?: number;
  ephemeral1h?: number;
}

export function usage(spec: UsageSpec): Record<string, unknown> {
  const cacheCreation = spec.cacheCreation ?? 0;
  return {
    input_tokens: spec.input ?? 0,
    output_tokens: spec.output ?? 0,
    cache_read_input_tokens: spec.cacheRead ?? 0,
    cache_creation_input_tokens: cacheCreation,
    cache_creation: {
      ephemeral_5m_input_tokens: spec.ephemeral5m ?? 0,
      ephemeral_1h_input_tokens: spec.ephemeral1h ?? cacheCreation - (spec.ephemeral5m ?? 0),
    },
  };
}

export const T0 = Date.parse('2026-08-03T12:00:00.000Z');

export function iso(offsetSeconds: number): string {
  return new Date(T0 + offsetSeconds * 1000).toISOString();
}

interface AssistantOpts {
  uuid: string;
  parentUuid?: string | null;
  sessionId: string;
  requestId?: string | null;
  at?: number;
  usage: Record<string, unknown>;
  model?: string;
  stopReason?: string;
  toolUses?: { id: string; name: string; input?: unknown }[];
  text?: string;
}

export function assistant(o: AssistantOpts): Record<string, unknown> {
  const content: Record<string, unknown>[] = [];
  if (o.text !== undefined) content.push({ type: 'text', text: o.text });
  for (const t of o.toolUses ?? []) {
    content.push({ type: 'tool_use', id: t.id, name: t.name, input: t.input ?? {} });
  }
  const entry: Record<string, unknown> = {
    type: 'assistant',
    uuid: o.uuid,
    parentUuid: o.parentUuid === undefined ? null : o.parentUuid,
    sessionId: o.sessionId,
    timestamp: iso(o.at ?? 0),
    message: {
      id: `msg_${o.uuid}`,
      model: o.model ?? 'claude-opus-5',
      stop_reason: o.stopReason ?? 'end_turn',
      role: 'assistant',
      content,
      usage: o.usage,
    },
  };
  if (o.requestId !== null) entry.requestId = o.requestId ?? `req_${o.uuid}`;
  return entry;
}

export function userPrompt(o: {
  uuid: string;
  parentUuid?: string | null;
  sessionId: string;
  at?: number;
  text: string;
  isMeta?: boolean;
}): Record<string, unknown> {
  return {
    type: 'user',
    uuid: o.uuid,
    parentUuid: o.parentUuid === undefined ? null : o.parentUuid,
    sessionId: o.sessionId,
    timestamp: iso(o.at ?? 0),
    isMeta: o.isMeta ?? false,
    message: { role: 'user', content: o.text },
  };
}

export function toolResult(o: {
  uuid: string;
  parentUuid: string;
  sessionId: string;
  at?: number;
  toolUseId: string;
  payload: string;
  isError?: boolean;
}): Record<string, unknown> {
  return {
    type: 'user',
    uuid: o.uuid,
    parentUuid: o.parentUuid,
    sessionId: o.sessionId,
    timestamp: iso(o.at ?? 0),
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: o.toolUseId,
          content: o.payload,
          is_error: o.isError ?? false,
        },
      ],
    },
  };
}

/** A non-request entry that sits between two requests in the lineage. */
export function attachment(o: {
  uuid: string;
  parentUuid: string;
  sessionId: string;
  at?: number;
}): Record<string, unknown> {
  return {
    type: 'attachment',
    uuid: o.uuid,
    parentUuid: o.parentUuid,
    sessionId: o.sessionId,
    timestamp: iso(o.at ?? 0),
  };
}

export function aiTitle(sessionId: string, title: string): Record<string, unknown> {
  return { type: 'ai-title', sessionId, aiTitle: title };
}
