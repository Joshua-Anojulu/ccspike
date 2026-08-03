import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { emptyIndex, indexEntry, isHarnessEnvelope, utf8Bytes } from '../src/parse.ts';
import { aiTitle, assistant, attachment, toolResult, usage, userPrompt } from './fixtures.ts';

describe('transcript parsing', () => {
  test('indexes EVERY entry type, not only usage-bearing ones', () => {
    const ix = emptyIndex();
    const S = 'sess-a';
    indexEntry(ix, userPrompt({ uuid: 'p1', sessionId: S, text: 'hello' }), S);
    indexEntry(ix, attachment({ uuid: 'a1', parentUuid: 'p1', sessionId: S }), S);
    indexEntry(ix, assistant({ uuid: 'r1', parentUuid: 'a1', sessionId: S, usage: usage({ output: 5 }) }), S);

    // 47% of usage-bearing entries have a non-request parent on live data, so
    // the attachment and the user turn MUST be in the lineage index.
    assert.equal(ix.lineage.size, 3);
    assert.equal(ix.lineage.get('a1')?.type, 'attachment');
    assert.equal(ix.lineage.get('r1')?.parentUuid, 'a1');
    assert.equal(ix.usageEntries.length, 1);
  });

  test('ai-title entries supply tab identity and carry no lineage', () => {
    const ix = emptyIndex();
    indexEntry(ix, aiTitle('sess-a', 'Refactoring the parser'), 'sess-a');
    assert.equal(ix.aiTitles.get('sess-a'), 'Refactoring the parser');
    assert.equal(ix.lineage.size, 0);
  });

  test('isMeta user turns are not treated as prompts', () => {
    const ix = emptyIndex();
    const S = 'sess-a';
    indexEntry(ix, userPrompt({ uuid: 'p1', sessionId: S, text: '<local-command-caveat>', isMeta: true }), S);
    indexEntry(ix, userPrompt({ uuid: 'p2', sessionId: S, at: 10, text: 'the real prompt' }), S);

    assert.equal(ix.context.get('p1'), undefined);
    assert.equal(ix.context.get('p2')?.promptText, 'the real prompt');
    assert.equal(ix.firstPrompts.get(S)?.text, 'the real prompt');
  });

  test('harness envelopes are not reported as prompts, even when isMeta is unset', () => {
    // Measured over 24h of live transcripts: 125 of 443 user text turns were
    // harness-injected with isMeta UNSET. Reporting them as "nearest prompt"
    // attributes machine-generated text to the user.
    const ix = emptyIndex();
    const S = 'sess-a';
    const envelopes = [
      '<task-notification>agent finished</task-notification>',
      '<command-name>/loop</command-name>',
      '<local-command-stdout>ok</local-command-stdout>',
      '<bash-input>ls -la</bash-input>',
      '<bash-stdout>total 0</bash-stdout>',
      '<system-reminder>remember this</system-reminder>',
    ];
    envelopes.forEach((text, i) => {
      indexEntry(ix, userPrompt({ uuid: `env${i}`, sessionId: S, at: i, text }), S);
    });
    for (let i = 0; i < envelopes.length; i++) {
      assert.equal(ix.context.get(`env${i}`), undefined, `envelope ${i} must not be a prompt`);
    }
    // ...and it must not become the tab title either.
    assert.equal(ix.firstPrompts.get(S), undefined);

    // A real prompt still registers.
    indexEntry(ix, userPrompt({ uuid: 'real', sessionId: S, at: 99, text: 'actually change' }), S);
    assert.equal(ix.context.get('real')?.promptText, 'actually change');
    assert.equal(ix.firstPrompts.get(S)?.text, 'actually change');
  });

  test('isHarnessEnvelope suppresses tags but leaves ordinary prose alone', () => {
    assert.equal(isHarnessEnvelope('<task-notification>x'), true);
    assert.equal(isHarnessEnvelope('  <bash-input>ls'), true, 'leading whitespace tolerated');
    assert.equal(isHarnessEnvelope('fix the <div> rendering'), false, 'tag mid-sentence is prose');
    assert.equal(isHarnessEnvelope('why is x < y in this code?'), false);
    assert.equal(isHarnessEnvelope('<TaskNotification>'), false, 'only lowercase envelopes');
    assert.equal(isHarnessEnvelope('continue'), false);
  });

  test('tool_result payloads are sized in UTF-8 BYTES, never estimated tokens', () => {
    const ix = emptyIndex();
    const S = 'sess-a';
    // 4 characters, but 3 of them are multi-byte.
    const payload = 'a€😀';
    indexEntry(
      ix,
      toolResult({ uuid: 't1', parentUuid: 'r1', sessionId: S, toolUseId: 'tu_1', payload }),
      S,
    );
    const bytes = ix.context.get('t1')?.toolResults?.[0]?.bytes;
    assert.equal(bytes, Buffer.byteLength(payload, 'utf8'));
    assert.notEqual(bytes, payload.length, 'byte count must not collapse to character count');
  });

  test('utf8Bytes handles strings, objects and nullish input', () => {
    assert.equal(utf8Bytes('abc'), 3);
    assert.equal(utf8Bytes('€'), 3);
    assert.equal(utf8Bytes({ a: 1 }), Buffer.byteLength('{"a":1}', 'utf8'));
    assert.equal(utf8Bytes(null), 0);
    assert.equal(utf8Bytes(undefined), 0);
  });

  test('tool_use blocks are captured with names and ids', () => {
    const ix = emptyIndex();
    const S = 'sess-a';
    indexEntry(
      ix,
      assistant({
        uuid: 'r1',
        sessionId: S,
        usage: usage({ output: 10 }),
        toolUses: [{ id: 'tu_1', name: 'Read', input: { file_path: '/x' } }],
      }),
      S,
    );
    const tu = ix.usageEntries[0]?.toolUses[0];
    assert.equal(tu?.id, 'tu_1');
    assert.equal(tu?.name, 'Read');
    assert.ok((tu?.inputBytes ?? 0) > 0);
  });

  test('falls back to the filename session id when the entry omits one', () => {
    const ix = emptyIndex();
    const entry = assistant({ uuid: 'r1', sessionId: 'ignored', usage: usage({ output: 1 }) });
    delete (entry as Record<string, unknown>).sessionId;
    indexEntry(ix, entry, 'from-filename');
    assert.equal(ix.lineage.get('r1')?.sessionId, 'from-filename');
  });

  test('entries without a uuid cannot join the graph and are skipped', () => {
    const ix = emptyIndex();
    indexEntry(ix, { type: 'system', sessionId: 'sess-a' }, 'sess-a');
    assert.equal(ix.lineage.size, 0);
  });
});
