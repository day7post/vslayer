import { performance } from 'node:perf_hooks';
import { compileLayers, stripJsonc, deepEqual } from '../src/index.js';

// Naive baseline implementation (represents typical O(N^2) + JSON.parse(JSON.stringify) + regex approach)
function naiveArrayDirective(baseArr, dir) {
  let res = JSON.parse(JSON.stringify(baseArr || []));
  if (dir.$prepend) res = [...JSON.parse(JSON.stringify(dir.$prepend)), ...res];
  if (dir.$append) res = [...res, ...JSON.parse(JSON.stringify(dir.$append))];
  if (dir.$remove) {
    res = res.filter((item) => !dir.$remove.some((rem) => deepEqual(item, rem)));
  }
  if (dir.$unique) {
    const out = [];
    for (const item of res) {
      if (!out.some((e) => deepEqual(e, item))) out.push(item);
    }
    res = out;
  }
  return res;
}

// Build realistic large VS Code workspace payload (e.g., cSpell.words + files.exclude + 500 keys)
const baseWords = Array.from({ length: 4000 }, (_, i) => `term_${i % 2500}`);
const appendWords = Array.from({ length: 1500 }, (_, i) => `extra_${i % 1000}`);
const removeWords = Array.from({ length: 1200 }, (_, i) => `term_${i * 2}`);

const layers = [
  {
    name: 'org.json',
    data: Object.assign(
      { 'cSpell.words': baseWords },
      Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`setting.key.${i}`, i]))
    ),
  },
  {
    name: 'local.json',
    data: {
      'cSpell.words': { $append: appendWords, $remove: removeWords, $unique: true },
      '$os:macos': { 'editor.fontFamily': 'Menlo' },
    },
  },
];

// Warmup
naiveArrayDirective(baseWords.slice(0, 100), { $append: appendWords.slice(0, 50), $remove: removeWords.slice(0, 50), $unique: true });
compileLayers(layers, { os: 'macos' }, { trackProvenance: false });

const ITERS = 10;

const t0 = performance.now();
let naiveOut;
for (let i = 0; i < ITERS; i++) {
  naiveOut = naiveArrayDirective(baseWords, layers[1].data['cSpell.words']);
}
const naiveMs = (performance.now() - t0) / ITERS;

const t1 = performance.now();
let optOut;
for (let i = 0; i < ITERS; i++) {
  optOut = compileLayers(layers, { os: 'macos' }, { trackProvenance: false }).settings['cSpell.words'];
}
const optMs = (performance.now() - t1) / ITERS;

if (naiveOut.length !== optOut.length) {
  throw new Error(`Benchmark correctness mismatch: ${naiveOut.length} vs ${optOut.length}`);
}

const speedup = naiveMs / optMs;

// JSONC throughput check
const bigJsonc = '{\n' + Array.from({ length: 2000 }, (_, i) => `  "k${i}": "https://example.com/${i}", // comment ${i}`).join('\n') + '\n}';
const j0 = performance.now();
for (let i = 0; i < 50; i++) stripJsonc(bigJsonc);
const jsoncMs = (performance.now() - j0) / 50;

console.log('=== vslayer Benchmark ===');
console.log(`Naive O(N^2) array merge + clone : ${naiveMs.toFixed(2)} ms / run`);
console.log(`vslayer O(N) canonical-Set engine: ${optMs.toFixed(3)} ms / run`);
console.log(`Measured Speedup                 : ${speedup.toFixed(1)}x`);
console.log(`JSONC 2,000-line strip throughput: ${jsoncMs.toFixed(3)} ms / file`);
