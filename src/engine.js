import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseJsonc } from './jsonc.js';

export const META_DELETE_KEY = '$delete';
export const MAX_EXTENDS_DEPTH = 32;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ARRAY_DIRECTIVE_KEYS = new Set(['$append', '$prepend', '$remove', '$unique']);
const OS_ALIASES = Object.freeze({
  win32: 'windows', windows: 'windows',
  darwin: 'macos', macos: 'macos', osx: 'macos',
  linux: 'linux', wsl: 'wsl',
});

let cachedWsl = null;
function isWslKernel() {
  if (cachedWsl !== null) return cachedWsl;
  if (process.platform !== 'linux') return (cachedWsl = false);
  try { return (cachedWsl = /microsoft|wsl/i.test(fs.readFileSync('/proc/version', 'utf8'))); }
  catch { return (cachedWsl = false); }
}

export function detectContext(overrides = {}) {
  const env = overrides.env ?? process.env;
  let detected = OS_ALIASES[process.platform] ?? 'linux';
  if (detected === 'linux' && (env.WSL_DISTRO_NAME || env.WSL_INTEROP || isWslKernel())) detected = 'wsl';
  const osName = overrides.os
    ? (OS_ALIASES[String(overrides.os).toLowerCase()] ?? String(overrides.os).toLowerCase())
    : detected;
  return { os: osName, host: (overrides.host ?? os.hostname()).toLowerCase(), env };
}

export const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
export const isDeleteDirective = (v) => isPlainObject(v) && v[META_DELETE_KEY] === true && Object.keys(v).length === 1;
export const isArrayDirective = (v) => {
  if (!isPlainObject(v)) return false;
  const keys = Object.keys(v);
  return keys.length > 0 && keys.every((k) => ARRAY_DIRECTIVE_KEYS.has(k));
};

export function evalScopeKey(key, ctx) {
  if (key.startsWith('$os:')) {
    const list = key.slice(4).split(',').map((s) => OS_ALIASES[s.trim().toLowerCase()] ?? s.trim().toLowerCase());
    return { isScope: true, matches: list.includes(ctx.os) };
  }
  if (key.startsWith('$host:')) {
    const list = key.slice(6).split(',').map((s) => s.trim().toLowerCase());
    return { isScope: true, matches: list.includes(ctx.host) };
  }
  if (key.startsWith('$env:')) {
    const expr = key.slice(5);
    const eq = expr.indexOf('=');
    if (eq === -1) {
      const val = ctx.env[expr];
      return { isScope: true, matches: val !== undefined && val !== '' && val !== '0' && val !== 'false' };
    }
    return { isScope: true, matches: ctx.env[expr.slice(0, eq)] === expr.slice(eq + 1) };
  }
  return { isScope: false, matches: false };
}

function deepClone(v) {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) {
    const out = new Array(v.length);
    for (let i = 0; i < v.length; i++) out[i] = deepClone(v[i]);
    return out;
  }
  const out = {};
  for (const k of Object.keys(v)) {
    if (!FORBIDDEN_KEYS.has(k)) out[k] = deepClone(v[k]);
  }
  return out;
}

