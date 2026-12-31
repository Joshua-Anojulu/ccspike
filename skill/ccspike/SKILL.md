---
name: ccspike
description: Show which Claude Code tab and which requests are burning the current usage window. Use when the user types /ccspike, or asks which tab is using the most tokens, what is eating their usage, why usage jumped, or which session is expensive. Reports cache-creation per tab from transcripts already on disk - offline and read-only.
---

# ccspike

Report which tab and which requests dominated the usage window.

## Running it

The command is `ccspike`, if the repo has been linked with `npm link`. It is not on npm,
so `npx ccspike` does not work.

| The user typed | Run |
|---|---|
| `/ccspike` | `ccspike` |
| `/ccspike full` | `ccspike --full` |
| `/ccspike 24h` | `ccspike --since 24h` |
| `/ccspike 90m` | `ccspike --since 90m` |
| `/ccspike full 24h` | `ccspike --full --since 24h` |

If the command is not found, run it from the repo instead: `node <repo>/dist/cli.js`.

## Showing the result — this is the part that matters

**Tool output is displayed to you, not to the user.** If you run the command and
only describe what you saw, the user sees a description of a table they cannot
read. That is the single most likely way to get this wrong.

So: run the command, then **reproduce its output verbatim inside a fenced code
block in your reply.** Copy it exactly — do not summarise it, re-format it,
re-order the rows, or round the numbers.

After the block, add at most two lines of interpretation. Good things to say:

- which tab is dominating, and whether it is the one the user is sitting in
- whether the heaviest single request is one the user recognises
- anything in the diagnostics that actually changes the reading

## What the numbers mean

- **Usually only cache-creation is worth ranking.** Its top-10 share runs 34-79%
  on real windows; raw input and cache-read sit near 1-4% with rows tied at
  identical values. The report decides this per run, from the heaviest request
  in each category, and labels what it finds. Go by the label it prints: never
  present a category it calls diffuse as a finding, and do not skip one it calls
  concentrated.
- **Concentration depends on window length.** The same workload can show a 79%
  top-10 cache-creation share over five hours and 34% over 24. If the user asks
  which is "right", the answer is both - a short window finds a spike, a long
  one tells you which tab was busy.
- **Never sum the categories.** They bill differently. There is deliberately no
  total-tokens figure anywhere in the output, and inventing one in your summary
  defeats the point of the tool.
- **Everything shown is temporal context, never cause.** Report proximity as
  proximity. Do not tell the user a tool call or a payload *caused* a spike -
  that inference was tested against real data and failed.
- **The window is wall-clock trailing, not the Anthropic usage block.** It makes
  no billing claim and will not match the percentage in the UI.

## Privacy

The output contains prompt excerpts and generated tab titles. If the user wants
to share or paste it anywhere, tell them to use `ccspike --json --no-prompts`.
