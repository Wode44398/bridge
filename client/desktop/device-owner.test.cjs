'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPageAuth, decideRegistration } = require('./device-owner.cjs');

const O = 'https://bridge.example';

test('网页报来的令牌按 origin 记，换了服务器不串', () => {
  const pa = createPageAuth();
  assert.equal(pa.reported(O), false);
  assert.equal(pa.tokenFor(O), '');
  pa.note(O, '  tok-admin  ');
  assert.equal(pa.reported(O), true);
  assert.equal(pa.tokenFor(O), 'tok-admin');
  assert.equal(pa.reported('https://other.example'), false);
  assert.equal(pa.tokenFor('https://other.example'), '');
});

test('网页报「没有令牌」也算报过（只靠 cookie 的同源登录），不像令牌的串当没带', () => {
  const pa = createPageAuth();
  pa.note(O, '');
  assert.equal(pa.reported(O), true);
  assert.equal(pa.tokenFor(O), '');
  pa.note(O, 'a b');
  assert.equal(pa.tokenFor(O), '');
  pa.note(O, 'x\r\nInjected: 1');
  assert.equal(pa.tokenFor(O), '');
  pa.note(O, 'x'.repeat(600));
  assert.equal(pa.tokenFor(O), '');
  pa.note(O, 42);
  assert.equal(pa.tokenFor(O), '');
  pa.note('', 'tok');
  assert.equal(pa.tokenFor(O), '');
});

test('令牌失效只忘掉那一张：之后回落 cookie，仍算网页报过', () => {
  const pa = createPageAuth();
  pa.note(O, 'tok-a');
  pa.drop(O, 'tok-other');
  assert.equal(pa.tokenFor(O), 'tok-a');
  pa.drop(O, 'tok-a');
  assert.equal(pa.tokenFor(O), '');
  assert.equal(pa.reported(O), true);
});

test('归属决策：没登记 / force 一律登记，同一个号照旧用', () => {
  const me = { owner: 'admin', via: 'cookie' };
  assert.equal(decideRegistration({ have: null, me }), 'register');
  assert.equal(decideRegistration({ have: { owner: 'admin' }, me, force: true }), 'register');
  assert.equal(decideRegistration({ have: { owner: 'admin' }, me }), 'keep');
});

test('只有 cookie 说换了人（网页没报过、不是网页发起的）：先等，不改登记', () => {
  const have = { owner: 'admin' };
  const me = { owner: 'u:7', via: 'cookie' };
  assert.equal(decideRegistration({ have, me }), 'defer');
  // 等过了网页也没报（老网页）：按 cookie 换
  assert.equal(decideRegistration({ have, me, cookieSwitch: true }), 'register');
  // 老网页登录后调 refresh() 不带令牌：照旧按 cookie 换
  assert.equal(decideRegistration({ have, me, fromPage: true }), 'register');
});

test('多账号场景：网页是管理员、cookie 残留成员——按网页的管理员改登记回来', () => {
  const have = { owner: 'u:7' };   // 之前被 cookie 登记到了成员名下
  const me = { owner: 'admin', via: 'page' };
  assert.equal(decideRegistration({ have, me }), 'register');
  assert.equal(decideRegistration({ have, me, fromPage: true }), 'register');
});
