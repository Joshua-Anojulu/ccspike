#!/usr/bin/env node
/**
 * Compose ccspike's status line with a status line you already use.
 *
 * Claude Code allows exactly one `statusLine` command, so adding ccspike would
 * normally mean replacing whatever is there. This runs both and joins them.
 *
 *   node compose.mjs "<your existing statusline command>"
 *
 * Both children receive the same stdin payload. Claude Code writes the session
 * JSON to stdin once, and stdin can only be consumed once, so it is read here
 * and replayed to each child — without this, whichever child started second
 * would see nothing and could not report the current tab.
 *
 * Failure is always silent. A status line that prints a stack trace into the
 * prompt is worse than one that prints a little less than expected.
 */
import { spawn } from 'node:child_process';

const SEPARATOR = process.env.CCSPIKE_STATUS_SEPARATOR ?? '  ·  ';
const TIMEOUT_MS = Number(process.env.CCSPIKE_STATUS_TIMEOUT ?? 5000);

function readStdin() {
  if (process.stdin.isTTY) return Promise.resolve('');
  return new Promise((resolve) => {
    let buf = '';
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve(buf);
    };
    const timer = setTimeout(finish, 250);
    if (typeof timer.unref === 'function') timer.unref();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => {
      buf += c;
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
}

function run(command, input) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, { shell: true, windowsHide: true });
    } catch {
      resolve('');
      return;
    }

    let out = '';
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      resolve(v);
    };

    const timer = setTimeout(() => {
      // On Windows with shell:true, kill() reaches the shell, not necessarily
      // the grandchild it spawned. Destroying our pipes and unref'ing matters
      // more than the signal: an attached child with open stdio keeps this
      // process's event loop alive long after the timeout has "fired".
      try {
        child.stdout.destroy();
        child.stderr.destroy();
        child.stdin.destroy();
      } catch {
        /* already closed */
      }
      try {
        child.kill();
      } catch {
        /* already gone */
      }
      try {
        child.unref();
      } catch {
        /* not unrefable */
      }
      done(out.trim());
    }, TIMEOUT_MS);

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c) => {
      out += c;
    });
    // stderr is deliberately swallowed: it must never reach the status bar.
    child.stderr.on('data', () => {});
    child.on('error', () => {
      clearTimeout(timer);
      done('');
    });
    child.on('close', () => {
      clearTimeout(timer);
      done(out.trim());
    });

    try {
      child.stdin.on('error', () => {});
      child.stdin.write(input);
      child.stdin.end();
    } catch {
      /* child may have exited before stdin was written */
    }
  });
}

/** Printable width, ignoring ANSI colour codes the inner command may emit. */
function visibleWidth(s) {
  // eslint-disable-next-line no-control-regex
  const plain = s.replace(/\x1b\[[0-9;]*m/g, '');
  // Only the last line shares the row with our segment.
  const lines = plain.split('\n');
  return lines[lines.length - 1].length;
}

const inner = process.argv[2];
const ccspikeCmd = process.env.CCSPIKE_STATUS_COMMAND ?? 'ccspike --status';
const input = await readStdin();

// Total columns available. There is no reliable terminal width here — stdout is
// a pipe, not a TTY — so take it from configuration and fall back to a
// conservative 120.
const totalWidth = Number(process.env.CCSPIKE_STATUS_MAX_WIDTH ?? process.env.COLUMNS ?? 120);

// The inner command runs FIRST, deliberately, rather than in parallel: its
// output length is what determines how much room is left. Running both at once
// would save ~100ms and force ccspike to guess a budget, which is the whole
// problem this wrapper exists to solve.
const innerOut = inner ? (await run(inner, input)).replace(/\s+$/, '') : '';

const used = innerOut ? visibleWidth(innerOut) + SEPARATOR.length : 0;
const remaining = Math.max(0, Math.floor(totalWidth) - used);

// Below this nothing informative fits, so skip the process entirely rather than
// spawning it to produce an empty string.
const MIN_USEFUL = 12;
const spikeOut =
  remaining < MIN_USEFUL
    ? ''
    : (await run(`${ccspikeCmd} --status-width ${remaining}`, input)).replace(/\s+$/, '');

const parts = [innerOut, spikeOut].filter(Boolean);

// Exit explicitly once stdout has flushed. Unref'ing a timed-out child is not
// always enough to release the event loop, and "the status line eventually
// stops hanging" is not a property worth relying on. The callback form is used
// because process.exit() can truncate a piped write mid-flush.
process.stdout.write(parts.join(SEPARATOR), () => process.exit(0));
