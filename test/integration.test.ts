import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { analyze } from '../src/analyze.ts';
import { configDir, discoverTranscripts, projectsDir } from '../src/discover.ts';
import { aiTitle, assistant, attachment, usage, userPrompt, T0 } from './fixtures.ts';

/**
 * On-disk integration coverage.
 *
 * The plan flags cross-platform path handling and CLAUDE_CONFIG_DIR as a real
 * risk — this was developed on Windows only. These tests build a synthetic
 * config directory with `path.join`, so they exercise the real separator on
 * whichever OS the CI matrix is running.
 */

let root: string;

function jsonl(entries: Record<string, unknown>[]): string {
  return `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`;
}

before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'ccspike-it-'));

  // Nested project directories, mirroring ~/.claude/projects/<slug>/<session>.jsonl
  const projA = path.join(root, 'projects', 'C--Users-someone');
  const projB = path.join(root, 'projects', 'nested', 'deeper');
  await fs.mkdir(projA, { recursive: true });
  await fs.mkdir(projB, { recursive: true });

  const S1 = 'session-one';
  await fs.writeFile(
    path.join(projA, `${S1}.jsonl`),
    jsonl([
      aiTitle(S1, 'Tab One'),
      userPrompt({ uuid: 'p1', sessionId: S1, at: 0, text: 'do the first thing' }),
      assistant({
        uuid: 'r1',
        parentUuid: 'p1',
        sessionId: S1,
        requestId: 'req_1',
        at: 5,
        usage: usage({ input: 2, output: 100, cacheRead: 1000, cacheCreation: 5000, ephemeral1h: 5000 }),
        toolUses: [{ id: 'tu_1', name: 'Read' }],
      }),
      attachment({ uuid: 'att1', parentUuid: 'r1', sessionId: S1, at: 6 }),
      // Two member lines for one logical request — must collapse, not double count.
      assistant({
        uuid: 'r2a',
        parentUuid: 'att1',
        sessionId: S1,
        requestId: 'req_2',
        at: 20,
        usage: usage({ input: 3, output: 50, cacheRead: 2000, cacheCreation: 9000, ephemeral5m: 9000 }),
      }),
      assistant({
        uuid: 'r2b',
        parentUuid: 'r2a',
        sessionId: S1,
        requestId: 'req_2',
        at: 21,
        usage: usage({ input: 3, output: 50, cacheRead: 2000, cacheCreation: 9000, ephemeral5m: 9000 }),
      }),
    ]),
    'utf8',
  );

  const S2 = 'session-two';
  const s2Body =
    jsonl([
      userPrompt({ uuid: 'q1', sessionId: S2, at: 0, text: 'a different tab entirely' }),
      assistant({
        uuid: 's1',
        parentUuid: 'q1',
        sessionId: S2,
        requestId: 'req_9',
        at: 10,
        usage: usage({ output: 25, cacheCreation: 1000, ephemeral1h: 1000 }),
      }),
    ]) +
    // A deliberately malformed line, as a truncated tail write would leave.
    // It must be counted and skipped, never thrown on.
    '{ this is not json\n';
  await fs.writeFile(path.join(projB, `${S2}.jsonl`), s2Body, 'utf8');

  // A file that is not a transcript must be ignored entirely.
  await fs.writeFile(path.join(projA, 'notes.md'), '# not a transcript\n', 'utf8');
});

