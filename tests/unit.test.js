import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  parseJsonc,
  stripJsonc,
  JsoncSyntaxError,
  compileLayers,
  loadLayerGraph,
  computeCapturePatch,
  diffSettings,
} from '../src/index.js';
import { runInit, runBuild, runCapture, runDoctor, runExplain } from '../src/commands.js';
import { startInspectorServer } from '../src/ui-server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.resolve(__dirname, '../bin/vslayer.js');

function makeTmpDir(prefix = 'vslayer-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('JSONC parser handles line comments, block comments, trailing commas, and URLs in strings', () => {
  const src = `\uFEFF{
    // Line comment
    "url": "https://example.com/a//b/*not a comment*/",
    /* Multi-line
       block comment */
    "arr": [1, 2, 3, /* inline */ ],
    "nested": { "a": "x,}", },
  }`;
  const parsed = parseJsonc(src);
  assert.deepEqual(parsed, {
    url: 'https://example.com/a//b/*not a comment*/',
    arr: [1, 2, 3],
    nested: { a: 'x,}' },
  });
});

test('JSONC parser reports exact line/col on unterminated strings and block comments', () => {
  assert.throws(() => stripJsonc('{"a": "unterminated'), (err) => err instanceof JsoncSyntaxError && err.line === 1);
  assert.throws(() => stripJsonc('{\n/* unclosed'), (err) => err instanceof JsoncSyntaxError && err.line === 2);
});

test('compileLayers resolves OS, host, env scopes, deep merges, deletes, and array directives', () => {
  const layers = [
    {
      name: 'org.json',
      data: {
        'editor.tabSize': 2,
        'files.exclude': { '**/.git': true, '**/dist': true },
        'cSpell.words': ['alpha', 'beta'],
        'telemetry.level': 'error',
      },
    },
    {
      name: 'base.json',
      data: {
        '$os:macos': { 'editor.fontFamily': 'Menlo', 'editor.tabSize': 4 },
        '$os:windows': { 'editor.fontFamily': 'Consolas' },
        '$env:CI=true': { 'editor.formatOnSave': false },
        'editor.tabSize': 2, // appears AFTER $os:macos — platform override must STILL win!
      },
    },
    {
      name: 'local.json',
      data: {
        'files.exclude': { '**/dist': { $delete: true }, '**/.cache': true },
        'cSpell.words': { $prepend: ['zero'], $append: ['beta', 'gamma'], $remove: ['alpha'], $unique: true },
        'telemetry.level': { $delete: true },
        '$host:devbox': { 'editor.fontSize': 16 },
      },
    },
  ];

  const mac = compileLayers(layers, { os: 'macos', host: 'devbox', env: { CI: 'true' } });
  assert.deepEqual(mac.settings, {
    'editor.tabSize': 4,
    'editor.fontFamily': 'Menlo',
    'editor.formatOnSave': false,
    'editor.fontSize': 16,
    'files.exclude': { '**/.git': true, '**/.cache': true },
    'cSpell.words': ['zero', 'beta', 'gamma'],
  });
  assert.equal(mac.provenance.get('editor.tabSize').at(-1).layer, 'base.json ($os:macos)');

  const win = compileLayers(layers, { os: 'windows', host: 'other', env: {} });
  assert.equal(win.settings['editor.fontFamily'], 'Consolas');
  assert.equal(win.settings['editor.fontSize'], undefined);
  assert.equal(win.settings['editor.formatOnSave'], undefined);
});

