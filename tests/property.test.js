import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseJsonc,
  compileLayers,
  computeCapturePatch,
  deepEqual,
  loadLayerGraph,
} from '../src/index.js';

// Deterministic Mulberry32 PRNG for reproducible property-based testing
function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function forAll(seed, trials, gen, prop) {
  const rng = makeRng(seed);
  for (let i = 0; i < trials; i++) {
    const sample = gen(rng);
    prop(sample, i);
  }
}

const KEYS = ['editor.tabSize', 'editor.fontSize', 'files.exclude', 'a.b', 'x', 'y', 'z', 'theme'];
const TRICKY_STRINGS = [
  'https://example.com//path/*not-comment*/',
  'hello // world',
  '/* block */ inside string',
  'escaped \\" quote // here',
  'trailing,}',
  'trailing,]',
  'backslash at end \\\\',
  '',
  'unicode 🚀 中文',
];

function genValue(rng, depth = 0) {
  const r = rng();
  if (depth >= 2) {
    if (r < 0.25) return Math.floor(rng() * 100) - 50;
    if (r < 0.5) return rng() < 0.5;
    if (r < 0.75) return TRICKY_STRINGS[Math.floor(rng() * TRICKY_STRINGS.length)];
    return null;
  }
  if (r < 0.2) return Math.floor(rng() * 20);
  if (r < 0.35) return rng() < 0.5;
  if (r < 0.55) return TRICKY_STRINGS[Math.floor(rng() * TRICKY_STRINGS.length)];
  if (r < 0.75) {
    const len = Math.floor(rng() * 5);
    return Array.from({ length: len }, () => genValue(rng, depth + 1));
  }
  return genSettingsObj(rng, depth + 1);
}

function genSettingsObj(rng, depth = 0) {
  const obj = {};
  const count = Math.floor(rng() * 5);
  for (let i = 0; i < count; i++) {
    const k = KEYS[Math.floor(rng() * KEYS.length)];
    obj[k] = genValue(rng, depth);
  }
  return obj;
}

// Property 1: JSONC strings with embedded //, /*, */, trailing commas, and escapes round-trip identically
test('Property: JSONC round-trip with arbitrary comments, trailing commas, and tricky strings (250 trials)', () => {
  forAll(1001, 250, (rng) => genSettingsObj(rng, 0), (obj) => {
    const clean = JSON.stringify(obj, null, 2);
    // Inject line comments, block comments, and trailing commas
    const withComments =
      `// header comment\n` +
      clean
        .replace(/\{\n/g, '{\n  /* inline block */\n')
        .replace(/(\n\s*[\}\]])/g, (m) => (m.trim().startsWith('}') ? ' // end\n' + m : m));
    assert.deepEqual(parseJsonc(withComments), obj);

    // Also test trailing commas on non-empty objects/arrays
    const withTrailing = clean.replace(/([^\s{\[,])\n(\s*[\}\]])/g, '$1,\n$2');
    assert.deepEqual(parseJsonc(withTrailing), obj);
  });
});

// Property 2: Capture Round-Trip Invariant
// For ANY (compiled, live), applying computeCapturePatch(compiled, live) on top of compiled MUST equal live!
test('Property: compile(compiled + computeCapturePatch(compiled, live)) === live (300 trials)', () => {
  forAll(
    2002,
    300,
    (rng) => ({ compiled: genSettingsObj(rng, 0), live: genSettingsObj(rng, 0) }),
    ({ compiled, live }) => {
      const patch = computeCapturePatch(compiled, live);
      const { settings } = compileLayers([
        { name: 'compiled', data: compiled },
        { name: 'patch', data: patch },
      ]);
      assert.ok(
        deepEqual(settings, live),
        `Round-trip mismatch:\ncompiled=${JSON.stringify(compiled)}\nlive=${JSON.stringify(live)}\npatch=${JSON.stringify(patch)}\nresult=${JSON.stringify(settings)}`
      );
    }
  );
});

// Property 3: Meta-Key Erasure Invariant
// Compiled output NEVER contains $extends, extends, $schema, $os:*, $host:*, $env:* at any depth
test('Property: Compiled output never leaks meta-keys at any depth (200 trials)', () => {
  const META_KEYS = ['$extends', 'extends', '$schema', '$os:macos', '$os:windows', '$host:box', '$env:CI'];
  forAll(
    3003,
    200,
    (rng) => {
      const base = genSettingsObj(rng, 0);
      for (const mk of META_KEYS) {
        if (rng() < 0.6) base[mk] = mk.startsWith('$os:') || mk.startsWith('$host:') || mk.startsWith('$env:') ? genSettingsObj(rng, 1) : './x.json';
      }
      return base;
    },
    (layerData) => {
      const { settings } = compileLayers([{ name: 'layer', data: layerData }], { os: 'macos', host: 'box', env: { CI: '1' } });
      const checkClean = (node) => {
        if (!node || typeof node !== 'object' || Array.isArray(node)) return;
        for (const k of Object.keys(node)) {
          assert.ok(!META_KEYS.includes(k) && !k.startsWith('$os:') && !k.startsWith('$host:') && !k.startsWith('$env:'), `Leaked meta key: ${k}`);
          checkClean(node[k]);
        }
      };
      checkClean(settings);
    }
  );
});

