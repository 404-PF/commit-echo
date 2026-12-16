import assert from 'node:assert/strict';
import test from 'node:test';

import { createModelOutputSanitizer, parseSuggestions } from '../dist/llm/prompt.js';

test('streaming sanitizer holds escape sequences split across chunks', () => {
  const sanitizer = createModelOutputSanitizer();
  const out = [sanitizer.push('feat: a\x1b['), sanitizer.push('31mred'), sanitizer.push('\x07'), sanitizer.flush()];
  assert.equal(out.join(''), 'feat: ared');
  assert.equal(sanitizer.push('\x1b'), '');
  assert.equal(sanitizer.flush(), '');
});

test('strips ANSI escape sequences and control characters from suggestions', () => {
  const suggestions = parseSuggestions(
    '1. \x1b]0;pwned\x07feat: add export\x1b[2J\x1b[31m\r\n   body line\x1b[0m\x07\x9b',
  );
  assert.deepEqual(suggestions, [{ message: 'feat: add export', body: 'body line' }]);
});

test('strips non-CSI/OSC escape forms and 8-bit C1 sequences', () => {
  const suggestions = parseSuggestions('1. \x1bc\x1b7feat: add\x9b31m export\x1b(B\x9d0;title\x9c');
  assert.deepEqual(suggestions, [{ message: 'feat: add export', body: undefined }]);
});

test('keeps indented numbered body lines inside the current suggestion', () => {
  const suggestions = parseSuggestions(`1. feat: add profile export
   1. gather commits
   2. write JSON

2. fix: handle empty history
   1. show fallback text
   2. skip style hints

3. docs: clarify setup`);

  assert.deepEqual(suggestions, [
    {
      message: 'feat: add profile export',
      body: '1. gather commits\n2. write JSON',
    },
    {
      message: 'fix: handle empty history',
      body: '1. show fallback text\n2. skip style hints',
    },
    {
      message: 'docs: clarify setup',
      body: undefined,
    },
  ]);
});