after(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const wideWindow = { since: T0 - 3_600_000, until: T0 + 3_600_000 };

describe('on-disk integration', () => {
  test('discovers transcripts across nested directories and ignores non-jsonl files', async () => {
    const files = await discoverTranscripts({ root });
    assert.equal(files.length, 2);
    assert.ok(files.every((f) => f.filePath.endsWith('.jsonl')));
  });

  test('analyzes a real directory tree, collapsing multi-line requests', async () => {
    const result = await analyze({ window: wideWindow, root, top: 10, useHistory: false });

    // 3 logical requests: req_1, req_2 (two lines), req_9.
    assert.equal(result.stats.requestsInWindow, 3);
    assert.equal(result.stats.usageEntries, 4, 'four usage-bearing lines on disk');

    // req_2's two identical member lines must be counted ONCE.
    assert.equal(result.totals.cacheCreation.total, 5000 + 9000 + 1000);
    assert.equal(result.totals.output.total, 100 + 50 + 25);
    assert.equal(result.totals.cacheRead.total, 1000 + 2000);
    assert.equal(result.totals.input.total, 2 + 3);
  });

  test('a malformed line is counted, not fatal', async () => {
    const result = await analyze({ window: wideWindow, root, top: 10, useHistory: false });
    assert.ok(result.stats.unparseableLines >= 1, 'the bad line is reported');
    assert.equal(result.stats.requestsInWindow, 3, 'and does not take down the run');
  });

  test('tab identity uses ai-title where present and the first prompt otherwise', async () => {
    const result = await analyze({ window: wideWindow, root, top: 10, useHistory: false });
    const one = result.perTab.find((t) => t.sessionId === 'session-one');
    const two = result.perTab.find((t) => t.sessionId === 'session-two');
    assert.equal(one?.title, 'Tab One');
    assert.equal(one?.titleSource, 'ai-title');
    assert.equal(two?.titleSource, 'first-prompt');
    assert.equal(two?.title, 'a different tab entirely');
  });

  test('lineage resolves through attachments written to disk', async () => {
    const result = await analyze({ window: wideWindow, root, top: 10, useHistory: false });
    const req2 = result.requests.find((r) => r.requestId === 'req_2')!;
    const req1 = result.requests.find((r) => r.requestId === 'req_1')!;
    const t = result.transitions.get(req2.id);
    assert.ok(t, 'transition resolves across the attachment');
    assert.equal(t!.fromLogicalId, req1.id);
    assert.equal(result.contexts.get(req2.id)?.ancestorToolUses[0]?.name, 'Read');
  });

  test('the window excludes out-of-range requests, exclusive at the end', async () => {
    // req_1 has event timestamp T0+5s. An exclusive end at exactly T0+5s drops it.
    const result = await analyze({
      window: { since: T0, until: T0 + 5000 },
      root,
      top: 10,
      useHistory: false,
    });
    assert.ok(!result.requests.some((r) => r.requestId === 'req_1'), 'end boundary is exclusive');

    const inclusive = await analyze({
      window: { since: T0 + 5000, until: T0 + 6000 },
      root,
      top: 10,
      useHistory: false,
    });
    assert.ok(
      inclusive.requests.some((r) => r.requestId === 'req_1'),
      'start boundary is inclusive',
    );
  });

  test('an empty or missing config directory yields an empty report, not a crash', async () => {
    const empty = await fs.mkdtemp(path.join(os.tmpdir(), 'ccspike-empty-'));
    try {
      const result = await analyze({ window: wideWindow, root: empty, top: 10, useHistory: false });
      assert.equal(result.stats.requestsInWindow, 0);
      assert.equal(result.totals.cacheCreation.total, 0);

      const missing = await analyze({
        window: wideWindow,
        root: path.join(empty, 'does', 'not', 'exist'),
        top: 10,
        useHistory: false,
      });
      assert.equal(missing.stats.requestsInWindow, 0);
    } finally {
      await fs.rm(empty, { recursive: true, force: true });
    }
  });
});

describe('CLAUDE_CONFIG_DIR', () => {
  test('is honoured, and falls back to ~/.claude when unset', () => {
    const original = process.env.CLAUDE_CONFIG_DIR;
    try {
      process.env.CLAUDE_CONFIG_DIR = root;
      assert.equal(configDir(), path.resolve(root));
      assert.equal(projectsDir(), path.join(path.resolve(root), 'projects'));

      delete process.env.CLAUDE_CONFIG_DIR;
      assert.equal(configDir(), path.join(os.homedir(), '.claude'));

      // An empty value must not resolve to the process cwd.
      process.env.CLAUDE_CONFIG_DIR = '   ';
      assert.equal(configDir(), path.join(os.homedir(), '.claude'));
    } finally {
      if (original === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = original;
    }
  });
});
