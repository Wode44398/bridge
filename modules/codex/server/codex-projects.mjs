// Local Codex projects for the ChatGPT bridge.
//
// A project is intentionally small: a stable id, a display name, and an existing
// directory on the bridge host. The directory becomes the Codex thread/turn cwd. Stores
// are per identity (`ROOT/codex-projects.json` for admin, `.bridge/...` for users),
// so project ids and paths never cross accounts.

import crypto from 'node:crypto';
import path from 'node:path';
import { readJson, writeJson } from '@bridge/core/jsonfile.mjs';
import { authorizeProjectPath, fold } from '@bridge/core/project-paths.mjs';

// 路径授权与位置列表已搬进核心 project-paths.mjs；这里照旧转出，老引用不用改。
export { authorizeProjectPath, projectLocations } from '@bridge/core/project-paths.mjs';

const MAX_PROJECTS = 200;

function readStore(file) {
  const data = readJson(file, { projects: [] });
  return { projects: Array.isArray(data.projects) ? data.projects : [] };
}

function cleanName(name, dir) {
  const fallback = path.basename(dir) || dir;
  return String(name || fallback).replace(/[\u0000-\u001f]/g, '').trim().slice(0, 80) || fallback;
}

// 显示名【固定 = 工作空间文件夹名】（与 Claude 分页同规矩，维护者定）。存量条目里的自定义
// name 留在盘上不动，只是不再参与显示；盘根等 basename 为空时退回完整路径。
const dirLabel = (p) => path.basename(path.resolve(p || '')) || String(p || '');

export function listProjects(file) {
  return readStore(file).projects
    .filter((p) => p && typeof p.id === 'string' && typeof p.path === 'string')
    .sort((a, b) => (b.updated || b.created || 0) - (a.updated || a.created || 0))
    .map((p) => ({ ...p, name: dirLabel(p.path) }));
}

export function getProject(file, id) {
  return listProjects(file).find((p) => p.id === String(id || '')) || null;
}

export function createProject(file, ctx, input = {}) {
  const dir = authorizeProjectPath(ctx, input.path);
  const store = readStore(file);
  const same = store.projects.find((p) => fold(path.resolve(p.path || '')) === fold(dir));
  if (same) return same;
  if (store.projects.length >= MAX_PROJECTS) throw Object.assign(new Error('项目数量已达上限'), { status: 400 });
  const now = Date.now();
  const project = { id: crypto.randomUUID(), name: cleanName(input.name, dir), path: dir, created: now, updated: now };
  store.projects.push(project);
  writeJson(file, store, 2);
  return project;
}
