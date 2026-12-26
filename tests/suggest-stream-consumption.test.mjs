import assert from 'node:assert/strict';
import test from 'node:test';

import { consumeSuggestionStream } from '../dist/commands/suggest.js';

async function* events(list) {
  for (const event of list) yield event;
}

function captureWriter() {
  const writes = [];
  return { writes, write: (text) => writes.push(text) };
}

test('streams reasoning only when no visible content arrives', async () => {
  const writer = captureWriter();
  const result = await consumeSuggestionStream(
    events([
      { kind: 'model', model: 'm1' },
      { kind: 'reasoning', text: 'feat: add thing' },
    ]),
    writer,
  );

  assert.deepEqual(writer.writes, ['feat: add thing', '']);
  assert.equal(result.output, 'feat: add thing');
  assert.equal(result.model, 'm1');
});

test('discards streamed reasoning once visible content starts', async () => {
  const writer = captureWriter();
  const result = await consumeSuggestionStream(
    events([
      { kind: 'reasoning', text: 'thinking...' },
      { kind: 'text', text: 'fix: real' },
      { kind: 'reasoning', text: 'ignored' },
      { kind: 'text', text: ' message' },
    ]),
    writer,
  );

  assert.deepEqual(writer.writes, ['thinking...', 'fix: real', ' message']);
  assert.equal(result.output, 'fix: real message');
});

test('keeps reasoning when content is only whitespace after sanitizing', async () => {
  const writer = captureWriter();
  const result = await consumeSuggestionStream(
    events([
      { kind: 'reasoning', text: 'feat: add thing' },
      { kind: 'text', text: '\x1b]0 stray\n' },
    ]),
    writer,
  );

  assert.equal(result.output, 'feat: add thing');
});

test('flushes content tail and reports meta truncation', async () => {
  const truncation = { wasTruncated: true, originalLength: 10, keptLength: 5 };
  const writer = captureWriter();
  const result = await consumeSuggestionStream(
    events([
      { kind: 'meta', truncation },
      { kind: 'text', text: 'chore: ' },
      { kind: 'text', text: 'tail' },
    ]),
    writer,
  );

  assert.equal(writer.writes.join(''), 'chore: tail');
  assert.equal(result.output, 'chore: tail');
  assert.deepEqual(result.truncation, truncation);
  assert.equal(result.model, undefined);
});
