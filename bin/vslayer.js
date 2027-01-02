#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { runBuild, runCapture, runDiff, runDoctor, runExplain, runInit } from '../src/commands.js';
import { startInspectorServer } from '../src/ui-server.js';

const NO_COLOR = Boolean(process.env.NO_COLOR) || !process.stdout.isTTY;
const c = (code, text) => (NO_COLOR ? text : `\x1b[${code}m${text}\x1b[0m`);
const bold = (t) => c('1', t);
const dim = (t) => c('2', t);
const green = (t) => c('32', t);
const red = (t) => c('31', t);
const yellow = (t) => c('33', t);
const cyan = (t) => c('36', t);

function parseArgs(argv) {
  const pos = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith('-')) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (arg === '-h') {
      flags.help = true;
    } else if (arg === '-v') {
      flags.version = true;
    } else {
      pos.push(arg);
    }
  }
  return { cmd: pos[0], args: pos.slice(1), flags };
}

function printHelp() {
  console.log(`${bold('vslayer')} — Layered settings compiler for VS Code, Cursor & Windsurf
Solves microsoft/vscode #15909 (extends), #5595 (OS scopes), #40233 (local settings)

${bold('Usage:')}
  vslayer <command> [options]

${bold('Commands:')}
  ${cyan('init')}                Split .vscode/settings.json into base + gitignored local layer
  ${cyan('build')}               Compile layers into .vscode/settings.json
  ${cyan('diff')}                Show drift between live .vscode/settings.json and compiled output
  ${cyan('explain')} [key]       Show the full layer cascade & provenance for setting key(s)
  ${cyan('capture')}             Pull manual VS Code UI edits back into settings.local.json
  ${cyan('watch')}               Watch all layer files (including $extends) and recompile on save
  ${cyan('doctor')}              Audit .gitignore hygiene, syntax, cycles, and sync drift
  ${cyan('ui')}                  Launch local Interactive Layer Inspector (http://127.0.0.1:4780)

${bold('Options:')}
  --dir <path>        Target workspace directory (default: cwd)
  --os <platform>     Simulate OS scope: windows | macos | linux | wsl
  --host <hostname>   Simulate $host:<name> scope
  --dry-run           Preview changes without writing files
  --check             Exit with code 1 if .vscode/settings.json is out of sync (for CI)
  --to <local|base>   Target layer for \`capture\` (default: local)
  --port <num>        Port for \`ui\` server (default: 4780)
  --json              Machine-readable JSON output
`);
}

function formatChanges(changes) {
  if (changes.length === 0) {
    console.log(green('✓ .vscode/settings.json is in sync with compiled layers.'));
    return;
  }
  for (const ch of changes) {
    if (ch.type === 'added') {
      console.log(`  ${green('+')} ${bold(ch.key)}: ${green(JSON.stringify(ch.after))}`);
    } else if (ch.type === 'removed') {
      console.log(`  ${red('-')} ${bold(ch.key)}: ${red(JSON.stringify(ch.before))}`);
    } else {
      console.log(`  ${yellow('~')} ${bold(ch.key)}: ${dim(JSON.stringify(ch.before))} → ${yellow(JSON.stringify(ch.after))}`);
    }
  }
}

