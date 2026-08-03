# ccspike

[![CI](https://github.com/Joshua-Anojulu/ccspike/actions/workflows/ci.yml/badge.svg)](https://github.com/Joshua-Anojulu/ccspike/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Find and contextualize the requests that dominate a Claude Code usage window.

If you run a lot of Claude Code tabs at once, the usage percentage moves without telling you
which tab or which action moved it. `ccspike` reads the transcripts already on disk and ranks
the requests that dominated a window — **per token category, per tab** — with the surrounding
prompts and tool calls shown as temporal context.

Offline, read-only, no daemon. Because the JSONL is durable, it works retroactively on spikes
that happened before you installed it.

```bash
npx ccspike
```

## What it actually tells you

<!-- Illustrative output. Fabricated, not a real session — see Privacy below. -->

```
  ccspike · trailing 5h · 453 requests · 5 tabs

  CACHE-CREATION  2.60M
       1.09M   42%  Audit the billing service              176 req
       1.05M   40%  Migrate the scheduler                  122 req
      250.4K   10%  Rewrite the ingest worker              104 req
      124.2K    5%  Draft the release notes                 41 req

  HEAVIEST SINGLE REQUEST
    275.9K  11%  19:37:19  Audit the billing service
    prompt: "keep going"
    8 hops, 8.0m from its ancestor

  diffuse, ranking not informative:  raw input 844 (top-10 2%) · output 443.1K (top-10 16%) · cache-read 78.48M (top-10 4%)
  ccspike --full for per-request detail
```

Concentration is real but **category-specific**. On one measured five-hour window of 425
requests, ten requests accounted for **79.4% of cache-creation** — with a single request at
719K, 514× the median — while output (13.2%) and cache-read (6.6%) were diffusely spread.
Ranking finds something worth finding in cache-creation. It mostly does not elsewhere, and the
report says so rather than implying otherwise.

**Concentration is also window-dependent, and the tool will not pretend otherwise.** Widen to
24 hours and the same workload flattens to a top-10 share of 34.3% — the heaviest ten requests
sit within a few percent of each other rather than forming a spike. Both numbers are real. A
five-hour window is where a single dominant request stands out; a day-long one mostly tells you
which tab was busy. This is why every ranking is printed with its share of the window: so you
can see whether the ranking is meaningful before you act on it, rather than trusting that a
"top 10" implies concentration.

## Options

| Flag | Meaning |
|---|---|
| `--full` | The detailed report: every category ranked, plus diagnostics. |
| `--status` | One line, for a status bar. Cached — see below. |
| `--since <when>` | Window start, inclusive. ISO timestamp or relative (`5h`, `90m`, `2d`). |
| `--until <when>` | Window end, exclusive. Default: now. |
| `--top <n>` | Requests ranked per category, with `--full`. Default: 10. |
| `--json` | Machine-readable output instead of the terminal report. |
| `--no-prompts` | Redact prompt text and tab titles from `--json`. |
| `--no-history` | Skip `~/.claude/history.jsonl` prompt correlation. |
| `--config-dir <p>` | Override the config directory (else `CLAUDE_CONFIG_DIR`, else `~/.claude`). |
| `--session <id>` | Which tab counts as "here" for `--status`. Usually read from stdin. |
| `--status-ttl <ms>` | How long a cached status snapshot stays fresh. Default: 60000. |
| `--status-width <n>` | Character budget for `--status`. Else `CCSPIKE_STATUS_WIDTH`, else `COLUMNS`. |

## Using it inside a Claude Code session

Dropping out to a terminal to ask why your terminal is slow is a poor trade, so
there are two in-session paths.

**A `/ccspike` skill.** Copy `skill/ccspike/` into `~/.claude/skills/`. Then
`/ccspike` prints the compact view inline, `/ccspike full` the detailed one, and
`/ccspike 24h` widens the window.

**A status line.** Add to `~/.claude/settings.json`:

```json
"statusLine": { "type": "command", "command": "ccspike --status" }
```

Claude Code passes the session id on stdin, so each tab reports its own share:

```
cc 2.7M/5h · here 1.05M 40% · top Audit the billin… 1.10M
```

A full analysis takes about a second — far too slow to repeat on every render —
so `--status` serves a cached snapshot and only one process recomputes when it
expires. With many tabs open that matters: a cold cache would otherwise start
one analysis per tab simultaneously. The cache lives in the OS temp directory,
never in the Claude config directory, which stays strictly read-only.

### It fits the room it is given

There is no single correct width. Everyone pairs this with a different status
line in a different terminal, and tab titles vary wildly in length, so the line
is assembled from clauses in priority order and degrades to fit its budget —
dropping the window total first (whatever status line you already run probably
shows it), then your own tab's share, keeping *which tab is responsible* longest:

```
--status-width 70   cc 2.7M/5h · here 1.05M 40% · top Audit the billin… 1.10M
--status-width 40   here 1.05M 40% · top Audit the… 1.10M
--status-width 25   top Audit the bil… 1.10M
--status-width 0    (nothing — there is no room)
```

### Already have a status line?

Claude Code allows only one command, so compose rather than replace. The wrapper
runs yours first, measures how many columns it actually used, and hands ccspike
the remainder:

```json
"statusLine": {
  "type": "command",
  "command": "node /path/to/ccspike/statusline/compose.mjs \"<your existing command>\""
}
```

Both children receive the same stdin payload, since stdin can only be consumed
once and whichever ran second would otherwise be unable to identify the tab. If
your command fails, hangs, or writes to stderr, ccspike's segment still renders.

## Three things it deliberately refuses to do

**It never sums token categories.** Raw input, output, cache-read and cache-creation bill
differently, so a combined "billed tokens" number would be a fabricated quantity. Every total,
share and ranking is category-qualified — *"15.0% of window cache-creation"*, never *"15.0% of
the window"*. There is no total-tokens field anywhere in the output, including the JSON.

**It never claims causation.** Everything around a request is labelled temporal context. Two
plausible causal stories were tested against real data and both failed: the largest observed
cache-creation event had no preceding tool call (a 0.5KB prompt) and landed 36 seconds after the
previous request, ruling out both large payloads and idle-TTL expiry. If you want to know *why*
a request was expensive, this tool will disappoint you — honestly, and on purpose.

**It does not estimate wasted or re-cached tokens.** This was the original headline feature and
it was cut, because it is not identifiable from these fields. Aggregate counts cannot distinguish
*re-writing old content* from *dropping old content and adding new*, and multiple cache
breakpoints are invisible in aggregate: two requests with identical totals can represent zero
rewriting or nearly total rewriting. Calling any such figure an "upper bound" would have been an
unearned claim.

## How the accounting works

**Requests are logical, not lines.** One request often spans several JSONL lines. They are
grouped by `(sessionId, requestId)` and merged by explicit per-field rules — `usage` must be
identical across members, `tool_use` is extracted directly by id, timestamps keep first and last
and are never averaged. `uuid` is not a dedupe fallback; it collapses almost nothing.

**The graph is built over every entry type, then contracted.** On live data 47% of usage-bearing
entries have a parent that is not itself a request, so a graph over assistant lines alone loses
nearly half its edges. And 319 of 319 multi-line requests carry parent edges among their own
members, so without contraction one request becomes several nodes pointing at itself. Build
first, contract second — the order is load-bearing.

**Windowing happens after merging.** A multi-line request can straddle a boundary, so filtering
raw lines first would create partial nodes and false conflicts. Each logical request gets an
event timestamp (its earliest member) and boundaries are inclusive-start, exclusive-end.

**Accounting validity is separate from context validity.** Most anomalies do not invalidate an
observed usage count, so their tokens stay in the totals and only the affected feature is
suppressed:

| Diagnostic | Usage in totals | Effect |
|---|---|---|
| `usage` conflict between members | **excluded** | counted as ambiguous; accounting untrustworthy |
| missing `requestId` | included, ungrouped | flagged possibly-duplicate |
| `model` / `stop_reason` disagreement | retained | that metadata suppressed |
| incompatible content variants | retained | context suppressed for that request |
| unresolved / ambiguous lineage | retained | that transition suppressed |

Every category total reports included / ungrouped / ambiguous counts, so the accounting is never
silently incomplete.

**Tabs are identified by `ai-title`, not `cwd`.** Concurrent tabs frequently share one working
directory, which collapses the whole workload into a single bucket. Claude Code already writes a
generated title per session; fallbacks are first user message, then a slug.

**Prompt correlation is lineage-first.** `~/.claude/history.jsonl` is consulted only where its
entry carries a matching `sessionId`. With many concurrent tabs, temporal proximity alone would
routinely attach another tab's prompt.

**Units are fixed.** Distance is *(lineage hops, elapsed seconds)* — both, always. Payload size
is **UTF-8 bytes**, never estimated tokens; there is no tokenizer in v1 and no byte count is ever
presented as a token count.

## Privacy

Transcripts contain your full prompts and generated tab titles. The terminal report shows prompt
excerpts, and `--json` carries excerpts and titles — **use `--no-prompts` before sharing output
anywhere.** No real transcript is committed to this repository; all test fixtures are synthetic.

`ccspike` is strictly read-only against `~/.claude`. It never modifies, rotates or prunes
transcript files.

## Not in v1

`--live` OAuth percentage · sidechain analysis · rewrite/waste estimation · exact parity with
Anthropic's usage-block algorithm · cross-session chain stitching · dollar cost estimation.

The default window is a **trailing five-hour analysis window**. It makes no claim to reproduce
Anthropic's usage block, and no billing claim of any kind.

## Development

```bash
npm install
npm test        # 42 tests: parsing, dedupe/contraction, graph, bucket reconciliation, totals
npm run build
```

## License

MIT
