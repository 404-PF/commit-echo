import assert from 'node:assert/strict';
import test from 'node:test';

import { parseSuggestions } from '../dist/llm/prompt.js';
import { createModelOutputSanitizer, sanitizeModelOutput } from '../dist/utils/sanitize.js';

test('streaming sanitizer holds escape sequences split across chunks', () => {
  const sanitizer = createModelOutputSanitizer();
  const out = [sanitizer.push('feat: a\x1b['), sanitizer.push('31mred'), sanitizer.push('\x07'), sanitizer.flush()];
  assert.equal(out.join(''), 'feat: ared');
  assert.equal(sanitizer.push('\x1b'), '');
  assert.equal(sanitizer.flush(), '');
});

test('streaming sanitizer holds ESC at chunk end until the next chunk arrives', () => {
  const sanitizer = createModelOutputSanitizer();
  assert.equal(sanitizer.push('a\x1b'), 'a');
  assert.equal(sanitizer.push('[31mb'), 'b');
  assert.equal(sanitizer.flush(), '');
});

test('streaming sanitizer holds an unterminated OSC split across chunks', () => {
  const sanitizer = createModelOutputSanitizer();
  assert.equal(sanitizer.push('x\x1b]0;tit'), 'x');
  assert.equal(sanitizer.push('le\x07y'), 'y');
  assert.equal(sanitizer.flush(), '');
});

test('streaming sanitizer drops an OSC that never terminates', () => {
  const sanitizer = createModelOutputSanitizer();
  assert.equal(sanitizer.push('a\x1b]0;payload'), 'a');
  assert.equal(sanitizer.flush(), '');
});

test('streaming sanitizer handles OSC terminated by ESC backslash split across chunks', () => {
  const sanitizer = createModelOutputSanitizer();
  assert.equal(sanitizer.push('\x1b]0;t\x1b'), '');
  assert.equal(sanitizer.push('\\ok'), 'ok');
  assert.equal(sanitizer.flush(), '');
});

test('streaming sanitizer holds an 8-bit C1 CSI split across chunks', () => {
  const sanitizer = createModelOutputSanitizer();
  assert.equal(sanitizer.push('a\x9b3'), 'a');
  assert.equal(sanitizer.push('1mb'), 'b');
  assert.equal(sanitizer.flush(), '');
});

test('streaming sanitizer holds ESC followed by an intermediate byte split across chunks', () => {
  const sanitizer = createModelOutputSanitizer();
  assert.equal(sanitizer.push('a\x1b('), 'a');
  assert.equal(sanitizer.push('Bb'), 'b');
  assert.equal(sanitizer.flush(), '');
});

test('streaming sanitizer output matches one-shot sanitizing at every split point', () => {
  const inputs = [
    'feat: a\x1b[31mred\x1b[0m\x07 end',
    'x\x1b]0;title\x07y\x1b]8;;http://e\x1b\\z',
    'p\x9b1;2mq\x9d0;t\x9cr',
    's\x1b(Bt\x1bcu\x1b7v',
    'Use\x1b \x1b3 fix',
    'Add\x1b x',
  ];
  for (const input of inputs) {
    for (let k = 0; k <= input.length; k++) {
      const sanitizer = createModelOutputSanitizer();
      const streamed = sanitizer.push(input.slice(0, k)) + sanitizer.push(input.slice(k)) + sanitizer.flush();
      assert.equal(streamed, sanitizeModelOutput(input), `input ${JSON.stringify(input)} split at ${k}`);
    }
  }
});

test('streaming sanitizer emits fixed text across many small chunks', () => {
  const input = 'feat: a\x1b[31mred\x1b[0m\x07 end\x1b]0;t\x07!';
  const sanitizer = createModelOutputSanitizer();
  let out = '';
  for (const ch of input) out += sanitizer.push(ch);
  out += sanitizer.flush();
  assert.equal(out, 'feat: ared end!');
});

test('streaming sanitizer resumes long unterminated sequences across single-character chunks', () => {
  const inputs = [
    'a\x1b]0;' + 't'.repeat(5000) + '\x07b',
    'a\x1b[1;2 ' + ' '.repeat(3000) + 'm\x1b[1 \x30z' + 'b',
    'a\x1b[1 \x30',
  ];
  for (const input of inputs) {
    const sanitizer = createModelOutputSanitizer();
    let out = '';
    for (const ch of input) out += sanitizer.push(ch);
    out += sanitizer.flush();
    assert.equal(out, sanitizeModelOutput(input));
  }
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

test('drops an unterminated escape payload from non-streamed suggestions', () => {
  assert.deepEqual(parseSuggestions('1. fix: x\x1b[31'), [{ message: 'fix: x', body: undefined }]);
  assert.deepEqual(parseSuggestions('1. fix: x\x1b]0;evil'), [{ message: 'fix: x', body: undefined }]);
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

test('parseSuggestions accepts bold-numbered lists', () => {
  const result = parseSuggestions('**1.** feat: a\n**2)** fix: b');
  assert.deepEqual(
    result.map((s) => s.message),
    ['feat: a', 'fix: b'],
  );
});

test('parseSuggestions accepts underscore-bold numbered lists', () => {
  const result = parseSuggestions('__1.__ feat: a\n__2)__ fix: b');
  assert.deepEqual(
    result.map((s) => s.message),
    ['feat: a', 'fix: b'],
  );
});

test('parseSuggestions strips fully wrapping bold, underscore, and backtick markup from subjects', () => {
  const result = parseSuggestions('1. **feat: a**\n2. `fix: b`\n3. __docs: c__\n4. **feat: d** and **e**', 4);
  assert.deepEqual(
    result.map((s) => s.message),
    ['feat: a', 'fix: b', 'docs: c', '**feat: d** and **e**'],
  );
});

test('parseSuggestions keeps literal underscores and asterisks inside fully wrapped subjects', () => {
  const result = parseSuggestions('1. __fix: update user_id__\n2. **fix: support * wildcard**', 2);
  assert.deepEqual(
    result.map((s) => s.message),
    ['fix: update user_id', 'fix: support * wildcard'],
  );
});

test('parseSuggestions drops items whose subject is empty after unwrapping', () => {
  assert.deepEqual(parseSuggestions('1. ` `\n2. feat: real'), [{ message: 'feat: real', body: undefined }]);
  assert.deepEqual(parseSuggestions('1. ** **\n2. __ __\n3. feat: real'), [{ message: 'feat: real', body: undefined }]);
  assert.deepEqual(parseSuggestions('1. ****\n2. ____\n3. ``\n4. feat: real'), [
    { message: 'feat: real', body: undefined },
  ]);
});
