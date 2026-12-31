# ccspike

Claude Code is a coding assistant that runs in a terminal. Keep several of its tabs open and the
usage meter climbs with no sign of which tab is doing it. ccspike reads the records Claude Code
already keeps on your computer and names the tab, and the one request, that took the biggest share.

It runs offline, it only reads, and it works on a jump that happened before you installed it.

![Terminal output on a dark background. The first line reads "ccspike, trailing 5h, 433 requests,
5 tabs". Under the heading "CACHE-CREATION 3.80M, top 10 requests 76%" five tabs are listed with
their share of it: "Trace the memory leak in the worker" 1.76M and 46% over 148 requests, "Port the
config parser to TypeScript" 1.23M and 32%, "Fix the flaky upload test" 544.5K and 14%, "Review
pull request 214" 195.8K and 5%, "Draft the release notes" 67.1K and 2%. Under "HEAVIEST SINGLE
REQUEST": 690.0K, 18%, at 12:10:06, in the memory leak tab, with the prompt "show me the diff" and
the note "3 hops, 1.4m from its ancestor". The last lines say raw input, output and cache-read are
diffuse and that ranking them is not informative, and that one diagnostic is waiting in the full
report.](docs/report.png)

That is the tool's own output, not a drawing of it. The transcripts behind it are invented, written
by `docs/demo.mjs`, so no private prompt is in the picture, and the two commands under "Try it"
print it again on any machine, down to the clock times. In that window of 433 requests, the ten
heaviest hold 76% of all the cache-creation tokens and one request holds 18%. The other three kinds
of token are spread so evenly that a ranking of them says nothing, and the report says so on its
last line instead of printing one anyway.

Cache-creation is the kind that spikes. It counts the text written into the prompt cache, so a
single request that re-reads a large file can be hundreds of times the size of its neighbours,
while the request before and after it look ordinary.

## Try it

```bash
git clone https://github.com/Joshua-Anojulu/ccspike
cd ccspike
npm install
npm run build

node dist/cli.js                    # your own trailing five hours
node dist/cli.js --full             # every category ranked, plus diagnostics
```

It is not on npm, so `npx ccspike` does not work yet. `npm link` after the build gives you the short
`ccspike` command, which is what the status line and the skill below expect.

Nothing to look at? If the window is empty the report names the directory it read and says what it
found there, so you can tell a quiet afternoon from a config directory that is not where ccspike
looked.

These two commands print the picture above, number for number:

```bash
node docs/demo.mjs /tmp/ccspike-demo 2026-12-31T16:00:00Z
node dist/cli.js --config-dir /tmp/ccspike-demo \
  --since 2026-12-31T11:00:00Z --until 2026-12-31T16:00:00Z
```

The timestamp pins the invented corpus to fixed clock times and the window to fixed edges. Without
it the generator anchors itself to now, which is friendlier to poke at and gives you numbers that
drift a little from mine as the window slides.

## What is measured and what is not

I built this because I run fifteen to seventeen Claude Code tabs at once and the usage percentage
moves without saying which tab moved it. The figures in this README marked *on my machine* come
from my own transcripts while I was building the tool. They are not in this repository, and you
cannot rerun them: transcripts hold full prompts and generated tab titles, so none is committed
here. Everything else, the picture and every command above, I ran on Linux with Node 22 against the
synthetic corpus, and you can run the same.

**Concentration is category-specific.** On my machine, over a five-hour window of 425 requests, ten
requests were 79.4% of cache-creation, with a single one at 719K against a median of 1.4K, while
output (13.2%) and cache-read (6.6%) were spread thin. The synthetic corpus shows the same shape:
76.2% for cache-creation, 11.5% for output, 5.7% for cache-read, which `--full` prints beside each
ranking.

**Concentration also depends on the window, and in a direction nothing guarantees.** On the
synthetic corpus the top ten are 76.2% of the five-hour window and 17.2% of its last hour, because
most of the heavy requests sit further back. Swap `--since 2026-12-31T15:00:00Z` into the second
command above and the same corpus answers `top 10 requests 17%, nothing stands out`. On my machine
the same workload went the other way: concentrated over five hours, flat over twenty-four. So every
ranking carries its share of the window, and a category whose heaviest request holds less than a
tenth of it is labelled diffuse, to show whether the ranking is worth acting on before you act
on it.

## Three things it will not do

**It never adds the token categories together.** Raw input, output, cache-read and cache-creation
are counted separately and do not cost the same, so a sum of them is a number nothing bills on.
Every total, share and ranking names its category: *"15.0% of window cache-creation"*, never
*"15.0% of the window"*. There is no total-tokens field anywhere, including in the JSON.

