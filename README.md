# vslayer

**Layered settings compiler for VS Code, Cursor, Windsurf & VSCodium.**  
Zero runtime dependencies · Pure Node.js ESM · Single-pass JSONC · Interactive Layer Inspector

[![CI](https://github.com/day7post/vslayer/actions/workflows/ci.yml/badge.svg)](https://github.com/day7post/vslayer/actions/workflows/ci.yml)
[![Live Playground](https://img.shields.io/badge/Live%20Playground-GitHub%20Pages-22c55e)](https://day7post.github.io/vslayer/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

> **Live Interactive Playground / 在线交互工作台**: **https://day7post.github.io/vslayer/**

> **Solves three of the most upvoted, decade-old unresolved VS Code issues (3,584+ 👍 combined):**
> - [`microsoft/vscode#15909`](https://github.com/microsoft/vscode/issues/15909) (**1,380+ 👍**, open since 2016) — *Add ability to extend from other settings files* (`$extends`)
> - [`microsoft/vscode#5595`](https://github.com/microsoft/vscode/issues/5595) (**1,152+ 👍**, open since 2016) — *Allow to scope settings by platform* (`$os:windows`, `$os:macos`, `$os:linux`, `$os:wsl`)
> - [`microsoft/vscode#40233`](https://github.com/microsoft/vscode/issues/40233) (**1,052+ 👍**, open since 2017) — *Local Workspace settings* (gitignored `.vscode/settings.local.json`)

---

## Why `vslayer`? / 解决什么痛点？

Every team using VS Code, Cursor, or Windsurf hits the same three walls:
1. **Dirty `git status` forever**: Commit `.vscode/settings.json` for your team, and every developer who changes their font size, theme, or Python path pollutes `git diff` because VS Code has no `settings.local.json`.
2. **Cross-OS breakage**: Switching between macOS, Windows, Linux, and WSL breaks shell profiles, font families, and binary paths because VS Code has no platform-scoped settings.
3. **Copy-paste config sprawl**: Sharing baseline editor settings across repos or monorepos requires manual duplication because VS Code has no `"extends"` inheritance.

`vslayer` compiles clean, composable JSONC layers into `.vscode/settings.json`—and **captures manual VS Code Settings UI edits back into `.vscode/settings.local.json`** so you never lose a tweak you clicked in the GUI.

---

## Quick Start

Requires **Node.js ≥ 18** (zero npm dependencies).

```bash
# 1. Install the CLI, then split your existing settings into team and local layers
npm install -g github:day7post/vslayer
vslayer init

# 2. Edit .vscode/settings.base.json (team) or .vscode/settings.local.json (personal)
# 3. Compile into .vscode/settings.json
vslayer build

# 4. Inspect why any setting has its final value (CSS-cascade provenance!)
vslayer explain editor.fontFamily

# 5. Changed a setting inside VS Code's GUI? Pull it back into settings.local.json:
vslayer capture

# 6. Launch the local Interactive Layer Inspector in your browser:
vslayer ui
```

---

## Layer Syntax

### 1. Inheritance via `$extends` (`vscode#15909`)
Supports single or multiple bases, relative paths, `~/...` home paths, and `node_modules` presets (e.g. `@org/vscode-config`):

```jsonc
// .vscode/settings.base.json (committed to Git)
{
  "$extends": ["../shared/org-preset.json", "@acme/vscode-config"],
  "editor.tabSize": 2,
  "editor.formatOnSave": true
}
```

### 2. Platform, Host & Env Scopes (`vscode#5595`)
Supports `$os:windows`, `$os:macos` (`darwin`), `$os:linux`, `$os:wsl`, comma-separated lists (`$os:linux,wsl`), `$host:<hostname>`, and `$env:<VAR>` / `$env:<VAR>=<VALUE>`:

```jsonc
{
  "$os:macos": {
    "editor.fontFamily": "'JetBrains Mono', Menlo, monospace",
    "terminal.integrated.defaultProfile.osx": "zsh"
  },
  "$os:windows": {
    "editor.fontFamily": "'Cascadia Code', Consolas, monospace",
    "terminal.integrated.defaultProfile.windows": "PowerShell"
  },
  "$os:linux,wsl": {
    "editor.fontFamily": "'JetBrains Mono', monospace"
  },
  "$env:CI=true": {
    "editor.formatOnSave": false
  }
}
```

Simulate any platform on any machine:
```bash
vslayer build --os windows --dry-run
vslayer explain editor.fontFamily --os macos
```

### 3. Gitignored Personal Overrides (`vscode#40233`)
`vslayer init` creates `.vscode/settings.local.json` and adds it to `.gitignore` automatically. The generated `.vscode/settings.json` contains both shared and personal settings: if you want it local-only, commit the base layer, add the generated file to your ignore rules, and review any existing tracked file before explicitly untracking it. `vslayer doctor` checks actual Git tracking and ignore status for both paths; it never edits the Git index.

- **Deep merge** for nested objects (`files.exclude`, `[typescript]`, `workbench.colorCustomizations`)
- **Explicit key deletion**: `{ "$delete": true }` removes an inherited key cleanly
- **Smart array merge directives**: `$prepend`, `$append`, `$remove`, `$unique`

```jsonc
// .vscode/settings.local.json (gitignored — never dirties git status)
{
  "editor.fontSize": 15,
  "telemetry.telemetryLevel": { "$delete": true },
  "cSpell.words": {
    "$append": ["vslayer", "jsonc"],
    "$remove": ["legacyTerm"],
    "$unique": true
  },
  "$host:work-laptop": {
    "workbench.colorTheme": "GitHub Dark Default"
  }
}
```

### 4. Bidirectional UI Capture (`vslayer capture`)
When you toggle a setting in VS Code's Settings UI, VS Code writes directly to `.vscode/settings.json`. Run:

```bash
vslayer capture
```

`vslayer` computes the minimal structural diff between the live `.vscode/settings.json` and your compiled layers, merges the added/changed/deleted keys into `.vscode/settings.local.json` (or `--to base`), and recompiles cleanly.

---

## CLI Reference

| Command | Description |
| :--- | :--- |
| `vslayer init` | Migrate `.vscode/settings.json` → `settings.base.json` + gitignored `settings.local.json` |
| `vslayer build` | Compile all layers into `.vscode/settings.json` (supports `--os`, `--host`, `--dry-run`, `--check`, `--json`) |
| `vslayer diff` | Show colorized drift between live `.vscode/settings.json` and compiled output |
| `vslayer explain [key]` | Show the complete layer cascade & provenance for one or all settings |
| `vslayer capture` | Pull manual VS Code UI edits back into `settings.local.json` (`--to base` for team layer) |
| `vslayer watch` | Watch all resolved layer files (including `$extends` targets) and recompile on save |
| `vslayer doctor` | Audit tracked/ignored local and generated paths, JSONC syntax, `$extends` cycles, and drift |
| `vslayer ui` | Start local Interactive Layer Inspector (`http://127.0.0.1:4780`) |

---

## Interactive Playground & Inspector

- Open [`docs/index.html`](./docs/index.html) directly in any browser (zero build step, zero backend) to experiment with layers, OS switches, and provenance cascades.
- Or run `vslayer ui` inside any repository to inspect your live workspace layers in real time.

---

## Engineering Quality & Verification

- **Zero runtime dependencies** — pure Node.js ESM (`src/` + `bin/` = ~1,040 LOC total).
- **106.4x benchmarked speedup** on large array-merge workspaces (`58.68 ms` naive `O(N²)` → `0.551 ms` `O(N)` primitive/object split-Set engine; 2,000-line JSONC stripping in `0.40 ms`).
- **1,250+ property-based test trials** (`npm test`) verifying:
  - JSONC round-trip preservation with comments, trailing commas, escapes, and embedded URLs (`https://...`)
  - Capture round-trip completeness: `compile(compiled + computeCapturePatch(compiled, live)) === live`
  - Meta-key erasure (`$extends`, `$os:*`, `$host:*`, `$env:*`, `$schema` never leak into output)
  - Strict OS scope isolation & key-order independence
  - Prototype pollution immunity (`__proto__`, `constructor`, `prototype` stripped at every depth)
  - Directed cycle detection across all cycle lengths `1..10`
  - Unterminated string & block comment diagnostics with exact `line:col`

```bash
npm test   # Run unit, integration & 1,250+ property-based trials
npm run bench  # Run O(N) vs O(N^2) performance benchmark
```

## License

MIT © 2026 ExpressSpace
