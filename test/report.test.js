import { test } from 'node:test';
import assert from 'node:assert/strict';
import { codeBlock, createErrorReporter } from '../src/report.js';

test('codeBlock wraps text in a triple-backtick fence', () => {
  assert.equal(codeBlock('boom'), '```\nboom\n```');
});

test('codeBlock widens the fence when the text contains triple backticks', () => {
  const out = codeBlock('a ``` b');
  assert.ok(out.startsWith('````\n'));
  assert.ok(out.endsWith('\n````'));
  assert.ok(out.includes('a ``` b'));
});

test('codeBlock truncates overlong text', () => {
  const out = codeBlock('x'.repeat(5000), 100);
  assert.ok(out.length <= 100 + 12);
  assert.ok(out.endsWith('…\n```'));
});

test('reporter posts errors to the log channel inside a codeblock', async () => {
  const posted = [];
  const report = createErrorReporter({ config: { logChannelId: 'chan-1' }, post: async (t) => { posted.push(t); } });
  await report('watch tick', new Error('boom'));
  assert.equal(posted.length, 1);
  assert.match(posted[0], /🚨 \*\*Error in `watch tick`\*\*:/);
  assert.match(posted[0], /```\nError: boom\n/);
});

test('reporter is a no-op without a log channel and never throws when posting fails', async () => {
  const silent = createErrorReporter({
    config: { logChannelId: null },
    post: async () => { throw new Error('must not be called'); },
  });
  await silent('boot', new Error('x'));

  const failing = createErrorReporter({
    config: { logChannelId: 'chan-1' },
    post: async () => { throw new Error('Missing Access'); },
  });
  const orig = console.error;
  const errs = [];
  console.error = (...a) => errs.push(a.map(String).join(' '));
  try {
    await failing('gateway', new Error('nope')); // must not reject
  } finally {
    console.error = orig;
  }
  assert.match(errs.join('\n'), /could not post error to log channel/);
});
