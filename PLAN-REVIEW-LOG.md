# PLAN-REVIEW-LOG — ccspike

**Task:** Build `ccspike`, an offline CLI that attributes Claude Code usage spikes across
concurrent terminal tabs within a 5-hour window, reporting wasted re-cache tokens.

## Act 1 — Grill (Claude ↔ Josh)

Resolved by interview, each backed by measurement against live transcripts:

- **Interface:** post-hoc CLI. Rejected daemon/hook/statusline — the JSONL is durable, so a
  post-hoc tool works retroactively and has no background process to fail silently.
- **Scope:** forensics + culprit-tool aggregation. No prevention, no hooks, no auto-mitigation.
- **Headline metric:** wasted re-cache tokens. Rejected per-tab share (not actionable),
  context size (leading indicator only), cost-per-turn (too abstract).
- **Stack:** TypeScript/Node for `npx` distribution. Rejected Python/uv, Rust.
- **Visibility:** public repo, MIT. Synthetic fixtures only — never commit real transcripts.
- **Credentials:** offline by default; `--live` opt-in for the authoritative percentage.
  Rejected always-poll (trust cost for a public npx tool) and never-poll (loses framing).

Empirical findings that shaped the plan (measured during Act 1):
- 5h window: 327 deduped requests, 5.86M billed tokens.
- Median request 2.2K; largest 720K (327×). Top 10 requests = 81% of the window.
- Naive line-summing overcounts 2.4× (13.44M vs 5.54M) — `requestId` dedupe is mandatory.
- All 17 sessions report `cwd = C:\Users\josha`, so directory-based grouping (ccusage) is useless here.
- `ai-title` provides a free human-readable per-tab label.
- Two causal hypotheses were FALSIFIED: the 719K event had no preceding tool call (0.5KB prompt)
  and occurred 36s after the prior request, ruling out both large payloads and idle-TTL expiry.

## Act 2 — Review (Claude ↔ Codex)

**Reviewer selection:** auto-selection FAILED CLOSED. `codex` probe returned `codex-cli 0.146.0`,
outside `verified_versions: ">=0.130 <0.146"`; all other verified rows are `selection: explicit-only`.
Josh explicitly selected `reviewer=codex`, accepting the unverified-sandbox override. Rationale
recorded: blast radius is one new repo containing one file, and `--ignore-user-config` + `-s read-only`
is filesystem-verified to block writes on exactly 0.146.0.

**Canary (2026-08-03):** PASSED with structured policy-denial evidence on both write routes —
`patch rejected: writing is blocked by read-only sandbox` and
`powershell Set-Content ... rejected: blocked by policy`. No file created; `git status` clean apart
from the staged PLAN.md and OMC's own `.omc/` state dir.

**Caps:** MAX_ROUNDS=5, MAX_ATTEMPTS=8. PLAN_FILE=PLAN.md, LOG_FILE=PLAN-REVIEW-LOG.md.


### Round 1 — codex

- model: codex-cli 0.146.0 (explicit override; outside verified_versions)
- grounding: repo | qualifying: true | session: 019fc74b-1a5c-7ed1-99cf-73bf17f0ffd8
- body_sha256 reviewed: 96cf83d1483a7dcd396fb78da5a0d4525c6b6e2675dc1a6c9d85eeea0dafd8ca
- **Grounding caveat, reviewer's own words:** the read-only sandbox allowed PLAN.md but
  DENIED access to C:\Users\josha\.claude, so it could not reproduce any transcript claim.
  Findings 9-14 were raised as unverifiable. Claude answered them by direct measurement below.

VERDICT: REVISE — 20 findings.

The plan is not sound enough to implement its headline metric. The basic “find unusually expensive requests” concept is strong; the claimed “wasted re-cache tokens” calculation is not validated and is frequently non-identifiable from these fields.

Note: the read-only sandbox allowed `PLAN.md` but denied access to `C:\Users\josha\.claude`, so I could not independently reproduce the transcript counts or resume/requestId claims. Those empirical assertions therefore remain unverified in this review.

1. **The waste formula assumes token-count overlap implies content overlap.** Example: previous context `C=700K`; auto-compaction replaces it with a newly generated 100K summary; current `read=0, creation=100K`. The formula reports 100K wasted even though none of the newly written tokens necessarily existed before.  
Fix: Rename the result an “upper-bound suspected rewrite” and suppress it across compaction, clear, branch, model-change, and unexplained context-shrink boundaries.