**It never claims a cause.** Everything around a request is labelled temporal context. I tested two
plausible causal stories on my machine and both failed: the largest cache-creation event there had
no preceding tool call (the prompt was 0.5KB) and landed 36 seconds after the previous request,
which rules out both a large payload and an idle cache expiring. If you want to know *why* a request
was expensive, this tool will disappoint you, on purpose.

**It does not estimate wasted or re-cached tokens.** That was the feature I set out to build, and I
cut it, because it cannot be identified from these fields. Aggregate counts cannot tell *rewriting
old content* apart from *dropping old content and adding new*, and several cache breakpoints are
invisible in the aggregate: two requests with identical totals can mean no rewriting at all or
almost nothing but. Calling such a figure an upper bound would have been a claim I could not keep.

## How the accounting works

**Requests are logical, not lines.** One request often spans several JSONL lines. They are grouped
by `(sessionId, requestId)` and merged by explicit per-field rules: `usage` must be identical across
members, `tool_use` is taken by id, timestamps keep first and last and are never averaged. `uuid` is
not a fallback key; on my machine 7,571 distinct uuids across 7,829 lines collapsed almost nothing.

**The graph is built over every entry type, then contracted.** On my machine 47% of usage-bearing
entries had a parent that is not itself a request, so a graph over assistant lines alone loses
nearly half its edges. And 319 of 319 multi-line requests carried parent edges among their own
members, so without contraction one request becomes several nodes pointing at itself. Build first,
contract second. The order is load-bearing.

**Windowing happens after merging.** A multi-line request can straddle a boundary, so filtering raw
lines first would make partial nodes and false conflicts. Each logical request takes the timestamp
of its earliest member, and boundaries are inclusive at the start, exclusive at the end.

**Accounting validity is separate from context validity.** Most anomalies do not invalidate an
observed usage count, so their tokens stay in the totals and only the affected feature is
suppressed:

| Diagnostic | Usage in totals | Effect |
|---|---|---|
| `usage` conflict between members | **excluded** | counted as ambiguous; accounting untrustworthy |
| missing `requestId` | included, ungrouped | flagged possibly-duplicate |
| `model` or `stop_reason` disagreement | retained | that metadata suppressed |
| incompatible content variants | retained | context suppressed for that request |
| unresolved or ambiguous lineage | retained | that transition suppressed |

Every category total reports its included, ungrouped and ambiguous counts, so the accounting is
never quietly incomplete.

**Tabs are identified by `ai-title`, not `cwd`.** Concurrent tabs often share one working directory,
which collapses the whole workload into a single bucket. Claude Code already writes a generated
title per session. The fallbacks are the first user message, then a slug of the session id. Turns
the harness injects into the user role are not treated as prompts: on my machine 125 of 443 user
text turns over 24 hours were harness envelopes that `isMeta` had left unflagged.

**Prompt correlation is lineage-first.** `~/.claude/history.jsonl` is consulted only where its entry
carries a matching `sessionId`. With many tabs open, nearness in time alone would regularly attach
another tab's prompt.

**Units are fixed.** Distance is always a pair, lineage hops and elapsed seconds. Payload size is
UTF-8 bytes, never estimated tokens: there is no tokenizer in v1, and no byte count is ever shown as
a token count.

## Options

| Flag | Meaning |
|---|---|
| `--full` | The detailed report: every category ranked, plus diagnostics. |
| `--status` | One line, for a status bar. Cached, see below. |
| `--since <when>` | Window start, inclusive. ISO timestamp or relative (`5h`, `90m`, `2d`). |
| `--until <when>` | Window end, exclusive. ISO timestamp or relative. Default: now. |
| `--top <n>` | Requests ranked per category. Default: 10. |
| `--json` | Machine-readable output instead of the terminal report. |
| `--no-prompts` | Redact prompt text and tab titles from `--json`. |
| `--no-history` | Skip `~/.claude/history.jsonl` prompt correlation. |
| `--config-dir <p>` | Override the config directory (else `CLAUDE_CONFIG_DIR`, else `~/.claude`). |
| `--session <id>` | Which tab counts as "here" for `--status`. Usually read from stdin. |
| `--status-ttl <ms>` | How long a cached status snapshot stays fresh. Default: 60000. |
| `--status-width <n>` | Character budget for `--status`. Else `CCSPIKE_STATUS_WIDTH`, else `COLUMNS`. |

## Inside a Claude Code session

