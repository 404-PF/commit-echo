import assert from 'node:assert/strict';
import test from 'node:test';

import { truncateDiff } from '../dist/llm/prompt.js';

const FILE_A = `diff --git a/src/a.ts b/src/a.ts
index abc..def 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,3 +1,4 @@
 line1
+added
 line2
 line3`;

const FILE_B = `diff --git a/src/b.ts b/src/b.ts
index 123..456 100644
--- a/src/b.ts
+++ b/src/b.ts
@@ -10,7 +10,7 @@
 context
-context
+changed`;

test('passes through diff when under the limit', () => {
  const { diff, info } = truncateDiff(FILE_A, 500);
  assert.equal(diff, FILE_A);
  assert.equal(info.wasTruncated, false);
  assert.equal(info.truncatedSize, FILE_A.length);
});

test('passes through diff when exactly at the limit', () => {
  const { diff, info } = truncateDiff(FILE_A, FILE_A.length);
  assert.equal(diff, FILE_A);
  assert.equal(info.wasTruncated, false);
});

test('passes through empty diff unchanged', () => {
  const { diff, info } = truncateDiff('', 100);
  assert.equal(diff, '');
  assert.equal(info.wasTruncated, false);
});

test('truncates single file that exceeds the limit', () => {
  const tinyLimit = 90;
  const { diff, info } = truncateDiff(FILE_A, tinyLimit);

  assert.equal(info.wasTruncated, true);
  assert.equal(info.filesTruncated, 1);
  assert.ok(info.originalSize > info.truncatedSize);

  // Header lines that fit within the limit should be preserved
  assert.ok(diff.includes('diff --git a/src/a.ts b/src/a.ts'));
  assert.ok(diff.includes('index abc..def 100644'));

  // Partially kept file is affected but not counted as dropped
  assert.ok(diff.endsWith('[...truncated]'));

  // Body content should be removed (partial truncation)
  assert.ok(!diff.includes('+added'));
});

test('keeps a single-file truncation within an extremely small limit', () => {
  const { diff, info } = truncateDiff(FILE_A, 10);

  assert.equal(info.wasTruncated, true);
  assert.ok(info.truncatedSize <= 10);
  assert.ok(diff.length <= 10);
});

test('keeps hunk content of an oversized single file within the limit', () => {
  const body = Array.from({ length: 400 }, (_, i) => `+const value${i} = ${i};`).join('\n');
  const bigFile = `diff --git a/src/app.ts b/src/app.ts\nindex abc..def 100644\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,1 +1,400 @@\n${body}`;
  assert.ok(bigFile.length > 5000);

  const limit = 1000;
  const { diff, info } = truncateDiff(bigFile, limit);

  assert.equal(info.wasTruncated, true);
  assert.ok(diff.length <= limit);
  assert.ok(diff.includes('+const value0 = 0;'));
  assert.ok(diff.includes('+const value1 = 1;'));
  assert.ok(!diff.includes('+const value399 = 399;'));
  assert.equal(info.filesTruncated, 1);
  assert.ok(diff.endsWith('[...truncated]'));
});

test('truncates multiple files keeping first fully and partially keeping second', () => {
  const twoFileDiff = FILE_A + '\n' + FILE_B;
  // Set limit to fit FILE_A but not both
  const limit = FILE_A.length + 60;
  const { diff, info } = truncateDiff(twoFileDiff, limit);

  assert.equal(info.wasTruncated, true);
  assert.equal(info.filesTruncated, 1);

  // First file should be fully preserved
  assert.ok(diff.includes('diff --git a/src/a.ts b/src/a.ts'));
  assert.ok(diff.includes('+added'));

  // Second file header should be present if space allows
  assert.ok(diff.includes('diff --git a/src/b.ts b/src/b.ts'));
  assert.ok(diff.endsWith('[...truncated]'));
});

test('does not count a file clipped at the exact section-separator boundary as dropped', () => {
  const twoFileDiff = FILE_A + '\n' + FILE_B;
  const limit = FILE_A.length + FILE_B.length;
  const { diff, info } = truncateDiff(twoFileDiff, limit);

  assert.equal(twoFileDiff.length, limit + 1);
  assert.ok(diff.length <= limit);
  assert.equal(info.filesTruncated, 1);
  assert.ok(diff.endsWith('[...truncated]'));
});