export function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false;
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const ka = Object.keys(a), kb = Object.keys(b);
    if (ka.length !== kb.length) return false;
    for (let i = 0; i < ka.length; i++) {
      const k = ka[i];
      if (!Object.hasOwn(b, k) || !deepEqual(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

function applyArrayDirective(baseArr, dir) {
  const pre = Array.isArray(dir.$prepend) ? dir.$prepend : [];
  const mid = Array.isArray(baseArr) ? baseArr : [];
  const app = Array.isArray(dir.$append) ? dir.$append : [];
  if (pre.length + mid.length + app.length === 0) return [];

  let primRem = null, objRem = null;
  if (Array.isArray(dir.$remove) && dir.$remove.length > 0) {
    primRem = new Set();
    for (let i = 0; i < dir.$remove.length; i++) {
      const r = dir.$remove[i];
      if (r !== null && typeof r === 'object') {
        if (!objRem) objRem = new Set();
        objRem.add(JSON.stringify(sortKeysDeep(r)));
      } else {
        primRem.add(r);
      }
    }
  }
  const primSeen = dir.$unique ? new Set() : null;
  let objSeen = null;
  const result = [];

  const pushSlice = (arr) => {
    for (let i = 0; i < arr.length; i++) {
      const item = arr[i];
      if (item !== null && typeof item === 'object') {
        if (objRem || primSeen) {
          const ok = JSON.stringify(sortKeysDeep(item));
          if (objRem && objRem.has(ok)) continue;
          if (primSeen) {
            if (!objSeen) objSeen = new Set();
            if (objSeen.has(ok)) continue;
            objSeen.add(ok);
          }
        }
        result.push(deepClone(item));
      } else {
        if (primRem && primRem.has(item)) continue;
        if (primSeen) {
          if (primSeen.has(item)) continue;
          primSeen.add(item);
        }
        result.push(item);
      }
    }
  };

  pushSlice(pre);
  pushSlice(mid);
  pushSlice(app);
  return result;
}

function applyLayerObject(target, layerObj, layerName, ctx, provenance, prefix = '') {
  if (!isPlainObject(layerObj)) return;
  const keys = Object.keys(layerObj);
  const scopes = [];

  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (k === '$extends' || k === 'extends' || k === '$schema' || FORBIDDEN_KEYS.has(k)) continue;
    const scope = evalScopeKey(k, ctx);
    if (scope.isScope) {
      if (scope.matches && isPlainObject(layerObj[k])) scopes.push({ key: k, value: layerObj[k] });
      continue;
    }

    const val = layerObj[k];
    const keyPath = prefix ? `${prefix}.${k}` : k;
    const track = (op, v) => {
      if (!provenance) return;
      let list = provenance.get(keyPath);
      if (!list) { list = []; provenance.set(keyPath, list); }
      list.push({ layer: layerName, op, value: v });
    };

    if (isDeleteDirective(val)) {
      if (Object.hasOwn(target, k)) delete target[k];
      track('delete', undefined);
    } else if (isArrayDirective(val)) {
      const nextArr = applyArrayDirective(target[k], val);
      target[k] = nextArr;
      track('array-merge', provenance ? deepClone(nextArr) : undefined);
    } else if (isPlainObject(val)) {
      if (!Object.hasOwn(target, k) || !isPlainObject(target[k])) target[k] = {};
      applyLayerObject(target[k], val, layerName, ctx, provenance, keyPath);
    } else {
      const cloned = deepClone(val);
      target[k] = cloned;
      track('set', provenance ? deepClone(cloned) : undefined);
    }
  }

  for (let i = 0; i < scopes.length; i++) {
    applyLayerObject(target, scopes[i].value, `${layerName} (${scopes[i].key})`, ctx, provenance, prefix);
  }
}

export function compileLayers(layers, contextOverrides = {}, options = {}) {
  const ctx = detectContext(contextOverrides);
  const result = {};
  const provenance = options.trackProvenance === false ? null : new Map();
  for (let i = 0; i < layers.length; i++) {
    applyLayerObject(result, layers[i].data, layers[i].name, ctx, provenance);
  }
  return { settings: result, provenance: provenance ?? new Map(), context: ctx, layers: layers.map((l) => l.name) };
}

export function resolveExtendsPath(spec, fromFile) {
  if (typeof spec !== 'string' || !spec.trim()) throw new Error(`Invalid $extends specifier in ${fromFile}`);
  const trimmed = spec.trim();
  const baseDir = path.dirname(fromFile);

  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return path.resolve(os.homedir(), trimmed.slice(2));
  if (path.isAbsolute(trimmed) || trimmed.startsWith('./') || trimmed.startsWith('../') || trimmed.startsWith('.\\') || trimmed.startsWith('..\\')) {
    return path.resolve(baseDir, trimmed);
  }
  const rel = path.resolve(baseDir, trimmed);
  if (fs.existsSync(rel)) return rel;

  for (let cur = baseDir; ; ) {
    const nm = path.join(cur, 'node_modules', trimmed);
    for (const c of [nm, `${nm}.json`, path.join(nm, 'settings.json'), path.join(nm, 'index.json')]) {
      if (fs.existsSync(c) && fs.statSync(c).isFile()) return path.resolve(c);
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return rel;
}

export function loadLayerGraph(entryFile, options = {}) {
  const readFile = options.readFile ?? ((p) => fs.readFileSync(p, 'utf8'));
  const exists = options.exists ?? ((p) => fs.existsSync(p));
  const rootDir = options.rootDir ?? path.dirname(entryFile);
  const state = new Map(), stack = [], ordered = [], files = [];

  function visit(filePath, depth) {
    const canonical = path.resolve(filePath);
    if (depth > MAX_EXTENDS_DEPTH) throw new Error(`Maximum $extends depth (${MAX_EXTENDS_DEPTH}) exceeded at ${canonical}`);
    const st = state.get(canonical);
    if (st === 1) {
      const cycle = [...stack.slice(stack.indexOf(canonical)), canonical].map((p) => path.relative(rootDir, p) || p);
      throw new Error(`Circular $extends detected: ${cycle.join(' -> ')}`);
    }
    if (st === 2) return;
    if (!exists(canonical)) throw new Error(`Referenced settings layer not found: ${canonical}`);

    state.set(canonical, 1);
    stack.push(canonical);
    const data = parseJsonc(readFile(canonical), canonical);
    if (!isPlainObject(data)) throw new Error(`Settings layer must be a JSON object: ${canonical}`);

    const ext = data.$extends ?? data.extends;
    if (ext !== undefined) {
      for (const spec of Array.isArray(ext) ? ext : [ext]) visit(resolveExtendsPath(spec, canonical), depth + 1);
    }
    stack.pop();
    state.set(canonical, 2);
    ordered.push({ name: path.relative(rootDir, canonical).replace(/\\/g, '/') || path.basename(canonical), path: canonical, data });
    files.push(canonical);
  }

  visit(entryFile, 0);
  return { layers: ordered, files };
}

export function compileWorkspace(workspaceDir, options = {}) {
  const vscodeDir = options.vscodeDir ?? path.join(workspaceDir, '.vscode');
  const basePath = path.join(vscodeDir, 'settings.base.json');
  const localPath = path.join(vscodeDir, 'settings.local.json');
  const outputPath = path.join(vscodeDir, 'settings.json');
  const allLayers = [], watchedFiles = [];

  for (const p of [basePath, localPath]) {
    if (fs.existsSync(p)) {
      const g = loadLayerGraph(p, { rootDir: workspaceDir });
      allLayers.push(...g.layers);
      watchedFiles.push(...g.files);
    }
  }
  if (allLayers.length === 0) throw new Error(`No settings.base.json or settings.local.json found in ${vscodeDir}. Run "vslayer init" first.`);
  const compiled = compileLayers(allLayers, options.context, options);
  return { ...compiled, workspaceDir, vscodeDir, basePath, localPath, outputPath, watchedFiles: [...new Set(watchedFiles)] };
}

export function diffSettings(current, target, prefix = '') {
  const changes = [];
  const keys = [...new Set([...Object.keys(current || {}), ...Object.keys(target || {})])].sort();
  for (const k of keys) {
    const keyPath = prefix ? `${prefix}.${k}` : k;
    const hasCur = Boolean(current && Object.hasOwn(current, k));
    const hasTgt = Boolean(target && Object.hasOwn(target, k));
    if (!hasCur && hasTgt) changes.push({ type: 'added', key: keyPath, before: undefined, after: target[k] });
    else if (hasCur && !hasTgt) changes.push({ type: 'removed', key: keyPath, before: current[k], after: undefined });
    else if (isPlainObject(current[k]) && isPlainObject(target[k])) changes.push(...diffSettings(current[k], target[k], keyPath));
    else if (!deepEqual(current[k], target[k])) changes.push({ type: 'modified', key: keyPath, before: current[k], after: target[k] });
  }
  return changes;
}

export function computeCapturePatch(compiled, live) {
  const patch = {};
  const keys = new Set([...Object.keys(compiled || {}), ...Object.keys(live || {})]);
  for (const k of keys) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    const hasComp = Boolean(compiled && Object.hasOwn(compiled, k));
    const hasLive = Boolean(live && Object.hasOwn(live, k));
    if (!hasComp && hasLive) patch[k] = deepClone(live[k]);
    else if (hasComp && !hasLive) patch[k] = { [META_DELETE_KEY]: true };
    else if (isPlainObject(compiled[k]) && isPlainObject(live[k])) {
      const sub = computeCapturePatch(compiled[k], live[k]);
      if (Object.keys(sub).length > 0) patch[k] = sub;
    } else if (!deepEqual(compiled[k], live[k])) patch[k] = deepClone(live[k]);
  }
  return patch;
}

export function sortKeysDeep(val) {
  if (Array.isArray(val)) return val.map(sortKeysDeep);
  if (isPlainObject(val)) {
    const out = {};
    for (const k of Object.keys(val).sort()) out[k] = sortKeysDeep(val[k]);
    return out;
  }
  return val;
}

export function formatCompiledSettings(settings, meta = {}) {
  const header = [
    '// Generated by vslayer (https://github.com/day7post/vslayer)',
    `// Layers: ${(meta.layers || []).join(' -> ') || 'none'}`,
    `// Context: os=${meta.context?.os ?? 'unknown'} host=${meta.context?.host ?? 'unknown'}`,
    '// Edit .vscode/settings.base.json (team) or .vscode/settings.local.json (personal),',
    '// or run `vslayer capture` after changing settings in the VS Code UI.',
  ].join('\n');
  return `${header}\n${JSON.stringify(sortKeysDeep(settings), null, 2)}\n`;
}

export function atomicWriteFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.vslayer-${process.pid}-${Date.now()}.tmp`);
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
}
