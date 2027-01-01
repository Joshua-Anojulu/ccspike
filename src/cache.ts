import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { StatusSnapshot } from './report.ts';

/**
 * Status-line cache.
 *
 * A full run over ~30k lines takes most of a second, which is fine on demand and far too
 * slow to repeat on every status-line render. So `--status` serves a cached
 * snapshot and recomputes only when it goes stale.
 *
 * The cache lives in the OS temp directory and NEVER inside the Claude config
 * directory: ccspike is strictly read-only against `~/.claude`, and a cache
 * file written there would break that guarantee for a convenience feature.
 *
 * It holds tab titles, so only its owner may read it, and a snapshot that nobody has renewed
 * for a day goes. On Linux /tmp is shared, so every user has a folder of their own. Otherwise
 * the second one could not write, and would never see a status line.
 */
export function cacheDir(): string {
  const user = process.getuid?.();
  return path.join(os.tmpdir(), user === undefined ? 'ccspike' : `ccspike-${user}`);
}
const PRIVATE_DIR = 0o700;
const PRIVATE_FILE = 0o600;
const DAY = 86_400_000;

async function privateDir(): Promise<void> {
  await fs.mkdir(cacheDir(), { recursive: true, mode: PRIVATE_DIR });
  // mkdir leaves a folder alone that is there already, also one that everybody can look into
  await fs.chmod(cacheDir(), PRIVATE_DIR);
}

async function dropOldSnapshots(now: number): Promise<void> {
  for (const name of await fs.readdir(cacheDir())) {
    const file = path.join(cacheDir(), name);
    if (name.startsWith('status-') && now - (await fs.stat(file)).mtimeMs > DAY) await fs.rm(file);
  }
}

/**
 * The first version had one folder for everybody and let everybody read it. What this user left there
 * goes, and the folder too once it is empty.
 */
export async function dropSharedSnapshots(user = process.getuid?.()): Promise<void> {
  const shared = path.join(os.tmpdir(), 'ccspike');
  if (shared === cacheDir()) return;
  for (const name of await fs.readdir(shared)) {
    const file = path.join(shared, name);
    if (name.startsWith('status-') && (await fs.stat(file)).uid === user) await fs.rm(file);
  }
  await fs.rmdir(shared);
}

function cachePath(key: string): string {
  return path.join(cacheDir(), `status-${key}.json`);
}

function lockPath(key: string): string {
  return path.join(cacheDir(), `status-${key}.lock`);
}

/**
 * A cache key per config root and window. The window goes in as it was asked for, because
 * "the last five hours" is the same question a minute later, and two fixed windows of the
 * same length are not. A snapshot with titles must not answer a request without them.
 */
export function cacheKey(root: string, since = '', until = '', prompts = true): string {
  let h = 0;
  const s = JSON.stringify([root, since, until, prompts]);
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

export async function readSnapshot(key: string): Promise<StatusSnapshot | null> {
  try {
    const raw = await fs.readFile(cachePath(key), 'utf8');
    const parsed = JSON.parse(raw) as StatusSnapshot;
    if (typeof parsed?.computedAt !== 'number' || !Array.isArray(parsed?.tabs)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function writeSnapshot(key: string, snap: StatusSnapshot): Promise<void> {
  try {
    await privateDir();
    // Write-then-rename so a concurrent reader never sees a half-written file.
    const tmp = `${cachePath(key)}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(snap), { mode: PRIVATE_FILE });
    await fs.rename(tmp, cachePath(key));
    await dropOldSnapshots(Date.now());
    await dropSharedSnapshots();
  } catch {
    // A cache failure must never break the status line. Mostly there is no shared folder to clear.
  }
}

/**
 * Try to become the one process that recomputes.
 *
 * With 15–17 tabs rendering status lines, a cold or expired cache would
 * otherwise start seventeen analyses at the same moment. The winner recomputes;
 * everyone else serves the stale snapshot for one cycle, which is the right
 * trade for a number that is already a rolling window.
 *
 * `wx` fails if the lock exists, which is the atomic test-and-set. A stale lock
 * (crashed process) is reclaimed after `staleMs`.
 */
export async function acquireLock(key: string, staleMs = 15_000): Promise<boolean> {
  const p = lockPath(key);
  try {
    await privateDir();
    await fs.writeFile(p, String(Date.now()), { flag: 'wx' });
    return true;
  } catch {
    try {
      const st = await fs.stat(p);
      if (Date.now() - st.mtimeMs > staleMs) {
        await fs.rm(p, { force: true });
        await fs.writeFile(p, String(Date.now()), { flag: 'wx' });
        return true;
      }
    } catch {
      /* lost the race to another process; that is fine */
    }
    return false;
  }
}

export async function releaseLock(key: string): Promise<void> {
  try {
    await fs.rm(lockPath(key), { force: true });
  } catch {
    /* ignore */
  }
}

export function isFresh(snap: StatusSnapshot | null, ttlMs: number, now: number): boolean {
  return snap !== null && now - snap.computedAt < ttlMs;
}
