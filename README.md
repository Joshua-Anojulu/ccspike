# ccspike

**Which of your Claude Code tabs used so much just now?** Claude Code is an AI that writes code in a
terminal. With several tabs of it open the usage can jump, and nothing says which tab it was. ccspike
looks it up in the records that Claude Code keeps on your computer anyway. It names the tab, and the
single request to the AI that used the most.

It works offline, changes none of Claude Code's files, and can look back at a jump from before you
installed it.

![Terminal output on a dark background. The first line reads "ccspike, trailing 5h, 433 requests,
5 tabs". Under the heading "CACHE-CREATION 3.80M, top 10 requests 76%" five tabs are listed with
their share of it: "Trace the memory leak in the worker" 1.76M and 46% over 148 requests, "Port the
config parser to TypeScript" 1.23M and 32%, "Fix the flaky upload test" 544.5K and 14%, "Review
pull request 214" 195.8K and 5%, "Draft the release notes" 67.1K and 2%. Under "HEAVIEST SINGLE
REQUEST": 690.0K, 18%, at 12:10:06, in the memory leak tab, with the prompt "show me the diff" and
the note "3 hops, 1.4m from its ancestor". The last lines say raw input, output and cache-read are
diffuse and that ranking them is not informative, and that one diagnostic is waiting in the full
report.](docs/report.png)

*Its real output, on made-up records, so that no private prompt is in the picture.*

Claude Code counts four kinds of tokens, which are pieces of text. Here three of them come evenly, a
little with every request. The fourth is *cache creation*: text that Claude puts into storage while
reading it, so that the next request can pick it up from there. That one jumps, because one request
can store hundreds of times as much as an ordinary one. In the picture one tab out of five has 46% of
it, and a single request in that tab 18%. So the short report ranks the tabs by it, and says of the
other three kinds that a ranking would tell you nothing.

What ccspike doesn't know is how Anthropic turns tokens into the percentage of your plan.

## Try it

```bash
git clone https://github.com/Joshua-Anojulu/ccspike
cd ccspike
npm install
npm run build

node dist/cli.js                    # your own trailing five hours
node dist/cli.js --full             # every category ranked, plus diagnostics
```

It is not on npm, so `npx ccspike` does not work yet.

`npm link` after the build gives you the short `ccspike` command, which is what the status line and the
skill below expect.

Nothing to look at? If the window is empty the report names the directory it read and says what it
found there, so you can tell a quiet afternoon from a config directory that is not where ccspike
looked.

These two commands print the picture above again, number for number:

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
here. Everything else, the picture and every command above, was run on Linux with Node 22 against the
synthetic corpus, and you can run the same.

**Concentration is category-specific.** On my machine, over a five-hour window of 425 requests, ten
requests were 79.4% of cache-creation, with a single one at 719K against a median of 1.4K, while
output (13.2%) and cache-read (6.6%) were spread thin. The synthetic corpus shows the same shape:
76.2% for cache-creation, 11.5% for output, 5.7% for cache-read, which `--full` prints beside each
ranking. That corpus was made up for this tool, so it shows how it works and is no second piece of evidence.

**Concentration also depends on the window, and not always the same way.** On the
synthetic corpus the top ten are 76.2% of the five-hour window and 17.2% of its last hour, because
most of the heavy requests sit further back. Swap `--since 2026-12-31T15:00:00Z` into the second
command above and the same corpus answers `top 10 requests 17%, nothing stands out`. On my machine
the same workload went the other way: 79.4% over five hours, 34.3% over twenty-four. So every
ranking says how much of its own kind it holds. Where the heaviest request holds less than a tenth of
it, the full report calls the kind diffuse, and the short one does too or says that nothing stands out,
so you can see whether the ranking is worth acting on before you act on it.

## Three things it will not do

**It never adds the token categories together.** Raw input, output, cache-read and cache-creation
are counted separately and do not cost the same, so a sum of them is a number nothing bills on.
The detailed report names the category above each ranking: *"15.0% of window cache-creation"*, never
*"15.0% of the window"*. The rows below it are shares of that category. In the short report and in
the status line a number without a name is cache-creation. There is no total-tokens field anywhere,
including in the JSON.

**It never claims a cause.** `--full` and `--json` call what surrounds a request temporal context. I tested two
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
by `(sessionId, requestId)` and merged by explicit per-field rules: the token counts must be identical
across members, `tool_use` is taken by id, timestamps keep first and last and are never averaged. `uuid` is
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

`--full` and `--json` say for every category how many requests were included, ungrouped or ambiguous.
The short report leaves that out. A line that was cut off while it was being written is left out of the
totals, and only `--json` counts those.

