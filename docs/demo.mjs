#!/usr/bin/env node
/**
 * Build a synthetic Claude Code config directory, so the report in the README
 * can be reproduced without anybody's real transcripts.
 *
 * Every tab title, prompt and token count here is made up. What is imitated is
 * the file shape the parser expects (projects/<slug>/<session>.jsonl) and the
 * pattern the tool exists for: cache-creation piling up in a few requests while
 * cache-read and output stay spread out. The corpus also carries the awkward
 * cases on purpose: one request split over two lines, one line with no
 * requestId, attachments between requests, and a harness-injected user turn.
 *
 *   node docs/demo.mjs <dir> [end-timestamp-iso] [scale]
 *
 * Give an end timestamp to pin the corpus to fixed clock times, so a report
 * over the same window comes out identical on any machine on any day. Give a
 * scale to multiply the number of requests per tab, which is how the timings
 * in the README were measured; at scale 1 the corpus is the one in the
 * screenshot.
 *
 *   node docs/demo.mjs /tmp/ccspike-demo 2026-12-31T16:00:00Z
 *   node dist/cli.js --config-dir /tmp/ccspike-demo \
 *     --since 2026-12-31T11:00:00Z --until 2026-12-31T16:00:00Z
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const target = process.argv[2];
if (!target) {
  console.error('usage: node demo.mjs <target-config-dir> [end-timestamp-iso] [scale]');
  process.exit(2);
}
const END = process.argv[3] ? Date.parse(process.argv[3]) : Date.now() - 90_000;
const START = END - 4.85 * 3_600_000;
/** Requests per tab, multiplied. 1 is the corpus the README screenshot shows. */
const SCALE = process.argv[4] ? Number(process.argv[4]) : 1;
if (!Number.isFinite(SCALE) || SCALE <= 0) {
  console.error('scale must be a positive number');
  process.exit(2);
}

