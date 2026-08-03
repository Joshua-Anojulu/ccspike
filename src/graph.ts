import type { Index } from './parse.ts';
import type { Diagnostic, DiagnosticCode, LogicalRequest, Transition } from './types.ts';

export interface ContractedGraph {
  /** logicalId -> request */
  byId: Map<string, LogicalRequest>;
  /** Resolved inbound edges, keyed by the child logical id. */
  transitions: Map<string, Transition>;
  diagnostics: Diagnostic[];
}

/**
 * Contract the UUID graph onto logical request nodes.
 *
 * Order is load-bearing and must not be rearranged:
 *   1. the complete UUID graph over ALL entries already exists (the lineage index);
 *   2. usage-bearing entries are grouped into logical nodes retaining their full
 *      member uuid set (done in merge.ts);
 *   3. here, every member uuid is mapped to its logical node and intra-node
 *      edges are discarded;
 *   4. the result is left as a MIXED graph of logical-request nodes and
 *      non-request nodes.
 *
 * Traversing before contraction can stop at another member uuid of the same
 * logical request; contracting without preserving non-request edges loses
 * paths. Measured: 319 of 319 multi-line requests carry internal parent edges
 * among their own members, so without step 3 one request becomes up to 7 nodes
 * with self-transitions.
 */
export function contract(index: Index, requests: LogicalRequest[]): ContractedGraph {
  const byId = new Map<string, LogicalRequest>();
  for (const r of requests) {
    byId.set(r.id, r);
    for (const uuid of r.memberUuids) {
      const node = index.lineage.get(uuid);
      if (node) node.logicalId = r.id;
    }
  }

  const diagnostics: Diagnostic[] = [];
  const transitions = new Map<string, Transition>();

  for (const r of requests) {
    const members = new Set(r.memberUuids);
    const resolved = resolveNearestAncestors(index, r, members, diagnostics);

    const distinct = new Set(resolved.map((x) => x.logicalId));

    if (distinct.size === 0) continue; // diagnostics already recorded

    if (distinct.size > 1) {
      // A request whose parent BRANCHED is fine — one-to-many outgoing edges
      // are valid. What is excluded here is a node with MULTIPLE distinct
      // nearest ancestors, which is a different and genuinely ambiguous shape.
      r.diagnostics.push('lineage-ambiguous');
      diagnostics.push({
        code: 'lineage-ambiguous',
        logicalId: r.id,
        detail: `${distinct.size} distinct nearest-ancestor requests: ${[...distinct].join(', ')}`,
      });
      continue;
    }

    const ancestorId = [...distinct][0]!;
    const ancestor = byId.get(ancestorId);
    if (!ancestor) continue;

    if (ancestor.sessionId !== r.sessionId) {
      // Cross-session stitching is out of scope, not deferred.
      r.diagnostics.push('lineage-cross-session');
      diagnostics.push({
        code: 'lineage-cross-session',
        logicalId: r.id,
        detail: `nearest ancestor ${ancestorId} is in session ${ancestor.sessionId}; transition suppressed`,
      });
      continue;
    }

    const hops = Math.min(...resolved.filter((x) => x.logicalId === ancestorId).map((x) => x.hops));
    const elapsedSeconds =
      r.firstTimestamp !== null && ancestor.firstTimestamp !== null
        ? (r.firstTimestamp - ancestor.firstTimestamp) / 1000
        : null;

    transitions.set(r.id, {
      fromLogicalId: ancestorId,
      toLogicalId: r.id,
      hops,
      elapsedSeconds,
    });
  }

  return { byId, transitions, diagnostics };
}

interface ResolvedAncestor {
  logicalId: string;
  hops: number;
}

/**
 * Follow every EXTERNAL parent edge upward through non-request nodes, stopping
 * at the first request node encountered.
 *
 * Each distinct failure mode gets its own diagnostic. In particular a
 * legitimate root (no parent at all) is NOT the same condition as a parent uuid
 * that is referenced but absent from the indexed corpus, and they must never
 * share a code — one is ordinary structure, the other means the corpus is
 * incomplete.
 */
function resolveNearestAncestors(
  index: Index,
  r: LogicalRequest,
  members: Set<string>,
  diagnostics: Diagnostic[],
): ResolvedAncestor[] {
  const results: ResolvedAncestor[] = [];
  const seenCodes = new Set<DiagnosticCode>();
  let externalEdges = 0;
  let sawNullParent = false;

  const record = (code: DiagnosticCode, detail: string) => {
    if (seenCodes.has(code)) return;
    seenCodes.add(code);
    r.diagnostics.push(code);
    diagnostics.push({ code, logicalId: r.id, detail });
  };

  for (const uuid of r.memberUuids) {
    const self = index.lineage.get(uuid);
    if (!self) continue;
    const parent = self.parentUuid;
    if (parent === null) {
      sawNullParent = true;
      continue;
    }
    // Intra-node edge: discarded by contraction.
    if (members.has(parent)) continue;

    externalEdges++;

    let cur: string | null = parent;
    let hops = 1;
    const visited = new Set<string>([uuid]);

    while (cur !== null) {
      if (visited.has(cur)) {
        record('lineage-cycle', `parent chain from ${uuid} revisits ${cur}; transition suppressed`);
        break;
      }
      visited.add(cur);

      const node = index.lineage.get(cur);
      if (!node) {
        record(
          'lineage-dangling-parent',
          `parent uuid ${cur} is referenced by ${uuid} but absent from the indexed corpus`,
        );
        break;
      }

      // A request node that is not this one: this is the nearest ancestor.
      if (node.logicalId !== undefined && node.logicalId !== r.id) {
        results.push({ logicalId: node.logicalId, hops });
        break;
      }

      // Non-request node, or another member of this same logical request:
      // keep walking upward.
      if (node.parentUuid === null) {
        record('lineage-root', `parent chain from ${uuid} reaches a root with no ancestor request`);
        break;
      }
      cur = node.parentUuid;
      hops++;
    }
  }

  if (externalEdges === 0 && results.length === 0) {
    record(
      'lineage-root',
      sawNullParent
        ? 'request is a lineage root (no parent)'
        : 'request has no external parent edges after contraction',
    );
  }

  return results;
}