// Property 4: OS Scope Isolation Invariant
test('Property: OS scopes strictly isolate non-matching platforms (200 trials)', () => {
  const PLATFORMS = ['windows', 'macos', 'linux', 'wsl'];
  forAll(
    4004,
    200,
    (rng) => ({
      targetOs: PLATFORMS[Math.floor(rng() * PLATFORMS.length)],
      secretVal: `secret-${Math.floor(rng() * 1e6)}`,
    }),
    ({ targetOs, secretVal }) => {
      const layer = { [`$os:${targetOs}`]: { 'isolated.key': secretVal } };
      for (const p of PLATFORMS) {
        const { settings } = compileLayers([{ name: 'base', data: layer }], { os: p });
        if (p === targetOs) assert.equal(settings['isolated.key'], secretVal);
        else assert.equal(settings['isolated.key'], undefined);
      }
    }
  );
});

// Property 5: Array Directive Invariants ($unique, $remove, $prepend, $append)
test('Property: Array directives preserve order, uniqueness, and removal (200 trials)', () => {
  forAll(
    5005,
    200,
    (rng) => {
      const mkArr = () => Array.from({ length: Math.floor(rng() * 10) }, () => Math.floor(rng() * 6));
      return { base: mkArr(), prepend: mkArr(), append: mkArr(), remove: mkArr() };
    },
    ({ base, prepend, append, remove }) => {
      const { settings } = compileLayers([
        { name: 'b', data: { items: base } },
        { name: 'l', data: { items: { $prepend: prepend, $append: append, $remove: remove, $unique: true } } },
      ]);
      const out = settings.items;
      const remSet = new Set(remove);
      // 1. No removed elements present
      for (const x of out) assert.ok(!remSet.has(x));
      // 2. All elements unique
      assert.equal(out.length, new Set(out).size);
      // 3. Exact reference order
      const expected = [];
      const seen = new Set();
      for (const x of [...prepend, ...base, ...append]) {
        if (!remSet.has(x) && !seen.has(x)) {
          seen.add(x);
          expected.push(x);
        }
      }
      assert.deepEqual(out, expected);
    }
  );
});

// Property 6: Security Invariant — Prototype Pollution Impossible
test('Property: Untrusted JSONC with __proto__ / constructor / prototype never pollutes Object.prototype', () => {
  const payloads = [
    '{"__proto__": {"polluted": true}}',
    '{"nested": {"__proto__": {"polluted": true}}}',
    '{"constructor": {"prototype": {"polluted": true}}}',
    '{"$os:macos": {"__proto__": {"polluted": true}}}',
  ];
  for (const raw of payloads) {
    const data = parseJsonc(raw);
    compileLayers([{ name: 'untrusted', data }], { os: 'macos' });
    assert.equal(({}).polluted, undefined);
    assert.equal(Object.prototype.polluted, undefined);
  }
});

// Property 8: Unterminated strings & block comments ALWAYS throw JsoncSyntaxError (never silently pass)
test('Property: Unterminated strings and block comments always throw JsoncSyntaxError (100 trials)', () => {
  forAll(
    6006,
    100,
    (rng) => ({
      prefix: '\n'.repeat(Math.floor(rng() * 5)),
      body: 'abc'.repeat(Math.floor(rng() * 6)),
      kind: rng() < 0.5 ? 'string' : 'comment',
    }),
    ({ prefix, body, kind }) => {
      const bad = kind === 'string' ? `${prefix}{"k": "${body}` : `${prefix}{/* ${body}`;
      assert.throws(() => parseJsonc(bad), /Unterminated/);
    }
  );
});

// Property 7: Cycle Detection Completeness for all cycle lengths 1..10
test('Property: Any directed cycle of length 1..10 in $extends throws cleanly without stack overflow', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vslayer-cyc-'));
  try {
    for (let len = 1; len <= 10; len++) {
      for (let i = 0; i < len; i++) {
        const next = (i + 1) % len;
        fs.writeFileSync(path.join(dir, `c${len}_${i}.json`), JSON.stringify({ $extends: `./c${len}_${next}.json` }));
      }
      assert.throws(() => loadLayerGraph(path.join(dir, `c${len}_0.json`), { rootDir: dir }), /Circular \$extends/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