/** Small deterministic PRNG, so the same demo comes out twice. */
function mulberry32(a) {
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(31122026);
const pick = (xs) => xs[Math.floor(rnd() * xs.length)];
const between = (lo, hi) => lo + Math.floor(rnd() * (hi - lo));

let seq = 0;
const uid = (p) => `${p}-${String(++seq).padStart(5, '0')}`;
const iso = (ms) => new Date(ms).toISOString();

const TOOLS = ['Read', 'Edit', 'Bash', 'Grep', 'Glob', 'Write', 'Task'];
const FILLER = [
  'keep going',
  'run the tests again',
  'that broke the build, have a look',
  'show me the diff',
  'why is this still failing?',
  'try the smaller fix first',
  'go ahead',
];

const TABS = [
  {
    title: 'Trace the memory leak in the worker',
    slug: 'home-dev-ingest',
    opening: 'the ingest worker grows to 4 GB overnight, find out why',
    requests: 148,
    spikes: [690_000, 410_000, 210_000, 150_000],
  },
  {
    title: 'Port the config parser to TypeScript',
    slug: 'home-dev-ingest',
    opening: 'port src/config/parser.js to TypeScript, keep the tests passing',
    requests: 119,
    spikes: [520_000, 300_000, 160_000],
  },
  {
    title: 'Fix the flaky upload test',
    slug: 'home-dev-web',
    opening: 'upload.spec.ts fails about one run in five on CI, nowhere else',
    requests: 86,
    spikes: [240_000, 120_000],
  },
  {
    title: 'Review pull request 214',
    slug: 'home-dev-web',
    opening: 'review PR 214 and tell me what you would change',
    requests: 47,
    spikes: [95_000],
  },
  {
    title: 'Draft the release notes',
    slug: 'home-dev-web',
    opening: 'draft release notes for 2.4 from the merged PRs',
    requests: 33,
    spikes: [],
  },
];

const files = new Map(); // relative path -> lines

for (const [tabIndex, entry] of TABS.entries()) {
  const tab = { ...entry, requests: Math.max(1, Math.round(entry.requests * SCALE)) };
  const sessionId = `${['a1f4', 'b7c2', 'c9e8', 'd3a6', 'e5b1'][tabIndex]}-${String(tabIndex).padStart(4, '0')}-4f2a-9c0d-${String(tabIndex).repeat(12)}`;
  const lines = [{ type: 'ai-title', sessionId, aiTitle: tab.title }];

  // Request event times: spread over the window, jittered, in order.
  const times = [];
  for (let i = 0; i < tab.requests; i++) {
    const frac = (i + rnd() * 0.8) / tab.requests;
    times.push(Math.round(START + frac * (END - START)));
  }
  times.sort((a, b) => a - b);

  // Where the spikes land: spread out, never on the first request.
  const spikeAt = new Map();
  tab.spikes.forEach((size, i) => {
    const slot = Math.floor(((i + 1) / (tab.spikes.length + 1)) * (tab.requests - 6)) + 3;
    spikeAt.set(slot, size);
  });

  let parent = null;
  let context = between(14_000, 24_000);
  let lastToolUseId = null;

  for (let i = 0; i < tab.requests; i++) {
    const at = times[i];

    // The entry the request answers: the opening prompt, a tool result, a new
    // prompt now and then, and once a harness-injected turn that must never be
    // reported as something the user typed.
    if (i === 0) {
      const u = uid('p');
      lines.push({
        type: 'user',
        uuid: u,
        parentUuid: parent,
        sessionId,
        timestamp: iso(at - between(4, 40) * 1000),
        isMeta: false,
        message: { role: 'user', content: tab.opening },
      });
      parent = u;
    } else if (i === 11 && tabIndex === 0) {
      const u = uid('h');
      lines.push({
        type: 'user',
        uuid: u,
        parentUuid: parent,
        sessionId,
        timestamp: iso(at - 3000),
        message: { role: 'user', content: '<task-notification>background shell 3 exited</task-notification>' },
      });
      parent = u;
    } else if (i % 9 === 0) {
      const u = uid('p');
      lines.push({
        type: 'user',
        uuid: u,
        parentUuid: parent,
        sessionId,
        timestamp: iso(at - between(3, 90) * 1000),
        isMeta: false,
        message: { role: 'user', content: pick(FILLER) },
      });
      parent = u;
    } else if (lastToolUseId) {
      const u = uid('t');
      const payload = 'x'.repeat(between(400, spikeAt.has(i) ? 240_000 : 9_000));
      lines.push({
        type: 'user',
        uuid: u,
        parentUuid: parent,
        sessionId,
        timestamp: iso(at - between(1, 12) * 1000),
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: lastToolUseId, content: payload, is_error: false }],
        },
      });
      parent = u;
    }

    // An attachment every so often: a non-request node the lineage walk has to
    // pass through to find the request before this one.
    if (i > 0 && i % 7 === 3) {
      const a = uid('att');
      lines.push({ type: 'attachment', uuid: a, parentUuid: parent, sessionId, timestamp: iso(at - 1000) });
      parent = a;
    }

    const spike = spikeAt.get(i);
    const created = spike ?? between(900, 3_400);
    const cacheRead = context;
    context = Math.min(context + Math.round(created * 0.55), 190_000);
    if (rnd() < 0.04) context = between(14_000, 22_000); // a /compact or a fresh branch

    const toolCount = rnd() < 0.72 ? between(1, 4) : 0;
    const toolUses = [];
    for (let t = 0; t < toolCount; t++) {
      const id = uid('tu');
      toolUses.push({
        type: 'tool_use',
        id,
        name: pick(TOOLS),
        input: { note: 'x'.repeat(between(60, 2_400)) },
      });
    }
    lastToolUseId = toolUses.length ? toolUses[toolUses.length - 1].id : null;

    const content = [{ type: 'text', text: 'x'.repeat(between(120, 2_000)) }, ...toolUses];
    const usage = {
      input_tokens: between(1, 6),
      output_tokens: spike ? between(2_000, 9_000) : between(120, 1_800),
      cache_read_input_tokens: cacheRead,
      cache_creation_input_tokens: created,
      cache_creation: {
        ephemeral_5m_input_tokens: created,
        ephemeral_1h_input_tokens: 0,
      },
    };

    const u = uid('r');
    // One request in the corpus arrives with no requestId: it has to be counted
    // and flagged, not dropped.
    const requestId = tabIndex === 2 && i === 40 ? null : `req_${u}`;
    const entry = {
      type: 'assistant',
      uuid: u,
      parentUuid: parent,
      sessionId,
      timestamp: iso(at),
      message: {
        id: `msg_${u}`,
        model: 'claude-opus-4-6-20261101',
        stop_reason: toolCount ? 'tool_use' : 'end_turn',
        role: 'assistant',
        content,
        usage,
      },
    };
    if (requestId) entry.requestId = requestId;
    lines.push(entry);
    parent = u;

    // Two requests in the corpus were written as two lines each. They must
    // collapse into one, not count twice.
    if ((tabIndex === 0 && i === 60) || (tabIndex === 1 && i === 22)) {
      const u2 = uid('r');
      lines.push({
        ...entry,
        uuid: u2,
        parentUuid: u,
        timestamp: iso(at + 900),
        message: { ...entry.message, id: `msg_${u2}` },
      });
      parent = u2;
    }
  }

  const rel = path.join('projects', tab.slug, `${sessionId}.jsonl`);
  const existing = files.get(rel) ?? [];
  files.set(rel, existing.concat(lines));
}

for (const [rel, lines] of files) {
  const full = path.join(target, rel);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`, 'utf8');
}

const lineCount = [...files.values()].reduce((n, lines) => n + lines.length, 0);
console.error(
  `wrote ${files.size} transcript file(s), ${lineCount} lines, under ${target}` +
    ` covering ${iso(START)} to ${iso(END)}`,
);
