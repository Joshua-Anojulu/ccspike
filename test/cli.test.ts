import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * The program as a person runs it: a process, its arguments, its output.
 *
 * Everything else here calls functions. A program can pass all of that and still print
 * nothing, which is what `ccspike` did after `npm link` on Linux. The corpus is the one from
 * docs/demo.mjs, pinned to the same clock times as the README, so this also holds the
 * README's picture and status lines to what the program prints today.
 */
const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(REPO, 'src', 'cli.ts');
const WINDOW = ['--since', '2026-12-31T11:00:00Z', '--until', '2026-12-31T16:00:00Z'];
const PARSER_TAB = 'b7c2-0001-4f2a-9c0d-111111111111';

let home: string;
let corpus: string;
let temp: string;

/** Runs the program, by default with stdin closed, and gives back what it printed. */
function run(
  args: string[],
  opts: { program?: string; stdin?: string; env?: Record<string, string>; cwd?: string } = {},
) {
  return new Promise<{ out: string; err: string; code: number }>((resolve) => {
    const env = { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: temp, TMP: temp, TEMP: temp, NO_COLOR: '1' };
    for (const k of ['COLUMNS', 'CCSPIKE_STATUS_WIDTH', 'CLAUDE_CONFIG_DIR']) delete (env as Record<string, unknown>)[k];
    const child = execFile(
      process.execPath,
      ['--experimental-strip-types', '--no-warnings', opts.program ?? CLI, ...args],
      { cwd: opts.cwd ?? REPO, env: { ...env, ...opts.env }, maxBuffer: 1e8, timeout: 30_000 },
      (error, out, err) => resolve({ out, err, code: error ? Number(error.code ?? 1) : 0 }),
    );
    child.stdin!.end(opts.stdin ?? '');
  });
}
const report = (...args: string[]) => run(['--config-dir', corpus, ...WINDOW, ...args]);
const status = (args: string[] = [], opts: Parameters<typeof run>[1] = {}) =>
  run(['--config-dir', corpus, ...WINDOW, '--status', ...args], opts);

/** Every file under a folder with its contents and modification time. */
async function fingerprint(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await fs.readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    const sum = createHash('sha256').update(await fs.readFile(file)).digest('hex');
    found.push(`${path.relative(dir, file)} ${sum} ${(await fs.stat(file)).mtimeMs}`);
  }
  return found.sort();
}

type Line = Record<string, any>;
/** The lines of the corpus, read without any of the program's own code. */
async function lines(): Promise<Line[]> {
  const all: Line[] = [];
  const projects = path.join(corpus, 'projects');
  for (const entry of await fs.readdir(projects, { recursive: true })) {
    if (!entry.endsWith('.jsonl')) continue;
    for (const line of (await fs.readFile(path.join(projects, entry), 'utf8')).split('\n'))
      if (line.trim()) all.push(JSON.parse(line) as Line);
  }
  return all;
}

before(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'ccspike-cli-'));
  corpus = path.join(home, 'claude');
  temp = path.join(home, 'tmp');
  await fs.mkdir(temp);
  await new Promise<void>((resolve, reject) =>
    execFile(process.execPath, [path.join(REPO, 'docs', 'demo.mjs'), corpus, '2026-12-31T16:00:00Z'], (e) =>
      e ? reject(e) : resolve(),
    ),
  );
});
after(() => fs.rm(home, { recursive: true, force: true }));

