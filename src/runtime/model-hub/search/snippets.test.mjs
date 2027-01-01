import test from 'node:test';
import assert from 'node:assert/strict';
import { enrichShortSnippets } from './engine.mjs';

test('网页补抓保留出站调度器，分块文本不截断汉字，达到原有字符上限即关闭', async () => {
  const hits = [{ url: 'https://docs.example/page', snippet: '' }];
  let init, closed = false;
  const text = Buffer.from('资料'.repeat(60001));
  await enrichShortSnippets(hits, { budgetLeftMs: 5000, maxChars: 8 }, async (_, options) => {
    init = options;
    return new Response(new ReadableStream({
      start(c) { c.enqueue(text.subarray(0, 1)); c.enqueue(text.subarray(1)); },
      cancel() { closed = true; },
    }), { headers: { 'content-type': 'text/plain' } });
  });
  assert.equal(typeof init.dispatcher.dispatch, 'function');
  assert.equal(init.redirect, 'follow');
  assert.equal(hits[0].snippet, '资料资料资料资…');
  assert.equal(closed, true);
});
