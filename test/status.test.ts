import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderStatusLine, type StatusSnapshot } from '../src/report.ts';
import {
  acquireLock,
  cacheDir,
  cacheKey,
  dropSharedSnapshots,
  isFresh,
  readSnapshot,
  releaseLock,
  writeSnapshot,
} from '../src/cache.ts';

function snap(over: Partial<StatusSnapshot> = {}): StatusSnapshot {
  return {
    computedAt: 1_000_000,
    windowHours: 5,
    cacheCreationTotal: 2_600_000,
    requestCount: 453,
    tabs: [
      { sessionId: 's-audit', title: 'Audit GitHub repos and update readmes', cacheCreation: 1_090_000, requestCount: 176 },
      { sessionId: 's-here', title: 'Continue usage tracking implementation', cacheCreation: 1_050_000, requestCount: 122 },
      { sessionId: 's-small', title: 'Continue the agn project', cacheCreation: 124_200, requestCount: 41 },
    ],
    ...over,
  };
}

describe('status line', () => {
  test('reports the window total, this tab, and the heaviest other tab', () => {
    const line = renderStatusLine(snap(), 's-here');
    assert.match(line, /^cc 2\.60M\/5h/);
    assert.match(line, /here 1\.05M 40%/);
    assert.match(line, /top Audit GitHub/);
  });

  test('does not name the top tab when it IS this tab', () => {
    // Telling you the worst offender is the tab you are looking at is noise.
    const line = renderStatusLine(snap(), 's-audit');
    assert.match(line, /here 1\.09M 42%/);
    assert.ok(!line.includes('top '), `should omit the top clause, got: ${line}`);
  });

  test('omits "here" when the session is unknown or absent from the window', () => {
    assert.ok(!renderStatusLine(snap(), null).includes('here'));
    assert.ok(!renderStatusLine(snap(), 's-not-in-window').includes('here'));
  });

  test('degrades to a bare total on an empty window', () => {
    assert.equal(renderStatusLine(snap({ requestCount: 0 }), 's-here'), 'cc 0/5h');
  });

  test('carries no ANSI escapes — the host styles its own status bar', () => {
    // eslint-disable-next-line no-control-regex
    assert.ok(!/\x1b\[/.test(renderStatusLine(snap(), 's-here')));
  });

  test('stays short enough for a status bar', () => {
    assert.ok(renderStatusLine(snap(), 's-here').length <= 80);
  });

  test('never exceeds the character budget it is given', () => {
    // There is no one right width: every user pairs this with a different
    // status line in a different terminal. Overflowing the budget wraps their
    // prompt, so this is the property that actually matters.
    const s = snap();
    for (const w of [200, 120, 90, 70, 55, 40, 30, 22, 14, 8, 4, 1]) {
      for (const sid of ['s-here', 's-audit', null]) {
        const line = renderStatusLine(s, sid, w);
        assert.ok([...line].length <= w, `budget ${w} (session ${sid}) produced ${[...line].length}: ${line}`);
      }
    }
  });

  test('degrades by dropping the least useful clause first', () => {
    const s = snap();
    // Roomy: everything.
    const full = renderStatusLine(s, 's-here', 200);
    assert.match(full, /^cc /);
    assert.match(full, /here /);
    assert.match(full, /top /);

    // Tight: the window total goes first — a status line that shows it already
    // duplicates that number.
    const mid = renderStatusLine(s, 's-here', 40);
    assert.ok(!mid.startsWith('cc '), `expected total dropped, got: ${mid}`);
    assert.match(mid, /top /, 'which tab is responsible survives longest');

    // Tighter: only the offending tab.
    const tight = renderStatusLine(s, 's-here', 30);
    assert.match(tight, /^top /);
  });

  test('spends leftover room on a longer tab title rather than wasting it', () => {
    const s = snap();
    const roomy = renderStatusLine(s, 's-here', 200);
    const tight = renderStatusLine(s, 's-here', 55);
    const roomyTitle = /top (.*) \d/.exec(roomy)?.[1] ?? '';
    const tightTitle = /top (.*) \d/.exec(tight)?.[1] ?? '';
    assert.ok(roomyTitle.length > tightTitle.length, 'wider budget shows more of the title');
  });

  test('an ABSENT budget is unconstrained but a ZERO budget is no room at all', () => {
    // These are different states and must not collapse. A wrapper that measured
    // an existing status line filling the whole row passes 0, and printing a
    // full-width segment there is the precise failure this guards.
    const s = snap();
    assert.ok(renderStatusLine(s, 's-here').length > 0, 'absent budget renders fully');
    assert.equal(renderStatusLine(s, 's-here', 0), '', 'zero budget renders nothing');
    assert.equal(renderStatusLine(s, 's-here', -5), '', 'negative is treated as zero');
  });

  test('returns empty rather than a truncated fragment when nothing fits', () => {
    assert.equal(renderStatusLine(snap(), 's-here', 3), '');
  });

  test('a per-tab snapshot renders differently per tab', () => {
    // The reason the CACHE stores a snapshot rather than a rendered string:
    // with many tabs sharing one cache, a cached string would show every tab
    // the first tab's "here" figure.
    const s = snap();
    assert.notEqual(renderStatusLine(s, 's-here'), renderStatusLine(s, 's-small'));
  });
});

describe('status cache', () => {
  const keys: string[] = [];

  after(async () => {
    for (const k of keys) {
      await releaseLock(k);
      await fs.rm(`${cacheDir()}/status-${k}.json`, { force: true });
    }
  });

  test('the cache never lives inside the Claude config directory', () => {
    // ccspike is strictly read-only against ~/.claude. A convenience cache must
    // not be the thing that breaks that guarantee.
    assert.ok(!cacheDir().includes('.claude'), `cache dir was ${cacheDir()}`);
  });

  test('keys differ by config root and by window length', () => {
    assert.notEqual(cacheKey('/a', '5h'), cacheKey('/b', '5h'));
    assert.notEqual(cacheKey('/a', '5h'), cacheKey('/a', '24h'));
    assert.equal(cacheKey('/a', '5h'), cacheKey('/a', '5h'), 'and are stable');
  });

  test('freshness respects the TTL', () => {
    const s = snap({ computedAt: 1_000_000 });
    assert.equal(isFresh(s, 60_000, 1_030_000), true);
    assert.equal(isFresh(s, 60_000, 1_061_000), false);
    assert.equal(isFresh(null, 60_000, 1_000_000), false);
  });

  test('a snapshot round-trips through disk', async () => {
    const k = cacheKey('/roundtrip', '5h');
    keys.push(k);
    await writeSnapshot(k, snap());
    const back = await readSnapshot(k);
    assert.equal(back?.cacheCreationTotal, 2_600_000);
    assert.equal(back?.tabs.length, 3);
  });

  test('a corrupt cache file reads as a miss rather than throwing', async () => {
    const k = cacheKey('/corrupt', '5h');
    keys.push(k);
    await fs.mkdir(cacheDir(), { recursive: true });
    await fs.writeFile(`${cacheDir()}/status-${k}.json`, '{ not json', 'utf8');
    assert.equal(await readSnapshot(k), null);
  });

  test('leaves the snapshots of other users of the computer alone', { skip: process.platform === 'win32' }, async () => {
    const was = process.env.TMPDIR;
    const own = await fs.mkdtemp(path.join(os.tmpdir(), 'ccspike-shared-'));
    try {
      process.env.TMPDIR = own;
      await fs.mkdir(path.join(own, 'ccspike'));
      await fs.writeFile(path.join(own, 'ccspike', 'status-1abc.json'), '{}');
      await assert.rejects(dropSharedSnapshots(process.getuid!() + 1), { code: 'ENOTEMPTY' });
      assert.deepEqual(await fs.readdir(path.join(own, 'ccspike')), ['status-1abc.json']);
      await dropSharedSnapshots();
      assert.deepEqual(await fs.readdir(own), []);
    } finally {
      if (was === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = was;
      await fs.rm(own, { recursive: true, force: true });
    }
  });

  test('only one process wins the lock — 17 tabs must not all recompute', async () => {
    const k = cacheKey('/herd', '5h');
    keys.push(k);
    await releaseLock(k);
    const results = await Promise.all(Array.from({ length: 17 }, () => acquireLock(k)));
    assert.equal(results.filter(Boolean).length, 1, 'exactly one winner');
    await releaseLock(k);
    assert.equal(await acquireLock(k), true, 'lock is reusable once released');
    await releaseLock(k);
  });

  test('a stale lock from a crashed process is reclaimed', async () => {
    const k = cacheKey('/stale', '5h');
    keys.push(k);
    await releaseLock(k);
    assert.equal(await acquireLock(k), true, 'first acquire wins');

    // A fresh lock must NOT be reclaimed — that is the whole point of the lock.
    assert.equal(await acquireLock(k), false, 'a live lock blocks others');

    // Backdate the lock to simulate the process that held it having crashed a
    // minute ago. Backdating is deliberate: the previous version of this test
    // passed staleMs=0 immediately after writing the lock, so `Date.now() -
    // mtime` was frequently exactly 0 and the comparison flipped on timer
    // granularity. It failed roughly three runs in five.
    const lock = `${cacheDir()}/status-${k}.lock`;
    const longAgo = new Date(Date.now() - 60_000);
    await fs.utimes(lock, longAgo, longAgo);

    assert.equal(await acquireLock(k), true, 'genuinely stale lock is reclaimed');
    await releaseLock(k);
  });
});