2. **It overcounts ordinary uncached additions when total context does not grow enough.** Example: previous `C=100K`; current request retains a 40K cached prefix and legitimately introduces 60K new tokens, yielding `read=40K, creation=60K, C=100K`. The formula calls all 60K waste despite no demonstrated rewrite.  
Fix: Do not infer redundant creation from aggregate counts; require evidence that the created range corresponds to a previously created/read range.

3. **Multiple breakpoints destroy the single-overlap model.** Aggregate `cache_read` does not identify which breakpoint matched, while `cache_creation` may combine new suffixes, expired prefixes, and writes under different policies. Two requests with identical totals can represent zero waste or nearly total rewrites.  
Fix: Treat aggregate usage as insufficient for exact waste accounting and report observed read/creation deltas separately.

4. **The 5-minute and 1-hour creation buckets are ignored.** Rewriting a deliberately short-lived 5m segment after expiry is not equivalent to losing a 1h cache entry, yet the formula labels both identically. It also cannot establish whether a write refreshed old material or created new material.  
Fix: Preserve and report `ephemeral_5m_input_tokens` and `ephemeral_1h_input_tokens` separately; do not combine them into a definitive waste value.

5. **`C = cache_read + cache_creation` is not “context established after the request.”** It omits uncached input, the assistant output that may appear in the next turn, cache breakpoint placement, and provider-side cache state after completion.  
Fix: Call `C` “cache-accounted input tokens for this request,” not cached context state, and remove state-transition claims based on it.

6. **`min(Cprev, Cn)` does not make compaction safe.** It merely caps the false positive: a 700K→100K compaction can still be scored as a 100K redundant rewrite.  
Fix: Break the chain at detected or suspected compaction instead of applying `min`.

7. **The formula can undercount a real rewrite after a chain boundary.** The first request after a resume, fork, missing record, parse failure, or changed session ID is forced to zero even if it recreates hundreds of thousands of expired tokens.  
Fix: Report first-request cache creation as “unclassified” rather than zero waste.

8. **“Waste” is a causal and normative claim the evidence cannot support.** A cache creation charge may result from expiry, breakpoint changes, compaction, model behavior, or genuinely new context. The plan admits these causes are unknown but nevertheless headlines the inferred amount as wasted spend.  
Fix: Rename the metric to “large cache-creation events” or “suspected repeated cache writes” and never total it as proven waste.

9. **The requestId dedupe rule is insufficiently specified.** Even if `requestId` is commonly present and collapses the reported 2.4× duplication, the plan does not define its scope, collision handling, conflicting repeated usage objects, or whether retries share an identifier.  
Fix: Empirically publish coverage/collision/conflict counts and dedupe on a scoped key such as `(sessionId, requestId)`, rejecting conflicting usage records into diagnostics.

10. **`uuid` is not a safe fallback without verification.** If duplicate content-block lines each have their own transcript-entry UUID, it collapses nothing; if UUID denotes a message, it might work, but the plan merely assumes this.  
Fix: Test UUID cardinality against repeated requestIds; otherwise use a conservative usage fingerprint plus message ID/timestamp and flag ambiguous records rather than silently deduping.

11. **Boolean sidechain partitioning can merge unrelated agents.** Multiple subagents belonging to one session can all have `isSidechain=true`; `(sessionId, true)` would splice independent contexts into one artificial chain.  
Fix: Partition sidechains by their actual agent/transcript identity or parent lineage, not the boolean alone.

12. **Timestamp sorting does not reconstruct causal conversation order.** Equal timestamps, delayed writes, concurrent requests, retries, clock anomalies, and parallel sidechains can reorder events without producing a negative duration. The proposed guard catches only one symptom.  
Fix: Build order from `uuid`/`parentUuid` or equivalent lineage, using timestamp only as a display field and fallback with an explicit ambiguity flag.

13. **Dedupe and chaining interact dangerously.** Choosing an arbitrary duplicate line can discard the entry carrying useful parent, content-block, or timestamp metadata even when usage is identical.  
Fix: Merge duplicate records into one logical request, retaining the union of metadata and content rather than dropping all but one line.

14. **The resume risk is unsupported as written.** A title such as “Return to previous session” proves user intent, not that Claude changed `sessionId`; ordinary resume may preserve it, while forked sessions may intentionally change it.  
Fix: Compare pre/post-resume lineage, file path, sessionId, parentUuid, and first-request cache usage in real data before designing cross-session stitching.

15. **Automatically stitching changed session IDs would itself be hazardous.** Similar titles, prompts, or timing can join independent tabs and manufacture huge transitions.  
Fix: Never stitch solely by title or proximity; require an explicit continuation/fork identifier, otherwise show a possible-resume annotation without chaining.

