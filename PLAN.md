---
review_provenance:
  status: approved-final
  schema_version: 2
  final_body_sha256: 19f1ad83cf6dc9b80bd8618bf0184062773fe77a81efcc9e94bde1739be0eabe
  historical_cross_model_review: true
  final_body_cross_model_approved: true
  degraded_rounds: []
  reviewer_version_override: true
  rounds:
    - round: 1
      schema_version: 2
      reviewer: codex
      model: codex-cli/0.146.0
      grounding: repo
      qualifying: true
      session: 019fc74b-1a5c-7ed1-99cf-73bf17f0ffd8
      body_sha256: 96cf83d1483a7dcd396fb78da5a0d4525c6b6e2675dc1a6c9d85eeea0dafd8ca
      verdict: REVISE
      findings: 20
    - round: 2
      schema_version: 2
      reviewer: codex
      model: codex-cli/0.146.0
      grounding: repo
      qualifying: true
      session: 019fc74b-1a5c-7ed1-99cf-73bf17f0ffd8
      body_sha256: 09452c41018d04fe5cbe2db2ef503158100c551925bfb2cc7671dd16adf64ecd
      verdict: REVISE
      findings: 16
    - round: 3
      schema_version: 2
      reviewer: codex
      model: codex-cli/0.146.0
      grounding: repo
      qualifying: true
      session: 019fc74b-1a5c-7ed1-99cf-73bf17f0ffd8
      body_sha256: 309217deef215937a5bed79736d7c06f14fe60334113686cccc1fef1c716410d
      verdict: REVISE
      findings: 12
    - round: 4
      schema_version: 2
      reviewer: codex
      model: codex-cli/0.146.0
      grounding: repo
      qualifying: true
      session: 019fc74b-1a5c-7ed1-99cf-73bf17f0ffd8
      body_sha256: 19f1ad83cf6dc9b80bd8618bf0184062773fe77a81efcc9e94bde1739be0eabe
      verdict: APPROVED
      findings: 0
---

# Plan: ccspike — find and contextualize the requests that dominate a Claude Code usage window
_Locked via grill — by Claude + Josh. Revised after Codex rounds 1–2._

## Goal

Josh runs 15–17 concurrent Claude Code terminal tabs inside a 5-hour usage window and sees the usage
percentage jump without knowing which tab or which action contributed. `ccspike` is an offline CLI
that reads the transcripts already on disk (`~/.claude/projects/**/*.jsonl`) over a **trailing
five-hour analysis window** and ranks the requests that dominated it — **per token category, per
tab** — presenting surrounding prompts and tool calls as temporal context, never as cause.

Measured on live data (trailing five hours, 425 deduped requests), the concentration is **specific
to cache-creation** and does not generalise across categories:

| Category | Window total | Top-10 share of that category | Median req | Max req |
|---|---|---|---|---|
| Cache-creation | 6.59M | **79.4%** | 1.4K | 719K (514×) |
| Output | 0.38M | 13.2% | 0.5K | 8.1K |
| Cache-read | 114.9M | 6.6% | 171K | 764K |

Ten requests explain four-fifths of window **cache-creation**, while output and cache-read are
diffusely spread. Finding those ten needs correct accounting, not sophisticated inference — the
central lesson of two review rounds.

## Approach

### Phase 1 — records

1. **Discover transcripts.** Enumerate `~/.claude/projects/**/*.jsonl` (honouring
   `CLAUDE_CONFIG_DIR`). Filter by mtime before parsing. Stream line-by-line.

2. **Index every entry, not only usage-bearing ones.** Two stores:
   - a **lineage index**, `uuid → {type, parentUuid, sessionId, requestId, timestamp}`, over **all**
     entry types;
   - a **context store** holding only the content fields reporting needs — user prompt text,
     `tool_result` payload sizes, `tool_use` names and ids, `ai-title`, model.

   The lineage index alone cannot supply the report; keeping them separate stops the graph structure
   from carrying content weight.

   Mandatory, not defensive: measured on 984 usage-bearing entries, **47% have a parent that is not
   itself a request** (439 `attachment`, 19 `user`). A graph over assistant lines alone loses nearly
   half its edges.

3. **Build the graph, then contract — in this exact order.** Traversing before contraction can stop
   at another member UUID of the same logical request; contracting without preserving non-request
   edges loses paths. Therefore:
   1. build the complete UUID graph over **all** entries;
   2. group usage-bearing entries by `(sessionId, requestId)` into logical request nodes, each
      retaining its **full member UUID set** — no canonical UUID is ever chosen;
   3. map every member UUID to its logical node, discarding intra-node edges;
   4. leave the result as a **mixed graph** of logical-request nodes and non-request nodes.

   Verified necessary: **319 of 319 multi-line requests carry internal parent edges among their own
   members**. Without contraction one request becomes up to 7 nodes with self-transitions.

