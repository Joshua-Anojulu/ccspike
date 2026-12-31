import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { analyze } from '../src/analyze.ts';
import { renderCompact, renderReport, toJson, suggestSince } from '../src/report.ts';
import { assistant, usage, userPrompt, T0 } from './fixtures.ts';

/**
 * What one run looks like.
 *
 * The report IS the product here, so these assert on rendered text: that an
 * empty window says which kind of empty it is, that every ranking carries the
 * share that says whether it is worth reading, and that "diffuse" is measured
 * rather than assumed.
 */

const temps: string[] = [];

async function tempRoot(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ccspike-report-'));
  temps.push(dir);
  return dir;
}

/** Write one transcript, and optionally age the file so the mtime prefilter sees it as cold. */
async function writeTranscript(
  root: string,
  sessionId: string,
  entries: Record<string, unknown>[],
  mtimeMs?: number,
): Promise<string> {
  const dir = path.join(root, 'projects', 'demo');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${sessionId}.jsonl`);
  await fs.writeFile(file, `${entries.map((e) => JSON.stringify(e)).join('\n')}\n`, 'utf8');
  if (mtimeMs !== undefined) await fs.utimes(file, mtimeMs / 1000, mtimeMs / 1000);
  return file;
}

const window5h = { since: T0 - 3_600_000, until: T0 + 4 * 3_600_000 };

after(async () => {
  for (const dir of temps) await fs.rm(dir, { recursive: true, force: true });
});

describe('an empty window says which kind of empty it is', () => {
  test('a config directory that is not there names itself and the way out', async () => {
    const root = path.join(await tempRoot(), 'not', 'here');
    const result = await analyze({ window: window5h, root, top: 10, useHistory: false });
    const text = renderCompact(result);

    assert.equal(result.corpus?.rootExists, false);
    assert.ok(text.includes(root), `the path looked in must appear, got: ${text}`);
    assert.match(text, /--config-dir/);
    assert.ok(!text.includes('--since'), 'a wider window cannot help here');
  });

  test('a config directory with no transcripts does not suggest widening the window', async () => {
    const root = await tempRoot();
    await fs.mkdir(path.join(root, 'projects'), { recursive: true });
    const result = await analyze({ window: window5h, root, top: 10, useHistory: false });
    const text = renderCompact(result);

    assert.equal(result.corpus?.transcripts, 0);
    assert.match(text, /No transcripts under/);
    assert.ok(!text.includes('--since'), 'there is nothing older to find');
  });

  test('transcripts that are all older than the window suggest a window that would reach them', async () => {
    const root = await tempRoot();
    const threeDaysBefore = window5h.until - 3 * 86_400_000;
    await writeTranscript(
      root,
      'cold-session',
      [
        userPrompt({ uuid: 'p1', sessionId: 'cold-session', at: -10_000, text: 'old work' }),
        assistant({
          uuid: 'r1',
          parentUuid: 'p1',
          sessionId: 'cold-session',
          at: -10_000,
          usage: usage({ output: 10, cacheCreation: 1000, ephemeral5m: 1000 }),
        }),
      ],
      threeDaysBefore,
    );

    const result = await analyze({ window: window5h, root, top: 10, useHistory: false });
    const text = renderCompact(result);

    assert.equal(result.stats.requestsInWindow, 0);
    assert.equal(result.corpus?.transcripts, 1);
    assert.match(text, /1 transcript under/);
    // The suggestion has to reach the newest file, not merely be larger.
    assert.match(text, /--since 3d/);
    assert.equal(suggestSince(threeDaysBefore, window5h.until), '3d');
  });

  test('a transcript written after the window ended is not a reason to look further back', async () => {
    const root = await tempRoot();
    await writeTranscript(
      root,
      'future-session',
      [
        assistant({
          uuid: 'r1',
          sessionId: 'future-session',
          at: 10 * 3600,
          usage: usage({ output: 10, cacheCreation: 1000, ephemeral5m: 1000 }),
        }),
      ],
      window5h.until + 3_600_000,
    );

    const text = renderCompact(
      await analyze({ window: window5h, root, top: 10, useHistory: false }),
    );
    assert.match(text, /--until/);
    assert.ok(!text.includes('--since'), 'widening backwards would still miss it');
  });

  test('the full report explains the same emptiness, and --json carries it', async () => {
    const root = path.join(await tempRoot(), 'gone');
    const result = await analyze({ window: window5h, root, top: 10, useHistory: false });

    assert.match(renderReport(result, { top: 10 }), /--config-dir/);

    const json = toJson(result, { includePrompts: true }) as { corpus: { root: string } };
    assert.equal(json.corpus.root, root);

    const shareable = toJson(result, { includePrompts: false }) as { corpus: { root: string } };
    assert.ok(!shareable.corpus.root.includes(root), 'a local path is prompt-grade information');
  });

  test('a window that has requests carries no corpus walk and no advice', async () => {
    const root = await tempRoot();
    await writeTranscript(root, 'warm', [
      assistant({
        uuid: 'r1',
        sessionId: 'warm',
        at: 60,
        usage: usage({ output: 10, cacheCreation: 5000, ephemeral5m: 5000 }),
      }),
    ]);
    const result = await analyze({ window: window5h, root, top: 10, useHistory: false });
    assert.equal(result.corpus, undefined);
    assert.ok(!renderCompact(result).includes('--config-dir'));
  });
});

/**
 * Twenty requests so that a top-10 ranking is a real subset: with ten or fewer,
 * every ranking holds the whole window and every share is 100%.
 */
async function corpusWithSpike(
  spike: { output: number; cacheCreation: number },
  ordinary: { output: number; cacheCreation: number },
): Promise<string> {
  const root = await tempRoot();
  const entries: Record<string, unknown>[] = [
    userPrompt({ uuid: 'p1', sessionId: 'tab-one', at: 0, text: 'start the work' }),
  ];
  let parent = 'p1';
  for (let i = 0; i < 20; i++) {
    const uuid = `r${i}`;
    const counts = i === 7 ? spike : ordinary;
    entries.push(
      assistant({
        uuid,
        parentUuid: parent,
        sessionId: 'tab-one',
        at: 60 + i * 60,
        usage: usage({
          input: 5,
          output: counts.output,
          cacheRead: 1000,
          cacheCreation: counts.cacheCreation,
          ephemeral5m: counts.cacheCreation,
        }),
      }),
    );
    parent = uuid;
  }
  await writeTranscript(root, 'tab-one', entries);
  return root;
}

describe('every ranking is printed with the share that says whether to read it', () => {
  test('the compact view states what the ranked requests actually hold', async () => {
    const root = await corpusWithSpike(
      { output: 100, cacheCreation: 900_000 },
      { output: 100, cacheCreation: 1_000 },
    );
    const text = renderCompact(
      await analyze({ window: window5h, root, top: 10, useHistory: false }),
    );
    // 900K spike + 9 ordinary at 1K, out of 919K.
    assert.match(text, /top 10 requests 99%/);
  });

  test('a cache-creation window that never spikes is not dressed up as a finding', async () => {
    // Twenty requests of equal size. Ten of them hold half the window, which is
    // arithmetic, not a spike, and a share of the ranking alone cannot tell the
    // difference. The heaviest single request, at 5%, can.
    const root = await corpusWithSpike(
      { output: 100, cacheCreation: 1_000 },
      { output: 100, cacheCreation: 1_000 },
    );
    const text = renderCompact(
      await analyze({ window: window5h, root, top: 10, useHistory: false }),
    );
    assert.match(text, /top 10 requests 50%, nothing stands out/);
  });

  test('a category that does concentrate is not called diffuse', async () => {
    const root = await corpusWithSpike(
      { output: 900_000, cacheCreation: 1_000 },
      { output: 100, cacheCreation: 1_000 },
    );
    const text = renderCompact(
      await analyze({ window: window5h, root, top: 10, useHistory: false }),
    );
    const diffuseLine = text.split('\n').find((l) => l.includes('diffuse')) ?? '';
    assert.ok(
      !diffuseLine.includes('output'),
      `output holds 99% of its window and must not be called diffuse: ${diffuseLine}`,
    );
    assert.match(text, /also concentrated, see --full:.*output/);
    assert.ok(diffuseLine.includes('cache-read'), 'cache-read is flat and still diffuse');
  });

  test('the full report marks a ranking that is not worth reading', async () => {
    const root = await corpusWithSpike(
      { output: 100, cacheCreation: 900_000 },
      { output: 100, cacheCreation: 1_000 },
    );
    const text = renderReport(
      await analyze({ window: window5h, root, top: 10, useHistory: false }),
      { top: 10 },
    );
    assert.match(text, /TOP 10 BY CACHE-READ.*diffuse: ranking not informative/);
    const ccHeading = text.split('\n').find((l) => l.includes('TOP 10 BY CACHE-CREATION')) ?? '';
    assert.ok(
      !ccHeading.includes('diffuse'),
      `cache-creation holds 98% here and is worth reading: ${ccHeading}`,
    );
  });
});

describe('the footer points at a command the reader has', () => {
  test('it repeats how the program was invoked, and falls back to the short name', async () => {
    const root = await tempRoot();
    await writeTranscript(root, 'warm', [
      assistant({
        uuid: 'r1',
        sessionId: 'warm',
        at: 60,
        usage: usage({ output: 10, cacheCreation: 5_000, ephemeral5m: 5_000 }),
      }),
    ]);
    const result = await analyze({ window: window5h, root, top: 10, useHistory: false });

    assert.match(
      renderCompact(result, { command: 'node dist/cli.js' }),
      /node dist\/cli\.js --full for per-request detail/,
    );
    // Without npm link there is no `ccspike` on the path, so naming it to
    // somebody running from a clone sends them to a command they do not have.
    assert.match(renderCompact(result), /ccspike --full for per-request detail/);
  });
});

describe('counted things are counted in English', () => {
  test('one lineage hop is a hop, not hops', async () => {
    const root = await tempRoot();
    await writeTranscript(root, 'tab-one', [
      userPrompt({ uuid: 'p1', sessionId: 'tab-one', at: 0, text: 'go' }),
      assistant({
        uuid: 'r1',
        parentUuid: 'p1',
        sessionId: 'tab-one',
        at: 60,
        usage: usage({ output: 10, cacheCreation: 1_000, ephemeral5m: 1_000 }),
      }),
      // Directly parented to r1: exactly one hop away, and the heaviest request.
      assistant({
        uuid: 'r2',
        parentUuid: 'r1',
        sessionId: 'tab-one',
        at: 120,
        usage: usage({ output: 10, cacheCreation: 500_000, ephemeral5m: 500_000 }),
      }),
    ]);

    const text = renderCompact(
      await analyze({ window: window5h, root, top: 10, useHistory: false }),
    );
    assert.match(text, /\n\s+1 hop, /, `expected "1 hop", got:\n${text}`);
    assert.ok(!text.includes('1 hops'), 'never "1 hops"');
  });
});