16. **The window algorithm is underspecified and may produce blocks longer than five hours.** “First request following a gap greater than five hours” does not define subsequent boundaries during continuous activity; a user active without such a gap could receive a multi-day “current block.”  
Fix: Reproduce the exact tested ccusage block algorithm, including maximum block duration, boundary inclusivity, and timezone handling, with fixtures.

17. **“Billed tokens” is ambiguous.** Raw input, output, cache reads, 5m writes, and 1h writes have different billing weights; summing token counts is not monetary spend and may not reconcile with the usage percentage.  
Fix: Label raw totals by token category, and only call a value billed cost when applying documented model- and cache-policy-specific rates.

18. **Tool/prompt attribution is weaker than the report implies.** “Nearest prompt” and “preceding tool calls” can cross branches, refer to unrelated concurrent work, or omit embedded user messages; proximity is not ownership or cause.  
Fix: Attach context through conversation lineage and label every association as temporal context, with distances and ambiguity.

19. **The plan lacks validation targets for its central metric.** Synthetic fixtures can validate implementation of the formula, but not whether the formula corresponds to actual redundant cache writes. Percentage movement is not an independent token-level oracle.  
Fix: Restrict tests to parsing/accounting invariants and explicitly state that redundancy cannot be validated from transcript usage aggregates alone.

20. **A much simpler tool captures most of the demonstrated value.** The plan’s own data says roughly ten requests dominate the window; ranking deduped requests by cache creation, cache read, output, and total category counts per session finds those events without speculative transition arithmetic.  
Fix: Ship v1 as a deduped heavy-request explorer with per-tab/category breakdowns, context timelines, and correlates; leave “waste estimation” as an opt-in experimental view.

VERDICT: REVISE
### Claude's response

**Accepted and applied (14 of 20).**

- **#8, #20, #1, #2, #3, #6, #19 — the headline metric.** Accepted, and this is the substantive
  outcome of the round. Aggregate usage fields cannot distinguish *re-writing old content* from
  *dropping old content and adding new content*, nor identify which of several cache breakpoints
  matched. The plan had also contradicted itself: it committed to "report correlates, not causes"
  and then headlined an inferred causal quantity. The tool now leads with observed large
  cache-creation events; the estimator survives only behind `--experimental-rewrite`, labelled an
  upper bound, suppressed across compaction/clear/model-change boundaries.
  #20's simpler alternative is right on its own evidence: the 9 spikes were originally found by
  sorting on cache_creation, before the formula was ever written.
- **#13 merge rather than drop duplicates** — accepted, cheap, prevents metadata loss.
- **#12 lineage over timestamps** — accepted and now *verified implementable*.
- **#11 sidechain partition by lineage root** — accepted.
- **#7 first-in-chain reported unclassified, not zero** — accepted.
- **#16 implement the real ccusage block algorithm incl. max block duration** — accepted; the
  previous "gap > 5h" rule left blocks unbounded during continuous activity.
- **#17, #5, #4 token category separation; no summed "billed" figure; preserve 5m/1h buckets**
  — accepted, including the renaming of `C` to "cache-accounted input tokens for this request".
- **#18 attribution labelled as temporal context with distance + ambiguity** — accepted.
- **#9 dedupe key scoping** — accepted; key is now `(sessionId, requestId)`, conflicts to diagnostics.
- **#10 uuid fallback** — accepted; **measurement proved the reviewer right and the plan wrong.**

**Answered by measurement (the reviewer flagged these as unverifiable; sample = 7,829 usage-bearing
lines across 19 files, 8h/24h windows):**

| # | Question | Measured |
|---|---|---|
| 9 | requestId coverage / conflicts | present 7,828/7,829; 3,789 keys; 2,410 span >1 line; max 7; **conflicting usage = 0**; message.id 1:1 |
| 10 | is uuid a safe fallback | **No.** 7,571 distinct uuids / 7,829 lines — collapses almost nothing. Fallback removed. |
| 12 | is lineage available | **Yes — parentUuid on 100%** of usage lines. |
| 11 | sidechain structure | 0 sidechain requests in 8h; path is fixture-only, flagged as untested. |
| 14 | does resume change sessionId | **No.** 19 files, zero with >1 sessionId, zero filename/sessionId mismatches. |

**Rejected / resolved differently (2).**