async function main() {
  const { cmd, args, flags } = parseArgs(process.argv.slice(2));
  if (flags.version) {
    console.log('vslayer 1.0.0');
    return;
  }
  if (!cmd || flags.help || cmd === 'help') {
    printHelp();
    return;
  }

  const workspaceDir = path.resolve(flags.dir ? String(flags.dir) : process.cwd());
  const context = {
    os: flags.os ? String(flags.os) : undefined,
    host: flags.host ? String(flags.host) : undefined,
  };

  switch (cmd) {
    case 'init': {
      const res = runInit(workspaceDir, { context, noGitignore: Boolean(flags['no-gitignore']) });
      if (flags.json) {
        console.log(JSON.stringify({ ok: true, migrated: res.migratedFromExisting, gitignoreUpdated: res.gitignoreUpdated, layers: res.compiled.layers }));
        return;
      }
      console.log(green('✓ Initialized vslayer in ') + bold(path.join(workspaceDir, '.vscode')));
      if (res.migratedFromExisting) console.log('  • Migrated existing settings.json → settings.base.json');
      if (res.createdLocal) console.log('  • Created personal layer → settings.local.json');
      if (res.gitignoreUpdated) console.log('  • Added .vscode/settings.local.json to .gitignore');
      console.log(`  • Compiled ${res.compiled.layers.length} layer(s) → .vscode/settings.json`);
      return;
    }

    case 'build': {
      const res = runBuild(workspaceDir, {
        context,
        dryRun: Boolean(flags['dry-run']),
        check: Boolean(flags.check),
      });
      if (flags.json) {
        console.log(JSON.stringify({ ok: res.inSync || !flags.check, written: res.written, missingOutput: res.missingOutput, changes: res.changes, layers: res.compiled.layers, context: { os: res.compiled.context.os, host: res.compiled.context.host } }));
        if (flags.check && !res.inSync) process.exitCode = 1;
        return;
      }
      if (flags.check) {
        if (res.missingOutput) console.log(red('.vscode/settings.json is missing'));
        else formatChanges(res.changes);
        if (!res.inSync) process.exitCode = 1;
        return;
      }
      const mode = flags['dry-run'] ? yellow('[dry-run] ') : '';
      console.log(`${mode}${green('✓ Compiled')} ${res.compiled.layers.join(' → ')} ${dim(`(os=${res.compiled.context.os})`)}`);
      formatChanges(res.changes);
      return;
    }

    case 'diff': {
      const res = runDiff(workspaceDir, { context });
      if (flags.json) {
        console.log(JSON.stringify({ changes: res.changes, layers: res.compiled.layers }));
        return;
      }
      formatChanges(res.changes);
      return;
    }

    case 'explain': {
      const keyFilter = args[0];
      const res = runExplain(workspaceDir, keyFilter, { context });
      if (flags.json) {
        console.log(JSON.stringify({ context: { os: res.compiled.context.os, host: res.compiled.context.host }, entries: res.entries }, null, 2));
        return;
      }
      if (res.entries.length === 0) {
        console.log(yellow(`No matching settings found${keyFilter ? ` for "${keyFilter}"` : ''}.`));
        return;
      }
      for (const entry of res.entries) {
        console.log(bold(cyan(entry.key)));
        entry.chain.forEach((step, idx) => {
          const isFinal = idx === entry.chain.length - 1;
          const marker = isFinal ? green('●') : dim('○');
          const valStr = step.op === 'delete' ? red('<deleted>') : JSON.stringify(step.value);
          console.log(`  ${marker} ${isFinal ? bold(step.layer) : dim(step.layer)} ${dim(`[${step.op}]`)} → ${isFinal ? valStr : dim(valStr)}`);
        });
      }
      return;
    }

    case 'capture': {
      const res = runCapture(workspaceDir, {
        context,
        to: flags.to === 'base' ? 'base' : 'local',
        dryRun: Boolean(flags['dry-run']),
      });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
        return;
      }
      if (!res.captured) {
        console.log(green('✓ No manual UI drift to capture.'));
        return;
      }
      console.log(`${green('✓ Captured')} ${res.capturedKeys.length} key(s) into ${bold(path.relative(workspaceDir, res.targetPath))}:`);
      for (const k of res.capturedKeys) {
        console.log(`  • ${cyan(k)}: ${JSON.stringify(res.patch[k])}`);
      }
      return;
    }

    case 'doctor': {
      const res = runDoctor(workspaceDir, { context });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
        if (!res.ok) process.exitCode = 1;
        return;
      }
      for (const ch of res.checks) console.log(`  ${green('✓')} ${ch}`);
      for (const iss of res.issues) {
        const icon = iss.severity === 'error' ? red('✗') : yellow('⚠');
        console.log(`  ${icon} ${iss.message}`);
      }
      if (!res.ok) process.exitCode = 1;
      return;
    }

    case 'watch': {
      let timer = null;
      const watchers = new Map();
      const rebuild = () => {
        try {
          const res = runBuild(workspaceDir, { context });
          const ts = new Date().toLocaleTimeString();
          console.log(`${dim(`[${ts}]`)} ${green('✓ Recompiled')} (${res.changes.length} change(s))`);
          syncWatchers(res.compiled.watchedFiles);
        } catch (err) {
          console.error(red(`✗ Compile error: ${err.message}`));
        }
      };
      const syncWatchers = (files) => {
        const nextSet = new Set(files);
        for (const [f, w] of watchers) {
          if (!nextSet.has(f)) {
            w.close();
            watchers.delete(f);
          }
        }
        for (const f of nextSet) {
          if (!watchers.has(f) && fs.existsSync(f)) {
            watchers.set(
              f,
              fs.watch(f, () => {
                clearTimeout(timer);
                timer = setTimeout(rebuild, 80);
              })
            );
          }
        }
      };
      rebuild();
      console.log(cyan(`Watching ${watchers.size} layer file(s). Press Ctrl+C to stop.`));
      return;
    }

    case 'ui': {
      const { url } = await startInspectorServer(workspaceDir, { port: flags.port });
      console.log(`${green('✓ vslayer Inspector')} running at ${bold(cyan(url))}`);
      console.log(dim('  Press Ctrl+C to stop.'));
      return;
    }

    default:
      console.error(red(`Unknown command: "${cmd}"`));
      printHelp();
      process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(red(`Error: ${err.message}`));
  process.exitCode = 1;
});
