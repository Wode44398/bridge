import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import express from "express";
import { registerApiGuards } from "./routes/api-guards.ts";
import { INTERNAL_TOKEN_HEADER } from "./api-auth.ts";
import { ensureTerm, getTermIfAny, writeTerm, resizeTerm } from "./terminal.ts";

test("API 与终端使用同一套路由匹配和租户权限，静态页面保持公开", async t => {
  const app = express();
  const token = "test-only";
  registerApiGuards(app, token, new Set(), 0);
  const route = "/api/dock/term/stream";
  app.get(route, (_, res) => res.sendStatus(204));
  app.get("/", (_, res) => res.sendStatus(204));
  const srv = app.listen(0, "127.0.0.1");
  t.after(() => { srv.close(); srv.closeAllConnections(); });
  await once(srv, "listening");
  const addr = srv.address();
  assert.ok(addr && typeof addr === "object");
  const status = async (p: string, auth = false) => {
    const r = await fetch("http://127.0.0.1:" + addr.port + p, { headers: auth ? { [INTERNAL_TOKEN_HEADER]: token } : {} });
    await r.text();
    return r.status;
  };
  const before = { ...process.env };
  t.after(() => {
    for (const k of ["DIMENSIO_TENANT", "DIMENSIO_TENANT_SHELL"]) {
      if (before[k] === undefined) delete process.env[k]; else process.env[k] = before[k];
    }
  });
  process.env.DIMENSIO_TENANT = "1";
  process.env.DIMENSIO_TENANT_SHELL = "0";
  assert.equal(await status("/"), 204);
  for (const p of [route, route.toUpperCase()]) {
    assert.equal(await status(p), 401);
    assert.equal(await status(p, true), 403);
  }
  assert.throws(() => ensureTerm("."), { status: 403 });
  assert.equal(getTermIfAny("."), null);
  assert.equal(writeTerm(".", ""), false);
  assert.equal(resizeTerm(".", 80, 25), null);
  process.env.DIMENSIO_TENANT_SHELL = "1";
  assert.equal(await status(route, true), 204);
});