- **#14 and #15 — cross-session stitching.** The reviewer was right that the resume hazard was
  unsupported (it was inferred from a session *title*). But the fix is not "investigate before
  designing stitching" — measurement shows there is nothing to stitch. Cross-session stitching is
  removed from the plan entirely rather than deferred, which also disposes of #15's hazard.
- **#2** is accepted in substance but is not an independent defect: its example is the same
  non-identifiability as #1/#3 seen from the other side. Logged as one accepted finding, not three.

### Round 2 — codex

- session: 019fc74b-1a5c-7ed1-99cf-73bf17f0ffd8 (resumed) | grounding: repo | qualifying: true
- body_sha256 reviewed: 09452c41018d04fe5cbe2db2ef503158100c551925bfb2cc7671dd16adf64ecd
- Opened by confirming the round-1 fix landed: "The revision fixes the central integrity
  problem: 'large cache-creation events' is an honest observed metric."

VERDICT: REVISE — 16 findings.

The revision fixes the central integrity problem: “large cache-creation events” is an honest observed metric, provided every ranking and share is category-specific. Several implementation-critical lineage and merge details remain unresolved.

1. **The lineage design appears to build a graph only from usage-bearing assistant lines.** `parentUuid` commonly points to intervening user, tool-result, or other transcript entries rather than directly to the preceding usage-bearing request, so universal presence does not imply request-to-request resolvability.  
Fix: Parse lightweight lineage fields from every transcript entry and traverse through non-request nodes to find the nearest ancestor logical request.

2. **A merged request cannot simply retain a “union” of `parentUuid` and `uuid`.** Duplicate lines have distinct UUIDs and may form an internal chain; treating every UUID/parent edge equally can make one API request appear as several nodes or create self-transitions after contraction.  
Fix: Define contraction explicitly: all UUIDs for one `(sessionId, requestId)` form one logical node, internal edges disappear, external incoming edges attach to that node, and external outgoing edges leave it.

3. **The request’s canonical position is unspecified.** The earliest duplicate may identify the request’s external parent, while the latest UUID may be the parent referenced by the following transcript entry; arbitrarily selecting either breaks one side of the chain.  
Fix: Preserve the complete member-UUID set and resolve graph edges before or during node contraction rather than choosing a canonical UUID.

4. **“Union of content blocks” can duplicate content.** Assistant records may contain cumulative snapshots rather than one unique block per line; naïve concatenation or structural union can repeat text and tool calls.  
Fix: Merge content by stable block identity—such as `tool_use.id`—and otherwise use the most complete compatible `message.content` snapshot, emitting diagnostics for incompatible variants.

5. **Zero usage conflicts do not prove all metadata can be merged safely.** Model, timestamp, parentage, content, and stop metadata may legitimately differ across member lines.  
Fix: Specify field-by-field merge rules and diagnostics instead of applying a generic metadata union.

6. **Lineage can branch, so “order requests” is still too linear.** After parallel tool work or branching, a logical request may have multiple descendant paths; a single predecessor/successor chain is not necessarily defined. A timestamp tie-break would conceal that ambiguity.  
Fix: Model a DAG, derive transitions only where a request has one unambiguous nearest ancestor request, and exclude branch joins/splits from transition analysis.

7. **“Partition sidechains by lineage root” is not yet a valid identity rule.** Independent branches can share the same ultimate session root, while a sidechain may begin beneath a parent request; “root” needs a schema-level definition.  
Fix: Define a sidechain root as the first sidechain node after crossing from a non-sidechain ancestor, or use a dedicated agent identifier when present; keep this feature experimental until real data validates it.

8. **The headline statistics still imply an invalid cross-category total.** “Top 10 requests = 81% of the window” and “largest 720K” are ambiguous after the plan rejects summed token totals. They are only meaningful for a named category or a documented weighted measure.  
Fix: Restate every empirical statistic with its exact category and denominator, or remove it.

9. **“Relative shares” remains ambiguous.** A request cannot honestly receive one share of a window when input, output, cache reads, and cache writes are deliberately not combined.  
Fix: Show separate shares such as “X% of window cache creation” and “Y% of window output,” never a general request/window share.

10. **The bucket normalization is unspecified and risks double counting.** Implementations may report `cache_creation_input_tokens` alongside its 5m/1h breakdown; summing all three would count the same creation twice. Missing bucket details also need defined behavior.  
Fix: Treat the aggregate as a reconciliation total, use bucket fields as its breakdown, and expose an “unclassified creation” remainder when they do not sum.