test('loadLayerGraph resolves multi-file $extends DAG and rejects cycles cleanly', () => {
  const dir = makeTmpDir();
  try {
    fs.writeFileSync(path.join(dir, 'root.json'), '{"a": 1, "b": 1}');
    fs.writeFileSync(path.join(dir, 'mid.json'), '{"$extends": "./root.json", "b": 2, "c": 2}');
    fs.writeFileSync(path.join(dir, 'leaf.json'), '{"$extends": ["./mid.json"], "c": 3}');
    const g = loadLayerGraph(path.join(dir, 'leaf.json'), { rootDir: dir });
    assert.deepEqual(g.layers.map((l) => l.name), ['root.json', 'mid.json', 'leaf.json']);

    // Cycle check
    fs.writeFileSync(path.join(dir, 'cycA.json'), '{"$extends": "./cycB.json"}');
    fs.writeFileSync(path.join(dir, 'cycB.json'), '{"$extends": "./cycA.json"}');
    assert.throws(() => loadLayerGraph(path.join(dir, 'cycA.json'), { rootDir: dir }), /Circular \$extends/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('End-to-end workspace lifecycle: init -> build -> manual UI edit -> capture -> doctor -> CLI', () => {
  const dir = makeTmpDir();
  try {
    fs.mkdirSync(path.join(dir, '.vscode'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.vscode/settings.json'),
      '// existing team config\n{ "editor.tabSize": 2, "editor.wordWrap": "on", }\n'
    );

    // 1. init
    const initRes = runInit(dir, { context: { os: 'macos', host: 'mbp' } });
    assert.equal(initRes.migratedFromExisting, true);
    assert.equal(initRes.createdLocal, true);
    assert.equal(initRes.gitignoreUpdated, true);
    assert.match(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), /\.vscode\/settings\.local\.json/);

    // 2. Simulate user changing settings in VS Code GUI (editing .vscode/settings.json directly)
    fs.writeFileSync(
      path.join(dir, '.vscode/settings.json'),
      JSON.stringify({ 'editor.tabSize': 2, 'editor.fontSize': 18 }, null, 2) // added fontSize, removed wordWrap
    );

    // 3. capture pulls diff cleanly into settings.local.json
    const cap = runCapture(dir, { context: { os: 'macos', host: 'mbp' } });
    assert.equal(cap.captured, true);
    assert.deepEqual(cap.patch, {
      'editor.fontSize': 18,
      'editor.wordWrap': { $delete: true },
    });

    // 4. doctor confirms clean sync & gitignore hygiene
    const doc = runDoctor(dir, { context: { os: 'macos', host: 'mbp' } });
    assert.equal(doc.ok, true);
    assert.equal(doc.issues.length, 0);

    // 5. explain shows provenance
    const exp = runExplain(dir, 'editor.fontSize', { context: { os: 'macos', host: 'mbp' } });
    assert.equal(exp.entries.length, 1);
    assert.equal(exp.entries[0].chain.at(-1).value, 18);

    // 6. CLI smoke test (`build --check --json`)
    const cliOut = execFileSync(process.execPath, [BIN, 'build', '--dir', dir, '--os', 'macos', '--host', 'mbp', '--check', '--json'], {
      encoding: 'utf8',
    });
    const parsed = JSON.parse(cliOut);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.changes.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Inspector HTTP server serves /api/inspect and playground HTML on 127.0.0.1', async () => {
  const dir = makeTmpDir();
  runInit(dir, { context: { os: 'linux', host: 'ci' } });
  const { server, url } = await startInspectorServer(dir, { port: 0 });
  try {
    const addr = server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const apiRes = await fetch(`${baseUrl}/api/inspect?os=windows`);
    assert.equal(apiRes.status, 200);
    const data = await apiRes.json();
    assert.equal(data.context.os, 'windows');
    assert.ok(Array.isArray(data.layers));

    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /vslayer/);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('doctor detects actual Git tracked paths even when ignore patterns list them', () => {
  const dir = makeTmpDir();
  try {
    execFileSync('git',['init','-q'],{cwd:dir});
    fs.mkdirSync(path.join(dir,'.vscode'));
    fs.writeFileSync(path.join(dir,'.vscode','settings.base.json'),'{}');
    fs.writeFileSync(path.join(dir,'.vscode','settings.local.json'),'{}');
    fs.writeFileSync(path.join(dir,'.vscode','settings.json'),'{}');
    execFileSync('git',['add','.vscode/settings.json'],{cwd:dir});
    fs.writeFileSync(path.join(dir,'.gitignore'),'.vscode/settings*.json\n!.vscode/settings.base.json\n');
    const res=runDoctor(dir);
    assert.ok(res.issues.some(i=>i.message.includes('settings.json is tracked by Git')));
    assert.ok(res.checks.some(i=>i.includes('settings.local.json')));
    // The generated file remains in the index; the doctor is read-only.
    assert.match(execFileSync('git',['ls-files'],{cwd:dir,encoding:'utf8'}),/settings.json/);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
test('build --check does not pass when empty generated settings are absent', () => {
  const dir = makeTmpDir();
  try {
    fs.mkdirSync(path.join(dir,'.vscode'));
    fs.writeFileSync(path.join(dir,'.vscode','settings.base.json'),'{}');
    const res=runBuild(dir,{check:true});
    assert.equal(res.inSync,false);
    assert.equal(res.missingOutput,true);
    assert.throws(()=>execFileSync(process.execPath,[BIN,'build','--dir',dir,'--check'],{encoding:'utf8'}),/Command failed/);
    assert.ok(!fs.existsSync(path.join(dir,'.vscode','settings.json')));
    runBuild(dir);
    assert.equal(runBuild(dir,{check:true}).inSync,true);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});
