import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { StatusSnapshot } from './report.ts';

/**
 * Status-line cache.
 *
 * A full run takes ~1.1s over ~30k lines, which is fine on demand and far too
 * slow to repeat on every status-line render. So `--status` serves a cached
 * snapshot and recomputes only when it goes stale.
 *
 * The cache lives in the OS temp directory and NEVER inside the Claude config
 * directory: ccspike is strictly read-only against `~/.claude`, and a cache
 * file written there would break that guarantee for a convenience feature.
 */
export function cacheDir(): string {
  return path.join(os.tmpdir(), 'ccspike');
}

function cachePath(key: string): string {
  return path.join(cacheDir(), `status-${key}.json`);
}

function lockPath(key: string): string {
  return path.join(cacheDir(), `status-${key}.lock`);
}

/**
 * A cache key per (config root, window length). Two tabs asking for different
 * windows must not read each other's snapshot.
 */
export function cacheKey(root: string, windowMs: number): string {
  let h = 0;
  const s = `${root}|${windowMs}`;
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
    await fs.mkdir(cacheDir(), { recursive: true });
    // Write-then-rename so a concurrent reader never sees a half-written file.
    const tmp = `${cachePath(key)}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(snap), 'utf8');
    await fs.rename(tmp, cachePath(key));
  } catch {
    // A cache failure must never break the status line.
  }
}

/**
 * Try to become the one process that recomputes.
 *
 * With 15–17 tabs rendering status lines, a cold or expired cache would
 * otherwise start seventeen simultaneous 1.1s analyses. The winner recomputes;
 * everyone else serves the stale snapshot for one cycle, which is the right
 * trade for a number that is already a rolling window.
 *
 * `wx` fails if the lock exists, which is the atomic test-and-set. A stale lock
 * (crashed process) is reclaimed after `staleMs`.
 */
export async function acquireLock(key: string, staleMs = 15_000): Promise<boolean> {
  const p = lockPath(key);
  try {
    await fs.mkdir(cacheDir(), { recursive: true });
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
