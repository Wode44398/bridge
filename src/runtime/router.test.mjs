import test from 'node:test';
import assert from 'node:assert/strict';
import { createRouter } from './router.mjs';

test('请求地址解析失败只影响该请求，其他并发请求仍按原路由处理', async () => {
  const router = createRouter();
  let visits = 0;
  router.use(() => { visits++; });
  router.on('GET', '/file', async (_req, res, url) => {
    await new Promise((resolve) => setImmediate(resolve));
    res.writeHead(200);
    res.end(url.searchParams.get('name'));
  });
  const send = async (url) => {
    const result = {};
    await router.dispatch({ method: 'GET', url }, {
      writeHead(code) { result.code = code; },
      end(body) { result.body = body; },
    });
    return result;
  };
  const name = '月报 100% + %20.txt';
  const path = '/file?name=' + encodeURIComponent(name);
  const ok = { code: 200, body: name };
  assert.deepEqual(await Promise.all([send(path), send('http://['), send(path)]),
    [ok, { code: 400, body: 'bad request' }, ok]);
  assert.equal(visits, 2);
});
