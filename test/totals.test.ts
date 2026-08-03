import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { emptyIndex, indexEntry } from '../src/parse.ts';
import { mergeRequests } from '../src/merge.ts';
import { computeTotals, resolveTabIdentities } from '../src/analyze.ts';
import { resolveInstant, parseArgs, resolveWindow } from '../src/cli.ts';
import { CATEGORIES } from '../src/types.ts';
import { aiTitle, assistant, usage, userPrompt, T0 } from './fixtures.ts';

function totalsFor(entries: Record<string, unknown>[], sessionId = 'sess-a') {
  const ix = emptyIndex();
  for (const e of entries) indexEntry(ix, e, sessionId);
  const { requests } = mergeRequests(ix.usageEntries);
  return { ix, requests, totals: computeTotals(requests) };
}

describe('category totals', () => {
  test('each category is totalled independently', () => {
    const S = 'sess-a';
    const { totals } = totalsFor([
      assistant({ uuid: 'r1', sessionId: S, requestId: 'req_1', usage: usage({ input: 2, output: 100, cacheRead: 50_000, cacheCreation: 30_000, ephemeral1h: 30_000 }) }),
      assistant({ uuid: 'r2', sessionId: S, requestId: 'req_2', usage: usage({ input: 3, output: 200, cacheRead: 60_000, cacheCreation: 10_000, ephemeral5m: 10_000 }) }),
    ]);

    assert.equal(totals.input.total, 5);
    assert.equal(totals.output.total, 300);
    assert.equal(totals.cacheRead.total, 110_000);
    assert.equal(totals.cacheCreation.total, 40_000);
  });

  test('no summed "billed tokens" figure exists on a total', () => {
    // Structural guarantee: the categories bill differently, so any field that
    // added them would be a false quantity.
    const { totals } = totalsFor([
      assistant({ uuid: 'r1', sessionId: 'sess-a', requestId: 'req_1', usage: usage({ output: 10 }) }),
    ]);
    for (const cat of CATEGORIES) {
      const keys = Object.keys(totals[cat]);
      assert.ok(!keys.includes('billed'), `${cat} must not expose a billed total`);
      assert.ok(!keys.includes('allCategories'), `${cat} must not expose a cross-category sum`);
    }
  });

  test('totals report included / ungrouped / ambiguous so accounting is never silently incomplete', () => {
    const S = 'sess-a';
    const { totals } = totalsFor([
      // normal
      assistant({ uuid: 'a1', sessionId: S, requestId: 'req_1', usage: usage({ cacheCreation: 1000, ephemeral1h: 1000 }) }),
      // ungrouped (no requestId) — counted, flagged
      assistant({ uuid: 'b1', sessionId: S, requestId: null, usage: usage({ cacheCreation: 500, ephemeral1h: 500 }) }),
      // conflicting members — excluded, counted as ambiguous
      assistant({ uuid: 'c1', sessionId: S, requestId: 'req_3', usage: usage({ cacheCreation: 700, ephemeral1h: 700 }) }),
      assistant({ uuid: 'c2', sessionId: S, requestId: 'req_3', usage: usage({ cacheCreation: 999, ephemeral1h: 999 }) }),
    ]);

    const cc = totals.cacheCreation;
    assert.equal(cc.includedRequests, 1);
    assert.equal(cc.ungroupedRequests, 1);
    assert.equal(cc.ambiguousRequests, 1);
    assert.equal(cc.total, 1500, 'ungrouped tokens count; ambiguous tokens do not');
    assert.equal(cc.excludedTotal, 700, 'excluded usage is reported, not silently dropped');
  });
});

describe('tab identity', () => {
  test('ai-title wins over the first prompt', () => {
    const S = 'sess-a';
    const { ix, requests } = totalsFor([
      aiTitle(S, 'Rewriting the scheduler'),
      userPrompt({ uuid: 'p1', sessionId: S, text: 'some early prompt' }),
      assistant({ uuid: 'r1', parentUuid: 'p1', sessionId: S, requestId: 'req_1', usage: usage({ output: 1 }) }),
    ]);
    const tabs = resolveTabIdentities(ix, requests);
    assert.equal(tabs.get(S)?.title, 'Rewriting the scheduler');
    assert.equal(tabs.get(S)?.source, 'ai-title');
  });

  test('falls back to the first prompt, then to a slug', () => {
    const S = 'sess-b';
    const withPrompt = totalsFor([
      userPrompt({ uuid: 'p1', sessionId: S, text: 'fix the flaky test\nsecond line' }),
      assistant({ uuid: 'r1', parentUuid: 'p1', sessionId: S, requestId: 'req_1', usage: usage({ output: 1 }) }),
    ], S);
    const tabs = resolveTabIdentities(withPrompt.ix, withPrompt.requests);
    assert.equal(tabs.get(S)?.source, 'first-prompt');
    assert.equal(tabs.get(S)?.title, 'fix the flaky test');

    const bare = totalsFor([
      assistant({ uuid: 'r1', sessionId: 'sess-cccccccc-long', requestId: 'req_1', usage: usage({ output: 1 }) }),
    ], 'sess-cccccccc-long');
    const bareTabs = resolveTabIdentities(bare.ix, bare.requests);
    assert.equal(bareTabs.get('sess-cccccccc-long')?.source, 'slug');
  });
});

describe('window resolution', () => {
  test('the default window is a trailing five hours', () => {
    const now = T0;
    const w = resolveWindow(parseArgs([]), now);
    assert.equal(w.until, now);
    assert.equal(w.since, now - 5 * 3_600_000);
  });

  test('relative durations resolve against the window end', () => {
    assert.equal(resolveInstant('90m', T0), T0 - 90 * 60_000);
    assert.equal(resolveInstant('2d', T0), T0 - 2 * 86_400_000);
    assert.equal(resolveInstant('30s', T0), T0 - 30_000);
  });

  test('ISO timestamps are accepted', () => {
    assert.equal(resolveInstant('2026-08-03T12:00:00.000Z', T0), T0);
  });

  test('an unparseable time and an inverted window both fail loudly', () => {
    assert.throws(() => resolveInstant('yesterday-ish', T0), /cannot parse time/);
    assert.throws(() => resolveWindow(parseArgs(['--since', '2026-08-03T13:00:00Z', '--until', '2026-08-03T12:00:00Z']), T0), /earlier than/);
  });

  test('unknown options are rejected rather than ignored', () => {
    assert.throws(() => parseArgs(['--totals']), /unknown option/);
    assert.throws(() => parseArgs(['--top', '0']), /positive number/);
  });
});