test('reserves truncation marker space before keeping a file whole', () => {
  const twoFileDiff = FILE_A + '\n' + FILE_B;
  const limit = FILE_A.length + 1;
  const { diff, info } = truncateDiff(twoFileDiff, limit);

  assert.equal(info.filesTruncated, 2);
  assert.ok(!diff.includes('+added'));
  assert.ok(diff.includes('[...truncated 1 file...]'));
});

test('keeps only whole lines from an oversized file before the marker', () => {
  const body = Array.from({ length: 200 }, (_, i) => `+const value${i} = ${'x'.repeat(i % 37)};`).join('\n');
  const bigFile = `diff --git a/src/app.ts b/src/app.ts\nindex abc..def 100644\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,1 +1,200 @@\n${body}`;
  const originalLines = new Set(bigFile.split('\n'));

  for (let limit = 120; limit < 400; limit += 7) {
    const { diff } = truncateDiff(bigFile, limit);
    assert.ok(diff.length <= limit);
    const markerIndex = diff.lastIndexOf('\n[...truncated');
    const keptLines = diff.slice(0, markerIndex).split('\n').filter((line) => line.length > 0);
    for (const line of keptLines) {
      assert.ok(originalLines.has(line), `partial line at limit ${limit}: ${JSON.stringify(line)}`);
    }
  }
});

test('drops all files after an oversized file that cannot keep any leading line', () => {
  const longName = 'b'.repeat(200);
  const FILE_B_LONG = `diff --git a/${longName} b/${longName}\n@@ -1 +1 @@\n-x\n+y`;
  const FILE_C = `diff --git a/src/c.ts b/src/c.ts\nindex 1..2 100644\n--- a/src/c.ts\n+++ b/src/c.ts\n@@ -1 +1 @@\n-z\n+z`;
  const threeFileDiff = [FILE_A, FILE_B_LONG, FILE_C].join('\n');
  const { diff, info } = truncateDiff(threeFileDiff, FILE_A.length + 70);

  assert.equal(info.wasTruncated, true);
  assert.ok(diff.length <= FILE_A.length + 70);
  assert.ok(diff.includes('diff --git a/src/a.ts b/src/a.ts'));
  assert.ok(!diff.includes('src/c.ts'));
  assert.ok(!diff.includes('+z'));
  assert.ok(diff.endsWith('[...truncated 2 files...]'));
});

test('truncates all files when limit is extremely small', () => {
  const twoFileDiff = FILE_A + '\n' + FILE_B;
  const { diff, info } = truncateDiff(twoFileDiff, 10);

  assert.equal(info.wasTruncated, true);
  assert.equal(info.filesTruncated, 2);
  assert.ok(info.truncatedSize <= 10);
  assert.ok(diff.length <= 10);

  // Only the truncation marker should remain (no headers fit)
  assert.ok(!diff.includes('diff --git'));
});

test('reports correct original and truncated sizes', () => {
  const limit = 100;
  const { info } = truncateDiff(FILE_A, limit);

  assert.equal(info.originalSize, FILE_A.length);
  assert.ok(info.truncatedSize <= info.originalSize);
  assert.ok(info.truncatedSize > 0);
});

test('never emits output longer than maxSize, even when the marker cannot fit', () => {
  for (let limit = 1; limit <= 40; limit++) {
    const { diff, info } = truncateDiff(FILE_A + '\n' + FILE_B, limit);
    assert.ok(diff.length <= limit, `limit ${limit}: got ${diff.length}`);
    assert.equal(info.truncatedSize, diff.length);
  }
});

test('keeps a truncation marker in the output when the limit is too small for content', () => {
  const { diff, info } = truncateDiff(FILE_A + '\n' + FILE_B, 20);
  assert.equal(info.wasTruncated, true);
  assert.ok(diff.length <= 20);
  assert.ok(diff.includes('[...'));
});

test('returns wasTruncated:false with zero filesTruncated when under limit', () => {
  const { info } = truncateDiff(FILE_A, FILE_A.length + 1000);
  assert.equal(info.wasTruncated, false);
  assert.equal(info.filesTruncated, 0);
});
