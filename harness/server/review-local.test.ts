import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { reviewOverview, reviewDiff } from "./review.ts";

test("只读审阅保留跟踪文件和新增文件，不更改仓库配置", async t => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), "review-local-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd, windowsHide: true, encoding: "utf8" });
  git("init", "--quiet");
  git("config", "log.showSignature", "true");
  writeFileSync(path.join(cwd, "a.txt"), "before\n");
  git("add", "a.txt");
  git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgSign=false",
    "-c", "core.hooksPath=" + path.join(cwd, "no-hooks"), "commit", "--quiet", "-m", "first");
  writeFileSync(path.join(cwd, "a.txt"), "after\n");
  writeFileSync(path.join(cwd, "b.txt"), "new\n");
  const view = await reviewOverview(cwd);
  assert.deepEqual(view.files?.map(f => f.path).sort(), ["a.txt", "b.txt"]);
  const data = await reviewDiff(cwd, "a.txt", "", false);
  assert.ok(data.ok);
  assert.match(data.diff, /\+after/);
  assert.equal(git("config", "--local", "log.showSignature").trim(), "true");
});
