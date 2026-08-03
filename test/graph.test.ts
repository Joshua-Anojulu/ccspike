import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { emptyIndex, indexEntry, type Index } from '../src/parse.ts';
import { mergeRequests } from '../src/merge.ts';
import { contract } from '../src/graph.ts';
import { assistant, attachment, usage, userPrompt } from './fixtures.ts';

function build(entries: Record<string, unknown>[], sessionId = 'sess-a') {
  const ix: Index = emptyIndex();
  for (const e of entries) indexEntry(ix, e, sessionId);
  const { requests } = mergeRequests(ix.usageEntries);
  return { ix, requests, graph: contract(ix, requests) };
}

describe('contraction', () => {
  test('intra-node parent edges are discarded — a multi-line request never points at itself', () => {
    // Measured: 319 of 319 multi-line requests carry internal parent edges among
    // their own members. Without contraction one request becomes several nodes
    // with self-transitions.
    const S = 'sess-a';
    const u = usage({ cacheCreation: 5000, ephemeral1h: 5000 });
    const { requests, graph } = build([
      assistant({ uuid: 'm1', parentUuid: null, sessionId: S, requestId: 'req_1', usage: u, at: 0 }),
      assistant({ uuid: 'm2', parentUuid: 'm1', sessionId: S, requestId: 'req_1', usage: u, at: 1 }),
      assistant({ uuid: 'm3', parentUuid: 'm2', sessionId: S, requestId: 'req_1', usage: u, at: 2 }),
    ]);

    assert.equal(requests.length, 1);
    const r = requests[0]!;
    const t = graph.transitions.get(r.id);
    assert.equal(t, undefined, 'a request must never have a transition to itself');
    assert.ok(r.diagnostics.includes('lineage-root'));
  });

  test('every member uuid maps to its logical node', () => {
    const S = 'sess-a';
    const u = usage({ output: 10 });
    const { ix, requests } = build([
      assistant({ uuid: 'm1', sessionId: S, requestId: 'req_1', usage: u }),
      assistant({ uuid: 'm2', parentUuid: 'm1', sessionId: S, requestId: 'req_1', usage: u }),
    ]);
    const id = requests[0]!.id;
    assert.equal(ix.lineage.get('m1')?.logicalId, id);
    assert.equal(ix.lineage.get('m2')?.logicalId, id);
  });
});

