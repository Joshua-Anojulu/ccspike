import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The check that CI runs on this repository, on repositories where it has to say no. */
const CHECK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'no-transcripts.sh');

async function check(name: string, contents: string) {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'ccspike-privacy-'));
  try {
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await fs.writeFile(path.join(repo, name), contents);
    execFileSync('git', ['add', '-A'], { cwd: repo });
    const { status, stdout } = spawnSync('bash', [CHECK], { cwd: repo, encoding: 'utf8' });
    return { status, said: stdout };
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
}

// Written in two halves, or this file would be a transcript itself.
const line = (key: string, value: string) => `{"${key}":${value}}`;

test('a transcript is found under any name', { skip: process.platform === 'win32' }, async () => {
  for (const [name, contents] of [
    ['session.jsonl', ''],
    ['notes.txt', line('parentUuid', 'null')],
    ['notes.txt', line('sessionId', '"b7c2"')],
    ['notes.txt', line('aiTitle', '"Fix it"')],
    ['notes.txt', line('pastedContents', '{}')],
    ['code.py', `text = ${JSON.stringify(line('leafUuid', '"b7c2"'))}`],
    ['notes.md', `{"display":"say hello",${line('project', '"/home/me"').slice(1)}`],
  ] as const) {
    const { status, said } = await check(name, contents);
    assert.equal(status, 1, `${name}: ${contents}`);
    assert.ok(said.startsWith(name) && said.includes('::error::'), said);
  }
});

test('and nothing else is', { skip: process.platform === 'win32' }, async () => {
  const { status, said } = await check('readme.md', 'Requests are grouped by `(sessionId, requestId)`, and "display" is a word.');
  assert.deepEqual([status, said], [0, 'ok, no transcripts in the tree\n']);
});
