// node --test web/src/lib/svelteLeak.test.js
// 组件销毁后，它的 $derived 不许还登记在长寿命状态上：登记着就会被一直引用，连同闭包里的整片 DOM 都回收不掉，
// 手机上开着越久越卡。Svelte 5.57.2 以前，在 effect 里用不跟踪的方式读一个嵌套的派生值就会这样。
// 主前端与 dimensio 前端各装一份 Svelte，两份都查。
// 换版本时另外留意：5.62 起 class: 与 use: 报弃用警告，要先把这两种写法迁走再升（所以版本范围写成 ~5.61）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const REPO = new URL('../../../', import.meta.url);
const SHAPES = {
  '跟踪着读': ($, get) => $.render_effect(() => { get(); }),
  '模板 effect 里不跟踪地读': ($, get) => $.render_effect(() => { $.untrack(get); }),
  '$effect 里不跟踪地读': ($, get) => $.user_effect(() => { $.untrack(get); }),
  '清理函数里读': ($, get) => $.render_effect(() => () => { get(); }),
};

for (const pkg of ['web', 'harness/web']) {
  const entry = new URL(`${pkg}/node_modules/svelte/src/internal/client/index.js`, REPO);
  test(`${pkg} 的 Svelte：销毁后不留派生值`, { skip: existsSync(fileURLToPath(entry)) ? false : '没装依赖' }, async () => {
    const $ = await import(entry.href);
    for (const [name, use] of Object.entries(SHAPES)) {
      const src = $.state(0);
      for (let i = 0; i < 20; i++) {
        const stop = $.effect_root(() => {
          const inner = $.derived(() => $.get(src));
          const outer = $.derived(() => $.get(inner) + 1);
          use($, () => $.get(outer));
        });
        $.flush();
        $.set(src, $.get(src) + 1);
        $.flush();
        stop();
        $.flush();
      }
      assert.equal(src.reactions?.length ?? 0, 0, name);
    }
  });
}
