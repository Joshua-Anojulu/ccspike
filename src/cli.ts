#!/usr/bin/env node
import { analyze } from './analyze.ts';
import {
  renderCompact,
  renderReport,
  renderStatusLine,
  withoutPrompts,
  toJson,
  toStatusSnapshot,
} from './report.ts';
import {
  acquireLock,
  cacheKey,
  isFresh,
  readSnapshot,
  releaseLock,
  writeSnapshot,
} from './cache.ts';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configDir } from './discover.ts';
import type { AnalysisWindow } from './types.ts';

const DEFAULT_WINDOW_HOURS = 5;
const DEFAULT_STATUS_TTL_MS = 60_000;

const HELP = `
ccspike — find and contextualize the requests that dominate a Claude Code usage window

  Offline and strictly read-only. Reads the transcripts already on disk, so it
  works retroactively on spikes that predate installing it.

USAGE
  node dist/cli.js [options]      from a clone
  ccspike [options]               after npm link

OPTIONS
  --full             The detailed report: every category ranked, plus diagnostics.
  --status           One line, for a status bar. Cached; see STATUS LINE below.
  --since <when>     Window start, inclusive. ISO timestamp or relative ("5h", "90m", "2d").
  --until <when>     Window end, exclusive. ISO timestamp or relative. Default: now.
  --top <n>          Requests to rank per category. Default: 10.
  --json             Emit JSON instead of the terminal report.
  --no-prompts       Leave prompts, tab titles, local paths and the names of MCP tools out of any output.
  --no-history       Skip ~/.claude/history.jsonl prompt correlation.
  --config-dir <p>   Override the Claude config directory (else CLAUDE_CONFIG_DIR, else ~/.claude).
  --session <id>     Which tab counts as "here" for --status. Usually read from stdin.
  --status-ttl <ms>  How long a cached status snapshot stays fresh. Default: 60000.
  --status-width <n> Character budget for --status. Else CCSPIKE_STATUS_WIDTH, else COLUMNS.
  -h, --help         Show this help.

STATUS LINE
  Add to ~/.claude/settings.json (after npm link, else the path to dist/cli.js):

    "statusLine": { "type": "command", "command": "ccspike --status" }

  Claude Code passes the session id on stdin, so each tab reports its own share.
  A full analysis grows with the transcripts: most of a second over a hundred
  megabytes on an idle computer, longer on a busy one. That is too slow to
  repeat on every render, so --status serves a cached snapshot and only one
  process recomputes when it expires. The cache lives in the OS temp directory, never
  in the Claude config directory, which stays strictly read-only.

  The line fits whatever width you give it, dropping the window total first,
  then your tab's share, keeping "which tab is responsible" longest:

    70:  cc 3.80M/5h · here 1.23M 32% · top Trace the memory leak in th… 1.76M
    40:  here 1.23M 32% · top Trace the me… 1.76M
    25:  top Trace the memo… 1.76M

  ALREADY USE A STATUS LINE? Claude Code allows only one command, so compose
  them instead of replacing yours. The wrapper runs yours first, measures how
  many columns it used, and gives ccspike the remainder:

    node <ccspike>/statusline/compose.mjs "<your existing command>"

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
  session?: string;
  statusTtl: number;
  statusWidth?: number;
  full: boolean;
  status: boolean;
  help: boolean;
}

export function parseArgs(argv: string[]): Args {
  const args: Args = {
    top: 10,
    json: false,
    prompts: true,
    history: true,
    statusTtl: DEFAULT_STATUS_TTL_MS,
    full: false,
    status: false,
    help: false,
  };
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
      case '--session':
        args.session = argv[++i];
        break;
      case '--status-ttl': {
        const v = Number(argv[++i]);
        if (!Number.isFinite(v) || v < 0) throw new Error(`--status-ttl expects a non-negative number`);
        args.statusTtl = v;
        break;
      }
      case '--status-width': {
        const v = Number(argv[++i]);
        if (!Number.isFinite(v) || v < 0) throw new Error(`--status-width expects a non-negative number`);
        args.statusWidth = v;
        break;
      }
      case '--full':
        args.full = true;
        break;
      case '--status':
        args.status = true;
        break;
      case '-h':
      case '--help':
        args.help = true;
        break;
      default: {
        // Only its name. Behind a = can stand a folder that is named after a client, and --no-prompts holds here too.
        const name = a.split('=')[0]!;
        if (!name.startsWith('-')) throw new Error('there is a word that belongs to no option');
        throw new Error(`unknown option: ${name}${name === a ? '' : ' (put a space before a value, not a =)'}`);
      }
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
  // Not the value itself: a folder can stand there by mistake, and --no-prompts holds for errors too.
  if (!Number.isFinite(t)) throw new Error('cannot parse time. Give an ISO timestamp, or something like "5h", "90m" or "2d"');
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

  if (args.status) {
    process.stdout.write(`${await statusLine(args, window)}\n`);
    return;
  }

  const found = await analyze({
    window,
    root: args.configDir,
    top: args.top,
    useHistory: args.history,
  });
  // --json redacts field by field, so that a reader can see that something was there.
  const result = args.prompts || args.json ? found : withoutPrompts(found);

  if (args.json) {
    process.stdout.write(`${JSON.stringify(toJson(result, { includePrompts: args.prompts }), null, 2)}\n`);
  } else if (args.full) {
    process.stdout.write(renderReport(result, { top: args.top, titles: args.prompts }));
  } else {
    // From a clone the command names a folder, and a folder can be named after a client.
    process.stdout.write(renderCompact(result, { command: args.prompts ? invocation() : 'ccspike' }));
  }
}

/**
 * How to spell this program in the line that points at `--full`.
 *
 * Printing `ccspike` to somebody who ran `node dist/cli.js` from a clone names
 * a command they do not have, since the package is not on npm and the short
 * name arrives only with `npm link`. A long path is noise, so it falls back.
 */
function invocation(): string {
  const script = process.argv[1];
  if (!script) return 'ccspike';
  const name = path.basename(script);
  if (name !== 'cli.js' && name !== 'cli.ts') return name;
  const rel = path.relative(process.cwd(), script);
  return rel && !rel.startsWith('..') && rel.length <= 40 ? `node ${rel}` : 'ccspike';
}

/**
 * Produce the status line, preferring a cached snapshot.
 *
 * Failure here must never surface as an error: a status line that prints a
 * stack trace into the user's prompt is worse than one that prints nothing.
 */
async function statusLine(args: Args, window: AnalysisWindow): Promise<string> {
  const root = path.resolve(args.configDir ?? configDir()); // "claude" is another folder in every folder
  const key = cacheKey(root, args.since, args.until, args.prompts);
  const sessionId = args.session ?? (await readSessionIdFromStdin());
  const width = resolveStatusWidth(args);
  const now = Date.now();

  try {
    const cached = await readSnapshot(key);
    if (isFresh(cached, args.statusTtl, now)) {
      return renderStatusLine(cached!, sessionId, width);
    }

    // Stale or absent. Exactly one process recomputes; the rest serve what they
    // have for one more cycle rather than starting 17 concurrent analyses.
    const mine = await acquireLock(key);
    if (!mine) {
      return cached ? renderStatusLine(cached, sessionId, width) : '';
    }

    try {
      const result = await analyze({
        window,
        root: args.configDir,
        top: 1,
        // Prompt correlation is irrelevant to a one-line summary and is the
        // slowest optional step, so the status path skips it.
        useHistory: false,
      });
      const snap = toStatusSnapshot(args.prompts ? result : withoutPrompts(result), Date.now());
      await writeSnapshot(key, snap);
      return renderStatusLine(snap, sessionId, width);
    } finally {
      await releaseLock(key);
    }
  } catch {
    return '';
  }
}

/**
 * How many characters the status line may use.
 *
 * Explicit flag wins, then CCSPIKE_STATUS_WIDTH, then COLUMNS. Absent all
 * three the line is unconstrained, which is correct for a bare status line and
 * the reason the compose wrapper passes a measured remainder instead.
 */
function resolveStatusWidth(args: Args): number | undefined {
  if (args.statusWidth !== undefined) return args.statusWidth;
  for (const key of ['CCSPIKE_STATUS_WIDTH', 'COLUMNS']) {
    const raw = process.env[key];
    if (raw === undefined) continue;
    const v = Number(raw);
    if (Number.isFinite(v) && v > 0) return v;
  }
  return undefined;
}

/**
 * Claude Code hands a status-line command a JSON blob on stdin containing the
 * session id. Read it if it is there, but never block: if nothing arrives
 * promptly the line simply omits the "here" figure.
 */
async function readSessionIdFromStdin(): Promise<string | null> {
  if (process.stdin.isTTY) return null;
  const raw = await new Promise<string>((resolve) => {
    let buf = '';
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      process.stdin.removeAllListeners('data');
      process.stdin.destroy(); // a caller that keeps its end open would keep this process alive
      resolve(buf);
    };
    const timer = setTimeout(finish, 200);
    if (typeof timer.unref === 'function') timer.unref();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      buf += chunk;
      if (buf.length > 1_000_000) finish();
    });
    process.stdin.on('end', () => {
      clearTimeout(timer);
      finish();
    });
    process.stdin.on('error', () => {
      clearTimeout(timer);
      finish();
    });
  });

  if (!raw.trim()) return null;
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    const id = o.session_id ?? o.sessionId;
    return typeof id === 'string' && id ? id : null;
  } catch {
    return null;
  }
}

/**
 * Whether this file is the program, or was only imported by a test.
 *
 * The path Node was started with can be a link: `npm link` and `npm install -g` put
 * `ccspike` on the PATH that way on Linux and macOS. So compare where it leads, not its name.
 */
function invokedDirectly(): boolean {
  if (process.argv[1] === undefined) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

/**
 * What to say about an error nobody expected. Under --no-prompts only its kind: the message of a
 * file that can't be read has its path in it, and the name of a folder can be a client's.
 */
function unexpected(err: unknown): string {
  const e = err as NodeJS.ErrnoException;
  if (!process.argv.includes('--no-prompts')) return e.stack ?? String(err);
  return `${e.code ?? e.name ?? 'an error'} (run it without --no-prompts to see where)`;
}

if (invokedDirectly()) {
  const fail = (err: unknown) => {
    process.stderr.write(`ccspike: ${unexpected(err)}\n`);
    process.exitCode = 1;
  };
  // `ccspike --json | head` closes the pipe before everything is written. That is no error.
  process.stdout.on('error', (err: NodeJS.ErrnoException) => {
    if (err.code !== 'EPIPE') fail(err);
  });
  main().catch(fail);
}
