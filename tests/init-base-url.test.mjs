import assert from 'node:assert/strict';
import test from 'node:test';

import { withTemplateFilePrecedence } from '../dist/commands/init.js';
import { trimTrailingSlashes } from '../dist/utils/url.js';

test('trims single trailing slash from custom base URL', () => {
  assert.equal(trimTrailingSlashes('https://api.example.com/v1/'), 'https://api.example.com/v1');
});

test('trims multiple trailing slashes from custom base URLs', () => {
  assert.equal(trimTrailingSlashes('https://api.example.com/v1///'), 'https://api.example.com/v1');
});

test('preserves custom base URLs without trailing slashes', () => {
  assert.equal(trimTrailingSlashes('https://api.example.com/v1'), 'https://api.example.com/v1');
});

test('preserves URL with path segments', () => {
  assert.equal(trimTrailingSlashes('https://api.example.com/api/v1/'), 'https://api.example.com/api/v1');
});

test('clears inline templates when a template file is configured', () => {
  assert.deepEqual(
    withTemplateFilePrecedence('Sys', 'User', '/path/template.md'),
    { systemPromptTemplate: undefined, userPromptTemplate: undefined },
  );
});

test('preserves inline templates when no template file is configured', () => {
  assert.deepEqual(
    withTemplateFilePrecedence('Sys', 'User', undefined),
    { systemPromptTemplate: 'Sys', userPromptTemplate: 'User' },
  );
});

test('preserves undefined inline templates when no template file is configured', () => {
  assert.deepEqual(
    withTemplateFilePrecedence(undefined, undefined, undefined),
    { systemPromptTemplate: undefined, userPromptTemplate: undefined },
  );
});

test('handles root URL with trailing slash', () => {
  assert.equal(trimTrailingSlashes('https://api.example.com/'), 'https://api.example.com');
});
