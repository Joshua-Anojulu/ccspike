import { createReadStream, promises as fs } from 'node:fs';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import path from 'node:path';

/**
 * Root of the Claude Code config directory, honouring CLAUDE_CONFIG_DIR.
 * Strictly read-only from here down — ccspike never writes to `.claude`.
 */
export function configDir(): string {
  const override = process.env.CLAUDE_CONFIG_DIR;
  if (override && override.trim()) return path.resolve(override.trim());
  return path.join(homedir(), '.claude');
}

export function projectsDir(root = configDir()): string {
  return path.join(root, 'projects');
}

export interface TranscriptFile {
  filePath: string;
  mtimeMs: number;
}

/**
 * Enumerate `<config>/projects/**\/*.jsonl`, filtering by mtime BEFORE parsing.
 *
 * A file whose last write predates the window start cannot contain an entry
 * inside the window, so skipping it is safe and avoids parsing hundreds of
 * cold transcripts. The reverse is not true — a recently written file may hold
 * mostly out-of-window entries — so this is a prefilter only; real windowing
 * happens after merging, on logical nodes.
 */
export async function discoverTranscripts(
  opts: { root?: string; modifiedSince?: number } = {},
): Promise<TranscriptFile[]> {
  const dir = projectsDir(opts.root ?? configDir());
  const out: TranscriptFile[] = [];

  async function walk(d: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(d, { withFileTypes: true });
    } catch {
      return; // unreadable directory is not fatal
    }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        await walk(p);
      } else if (e.isFile() && e.name.endsWith('.jsonl')) {
        try {
          const st = await fs.stat(p);
          if (opts.modifiedSince !== undefined && st.mtimeMs < opts.modifiedSince) continue;
          out.push({ filePath: p, mtimeMs: st.mtimeMs });
        } catch {
          /* vanished between readdir and stat */
        }
      }
    }
  }

  await walk(dir);
  out.sort((a, b) => a.filePath.localeCompare(b.filePath));
  return out;
}

/**
 * What is on disk, ignoring the window.
 *
 * Only built when a window comes back empty. "No requests in this window" is
 * true of a machine that has never run Claude Code, of one whose transcripts
 * are all older than the window, and of a mistyped `--config-dir`, and the
 * three need different answers from the reader.
 */
export interface CorpusSummary {
  /** The config directory that was read. */
  root: string;
  /** `<root>/projects`, where transcripts live. */
  projects: string;
  rootExists: boolean;
  projectsExists: boolean;
  /** Every `.jsonl` under `<root>/projects`, whatever its age. */
  transcripts: number;
  /** Newest transcript mtime, or null when there are none. */
  newestMtimeMs: number | null;
}

export async function describeCorpus(root: string): Promise<CorpusSummary> {
  const files = await discoverTranscripts({ root });
  let newest: number | null = null;
  for (const f of files) {
    if (newest === null || f.mtimeMs > newest) newest = f.mtimeMs;
  }
  return {
    root,
    projects: projectsDir(root),
    rootExists: await isDirectory(root),
    projectsExists: await isDirectory(projectsDir(root)),
    transcripts: files.length,
    newestMtimeMs: newest,
  };
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

export interface ReadStats {
  files: number;
  lines: number;
  unparseableLines: number;
}

/**
 * Stream one transcript line by line, yielding parsed objects.
 * Malformed lines are counted, never thrown on — a single truncated write at
 * the tail of an active transcript must not take down the whole run.
 */
export async function* readEntries(
  filePath: string,
  stats: { lines: number; unparseableLines: number },
): AsyncGenerator<Record<string, unknown>> {
  const rl = createInterface({
    input: createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    if (!line.trim()) continue;
    stats.lines++;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      stats.unparseableLines++;
      continue;
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      yield parsed as Record<string, unknown>;
    } else {
      stats.unparseableLines++;
    }
  }
}