11. **The `--live` percentage language reintroduces attribution ambiguity.** `fiveHourResetsAt` can authoritatively bound a window, but the API’s usage percentage cannot be allocated among local requests without pricing/weighting semantics the plan excludes.  
Fix: Display live percentage only as global window context; never use it as a per-request or per-tab denominator.

12. **“Explain” overpromises relative to the plan’s own causation rule.** The goal says “find and explain,” while Risks correctly says the tool “does not explain.”  
Fix: Rename the promise to “find and contextualize.”

13. **The experimental estimator still adds scope without validated value.** It requires reliable transitions plus detection of compaction, clear, model changes, and shrink boundaries—the least mature parts of the design—and “upper bound” is not mathematically guaranteed when token counts do not establish content overlap.  
Fix: Remove it from v1; if retained later, call it an experimental heuristic, not an upper bound.

14. **Compaction and clear detection are not defined.** “Suppressed across” those events sounds safe but cannot be implemented from the plan without specifying observable markers and conservative fallback behavior.  
Fix: Either enumerate exact schema markers and tests or suppress every transition whose continuity cannot be positively established.

15. **History-based “nearest user prompt” may cross sessions or tabs.** Temporal proximity alone is especially unsafe with 15–17 concurrent terminals, and an ambiguity flag does not make an unrelated prompt useful.  
Fix: Prefer prompts in the transcript lineage; use global history only when it carries a matching session identifier, otherwise omit it.

16. **The remaining v1 scope is larger than necessary.** Exact ccusage compatibility, live OAuth/API integration, history correlation, sidechain logic, cross-platform credentials, and an experimental estimator are several independent failure surfaces around a simple heavy-request report.  
Fix: Ship v1 with offline discovery, validated merge/contraction, category-specific rankings, transcript-local context, explicit ranges, and JSON output; defer live mode, sidechains, global history, and rewrite estimation.

The default product direction is now defensible, but the request-node contraction and full-entry lineage traversal are foundational correctness gaps. Implementing the current wording would likely produce broken or ambiguous chains even though every usage-bearing line has `parentUuid`.

VERDICT: REVISE
### Claude's response

**Two foundational findings were verified by measurement and are decisive.**

| # | Claim | Measured | Outcome |
|---|---|---|---|
| 1 | parentUuid often points at a non-request entry | **47%** of 984 usage-bearing entries (439 `attachment`, 19 `user`) | CONFIRMED — full-entry traversal now mandatory |
| 2/3 | duplicate lines form internal uuid chains | **319 of 319** multi-line requests | CONFIRMED — explicit node contraction now specified |

Codex was right that the round-1 wording "would likely produce broken or ambiguous chains even though
every usage-bearing line has parentUuid." Verifying `parentUuid` *presence* and assuming
*resolvability* was my error; presence is 100%, request-to-request resolvability is 53%.

**Accepted and applied (14 of 16).**

- **#1** full-entry lineage index; traverse through non-request nodes.
- **#2/#3** explicit contraction semantics: member set retained in full, no canonical UUID chosen,
  internal edges discarded, external edges attached to the node.
- **#4** content merged by `tool_use.id`, most-complete-snapshot rule for cumulative records,
  diagnostics on incompatible variants.
- **#5** field-by-field merge rules replacing the generic metadata union.
- **#6** DAG, not a chain; transitions only where the nearest ancestor request is unambiguous.
- **#8** every empirical statistic restated with its category and denominator. This was a real
  self-inflicted regression — the revision outlawed summed totals and then reused "top 10 = 81% of
  the window". Recomputed per category, the finding is **better**: the power law exists only in
  cache-creation (top 10 = 79.4%), while output (13.2%) and cache-read (6.6%) are diffusely spread.
- **#9** category-qualified shares only; no general request/window share exists in the output.
- **#10** aggregate treated as reconciliation total, buckets as breakdown, remainder exposed as
  "unclassified creation".
- **#11** live percentage is global window context only, never a per-request/per-tab denominator.
- **#12** goal reworded "find and contextualize"; "explain" removed.
- **#13** estimator **removed from v1 entirely**, not merely renamed. Accepted in full: "upper bound"
  is not guaranteed when token counts do not establish content overlap, so keeping it would have
  been a second unearned claim.
- **#14** dissolves with #13 — no compaction/clear detection is needed once the estimator is gone.
- **#15** prompt correlation is lineage-first; global history used only on a matching `sessionId`,
  which that file was verified to carry.
- **#7, #16** sidechains and live mode deferred out of v1 with explicit re-entry criteria.

**Partially rejected (1).**

