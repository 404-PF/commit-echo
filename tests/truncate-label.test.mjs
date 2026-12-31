import assert from 'node:assert/strict';
import test from 'node:test';

import { truncateLabel } from '../dist/utils/format.js';

test('truncateLabel does not split an emoji surrogate pair at the cut point', () => {
  const label = truncateLabel('a'.repeat(56) + '🚀' + 'b'.repeat(10));
  assert.equal(label, 'a'.repeat(56) + '🚀...');
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(label));
  assert.equal(Array.from(label).length, 60);
});

test('truncateLabel leaves short text unchanged and counts code points', () => {
  assert.equal(truncateLabel('feat: add 🚀'), 'feat: add 🚀');
  const text = '🚀'.repeat(60);
  assert.equal(truncateLabel(text), text);
});