4. **Merge member lines by explicit field rules**, never a generic union:
   - `usage` — must be identical across members; conflict is a diagnostic, never silently resolved.
     (Measured: 0 conflicts across 3,789 keys, 2,410 of them multi-line.)
   - `tool_use` — extracted **directly** from all member lines, keyed by `tool_use.id`. Reporting
     needs tool names and ids, so it must not be gated on solving general content merging.
   - `text` / `thinking` — member arrays are retained as-is. These blocks have no stable ids, so
     where a canonical snapshot is genuinely required, selection is deterministic: **strict prefix
     extension, longest snapshot wins**; any variant that is not a prefix of the winner goes to
     diagnostics. Not computed unless an output path needs it.
   - `timestamp` — retain first and last; never average.
   - `model`, `stop_reason` — must agree; disagreement is a diagnostic.
   - `parentUuid` — not merged; consumed by edge resolution in step 3.

   Dedupe key is `(sessionId, requestId)`. **`uuid` is not a fallback** — 7,571 distinct uuids across
   7,829 lines collapses almost nothing.

   The one sampled line **lacking `requestId`** is not dropped: it is carried as an explicitly
   ungrouped, possibly-duplicate request, and every category total reports
   **included / excluded / ambiguous** counts so the accounting is never silently incomplete.

### Phase 2 — structure

5. **Resolve nearest-ancestor requests over the mixed graph.** For each logical node, follow every
   external parent edge upward through non-request nodes, stopping at the first request node
   encountered. Require **all** resolved paths to reach the same in-session request. Diagnose
   separately: missing parent edge, cycle, cross-session edge, or multiple distinct results.

6. **Transitions may fan out.** A request with children B and C gives each of them A as its unique
   nearest ancestor, and both transitions are valid — one-to-many outgoing edges are permitted.
   Exclude only nodes with **zero or multiple** nearest-ancestor requests, not nodes whose parent
   happened to branch. Timestamps are display and tie-break only, never the ordering mechanism.

7. **Session scope.** `sessionId` is the tab identity and requires no stitching: measured across 19
   files, zero contain more than one `sessionId` and zero disagree with their filename. Cross-session
   stitching is out of scope, not deferred.

8. **Diagnostics have differentiated effects — accounting validity is separate from
   contextualization validity.** Most anomalies do not invalidate an observed usage count:

   | Diagnostic | Usage in totals/rankings | Effect |
   |---|---|---|
   | `usage` conflict between members | **excluded** | counted under *ambiguous*; accounting untrustworthy |
   | missing `requestId` | **included, ungrouped** | flagged possibly-duplicate |
   | `model` / `stop_reason` disagreement | retained | that metadata suppressed |
   | incompatible content variants | retained | context suppressed for that node |
   | unresolved / ambiguous lineage | retained | that transition suppressed only |

### Phase 3 — reporting

9. **Report token categories separately. Never sum them.** Raw input, output, cache-read, and
   cache-creation bill differently. Every ranking, share, and total is category-qualified: *"X% of
   window cache-creation"*, never *"X% of the window"*. No summed "billed tokens" figure exists
   anywhere in the output.

10. **Reconcile the cache-creation buckets without double counting.** Treat
    `cache_creation_input_tokens` as the reconciliation total and `ephemeral_5m_input_tokens` /
    `ephemeral_1h_input_tokens` as its breakdown. Where they do not sum, expose the difference as
    *unclassified creation* rather than discarding or double-counting it.

11. **Rank and contextualize.** Per category and per tab: the heaviest requests, with the preceding
    `tool_result` payload sizes, the tool calls in the ancestor request, the idle gap, and the
    nearest user prompt. Every association is labelled **temporal context**.

    Units are fixed so output is comparable across implementations:
    - **distance** = *(lineage hops, elapsed seconds)* — both, always;
    - **payload size** = **UTF-8 bytes**, never estimated tokens. No tokenizer is introduced in v1,
      and byte counts are never presented as token counts.

12. **Prompt correlation is lineage-first.** Prefer prompts found in the transcript lineage. Global
    `~/.claude/history.jsonl` is used **only** where its entry carries a matching `sessionId` —
    verified present in that file — otherwise the prompt is omitted. With 15–17 concurrent tabs,
    temporal proximity alone would routinely attach another tab's prompt.

13. **Tab identity from `ai-title`.** All 17 sessions report `cwd = C:\Users\josha`, so the
    directory grouping used by ccusage collapses the entire workload into one bucket. Claude Code
    already writes a generated `ai-title` per session. Fall back to first user message, then slug.