- **#16, global history.** Deferring it wholesale is rejected. `history.jsonl` was verified to carry
  `sessionId`, so the #15 safety condition is satisfiable today; deferring a feature whose only
  hazard is already closed would trade a real capability for no risk reduction. Retained under the
  session-match gate. The rest of #16's scope cut is accepted.

**Noted, not actioned.**

- **#13's "no validated value"** is accepted as to v1. Josh explicitly chose "wasted re-cache tokens"
  as the headline during Act 1, so its removal is surfaced for sign-off rather than settled here.

### Round 3 — codex

- session: 019fc74b-1a5c-7ed1-99cf-73bf17f0ffd8 (resumed) | grounding: repo | qualifying: true
- body_sha256 reviewed: 309217deef215937a5bed79736d7c06f14fe60334113686cccc1fef1c716410d
- Closing assessment: "Once the mixed-graph traversal and deterministic content handling are
  specified, this is sound enough to build."

VERDICT: REVISE — 12 findings, all spec-level.

The plan is close, and the category-separated product is now honestly framed and appropriately scoped. The global-history gate is reasonable because `sessionId` was empirically verified. A few graph and merge ambiguities remain material enough to resolve before implementation.

1. **“Nearest ancestor request” lacks an exact traversal algorithm.** A contracted node can expose several external parent edges, missing parents, cycles, or ancestors in another session; “exactly one unambiguous” is not operationally defined.  
Fix: Traverse each external parent edge through the full-entry parent graph, stop at the first request node, require all resolved paths to reach the same in-session request, and diagnose missing edges, cycles, cross-session edges, or multiple results.

2. **Branch splits should not automatically invalidate transitions.** If request A has children B and C, each child can still have A as its unique nearest ancestor; excluding both loses valid temporal context merely because A branched.  
Fix: Permit one-to-many outgoing transitions and exclude only nodes with zero or multiple nearest ancestor requests after contraction.

3. **The relationship between contraction and traversal needs ordering.** Traversing before contraction can stop at another UUID belonging to the same logical request; contracting without preserving non-request edges can lose paths.  
Fix: Build the complete UUID graph first, map request-member UUIDs to logical nodes, discard intra-node edges, then traverse the resulting mixed graph of logical-request and non-request nodes.

4. **“Most complete compatible snapshot” is not implementable as specified.** Neither completeness nor compatibility is defined, and text/thinking blocks lack the stable IDs available to `tool_use`; the Risks section incorrectly says step 4 already handles both formats.  
Fix: Retain original member content arrays, dedupe only blocks with stable IDs, and define deterministic snapshot selection—such as strict prefix extension with the longest snapshot winning; send all non-prefix variants to diagnostics.

5. **Tool extraction should not depend on solving general content merging.** The report needs tool names and IDs, not necessarily a synthetic canonical assistant message.  
Fix: Extract `tool_use` records directly from all member lines keyed by `tool_use.id`, leaving text/thinking snapshots unmerged unless required for output.

6. **The all-entry index omits fields required by later reporting.** `{type, parentUuid, sessionId, requestId, timestamp}` cannot supply user prompts, tool-result payload sizes, tool calls, titles, or model metadata.  
Fix: Specify a second lightweight context store containing only the required content fields, rather than implying the declared index is sufficient.

7. **The requestId-less row currently disappears from category totals.** Routing it to diagnostics avoids false dedupe but makes the supposedly correct accounting silently incomplete.  
Fix: Include it as an explicitly ungrouped, potentially duplicate request and show included/excluded/ambiguous category totals, or prove via `message.id` that it can be safely identified.

8. **Diagnostic records need defined effects on totals and rankings.** Usage conflicts, model conflicts, incompatible content, and unresolved lineage should not all have the same consequence; most do not invalidate the observed usage counts.  
Fix: Separate accounting validity from contextualization validity: retain trustworthy usage in rankings while suppressing only the affected metadata or transition.

9. **“Distance” and tool-result “size” are undefined.** Implementations could report timestamp distance, lineage hops, bytes, characters, or guessed tokens, producing incomparable output.  
Fix: Define prompt/tool distance as lineage hops plus elapsed time, and payload size as UTF-8 bytes unless an actual tokenizer is deliberately introduced.

10. **Window filtering must occur after request merging.** A multi-line request can straddle `--since` or `--until`; filtering individual lines first can create partial nodes, false conflicts, or lost external edges.  
Fix: Parse candidate files and build logical requests first, assign each request a documented event timestamp, then apply inclusive/exclusive window boundaries to logical nodes.

