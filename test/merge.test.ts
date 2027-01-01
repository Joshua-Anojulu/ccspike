import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { emptyIndex, indexEntry } from '../src/parse.ts';
import { mergeRequests, reconcileBuckets, selectCanonicalText } from '../src/merge.ts';
import { assistant, usage, T0 } from './fixtures.ts';

function indexAll(entries: Record<string, unknown>[], sessionId = 'sess-a') {
  const ix = emptyIndex();
  for (const e of entries) indexEntry(ix, e, sessionId);
  return ix;
}

describe('dedupe and merge', () => {
  test('members sharing (sessionId, requestId) collapse into ONE logical request', () => {
    const S = 'sess-a';
    const u = usage({ cacheCreation: 30920, ephemeral1h: 30920, output: 269 });
    const ix = indexAll([
      assistant({ uuid: 'm1', sessionId: S, requestId: 'req_1', usage: u, at: 0 }),
      assistant({ uuid: 'm2', parentUuid: 'm1', sessionId: S, requestId: 'req_1', usage: u, at: 2 }),
      assistant({ uuid: 'm3', parentUuid: 'm2', sessionId: S, requestId: 'req_1', usage: u, at: 5 }),
    ]);
    const { requests } = mergeRequests(ix.usageEntries);

    assert.equal(requests.length, 1);
    const r = requests[0]!;
    // The full member set is retained; no canonical uuid is ever chosen.
    assert.deepEqual(r.memberUuids, ['m1', 'm2', 'm3']);
    // Usage is counted ONCE, not summed across the duplicate lines.
    assert.equal(r.counts.cacheCreation, 30920);
    assert.equal(r.counts.output, 269);
    assert.equal(r.accounting, 'included');
  });

  test('the same requestId in a DIFFERENT session stays separate', () => {
    const ix = emptyIndex();
    indexEntry(ix, assistant({ uuid: 'm1', sessionId: 'sess-a', requestId: 'req_1', usage: usage({ output: 5 }) }), 'sess-a');
    indexEntry(ix, assistant({ uuid: 'm2', sessionId: 'sess-b', requestId: 'req_1', usage: usage({ output: 7 }) }), 'sess-b');
    const { requests } = mergeRequests(ix.usageEntries);
    assert.equal(requests.length, 2);
  });

  test('timestamps retain first and last, never an average', () => {
    const S = 'sess-a';
    const u = usage({ output: 10 });
    // and not the first and last line of the file, which can be out of order
    for (const [a, b] of [[0, 100], [100, 0]] as const) {
      const ix = indexAll([
        assistant({ uuid: 'm1', sessionId: S, requestId: 'req_1', usage: u, at: a }),
        assistant({ uuid: 'm2', sessionId: S, requestId: 'req_1', usage: u, at: b }),
      ]);
      const r = mergeRequests(ix.usageEntries).requests[0]!;
      assert.deepEqual([r.firstTimestamp, r.lastTimestamp], [T0, T0 + 100_000]);
    }
  });

  test('members that disagree on why they stopped, or on the text, lose that and keep the usage', () => {
    const member = (uuid: string, more: Partial<Parameters<typeof assistant>[0]>) =>
      assistant({ uuid, sessionId: 'sess-a', requestId: 'req_1', usage: usage({ output: 10 }), ...more });
    const merged = (...members: Record<string, unknown>[]) => {
      const { requests, diagnostics } = mergeRequests(indexAll(members).usageEntries);
      assert.equal(requests.length, 1);
      assert.deepEqual([requests[0]!.counts.output, requests[0]!.accounting], [10, 'included']);
      return { stopReason: requests[0]!.stopReason, codes: diagnostics.map((d) => d.code) };
    };
    assert.deepEqual(merged(member('m1', { stopReason: 'tool_use' }), member('m2', { stopReason: 'end_turn' })), {
      stopReason: null,
      codes: ['stop-reason-disagreement'],
    });
    assert.deepEqual(merged(member('m1', { text: 'Hello' }), member('m2', { text: 'Hello there' })).codes, []);
    assert.deepEqual(merged(member('m1', { text: 'Hello' }), member('m2', { text: 'Goodbye' })).codes, [
      'content-variant-incompatible',
    ]);
  });

  test('a usage conflict is diagnosed and EXCLUDED from accounting, never resolved silently', () => {
    const S = 'sess-a';
    const ix = indexAll([
      assistant({ uuid: 'm1', sessionId: S, requestId: 'req_1', usage: usage({ output: 100 }) }),
      assistant({ uuid: 'm2', sessionId: S, requestId: 'req_1', usage: usage({ output: 999 }) }),
    ]);
    const { requests, diagnostics } = mergeRequests(ix.usageEntries);
    const r = requests[0]!;
    assert.equal(r.accounting, 'excluded-ambiguous');
    assert.ok(r.diagnostics.includes('usage-conflict'));
    assert.equal(diagnostics.filter((d) => d.code === 'usage-conflict').length, 1);
  });

  test('a line lacking requestId is carried ungrouped, NOT dropped', () => {
    const S = 'sess-a';
    const ix = indexAll([
      assistant({ uuid: 'm1', sessionId: S, requestId: null, usage: usage({ cacheCreation: 500, ephemeral1h: 500 }) }),
    ]);
    const { requests } = mergeRequests(ix.usageEntries);
    const r = requests[0]!;
    assert.equal(r.accounting, 'included-ungrouped');
    assert.ok(r.diagnostics.includes('missing-request-id'));
    // Its tokens still count — accounting is never silently incomplete.
    assert.equal(r.counts.cacheCreation, 500);
  });

  test('uuid is NOT a dedupe fallback — distinct ungrouped lines stay distinct', () => {
    const S = 'sess-a';
    const ix = indexAll([
      assistant({ uuid: 'm1', sessionId: S, requestId: null, usage: usage({ output: 1 }) }),
      assistant({ uuid: 'm2', sessionId: S, requestId: null, usage: usage({ output: 1 }) }),
    ]);
    assert.equal(mergeRequests(ix.usageEntries).requests.length, 2);
  });

  test('model disagreement suppresses metadata but RETAINS the usage', () => {
    const S = 'sess-a';
    const u = usage({ cacheCreation: 700, ephemeral1h: 700 });
    const ix = indexAll([
      assistant({ uuid: 'm1', sessionId: S, requestId: 'req_1', usage: u, model: 'claude-opus-5' }),
      assistant({ uuid: 'm2', sessionId: S, requestId: 'req_1', usage: u, model: 'claude-sonnet-5' }),
    ]);
    const r = mergeRequests(ix.usageEntries).requests[0]!;
    assert.ok(r.diagnostics.includes('model-disagreement'));
    assert.equal(r.model, null, 'metadata suppressed');
    assert.equal(r.accounting, 'included', 'accounting validity is separate from metadata validity');
    assert.equal(r.counts.cacheCreation, 700);
  });

  test('tool_use blocks are extracted directly by id across all member lines', () => {
    const S = 'sess-a';
    const u = usage({ output: 20 });
    const ix = indexAll([
      assistant({ uuid: 'm1', sessionId: S, requestId: 'req_1', usage: u, toolUses: [{ id: 'tu_1', name: 'Read' }] }),
      assistant({ uuid: 'm2', sessionId: S, requestId: 'req_1', usage: u, toolUses: [{ id: 'tu_1', name: 'Read' }, { id: 'tu_2', name: 'Grep' }] }),
    ]);
    const r = mergeRequests(ix.usageEntries).requests[0]!;
    const names = r.toolUses.map((t) => t.name).sort();
    assert.deepEqual(names, ['Grep', 'Read'], 'deduped by id, union across members');
  });
});