describe('nearest-ancestor resolution over the mixed graph', () => {
  test('traversal passes THROUGH non-request nodes to reach the ancestor request', () => {
    // The whole reason the lineage index covers every entry type.
    const S = 'sess-a';
    const { requests, graph } = build([
      assistant({ uuid: 'r1', parentUuid: null, sessionId: S, requestId: 'req_1', usage: usage({ output: 10 }), at: 0 }),
      attachment({ uuid: 'att1', parentUuid: 'r1', sessionId: S, at: 1 }),
      attachment({ uuid: 'att2', parentUuid: 'att1', sessionId: S, at: 2 }),
      assistant({ uuid: 'r2', parentUuid: 'att2', sessionId: S, requestId: 'req_2', usage: usage({ output: 20 }), at: 30 }),
    ]);

    const r2 = requests.find((r) => r.requestId === 'req_2')!;
    const r1 = requests.find((r) => r.requestId === 'req_1')!;
    const t = graph.transitions.get(r2.id);
    assert.ok(t, 'transition must resolve through the attachment chain');
    assert.equal(t!.fromLogicalId, r1.id);
    assert.equal(t!.hops, 3, 'distance counts lineage hops');
    assert.equal(t!.elapsedSeconds, 30, 'distance also counts elapsed seconds');
  });

  test('a branching parent is fine — fan-out gives BOTH children the same ancestor', () => {
    const S = 'sess-a';
    const { requests, graph } = build([
      assistant({ uuid: 'r1', parentUuid: null, sessionId: S, requestId: 'req_1', usage: usage({ output: 1 }), at: 0 }),
      assistant({ uuid: 'rB', parentUuid: 'r1', sessionId: S, requestId: 'req_B', usage: usage({ output: 2 }), at: 5 }),
      assistant({ uuid: 'rC', parentUuid: 'r1', sessionId: S, requestId: 'req_C', usage: usage({ output: 3 }), at: 7 }),
    ]);
    const r1 = requests.find((r) => r.requestId === 'req_1')!;
    const rB = requests.find((r) => r.requestId === 'req_B')!;
    const rC = requests.find((r) => r.requestId === 'req_C')!;

    assert.equal(graph.transitions.get(rB.id)?.fromLogicalId, r1.id);
    assert.equal(graph.transitions.get(rC.id)?.fromLogicalId, r1.id);
    assert.ok(!rB.diagnostics.includes('lineage-ambiguous'));
    assert.ok(!rC.diagnostics.includes('lineage-ambiguous'));
  });

  test('MULTIPLE distinct nearest ancestors is ambiguous and suppresses the transition', () => {
    const S = 'sess-a';
    const u = usage({ output: 5 });
    // One logical request whose two member lines descend from different requests.
    const { requests, graph } = build([
      assistant({ uuid: 'rA', parentUuid: null, sessionId: S, requestId: 'req_A', usage: u, at: 0 }),
      assistant({ uuid: 'rB', parentUuid: null, sessionId: S, requestId: 'req_B', usage: u, at: 1 }),
      assistant({ uuid: 'm1', parentUuid: 'rA', sessionId: S, requestId: 'req_X', usage: u, at: 10 }),
      assistant({ uuid: 'm2', parentUuid: 'rB', sessionId: S, requestId: 'req_X', usage: u, at: 11 }),
    ]);
    const rX = requests.find((r) => r.requestId === 'req_X')!;
    assert.ok(rX.diagnostics.includes('lineage-ambiguous'));
    assert.equal(graph.transitions.get(rX.id), undefined);
    // Usage is RETAINED — only the transition is suppressed.
    assert.equal(rX.accounting, 'included');
  });

  test('a legitimate root is NOT the same condition as a dangling parent reference', () => {
    // Binding implementer note: these must never share a diagnostic.
    const S = 'sess-a';
    const rooted = build([
      assistant({ uuid: 'r1', parentUuid: null, sessionId: S, requestId: 'req_1', usage: usage({ output: 1 }) }),
    ]);
    const rootReq = rooted.requests[0]!;
    assert.ok(rootReq.diagnostics.includes('lineage-root'));
    assert.ok(!rootReq.diagnostics.includes('lineage-dangling-parent'));

    const dangling = build([
      assistant({ uuid: 'r2', parentUuid: 'ghost-uuid', sessionId: S, requestId: 'req_2', usage: usage({ output: 1 }) }),
    ]);
    const danglingReq = dangling.requests[0]!;
    assert.ok(danglingReq.diagnostics.includes('lineage-dangling-parent'));
    assert.ok(!danglingReq.diagnostics.includes('lineage-root'));
  });

  test('a cycle in the parent chain is detected and does not hang', () => {
    const S = 'sess-a';
    const ix = emptyIndex();
    indexEntry(ix, assistant({ uuid: 'r1', parentUuid: 'x2', sessionId: S, requestId: 'req_1', usage: usage({ output: 1 }) }), S);
    indexEntry(ix, attachment({ uuid: 'x1', parentUuid: 'x2', sessionId: S }), S);
    indexEntry(ix, attachment({ uuid: 'x2', parentUuid: 'x1', sessionId: S }), S);
    const { requests } = mergeRequests(ix.usageEntries);
    const graph = contract(ix, requests);

    assert.ok(requests[0]!.diagnostics.includes('lineage-cycle'));
    assert.equal(graph.transitions.get(requests[0]!.id), undefined);
    assert.equal(requests[0]!.accounting, 'included', 'usage survives a broken lineage');
  });

  test('a cross-session ancestor suppresses the transition — stitching is out of scope', () => {
    const ix = emptyIndex();
    indexEntry(ix, assistant({ uuid: 'r1', parentUuid: null, sessionId: 'sess-a', requestId: 'req_1', usage: usage({ output: 1 }) }), 'sess-a');
    indexEntry(ix, assistant({ uuid: 'r2', parentUuid: 'r1', sessionId: 'sess-b', requestId: 'req_2', usage: usage({ output: 2 }) }), 'sess-b');
    const { requests } = mergeRequests(ix.usageEntries);
    const graph = contract(ix, requests);

    const r2 = requests.find((r) => r.sessionId === 'sess-b')!;
    assert.ok(r2.diagnostics.includes('lineage-cross-session'));
    assert.equal(graph.transitions.get(r2.id), undefined);
  });

  test('a user prompt between two requests is traversed like any other non-request node', () => {
    const S = 'sess-a';
    const { requests, graph } = build([
      assistant({ uuid: 'r1', parentUuid: null, sessionId: S, requestId: 'req_1', usage: usage({ output: 1 }), at: 0 }),
      userPrompt({ uuid: 'p1', parentUuid: 'r1', sessionId: S, at: 2, text: 'do the next thing' }),
      assistant({ uuid: 'r2', parentUuid: 'p1', sessionId: S, requestId: 'req_2', usage: usage({ output: 2 }), at: 4 }),
    ]);
    const r1 = requests.find((r) => r.requestId === 'req_1')!;
    const r2 = requests.find((r) => r.requestId === 'req_2')!;
    assert.equal(graph.transitions.get(r2.id)?.fromLogicalId, r1.id);
    assert.equal(graph.transitions.get(r2.id)?.hops, 2);
  });
});