Leaving a session to find out which session is expensive is a poor trade, so there are two ways to
stay inside it.

**A `/ccspike` skill.** Copy `skill/ccspike/` into `~/.claude/skills/`. Then `/ccspike` prints the
compact view inline, `/ccspike full` the detailed one, and `/ccspike 24h` widens the window.

**A status line.** Add to `~/.claude/settings.json`:

```json
"statusLine": { "type": "command", "command": "ccspike --status" }
```

Claude Code passes the session id on stdin, so each tab reports its own share. The line is assembled
from clauses in priority order and gives up the least useful one first: the window total goes first
(whatever status line you already run probably shows it), then your own tab's share, keeping *which
tab is responsible* longest. Standing in the config-parser tab of the pinned demo corpus, with the
width changed for each of the four lines below:

```bash
node dist/cli.js --config-dir /tmp/ccspike-demo \
  --since 2026-12-31T11:00:00Z --until 2026-12-31T16:00:00Z \
  --session b7c2-0001-4f2a-9c0d-111111111111 --status --status-width 70
```

```
--status-width 70   cc 3.80M/5h · here 1.23M 32% · top Trace the memory leak in th… 1.76M
--status-width 40   here 1.23M 32% · top Trace the me… 1.76M
--status-width 25   top Trace the memo… 1.76M
--status-width 0
```

At width 0 the command prints nothing at all. In a real session the id arrives on stdin and the
flag is not needed.

An analysis grows with the transcripts, and it is never cheap enough to repeat on every render. On
a shared two-core Linux box: about 0.3 s over the 3.5 MB demo corpus, and 3 to 5 s over a 99 MB one
of 29,380 lines, which `node docs/demo.mjs /tmp/ccspike-big 2026-12-31T16:00:00Z 36` writes if you
want to time it yourself. So `--status` serves a cached snapshot and only one process recomputes
when it expires: over that 99 MB corpus the status line costs 2 to 4 s cold and under 0.2 s warm,
and most of the warm figure is Node starting up. With many tabs open that matters: a cold cache
would otherwise start one analysis per tab at the same moment. The cache lives in the OS temp
directory, never in the Claude config directory, which stays read-only.

**Already have a status line?** Claude Code allows one command, so compose instead of replacing. The
wrapper runs yours first, measures how many columns it used, and hands ccspike the remainder:

```json
"statusLine": {
  "type": "command",
  "command": "node /path/to/ccspike/statusline/compose.mjs \"<your existing command>\""
}
```

Both children get the same stdin payload, since stdin can only be consumed once and whichever ran
second would otherwise not know which tab it is in. If your command fails, hangs or writes to
stderr, ccspike's segment still renders.

## Privacy

Transcripts hold your full prompts and generated tab titles. The terminal report shows prompt
excerpts, and `--json` carries excerpts and titles, so use `--no-prompts` before sharing output
anywhere. No real transcript is committed to this repository, a CI job fails if one ever is, and
every fixture is synthetic.

ccspike only reads `~/.claude`. It never modifies, rotates or prunes transcript files. I checked
that by hashing a transcript tree before and after a run of the compact report, the full report and
the status line: same contents, same modification times.

## Not in v1

`--live` OAuth percentage, sidechain analysis, rewrite and waste estimation, exact parity with
Anthropic's usage-block algorithm, cross-session chain stitching, dollar cost estimation.

The default window is a trailing five-hour analysis window. It does not reproduce Anthropic's usage
block and makes no billing claim of any kind.

## Development

```bash
npm install
npm test        # 82 tests: parsing, dedupe and contraction, graph, bucket reconciliation,
                # totals, what the report says, status-line widths, and an on-disk run
                # over a temporary config dir
npm run typecheck   # src and tests: Node strips the types in test/ without checking them
npm run build
```

The tests are behavioural, so they notice when something real breaks. I checked that three times
with planted mistakes: dropping the `(sessionId, requestId)` dedupe key, so that every line counts
as its own request, fails 11 of them; making the window boundary inclusive at the end fails 1; and
dropping the explanation an empty window prints fails 5.

CI runs on every push and pull request: the tests on Linux, macOS and Windows against Node 22 and
24, a build and run of the shipped JavaScript on Node 20.11 (the declared floor, which cannot run
the tests because it has no type stripping), smoke runs against an empty and a missing config
directory, and the privacy check. The workflow has read-only permissions and pinned action
versions.

`PLAN.md` is the plan I built from and `PLAN-REVIEW-LOG.md` the review rounds behind it, including
the measurements that killed the feature this tool was originally meant to have.

## License

MIT