describe('the command', () => {
  // npm on Windows writes a starter file that calls cli.js by its full path, so there is no link to follow
  test('works through the link that npm puts on the PATH', { skip: process.platform === 'win32' }, async () => {
    const link = path.join(home, 'ccspike');
    await fs.symlink(CLI, link);
    const { out, code } = await run(['--config-dir', corpus, ...WINDOW], { program: link });
    assert.equal(code, 0);
    assert.match(out, /433 requests · 5 tabs/);
    assert.match(out, /^ {2}ccspike --full for per-request detail$/m, 'and points at itself by its short name');
  });

  test('says no to an option it does not know', async () => {
    const { err, code } = await report('--no-such-option');
    assert.equal(code, 2);
    assert.match(err, /unknown option: --no-such-option/);
  });

  test('does not repeat what stands behind an option it does not know', async () => {
    for (const wrong of ['--config-dir=/home/me/acme-corp', '/home/me/acme-corp']) {
      const { out, err, code } = await run(['--no-prompts', wrong]);
      assert.equal(code, 2);
      assert.match(err, /^ccspike: (unknown option: --config-dir \(put a space|there is a word)/);
      assert.doesNotMatch(out + err, /acme-corp/);
    }
    for (const option of ['--since', '--until']) {
      const { out, err, code } = await run(['--no-prompts', option, '/home/me/acme-corp']);
      assert.equal(code, 2);
      assert.match(err, /^ccspike: cannot parse time\. Give an ISO timestamp/);
      assert.doesNotMatch(out + err, /acme-corp/);
    }
  });

  test('stops without a word when nobody reads on', { skip: process.platform === 'win32' }, async () => {
    const program = [process.execPath, '--experimental-strip-types', '--no-warnings', CLI, '--config-dir', corpus, ...WINDOW, '--json'];
    const err = await new Promise<string>((resolve) =>
      execFile('bash', ['-c', '"$@" | true; exit ${PIPESTATUS[0]}', 'bash', ...program], (error, _, err) =>
        resolve(`${error?.code ?? 0} ${err}`),
      ),
    );
    assert.equal(err, '0 ', 'it used to print a stack trace with the folder of the clone in it');
  });
});

describe('the reports on the demo corpus', () => {
  test('the short report is the one in the README', async () => {
    const { out } = await report();
    const seen = out.split('\n').map((l) => l.trim().replace(/\s{2,}/g, '  ')).filter(Boolean);
    assert.deepEqual(seen, [
      'ccspike · trailing 5h · 433 requests · 5 tabs',
      'CACHE-CREATION  3.80M  top 10 requests 76%',
      '1.76M  46%  Trace the memory leak in the worker  148 req',
      '1.23M  32%  Port the config parser to TypeScript  119 req',
      '544.5K  14%  Fix the flaky upload test  86 req',
      '195.8K  5%  Review pull request 214  47 req',
      '67.1K  2%  Draft the release notes  33 req',
      'HEAVIEST SINGLE REQUEST',
      '690.0K  18%  12:10:06  Trace the memory leak in the worker',
      'prompt: "show me the diff"',
      '3 hops, 1.4m from its ancestor',
      'diffuse, ranking not informative:  raw input 1.3K (top-10 4%) · output 472.1K (top-10 12%) · cache-read 33.08M (top-10 6%)',
      '1 diagnostic — see --full',
      `node ${path.join('src', 'cli.ts')} --full for per-request detail`,
    ]);
  });

  test('the totals are the sums of the lines in the files', async () => {
    const json = JSON.parse((await report('--json')).out);
    const requests = new Map<string, Line>();
    for (const l of await lines()) {
      const usage = l.message?.usage;
      const at = Date.parse(l.timestamp);
      if (!usage || at < Date.parse(WINDOW[1]!) || at >= Date.parse(WINDOW[3]!)) continue;
      const key = `${l.sessionId}/${l.requestId ?? l.uuid}`; // a request over two lines counts once
      if (!requests.has(key)) requests.set(key, l);
    }
    const sum = (field: string, session?: string) =>
      [...requests.values()]
        .filter((l) => !session || l.sessionId === session)
        .reduce((total, l) => total + (l.message.usage[field] ?? 0), 0);
    assert.ok(requests.size > 400, `only ${requests.size} requests in the corpus`);
    const fields = {
      input: 'input_tokens',
      output: 'output_tokens',
      cacheRead: 'cache_read_input_tokens',
      cacheCreation: 'cache_creation_input_tokens',
    };
    for (const [name, field] of Object.entries(fields)) {
      assert.equal(json.totalsByCategory[name].total, sum(field), name);
      assert.equal(json.perTab.length, 5);
      for (const tab of json.perTab) assert.equal(tab.countsByCategory[name], sum(field, tab.sessionId), `${tab.title}: ${name}`);
    }
  });
});

describe('--no-prompts', () => {
  test('takes titles, prompts and paths out of every output', async () => {
    const all = await lines();
    // the first words are enough, because a narrow line cuts the rest off
    const secrets = new Set<string>([corpus]);
    for (const l of all) {
      if (l.type === 'ai-title') secrets.add(String(l.aiTitle).slice(0, 18));
      const said = l.type === 'user' && typeof l.message?.content === 'string' ? l.message.content : '';
      if (said.length > 3) secrets.add(said.split('\n')[0]!.slice(0, 18));
    }
    assert.ok(secrets.size > 8, `only ${secrets.size} things to look for`);
    // JSON doubles the backslashes of a path on Windows
    const leaks = (text: string) => [...secrets].filter((s) => text.replaceAll('\\\\', '\\').includes(s));
    // an empty window is its own report, and the only one that says where it looked
    const empty = ['--config-dir', corpus, '--since', '2020-01-01T00:00:00Z', '--until', '2020-01-02T00:00:00Z'];
    for (const kind of [[], ['--full'], ['--json']]) {
      for (const window of [['--config-dir', corpus, ...WINDOW], empty]) {
        assert.notDeepEqual(leaks((await run([...window, ...kind])).out), [], `${kind} shows nothing anyway`);
        assert.deepEqual(leaks((await run([...window, ...kind, '--no-prompts'])).out), [], `${kind} --no-prompts`);
      }
    }
    assert.notDeepEqual(leaks((await status()).out), []);
    assert.deepEqual(leaks((await status(['--no-prompts'])).out), [], 'not from the snapshot of the run before either');
  });

  test('hides which MCP servers somebody has', async () => {
    const mine = path.join(home, 'with-a-server');
    await fs.cp(corpus, mine, { recursive: true });
    let replaced = 0;
    for (const entry of await fs.readdir(path.join(mine, 'projects'), { recursive: true })) {
      if (!entry.endsWith('.jsonl')) continue;
      const file = path.join(mine, 'projects', entry);
      const text = (await fs.readFile(file, 'utf8')).replaceAll('"name":"Bash"', () => (replaced++, '"name":"mcp__acme__query"'));
      await fs.writeFile(file, text);
    }
    assert.ok(replaced > 0, 'the demo corpus calls Bash');
    for (const kind of ['--full', '--json']) {
      const args = ['--config-dir', mine, ...WINDOW, kind];
      assert.match((await run(args)).out, /mcp__acme__query/, kind);
      const { out } = await run([...args, '--no-prompts']);
      assert.doesNotMatch(out, /acme/, kind);
      assert.match(out, /mcp__\(hidden\)/, `${kind} still says that there was one`);
    }
  });

  // root can read everything, so there this has nothing to show
  const everythingIsReadable = process.platform === 'win32' || process.getuid!() === 0;
  test('names no path in an error either', { skip: everythingIsReadable }, async () => {
    const locked = path.join(home, 'acme-corp');
    await fs.cp(corpus, locked, { recursive: true });
    const projects = path.join(locked, 'projects');
    const transcript = (await fs.readdir(projects, { recursive: true })).find((f) => f.endsWith('.jsonl'))!;
    await fs.chmod(path.join(projects, transcript), 0);
    const shown = await run(['--config-dir', locked, ...WINDOW]);
    const hidden = await run(['--config-dir', locked, ...WINDOW, '--no-prompts']);
    assert.deepEqual([shown.code, hidden.code], [1, 1]);
    assert.match(shown.err, /acme-corp/);
    assert.deepEqual([hidden.out, hidden.err], ['', 'ccspike: EACCES (run it without --no-prompts to see where)\n']);
  });

  test('calls a tab by its session and the program by its name', async () => {
    const args = ['--config-dir', corpus, ...WINDOW];
    const cwd = path.dirname(REPO); // from here the command would name the folder of the clone
    assert.ok((await run(args, { cwd })).out.includes(`node ${path.relative(cwd, CLI)} --full`));
    const short = (await run([...args, '--no-prompts'], { cwd })).out;
    assert.match(short, /^ {2}ccspike --full for per-request detail$/m);
    assert.match(short, / tab [0-9a-f]{4}-[0-9a-f]{3} /);
    const full = (await run([...args, '--full', '--no-prompts'])).out;
    assert.match(full, /named by the start of their session id, because --no-prompts hides the titles/);
    assert.doesNotMatch(full, /title Claude Code generates/);
    const json = JSON.parse((await run([...args, '--json', '--no-prompts'])).out);
    for (const tab of json.perTab) assert.match(tab.title, /^\[redacted \d+ chars\]$/);
  });
});

describe('the status line', () => {
  test('keeps two folders apart that are called the same from where it is run', async () => {
    const other = path.join(home, 'elsewhere');
    await fs.cp(corpus, path.join(other, 'claude'), { recursive: true });
    for (const entry of await fs.readdir(path.join(other, 'claude', 'projects'), { recursive: true })) {
      if (!entry.endsWith('.jsonl')) continue;
      const file = path.join(other, 'claude', 'projects', entry);
      await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replaceAll('Trace the memory leak', 'Somebody elses title'));
    }
    const args = ['--config-dir', 'claude', ...WINDOW, '--status'];
    assert.match((await run(args, { cwd: home })).out, /Trace the memory leak/);
    assert.match((await run(args, { cwd: other })).out, /Somebody elses title/, 'not the snapshot of a moment ago');
  });

  test('prints the four lines in the README', async () => {
    const readme = await fs.readFile(path.join(REPO, 'README.md'), 'utf8');
    const shown = [...readme.matchAll(/^--status-width (\d+) *(.*)$/gm)];
    assert.equal(shown.length, 4);
    for (const [, width, line] of shown) {
      const { out } = await status(['--session', PARSER_TAB, '--status-width', width!]);
      assert.equal(out, `${line}\n`, `at ${width}`);
    }
  });

  test('takes the tab from stdin and the width from the environment', async () => {
    const stdin = JSON.stringify({ session_id: PARSER_TAB });
    assert.match((await status([], { stdin })).out, /· here 1\.23M 32% ·/);
    assert.doesNotMatch((await status()).out, /here/);
    const narrow = await status([], { stdin, env: { CCSPIKE_STATUS_WIDTH: '40' } });
    assert.equal(narrow.out, 'here 1.23M 32% · top Trace the me… 1.76M\n');
  });

  test('answers from its snapshot, which only the owner can read, and leaves no lock behind', async () => {
    const own = path.join(home, 'tmp2');
    await fs.mkdir(own);
    const env = { TMPDIR: own, TMP: own, TEMP: own };
    const first = await status([], { env });
    const folder = path.join(own, (await fs.readdir(own))[0]!);
    const files = await fs.readdir(folder);
    assert.deepEqual(files.map((f) => path.extname(f)), ['.json'], String(files));
    const snapshot = path.join(folder, files[0]!);
    if (process.platform !== 'win32') {
      // on a shared /tmp a second user couldn't write into the first one's folder
      assert.match(path.basename(folder), new RegExp(`\\b${process.getuid!()}$`));
      assert.equal((await fs.stat(snapshot)).mode & 0o077, 0);
      assert.equal((await fs.stat(folder)).mode & 0o077, 0);
    }
    // change the snapshot, and the next run has to show the change
    await fs.writeFile(snapshot, (await fs.readFile(snapshot, 'utf8')).replaceAll('Trace', 'Cached'));
    assert.match(first.out, /top Trace the/);
    assert.match((await status([], { env })).out, /top Cached the/);
    assert.match((await status(['--status-ttl', '0'], { env })).out, /top Trace the/);
  });

  test('closes a folder that was open, and drops a snapshot nobody has renewed for a day', async () => {
    const own = path.join(home, 'tmp3');
    await fs.mkdir(own);
    const env = { TMPDIR: own, TMP: own, TEMP: own };
    await status([], { env });
    const folder = path.join(own, (await fs.readdir(own))[0]!);
    const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000);
    for (const [name, hours] of [['status-old.json', 25], ['status-new.json', 23], ['mine.json', 25]] as const) {
      await fs.writeFile(path.join(folder, name), '{}');
      await fs.utimes(path.join(folder, name), ago(hours), ago(hours));
    }
    await fs.chmod(folder, 0o777);
    await status(['--status-ttl', '0'], { env });
    const left = await fs.readdir(folder);
    assert.ok(!left.includes('status-old.json') && left.includes('status-new.json') && left.includes('mine.json'), String(left));
    if (process.platform !== 'win32') assert.equal((await fs.stat(folder)).mode & 0o077, 0);
  });

  test('clears away what an older version left where everybody could read it', { skip: process.platform === 'win32' }, async () => {
    const own = path.join(home, 'tmp4');
    const shared = path.join(own, 'ccspike');
    await fs.mkdir(shared, { recursive: true });
    await fs.writeFile(path.join(shared, 'status-1abc.json'), '{"tabs":[{"title":"a prompt"}]}');
    const env = { TMPDIR: own, TMP: own, TEMP: own };
    await status([], { env });
    assert.deepEqual(await fs.readdir(own), [`ccspike-${process.getuid!()}`]);
    // what is no snapshot stays, and so does the folder around it
    await fs.mkdir(shared);
    await fs.writeFile(path.join(shared, 'mine.txt'), '');
    await status(['--status-ttl', '0'], { env });
    assert.deepEqual(await fs.readdir(shared), ['mine.txt']);
  });

  test('two fixed windows of the same length do not share a snapshot', async () => {
    const hour = (from: string, to: string) =>
      run(['--config-dir', corpus, '--since', `2026-12-31T${from}:00Z`, '--until', `2026-12-31T${to}:00Z`, '--status']);
    assert.notEqual((await hour('12:00', '13:00')).out, (await hour('15:00', '16:00')).out);
  });

  test('ends by itself when the caller keeps stdin open', async () => {
    const child = execFile(process.execPath, ['--experimental-strip-types', '--no-warnings', CLI, '--status'], {
      env: { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: temp, TMP: temp, TEMP: temp },
    });
    const ended = await Promise.race([
      new Promise((resolve) => child.on('exit', () => resolve(true))),
      new Promise((resolve) => setTimeout(() => resolve(false), 8_000).unref()),
    ]);
    child.kill();
    assert.ok(ended, 'still running after eight seconds');
  });
});

test('nothing under the config directory changes', async () => {
  const was = await fingerprint(corpus);
  assert.ok(was.length >= 5);
  for (const args of [[], ['--full'], ['--json']]) await report(...args);
  await status(['--status-ttl', '0']);
  assert.deepEqual(await fingerprint(corpus), was);
});
