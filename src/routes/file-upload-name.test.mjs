import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = mkdtempSync(path.join(os.tmpdir(), 'bridge-upload-name-'));
after(() => rmSync(root, { recursive: true, force: true }));
process.env.BRIDGE_DATA_ROOT = root;
process.env.BRIDGE_USERS_ROOT = path.join(root, 'users');
process.env.BRIDGE_CLAUDE_IN_CHROME = '0';
const { createRouter } = await import('../runtime/router.mjs');
const { registerExtensionRoutes } = await import('./extensions.mjs');
const { registerMemberSkillRoutes } = await import('./member-skills.mjs');

test('管理员和成员上传 Markdown 文件时保留字面百分号，按实际扩展名导入', async () => {
  const router = createRouter();
  registerExtensionRoutes(router, { identify: () => ({ kind: 'admin' }) });
  registerMemberSkillRoutes(router, { identify: () => ({ kind: 'user', user: 'notes-user' }) });
  for (const prefix of ['extensions', 'my-extensions']) {
    const req = Object.assign(Readable.from([Buffer.from('---\nname: notes\ndescription: 读书笔记\n---\n正文')]), {
      method: 'POST', headers: {}, url: '/api/' + prefix + '/upload?name=' + encodeURIComponent('读书 100%+%20.md'),
    });
    const res = {
      writeHead(code) { this.code = code; },
      end(body) { this.body = JSON.parse(body); },
    };
    await router.dispatch(req, res);
    assert.equal(res.code, 200, res.body.error);
    assert.equal(res.body.item.name, 'notes');
  }
});