14. **Window filtering happens AFTER merging, on logical nodes.** A multi-line request can straddle
    a boundary; filtering raw lines first would create partial nodes, false conflicts and lost edges.
    Build logical requests first, assign each a documented **event timestamp** (its earliest member
    timestamp), then apply boundaries **inclusive-start, exclusive-end**.

    v1 takes explicit `--since` / `--until`, defaulting to a **trailing five-hour analysis window**.
    That phrase is used throughout: v1 makes no claim to reproduce Anthropic's usage block, and
    "usage block" is reserved for the deferred exact-parity work.

15. **Output.** Terminal report plus `--json`.

16. **Package.** Public repo, MIT, `npx ccspike`. Synthetic fixtures only.

## Deferred to v1.1+ (explicitly not in v1)

- **`--live` OAuth percentage.** The decision stands — offline by default, live opt-in — but ships
  later. When it does, the API percentage is **global window context only** and is never used as a
  per-request or per-tab denominator, since allocating it requires pricing semantics this tool
  rejects.
- **Sidechain analysis.** 0 sidechain requests in the 8h sample, so any rule would be untested.
  Requires a schema-level identity definition (first sidechain node after crossing from a
  non-sidechain ancestor, or a dedicated agent id) before it can be built.
- **Rewrite/"waste" estimation.** Removed from v1 entirely. See Risks.
- **Exact ccusage block-algorithm parity.**

## Key decisions & tradeoffs

- **Headline metric changed during review, overturning a grill decision.** Josh chose "wasted
  re-cache tokens". Codex showed it is not identifiable from these fields — aggregate counts cannot
  distinguish *re-writing old content* from *dropping old content and adding new*, nor see which of
  several cache breakpoints matched. The plan also contradicted itself, promising "correlates, not
  causes" while headlining an inferred causal quantity. The tool now leads with observed
  cache-creation. **This needs Josh's sign-off.**
- **The rewrite estimator is cut from v1, not merely flagged.** It depends on reliable transitions
  plus detection of compaction, clear, and model-change boundaries — the least mature parts of the
  design — and "upper bound" is not mathematically guaranteed when token counts do not establish
  content overlap. Calling it an upper bound would have been a second unearned claim.
- **Contraction and full-entry traversal are foundational**, not optimisations. Both were measured to
  be load-bearing.
- **Merge duplicates, don't drop them** — an arbitrary winner discards parent and tool metadata.
- **Post-hoc CLI, not a daemon or hook.** The JSONL is durable, so the tool works retroactively on
  spikes predating installation, with no background process to fail silently.
- **TypeScript/Node** for `npx` distribution.

## Risks / open questions

- **Causation stays unproven, deliberately.** Two hypotheses were falsified during the grill: the
  719K event had no preceding tool call (0.5KB prompt) and landed 36s after the previous request,
  ruling out both large payloads and idle-TTL expiry. The tool ranks and contextualizes; it does not
  explain. Users wanting "why" will be disappointed — that is the honest position, and the reason
  "explain" was removed from the goal statement.
- **Redundant-write accounting is not recoverable from these fields.** Multiple cache breakpoints are
  invisible in aggregate usage: two requests with identical totals can represent zero rewriting or
  nearly total rewriting. No arithmetic on these fields resolves it, which is why the estimator is
  cut rather than refined.
- **Validation targets are exactly:** transcript parsing, dedupe and contraction, graph construction,
  bucket reconciliation, and category totals. The tool makes no billing claim, so none is tested; the
  API percentage is not a token-level oracle and no test will treat it as one.
- **Content-merge behaviour is unverified.** Whether assistant records are cumulative snapshots or
  unique-per-line blocks has not been measured. Step 4 avoids depending on the answer — `tool_use` is
  extracted directly by id, and the strict-prefix rule only runs where a canonical text snapshot is
  actually required — but the branch taken in practice must be confirmed during implementation.
- **Ambiguous-lineage volume is unknown.** How many transitions get excluded as branch splits/joins
  has not been measured; if it is large, the context feature degrades quietly. Needs instrumenting.
- **Privacy in a public repo.** Transcripts contain full prompts and titles. No real `.jsonl` may be
  committed; fixtures must be synthetic. `--json` carries titles and prompt excerpts, so any share
  affordance is a leak risk.
- **Cross-platform.** Developed on Windows; path handling and `CLAUDE_CONFIG_DIR` need coverage.

## Out of scope

- Hooks, daemons, watchers, statuslines, background processes.
- Real-time alerting.
- Automatic mitigation (`/clear`, disabling MCP servers, killing tabs).
- Cross-session or cross-tab chain stitching.
- Dollar cost estimation; non-Anthropic providers.
- Reproducing Anthropic's usage-percentage arithmetic.
- Modifying, rotating or pruning transcript files. Strictly read-only against `~/.claude`.
