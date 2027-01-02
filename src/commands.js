import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseJsonc } from './jsonc.js';
import {
  atomicWriteFile,
  compileWorkspace,
  computeCapturePatch,
  diffSettings,
  formatCompiledSettings,
  isPlainObject,
  sortKeysDeep,
} from './engine.js';

const GITIGNORE_MARKER = '.vscode/settings.local.json';

function ensureGitignore(workspaceDir) {
  const giPath = path.join(workspaceDir, '.gitignore');
  const existing = fs.existsSync(giPath) ? fs.readFileSync(giPath, 'utf8') : '';
  const lines = existing.split(/\r?\n/).map((l) => l.trim());
  if (lines.includes(GITIGNORE_MARKER) || lines.includes('settings.local.json')) {
    return { updated: false, path: giPath };
  }
  const suffix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : '';
  const block = `${suffix}\n# vslayer personal local VS Code overrides\n${GITIGNORE_MARKER}\n`;
  atomicWriteFile(giPath, existing + block);
  return { updated: true, path: giPath };
}

export function runInit(workspaceDir, options = {}) {
  const vscodeDir = path.join(workspaceDir, '.vscode');
  const settingsPath = path.join(vscodeDir, 'settings.json');
  const basePath = path.join(vscodeDir, 'settings.base.json');
  const localPath = path.join(vscodeDir, 'settings.local.json');

  fs.mkdirSync(vscodeDir, { recursive: true });

  let migratedFromExisting = false;
  if (!fs.existsSync(basePath)) {
    if (fs.existsSync(settingsPath)) {
      const existing = parseJsonc(fs.readFileSync(settingsPath, 'utf8'), settingsPath);
      const header = '// Team-shared VS Code settings (commit this file to Git).\n// Supports "$extends", "$os:windows", "$os:macos", "$os:linux", "$os:wsl", "$host:*", "$env:*".\n';
      atomicWriteFile(basePath, header + JSON.stringify(sortKeysDeep(existing), null, 2) + '\n');
      migratedFromExisting = true;
    } else {
      const starter = {
        'editor.formatOnSave': true,
        'editor.tabSize': 2,
        '$os:macos': {
          'editor.fontFamily': "'JetBrains Mono', Menlo, monospace",
        },
        '$os:windows': {
          'terminal.integrated.defaultProfile.windows': 'PowerShell',
        },
        '$os:linux': {
          'editor.fontFamily': "'JetBrains Mono', monospace",
        },
      };
      const header = '// Team-shared VS Code settings (commit this file to Git).\n// Supports "$extends", "$os:windows", "$os:macos", "$os:linux", "$os:wsl", "$host:*", "$env:*".\n';
      atomicWriteFile(basePath, header + JSON.stringify(starter, null, 2) + '\n');
    }
  }

  let createdLocal = false;
  if (!fs.existsSync(localPath)) {
    const localTemplate = [
      '// Personal local VS Code overrides (gitignored — never dirties `git status`).',
      '// Use { "$delete": true } to remove an inherited setting, or { "$append": [...] } for arrays.',
      '{',
      '}',
      '',
    ].join('\n');
    atomicWriteFile(localPath, localTemplate);
    createdLocal = true;
  }

  const gitignore = options.noGitignore ? { updated: false, path: null } : ensureGitignore(workspaceDir);
  const compiled = compileWorkspace(workspaceDir, { context: options.context });
  atomicWriteFile(compiled.outputPath, formatCompiledSettings(compiled.settings, compiled));

  return {
    migratedFromExisting,
    createdLocal,
    gitignoreUpdated: gitignore.updated,
    compiled,
  };
}

export function runBuild(workspaceDir, options = {}) {
  const compiled = compileWorkspace(workspaceDir, { context: options.context });
  const nextContent = formatCompiledSettings(compiled.settings, compiled);
  const missingOutput = !fs.existsSync(compiled.outputPath);
  const currentObj = !missingOutput
    ? parseJsonc(fs.readFileSync(compiled.outputPath, 'utf8'), compiled.outputPath)
    : {};
  const changes = diffSettings(currentObj, compiled.settings);

  if (options.check) {
    return { compiled, changes, missingOutput, written: false, inSync: !missingOutput && changes.length === 0 };
  }
  if (!options.dryRun) {
    atomicWriteFile(compiled.outputPath, nextContent);
  }
  return { compiled, changes, missingOutput, written: !options.dryRun, inSync: !missingOutput && changes.length === 0, content: nextContent };
}

export function runDiff(workspaceDir, options = {}) {
  const compiled = compileWorkspace(workspaceDir, { context: options.context });
  const currentObj = fs.existsSync(compiled.outputPath)
    ? parseJsonc(fs.readFileSync(compiled.outputPath, 'utf8'), compiled.outputPath)
    : {};
  const changes = diffSettings(currentObj, compiled.settings);
  return { compiled, changes };
}

export function runExplain(workspaceDir, keyFilter, options = {}) {
  const compiled = compileWorkspace(workspaceDir, { context: options.context });
  const entries = [];
  for (const [k, chain] of compiled.provenance.entries()) {
    if (!keyFilter || k === keyFilter || k.includes(keyFilter)) {
      entries.push({ key: k, chain });
    }
  }
  entries.sort((a, b) => a.key.localeCompare(b.key));
  return { compiled, entries };
}