11. **The default “trailing five hours” is not necessarily the user’s actual Claude usage block.** The plan acknowledges this, but “reconstructs a usage window” can still suggest parity it explicitly deferred.  
Fix: Call it a trailing-five-hour analysis window everywhere in v1 and reserve “Claude usage block” for future exact parity.

12. **Validation language still mentions Anthropic billing despite billing being out of scope.** This muddies the otherwise clean category-observation contract.  
Fix: Validate transcript parsing, dedupe, bucket reconciliation, graph contraction, and category totals; remove the claim about matching billing entirely.

Once the mixed-graph traversal and deterministic content handling are specified, this is sound enough to build. The remaining scope—offline category rankings, transcript-local context, session-gated history, explicit time ranges, and JSON—is reasonable for v1.

VERDICT: REVISE
### Claude's response

**All 12 accepted and applied.** No rejections this round — every finding was a genuine
under-specification or, in one case, an error I introduced in round 2.

- **#2 corrects my own regression.** Round 2 excluded branch splits wholesale from transition
  analysis. That was wrong: if A has children B and C, each still has A as its *unique* nearest
  ancestor, so both transitions are valid. Exclusion now applies only to nodes with **zero or
  multiple** nearest-ancestor requests — not to nodes whose parent happened to branch. One-to-many
  outgoing edges are explicitly permitted.
- **#1** nearest-ancestor traversal is now an algorithm, not an adjective: follow every external
  parent edge upward through non-request nodes, stop at the first request node, require all paths to
  agree and to stay in-session; missing edges, cycles, cross-session edges and multiple results are
  four *separate* diagnostics.
- **#3** ordering fixed and made explicit: build the complete UUID graph → group into logical nodes →
  map members and discard intra-node edges → traverse the resulting mixed graph. Traversing first
  would have stopped at a sibling member of the same request.
- **#4** "most complete compatible snapshot" replaced with a deterministic rule — strict prefix
  extension, longest wins, non-prefix variants to diagnostics — and the Risks text that wrongly
  claimed step 4 already handled both record formats is corrected.
- **#5** `tool_use` is now extracted directly by `tool_use.id` from all member lines, so reporting
  never depends on solving general content merging. This is a real simplification, not just a
  correctness fix.
- **#6** the single index is split into a lineage index and a separate context store; the former
  genuinely could not supply prompts, payload sizes, titles or model metadata.
- **#7** the `requestId`-less row is carried as an ungrouped possibly-duplicate request instead of
  vanishing, and every category total now reports included / excluded / ambiguous.
- **#8** diagnostics are no longer uniform. A model-name disagreement now suppresses metadata while
  the usage count survives; only a usage conflict removes a request from totals. Encoded as an
  explicit table separating accounting validity from contextualization validity.
- **#9** units pinned: distance = (lineage hops, elapsed seconds); payload size = UTF-8 bytes, with
  no tokenizer in v1 and no byte count ever presented as tokens.
- **#10** window filtering moved after merging, onto logical nodes, with a documented event timestamp
  (earliest member) and inclusive-start/exclusive-end boundaries. Filtering raw lines first would
  have produced partial nodes at boundaries.
- **#11** "trailing five-hour analysis window" is now used throughout, including in the Goal;
  "usage block" is reserved for the deferred parity work.
- **#12** the billing-comparison language is gone. Validation targets are enumerated: parsing,
  dedupe/contraction, graph construction, bucket reconciliation, category totals.

### Round 4 — codex

- session: 019fc74b-1a5c-7ed1-99cf-73bf17f0ffd8 (resumed) | grounding: repo | qualifying: true
- body_sha256 reviewed: 19f1ad83cf6dc9b80bd8618bf0184062773fe77a81efcc9e94bde1739be0eabe

The current plan is sound enough to implement.

The contraction sequence, mixed-graph traversal, nearest-ancestor rules, and diagnostic effects are now explicit and internally consistent. Category separation is maintained throughout, including rankings, shares, totals, cache-creation bucket reconciliation, and the empirical claims. The session-gated `history.jsonl` correlation is appropriately constrained and does not need deferral.

The v1 scope is also reasonable: offline analysis, category-specific rankings, graph-backed temporal context, explicit windows, and terminal/JSON output. Deferred features contain the speculative or insufficiently validated work.

Two non-blocking implementation cautions:

- If the 5m and 1h bucket sum exceeds `cache_creation_input_tokens`, emit a reconciliation diagnostic rather than reporting a negative “unclassified” value.
- Distinguish a legitimate root node with no parent from a referenced parent UUID missing from the indexed corpus.

