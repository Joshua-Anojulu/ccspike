#!/usr/bin/env node
import { analyze } from './analyze.ts';
import { renderReport, toJson } from './report.ts';
import type { AnalysisWindow } from './types.ts';

const DEFAULT_WINDOW_HOURS = 5;

const HELP = `
ccspike — find and contextualize the requests that dominate a Claude Code usage window

  Offline and strictly read-only. Reads the transcripts already on disk, so it
  works retroactively on spikes that predate installing it.

USAGE
  npx ccspike [options]

OPTIONS
  --since <when>     Window start, inclusive. ISO timestamp or relative ("5h", "90m", "2d").
  --until <when>     Window end, exclusive. ISO timestamp. Default: now.
  --top <n>          Requests to rank per category. Default: 10.
  --json             Emit JSON instead of the terminal report.
  --no-prompts       Redact prompt text and tab titles from --json output.
  --no-history       Skip ~/.claude/history.jsonl prompt correlation.
  --config-dir <p>   Override the Claude config directory (else CLAUDE_CONFIG_DIR, else ~/.claude).
  -h, --help         Show this help.

NOTES
  Token categories are reported separately and never summed — raw input, output,
  cache-read and cache-creation bill differently. There is no "total tokens"
  figure anywhere in the output, by design.

  The default window is a TRAILING FIVE-HOUR ANALYSIS WINDOW. It is not a
  reproduction of Anthropic's usage block, and makes no billing claim.

  --json carries prompt excerpts and tab titles. Use --no-prompts before sharing.
`;

interface Args {
  since?: string;
  until?: string;
  top: number;
  json: boolean;
  prompts: boolean;
  history: boolean;
  configDir?: string;
  help: boolean;
}

export function parseArgs(argv: string[]): Args {
  const args: Args = { top: 10, json: false, prompts: true, history: true, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    switch (a) {
      case '--since':
        args.since = argv[++i];
        break;
      case '--until':
        args.until = argv[++i];
        break;
      case '--top': {
        const v = Number(argv[++i]);
        if (!Number.isFinite(v) || v < 1) throw new Error(`--top expects a positive number`);
        args.top = Math.floor(v);
        break;
      }
      case '--json':
        args.json = true;
        break;
      case '--no-prompts':
        args.prompts = false;
        break;
      case '--no-history':
        args.history = false;
        break;
      case '--config-dir':
        args.configDir = argv[++i];
        break;
      case '-h':
      case '--help':
        args.help = true;
        break;
      default:
        throw new Error(`unknown option: ${a}`);
    }
  }
  return args;
}

/** Parse an ISO timestamp or a relative duration like "5h", "90m", "2d". */
export function resolveInstant(value: string, now: number): number {
  const rel = /^(\d+(?:\.\d+)?)\s*(s|m|h|d)$/i.exec(value.trim());
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2]!.toLowerCase();
    const ms = unit === 's' ? 1000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
    return now - n * ms;
  }
  const t = Date.parse(value);
  if (!Number.isFinite(t)) throw new Error(`cannot parse time: "${value}"`);
  return t;
}

export function resolveWindow(args: Args, now: number): AnalysisWindow {
  const until = args.until ? resolveInstant(args.until, now) : now;
  const since = args.since
    ? resolveInstant(args.since, until)
    : until - DEFAULT_WINDOW_HOURS * 3_600_000;
  if (since >= until) throw new Error('--since must be earlier than --until');
  return { since, until };
}

async function main(): Promise<void> {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`ccspike: ${(err as Error).message}\n`);
    process.stderr.write(HELP);
    process.exitCode = 2;
    return;
  }

  if (args.help) {
    process.stdout.write(HELP);
    return;
  }

  let window: AnalysisWindow;
  try {
    window = resolveWindow(args, Date.now());
  } catch (err) {
    process.stderr.write(`ccspike: ${(err as Error).message}\n`);
    process.exitCode = 2;
    return;
  }

  const result = await analyze({
    window,
    root: args.configDir,
    top: args.top,
    useHistory: args.history,
  });

  if (args.json) {
    process.stdout.write(`${JSON.stringify(toJson(result, { includePrompts: args.prompts }), null, 2)}\n`);
  } else {
    process.stdout.write(renderReport(result, { top: args.top }));
  }
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  (process.argv[1].endsWith('cli.ts') || process.argv[1].endsWith('cli.js'));

if (invokedDirectly) {
  main().catch((err) => {
    process.stderr.write(`ccspike: ${(err as Error).stack ?? String(err)}\n`);
    process.exitCode = 1;
  });
}