describe('cache-creation bucket reconciliation', () => {
  test('buckets that sum exactly leave nothing unclassified', () => {
    const b = reconcileBuckets({
      cache_creation_input_tokens: 1000,
      cache_creation: { ephemeral_5m_input_tokens: 400, ephemeral_1h_input_tokens: 600 },
    });
    assert.equal(b.ephemeral5m, 400);
    assert.equal(b.ephemeral1h, 600);
    assert.equal(b.unclassified, 0);
    assert.equal(b.overflow, 0);
  });

  test('a shortfall surfaces as unclassified creation rather than being discarded', () => {
    const b = reconcileBuckets({
      cache_creation_input_tokens: 1000,
      cache_creation: { ephemeral_5m_input_tokens: 300, ephemeral_1h_input_tokens: 200 },
    });
    assert.equal(b.unclassified, 500);
    assert.equal(b.overflow, 0);
  });

  test('buckets EXCEEDING the total produce an overflow diagnostic, never a negative value', () => {
    // Binding implementer note from the plan review.
    const b = reconcileBuckets({
      cache_creation_input_tokens: 1000,
      cache_creation: { ephemeral_5m_input_tokens: 800, ephemeral_1h_input_tokens: 700 },
    });
    assert.equal(b.unclassified, 0, 'must floor at zero, never go negative');
    assert.equal(b.overflow, 500);

    const ix = emptyIndex();
    indexEntry(
      ix,
      assistant({
        uuid: 'm1',
        sessionId: 'sess-a',
        requestId: 'req_1',
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 1000,
          cache_creation: { ephemeral_5m_input_tokens: 800, ephemeral_1h_input_tokens: 700 },
        },
      }),
      'sess-a',
    );
    const { requests, diagnostics } = mergeRequests(ix.usageEntries);
    assert.ok(requests[0]!.diagnostics.includes('cache-bucket-overflow'));
    assert.equal(diagnostics.filter((d) => d.code === 'cache-bucket-overflow').length, 1);
    // Overflow does not invalidate the observed count.
    assert.equal(requests[0]!.accounting, 'included');
  });

  test('missing bucket detail leaves the whole total unclassified', () => {
    const b = reconcileBuckets({ cache_creation_input_tokens: 750 });
    assert.equal(b.unclassified, 750);
    assert.equal(b.overflow, 0);
  });
});

describe('canonical text selection', () => {
  test('longest snapshot wins when variants are strict prefix extensions', () => {
    const { winner, incompatible } = selectCanonicalText(['abc', 'abcdef', 'ab']);
    assert.equal(winner, 'abcdef');
    assert.deepEqual(incompatible, []);
  });

  test('a variant that is not a prefix of the winner is incompatible', () => {
    const { winner, incompatible } = selectCanonicalText(['abcdef', 'xyz']);
    assert.equal(winner, 'abcdef');
    assert.deepEqual(incompatible, ['xyz']);
  });

  test('empty input yields no winner', () => {
    assert.equal(selectCanonicalText([]).winner, null);
    assert.equal(selectCanonicalText(['']).winner, null);
  });
});