function mergePatchIntoObject(target, patch) {
  const out = isPlainObject(target) ? { ...target } : {};
  for (const k of Object.keys(patch)) {
    const pv = patch[k];
    if (isPlainObject(pv) && !('$delete' in pv) && isPlainObject(out[k])) {
      out[k] = mergePatchIntoObject(out[k], pv);
    } else {
      out[k] = pv;
    }
  }
  return out;
}

export function runCapture(workspaceDir, options = {}) {
  const compiled = compileWorkspace(workspaceDir, { context: options.context });
  if (!fs.existsSync(compiled.outputPath)) {
    throw new Error(`No live ${compiled.outputPath} found to capture from.`);
  }
  const live = parseJsonc(fs.readFileSync(compiled.outputPath, 'utf8'), compiled.outputPath);
  const patch = computeCapturePatch(compiled.settings, live);
  const capturedKeys = Object.keys(patch);

  if (capturedKeys.length === 0) {
    return { captured: false, patch, targetPath: null };
  }

  const targetPath = options.to === 'base' ? compiled.basePath : compiled.localPath;
  const existing = fs.existsSync(targetPath)
    ? parseJsonc(fs.readFileSync(targetPath, 'utf8'), targetPath)
    : {};
  const merged = mergePatchIntoObject(existing, patch);

  if (!options.dryRun) {
    const header = options.to === 'base'
      ? '// Team-shared VS Code settings (updated via `vslayer capture --to base`).\n'
      : '// Personal local VS Code overrides (gitignored — updated via `vslayer capture`).\n';
    atomicWriteFile(targetPath, header + JSON.stringify(sortKeysDeep(merged), null, 2) + '\n');
    const recompiled = compileWorkspace(workspaceDir, { context: options.context });
    atomicWriteFile(recompiled.outputPath, formatCompiledSettings(recompiled.settings, recompiled));
  }

  return { captured: true, patch, targetPath, capturedKeys };
}

export function runDoctor(workspaceDir, options = {}) {
  const issues = [];
  const checks = [];
  const vscodeDir = path.join(workspaceDir, '.vscode');
  const basePath = path.join(vscodeDir, 'settings.base.json');
  const localPath = path.join(vscodeDir, 'settings.local.json');
  const giPath = path.join(workspaceDir, '.gitignore');

  if (!fs.existsSync(basePath) && !fs.existsSync(localPath)) {
    issues.push({ severity: 'error', message: 'Missing .vscode/settings.base.json and .vscode/settings.local.json. Run `vslayer init`.' });
    return { ok: false, checks, issues };
  }
  checks.push('Layer source files present');

  // Git's tracked-file and ignore rules are authoritative, including nested
  // patterns, negations and global excludes. This never changes the index.
  const git = (...args) => spawnSync('git', args, {cwd: workspaceDir, stdio: 'ignore', shell: false}).status;
  if (git('rev-parse', '--is-inside-work-tree') === 0) {
    for (const relative of ['.vscode/settings.local.json', '.vscode/settings.json']) {
      if (git('ls-files', '--error-unmatch', '--', relative) === 0) {
        issues.push({severity:'warn', message: relative + ' is tracked by Git. Local overrides may appear in commits. Review and explicitly untrack it only if your team intends that.'});
      } else if (git('check-ignore', '--no-index', '-q', '--', relative) !== 0) {
        issues.push({severity:'warn', message: relative + ' is not ignored by Git. Generated or personal settings may appear in commits.'});
      } else checks.push('Git ignores ' + relative);
    }
  } else if (fs.existsSync(localPath)) {
    const gi = fs.existsSync(giPath) ? fs.readFileSync(giPath, 'utf8') : '';
    const hasIgnore = gi.split(/\r?\n/).some((l) => l.trim() === GITIGNORE_MARKER || l.trim() === 'settings.local.json');
    if (!hasIgnore) {
      issues.push({ severity: 'warn', message: '.vscode/settings.local.json is not listed in .gitignore — personal overrides may leak into Git.' });
    } else {
      checks.push('.gitignore lists settings.local.json; Git index was not verified');
    }
  }

  // Validate compilation & drift
  try {
    const res = runDiff(workspaceDir, options);
    checks.push(`Compiled ${res.compiled.layers.length} layer(s) cleanly (os=${res.compiled.context.os})`);
    if (!fs.existsSync(res.compiled.outputPath)) {
      issues.push({severity:'warn', message:'.vscode/settings.json is missing. Run vslayer build.'});
    } else if (res.changes.length > 0) {
      issues.push({
        severity: 'warn',
        message: `.vscode/settings.json has ${res.changes.length} key(s) out of sync with layers. Run \`vslayer build\` or \`vslayer capture\`.`,
      });
    } else {
      checks.push('.vscode/settings.json is in sync with compiled layers');
    }
  } catch (err) {
    issues.push({ severity: 'error', message: err.message });
  }

  const ok = !issues.some((i) => i.severity === 'error');
  return { ok, checks, issues };
}