**Tabs are identified by `ai-title`, not `cwd`.** Concurrent tabs often share one working directory,
which collapses the whole workload into a single bucket. Claude Code already writes a generated
title per session. The fallbacks are the first user message, then a slug of the session id. Turns
the harness injects into the user role are not treated as prompts: on my machine 125 of 443 user
text turns over 24 hours were harness envelopes that `isMeta` had left unflagged.

**Prompt correlation is lineage-first.** `~/.claude/history.jsonl` is consulted only where its entry
carries a matching `sessionId`. With many tabs open, nearness in time alone would regularly attach
another tab's prompt.

**Units are fixed.** Distance is a pair, lineage hops and elapsed time, unless a request has no known
ancestor, and then the report says that. Payload size is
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
| `--no-prompts` | Leave prompts, tab titles, local paths and the names of MCP tools out of any output, errors too. |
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
from clauses in priority order and gives up the least useful one first: the window total is dropped
first (whatever status line you already run probably shows it), then your own tab's share, and last
*which tab has the most*. In very few columns it prints whichever clause still fits. Standing in the
config-parser tab of the pinned demo corpus, with the width changed for each of the four lines below:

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

At width 0 the line stays empty. In a real session the id arrives on stdin and the
flag is not needed.

An analysis grows with the transcripts. On an idle two-core Linux server it took 0.07 s over the
3.6 MB demo corpus and 0.7 to 0.9 s over a 103 MB one of 29,380 lines, which
`node docs/demo.mjs /tmp/ccspike-big 2026-12-31T16:00:00Z 36` writes if you want to time it yourself.
On a busy computer it takes longer. That is too slow to repeat on every render, so `--status` serves a
cached snapshot and only one process recomputes when it expires: over the same 103 MB the status line
took 0.7 to 0.9 s cold and 0.04 s warm. With many tabs open that matters: a cold cache would otherwise
start one analysis per tab at the same moment. Until the first one is done, the other tabs show an
empty line. The cache lives in the OS temp directory, never in the Claude config directory.

**Already have a status line?** Claude Code allows one command, so compose instead of replacing. The
wrapper runs yours first, counts how many characters it used, and hands ccspike the remainder. Chinese
characters and a few emoji take two columns and count as one, so with those the line can get too long.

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

Transcripts hold your full prompts and generated tab titles. Every report carries prompt excerpts and
titles, and one about an empty window says where it looked, so use `--no-prompts` before sharing output
anywhere. The numbers stay. A tab is then called by the start of its session id, and in the JSON its
title reads `[redacted 35 chars]`. No real transcript is committed to this repository, and every fixture
is synthetic. A CI job fails if a `.jsonl` file is committed, or a file with one of the names in it that
the lines of a transcript have. The JSON report has one of them too, the session id. The report for the
terminal and the status line have none and aren't recognised, so mind what you paste.

ccspike only reads `~/.claude`. It never modifies, rotates or prunes transcript files. A transcript tree
hashed before and after a run of the compact report, the full report and the status line had the same
contents and the same modification times.

The status line does write something: a snapshot in a folder of its own in the temp directory, with
session ids, tab titles and token counts. A tab without a title is stored with the start of its prompt,
at most 60 characters. Only you can read that folder. There is one snapshot for each window you ask for,
and another one for it with `--no-prompts`. One that hasn't been renewed for a day is deleted with the next
that is written. So is what an older version left where everybody could read it.

## Not in v1

`--live` OAuth percentage, sidechain analysis, rewrite and waste estimation, exact parity with
Anthropic's usage-block algorithm, cross-session chain stitching, dollar cost estimation.

The default window is a trailing five-hour analysis window. It does not reproduce Anthropic's usage
block and makes no billing claim of any kind.

## Development

```bash
npm install
npm test        # 105 tests: parsing, dedupe and contraction, graph, bucket reconciliation,
                # totals, what the report says, status-line widths, an on-disk run over a
                # temporary config dir, and the program itself on the demo corpus
npm run typecheck   # src and tests: Node strips the types in test/ without checking them
npm run build
```

The tests notice when the accounting breaks. Dropping the `(sessionId, requestId)` dedupe key, so that
every line counts as its own request, fails 18 of them. Making the window boundary inclusive at the end
fails 1, and dropping the explanation an empty window prints fails 6. Of 45 planted mistakes an earlier
version of them missed 23. With tests added for those they notice 44, and the type check finds the last
one. A new kind of mistake can still slip through.

CI runs on every push to `master` and every pull request: the tests on Linux, macOS and Windows against Node 22 and
24, a build and run of the shipped JavaScript on Node 20.11 (the declared floor, which cannot run
the tests because it has no type stripping), smoke runs against an empty and a missing config
directory, and the privacy check. The workflow has read-only permissions and pinned action
versions.

`PLAN.md` is the plan behind it and `PLAN-REVIEW-LOG.md` the review rounds, including the argument that
killed the feature this tool was originally meant to have.

## License

MIT