Those are ordinary implementation details already compatible with the plan’s diagnostic model, not reasons to revise it.

VERDICT: APPROVED
### Claude's response

Converged at round 4 of 5. No changes made to the plan body.

The two non-blocking cautions are recorded HERE rather than in PLAN.md deliberately: editing the body
after approval would break the approved hash and downgrade provenance from `approved-final` to
`approved-stale`. Codex stated both are "ordinary implementation details already compatible with the
plan's diagnostic model, not reasons to revise it." They are binding on the implementer:

1. If `ephemeral_5m + ephemeral_1h` EXCEEDS `cache_creation_input_tokens`, emit a reconciliation
   diagnostic — never report a negative "unclassified creation".
2. Distinguish a legitimate root node (no parent) from a referenced parent UUID absent from the
   indexed corpus. These are different conditions and must not share a diagnostic.

## Resolution

- **Verdict:** APPROVED at round 4 (MAX_ROUNDS=5, MAX_ATTEMPTS=8 — neither exhausted).
- **Provenance:** `approved-final`, validated by `scripts/validate-provenance.sh` (exit 0).
  `plan-hash.sh --verify` confirms the body matches the recorded hash.
- **Rounds:** 1 REVISE (20 findings) → 2 REVISE (16) → 3 REVISE (12) → 4 APPROVED.
- **Honest caveat on the artifact:** the reviewer ran on codex-cli 0.146.0, OUTSIDE its
  `verified_versions` range, under Josh's explicit override. The canary passed with structured
  sandbox denials on both write routes, and no file was written at any point across five Codex
  invocations. But the full read-only acceptance test has never passed on this CLI version, so the
  read-only guarantee here rests on the canary plus the filesystem-verified behaviour of
  `--ignore-user-config` on 0.146.0 — not on the acceptance test. `reviewer_version_override: true`
  is recorded in the frontmatter.
- **Second caveat:** the sandbox that protected the repo also blocked `C:\Users\josha\.claude`, so
  Codex could never verify a single empirical claim itself. Every measurement in this plan was made
  by Claude. Codex's contribution was adversarial reasoning about what the data could and could not
  support — which is where it found the two foundational defects.

## What the two acts actually changed

- Act 1 killed the wrong tool: `cwd` is useless here (all 17 tabs report the same directory), and
  `ai-title` makes tab identity free. It also falsified two causal hypotheses with measurements
  before either reached the plan.
- Act 2 killed the wrong metric. "Wasted re-cache tokens" was unprovable from these fields; the plan
  had contradicted itself by promising correlates and headlining a cause.
- Act 2 then caught two foundational graph defects that would have produced silently broken output:
  47% of parent edges point at non-request entries, and 319/319 multi-line requests carry internal
  edges requiring contraction.

---

## Divergence from the approved plan (2026-08-03, post-approval)

PLAN.md is left byte-for-byte as approved so its `final_body_sha256` keeps
verifying. This section records where the shipped tool has since moved past it,
so the plan is never mistaken for a current description of the code.

**Status line, added.** PLAN.md lists "Hooks, daemons, watchers, statuslines,
background processes" under Out of scope. A status line now ships (`--status`,
plus `statusline/compose.mjs`). Josh asked for it explicitly after using the CLI
and finding that dropping out to a terminal defeated the purpose.

The out-of-scope entry was not arbitrary and the reasons still hold, so the
implementation is constrained to respect them:

- **No daemon, no watcher, no background process.** `--status` is the same
  one-shot read-only CLI. It runs, prints, exits.
- **Nothing is written to `~/.claude`.** The snapshot cache lives in the OS temp
  directory. The read-only guarantee is intact and is asserted by a test.
- **No polling.** A snapshot is recomputed on demand when it ages past its TTL,
  and a lock ensures one process does it rather than one per tab.

**Compact output is now the default; the plan's report is `--full`.** Item 15
says "Terminal report plus --json". Both still exist. What changed is which one
you get by default: on live windows the raw-input and cache-read rankings are
ten rows tied at identical values (top-10 share 1-4%), which pushed the only
informative section below ninety lines of noise.

**Prompt correlation is stricter than item 12 describes.** The plan gates
`history.jsonl` on a matching `sessionId`, which shipped. Implementation then
found that `isMeta` flags only some harness-injected user turns: 125 of 443 over
24h were harness-generated with `isMeta` unset. Those are now excluded from
prompt reporting too.

None of these touch the accounting core the four review rounds actually
hardened - merging, contraction, lineage, diagnostics, category separation.
A re-review would be warranted before v1.0 if the status line grows scope.
