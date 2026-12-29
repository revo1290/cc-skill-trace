# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

**cc-skill-trace** — A Skill invocation debugger and visualizer for Claude Code, Codex CLI, and GitHub Copilot CLI.  
An OSS tool that tracks which skills are invoked, when, and why, then visualizes the results in a browser-based report. Claude Code support is stable; Codex CLI and GitHub Copilot CLI support is best-effort (see `ProviderConfidence` in `src/core/providers/types.ts` and #v3-multi-provider).

## Commands

```bash
npm install           # Install dependencies
npm run build         # Compile TypeScript to dist/ (tsc) + copy SKILL.md to dist/skill/
npm run dev           # Build in watch mode
npm run typecheck     # Type check only (no compilation)
npm run lint          # biome lint
npm run format:check  # biome format check (npm run format to auto-fix)
npm test              # Run all tests (includes integration.test.ts which spawns CLI subprocesses)
npm run test:unit     # Unit tests only (excludes integration.test.ts)
node dist/cli/index.js <cmd>   # Run the CLI after building
node --import tsx/esm src/cli/index.ts <cmd>   # Run the CLI from src/ without building
```

## Architecture

```
src/
├── core/
│   ├── types.ts      # All type definitions (SessionLogEntry, SkillInvocationEvent, HookPayload, EVENT_SCHEMA_VERSION)
│   ├── parser.ts     # Parse ~/.claude/projects/**/*.jsonl to extract skill invocations
│   ├── store.ts      # Read/write events.jsonl, consistency checks, repair, deduplication
│   ├── filter.ts     # EventFilter (--since/--skill/--grep etc.) and date/duration parsers
│   ├── analyze.ts    # Auto-invocation diagnosis, period diffs, cost estimation, streak analysis
│   ├── unused.ts     # Skills listed to the model but never invoked (`skill_listing` log entries vs events)
│   ├── lock.ts       # Cross-process write lock for the event store
│   ├── config.ts     # Read/write ~/.cc-skill-trace/{config.json,state.json}, getStoreDir()
│   ├── event-id.ts   # Event IDs shared by hook and scan (tool_use id / slash_<prompt id>_<skill>)
│   ├── utils.ts      # Small utility helpers like expandTilde
│   └── providers/    # Multi-provider CLI support (#v3-multi-provider)
│       ├── types.ts        # Provider interface, SkillDef, ProviderConfidence
│       ├── index.ts        # PROVIDERS registry, getProvider()/resolveProviderId()
│       ├── skill-md.ts     # SKILL.md frontmatter parser (shared by 3 providers, zero dependencies)
│       ├── claude-code.ts  # Wrapper around parser.ts (confidence: stable)
│       ├── codex.ts        # Parse ~/.codex/sessions/**/*.jsonl + write hooks.json (best-effort)
│       ├── copilot.ts      # Supports hook-capture only, scan not supported (best-effort)
│       └── scan.ts         # Generic extractAllInvocationsForProvider for non-Claude-Code providers
├── skill/
│   └── SKILL.md       # Claude Code Skill definition. Becomes the /skill-trace slash command
└── cli/
    ├── index.ts        # CLI entry point (commander). Thin wiring that calls each registerXCommand
    ├── context.ts      # VERSION resolution, lazy load + cache config
    ├── options.ts      # Shared filter option definitions (addFilterOptions etc.)
    ├── ui.ts           # Color control, confirmation prompts, browser launch, update check helpers
    ├── format.ts       # Terminal dashboard (box-drawing + chalk. renderDashboard is the core)
    ├── web-report.ts   # Report data aggregation (computeReportData) + standalone HTML generation (Chart.js loaded from CDN)
    ├── live-server.ts  # Local node:http server behind `report --watch` (#228)
    ├── atomic-write.ts # Atomic writes to settings.json (.tmp→rename, cleanup on failure)
    ├── hooks.ts        # Detect own hook entries in settings.json (command field exact match)
    ├── skill-md.ts     # Compare old/new SKILL.md (CRLF-agnostic)
    ├── follow.ts       # Guard against overlap in show --follow
    ├── duration.ts     # Simple duration parser for clear --older-than (separate from filter.ts)
    ├── version.ts      # Resolve version by traversing package.json (structure-agnostic)
    └── commands/
        ├── install.ts  # install / uninstall / status / doctor / init
        ├── scan.ts     # scan (--resume/--watch/--dry-run), scanAndMerge shared logic
        ├── show.ts     # show (default command), replay
        ├── stats.ts    # stats / list-skills / diagnose / check
        ├── unused.ts   # unused (read-only: scans the logs itself, never writes to the store)
        ├── export.ts   # export (json/csv/sql) / report / clear / prune / tag
        ├── capture.ts  # hook-capture (handle both Pre/PostToolUse here)
        └── completion.ts # completion (bash/zsh/fish)
```

### Data flow

1. `cc-skill-trace install` → Register PreToolUse + PostToolUse (+ UserPromptExpansion where safe, see below) hooks in `~/.claude/settings.json` + copy `~/.claude/skills/skill-trace/SKILL.md`
2. During Claude Code session, Skill tool is invoked → PreToolUse hook → `hook-capture` subprocess runs and appends event
3. When Skill tool completes → PostToolUse hook → `hook-capture --post` appends outcome/durationMs to same event
4. `hook-capture` always returns `{}` (non-blocking). stdin read has timeout and size limits
5. `cc-skill-trace show` → Read events.jsonl and display **terminal dashboard**
6. `/skill-trace` (inside Claude Code) → Claude follows SKILL.md instructions and runs `cc-skill-trace show --scan --terse`, then explains the results
7. `cc-skill-trace report` → Read events.jsonl, generate HTML, open in browser. With `--watch`, serve it from a loopback `node:http` server instead: the page polls `/api/state` (a signature) and pulls `/api/data` only when it changed, re-rendering in place (#228)
8. `cc-skill-trace scan` → Backfill by traversing `~/.claude/projects/**/*.jsonl`. `mergeScannedEvents` reconciles hook-originated events with `selectNewEvents` (event ID, falling back to session+skill+args+time window) to prevent double-registration. On a match, `enrichExistingEvents` finds the gaps to backfill in the existing event (#223)

### Key design decisions

- Hooks **never block Claude Code** (swallow all exceptions, exit 0)
- `hook-capture` is implemented as a hidden subcommand in `src/cli/commands/capture.ts` (handle both Pre/Post in this one file)
- `show` is the default command — running `cc-skill-trace` alone displays the dashboard
- Terminal output uses box-drawing characters + ANSI colors for maximum readability (`format.ts:renderDashboard`). Auto-disabled on `NO_COLOR`/non-TTY
- HTML report is a zero-dependency standalone file (Chart.js from CDN, heatmap/per-branch graphs use custom CSS). `computeReportData` (aggregation) is deliberately split from `renderHtmlReport` (HTML shell) so `report --watch` can recompute the payload without regenerating the page
- `report --watch` (#228) starts a `node:http` server — "zero dependencies" means zero *npm* dependencies, so built-in modules are fair game. It binds loopback, serves only `/`, `/api/state` and `/api/data`, and validates the `Host` header (`isAllowedHost`) to block DNS rebinding. Plain `report` stays a static `file://` snapshot and keeps `connect-src 'none'` in its CSP; only live mode relaxes that to `'self'`
- Event store is JSONL. Schema version managed via `v` field (v1 implicit, v2 adds `recordedVia`/`tags`/`outcome`/`durationMs`, v3 adds `provider`. Missing `provider` always treated as `"claude-code"`)
- `readEvents` uses streaming reads + per-line filtering. Does not load entire file into memory
- Config split into `~/.cc-skill-trace/config.json` (user-editable) and `state.json` (internal state, last scan, etc.)
- Switch event store location via `CC_STORE_DIR` / `--store`
- Diagnostic logging to stderr via `CC_DEBUG=1` or `--verbose`
- Adjust scan concurrency with `CC_SCAN_CONCURRENCY` environment variable (default: 8)
- Override scan directory with `CC_PROJECTS_DIR` environment variable (leading `~/` expands to home. `validateProjectsDir` rejects paths under `/etc`, `/sys`, `/proc`, `/dev`, see #147)
- SKILL.md priority: `dist/skill/SKILL.md` (copied by `scripts/copy-skill.mjs` at build time), fall back to `src/skill/SKILL.md` (included via `files`)
- `install`/`uninstall` identify hooks in settings.json by exact match of `hooks[].command` field (`isCcSkillTraceHook`). Never accidentally touch other tools' hooks
- Override `~/.codex` and `~/.copilot` locations via `CC_CODEX_HOME` / `CC_COPILOT_HOME` environment variables (same pattern as `CC_PROJECTS_DIR`). `providers/codex.ts`/`copilot.ts` read these as **call-time functions** (`codexHome()`/`copilotHome()`) not module-level constants — because if they were constants, tests that swap `process.env` would not be properly sandboxed

### Claude Code log and hook format (verified against real 2.0.30–2.1.358 output)

Facts the parser and hooks depend on. Test fixtures that don't reproduce these shapes hid several bugs, so copy real log entries when adding tests.

- **A skill the user runs as `/name` never produces a `Skill` tool_use.** It is logged as a user entry with `<command-name>` markup followed by an `isMeta` entry holding the skill body (`invokedSkill`, or text starting with "Base directory for this skill:"). Built-in commands use the same markup without a skill body. `context: fork` skills are logged as plain `/name` text and can only be captured by the hook
- **Most `role: "user"` entries are not prompts** (tool results, `isMeta` context, compaction summaries, local command output). `promptText()` in `parser.ts` decides what counts as a trigger
- **The Skill tool_result is only "Launching skill: X"**. The body is a separate `isMeta` entry linked by `sourceToolUseID`
- **Subagents log to `<session>/subagents/**/*.jsonl`**, not to the main session file
- **Skill text placeholders**: `$ARGUMENTS` is replaced before the model sees the skill; `{{args}}` is not a placeholder. The user's shell runs the block, and zsh (macOS default) doesn't word-split `$VAR`, so SKILL.md puts `$ARGUMENTS` straight into `set --`
- **The skills the model is told about are logged as `attachment` entries of type `skill_listing`** (2.1.94+; 2.1.92 doesn't log them). `content` is the text the model sees; `names` exists in 2.1.200 but not in 2.1.140, and without it a `- word: …` bullet inside a description looks like a skill. Skills with `disable-model-invocation` aren't listed, subagents get a listing of their own, and skills discovered mid-session arrive in an extra listing
- **`skillOverrides` in settings.json** (`on`/`name-only`/`user-invocable-only`/`off`) changes that listing from 2.1.129 on (2.1.128 ignores it), and never applies to plugin skills (still listed in 2.1.358 with an override set)
- **`--fork-session` copies history** into a new file with the same `uuid`/tool_use ids/`turnPromptId` but a new `sessionId` and `promptId`
- **Event IDs**: hook payloads carry `tool_use_id` and `prompt_id`, equal to the log's tool_use id and `turnPromptId`. Both sides derive the same event ID from them (`core/event-id.ts`)
- **Never register a hook event name an older Claude Code may not know.** Up to at least 2.1.100, one unknown key under `hooks` (even with an empty array) makes Claude Code silently ignore the whole settings.json, including permission rules. `UserPromptExpansion` is therefore gated by `MIN_VERSION_FOR_EXPANSION_HOOK` (`cli/hooks.ts`), never written to shared project settings, and `uninstall` deletes emptied keys

### Multi-provider skill invocation detection (#v3-multi-provider)

- **Claude Code**: Has a dedicated `Skill` tool_use, so detection is certain (stable)
- **Codex CLI**: No dedicated skill tool call exists. After investigating real session logs, we found that models use skills by reading the installed skill's `SKILL.md` absolute path via normal shell execution (`exec_command`) presented in the skill list (e.g. `sed -n '1,220p' /path/to/SKILL.md`). We detect by checking whether the argument string of `function_call`/`custom_tool_call` contains the installed skill's `SKILL.md` path as a substring (best-effort, but scan path verified against real data)
- **GitHub Copilot CLI**: No local runtime, so inference is documentation-only. Hook payload uses camelCase (`sessionId`/`toolName`/`toolArgs`/`toolResult`). We apply the same path substring-match logic to `toolArgs` after JSON.stringify. Session log format is proprietary, so `scan` is not supported — only `hook-capture`
- The above detection logic exists in both `src/core/providers/{codex,copilot}.ts` (for scan/list-skills) and `src/cli/commands/capture.ts` (for hook-capture, e.g. `parseCodexPre`/`parseCopilotPre`). Payload shapes differ, but the core logic ("substring match on installed skill absolute path") is shared

### Concurrency safety design (#161)

- Several processes write the store at once: each hook is its own process, `hook-capture --post` **rewrites** the file to record an outcome, and `/skill-trace` runs `show --scan` in the middle of a session. An append is atomic by itself (one small `O_APPEND` write) but is lost if it lands between another process's read and rename. So **every write goes through `withStoreLock`** (`core/lock.ts`, an `O_EXCL` file `events.jsonl.lock` holding PID, host and a token) in addition to the in-process `enqueueWrite` chain. Never write `events.jsonl` any other way
- `appendEvent` waits at most 2 seconds and then appends without the lock, so a hook never stalls the session or drops its event. Rewrites (`enqueueRewrite`) wait longer and throw instead. A lock whose owner is dead is taken over at once; on another host, after 10 seconds. The lock isn't reentrant
- Rewrites go through `replaceEvents` (`.tmp` → rename), so readers need no lock
- A scan merges with `mergeScannedEvents`, which reads, dedupes and writes in one locked step. Don't split it back into `readEvents` + `appendEvent`: a hook could record the same invocation in between
- The "hook-capture cross-process concurrency" tests in `src/cli/integration.test.ts` spawn real processes in parallel to verify this

### hook-capture and triggerMessage limitations

Events recorded via real-time hooks (`hook-capture`) do not include `triggerMessage` at the time they're captured — the PreToolUse hook payload never includes the immediately preceding user message (a permanent limitation).

However, running `cc-skill-trace scan` re-discovers the same invocation from the session log, and `store.ts`'s `enrichExistingEvents` (#223) backfills the missing `triggerMessage` **onto the existing hook-captured event in place** (never as a new, duplicate row). `source` is similarly upgraded to `"user"` when the hook side is `"claude"` (unknown/default) and scan finds stronger evidence (e.g. Codex's explicit `$SkillName` mention, or Claude Code's slash-command detection). `injectedTokens` and `gitBranch` are backfilled the same way. A real value is never overwritten or downgraded (`"user"` → `"claude"`); only the empty triggers and launch-notice token counts that 3.0 and earlier stored are replaced. In short: `hook-capture` alone permanently lacks `triggerMessage`, but running `scan` afterward backfills it.

### Claude Code plugin distribution

The repository root is also a Claude Code plugin marketplace: `.claude-plugin/marketplace.json` lists one plugin (`cc-skill-trace`, `source: "./"`) whose manifest `.claude-plugin/plugin.json` points `skills` at `./src/skill`, so the plugin reuses the same `src/skill/SKILL.md` that `install` copies (no duplicate copy to drift). Users run `/plugin marketplace add revo1290/cc-skill-trace` then `/plugin install cc-skill-trace@cc-skill-trace`; the skill appears as `/cc-skill-trace:skill-trace`.

- The plugin ships **only the skill, never hooks**: `cc-skill-trace install` already registers PreToolUse/PostToolUse in `settings.json`, and plugin hooks on top would record every invocation twice. The CLI still has to be installed from npm
- `version` is intentionally omitted so plugin users track `main` rather than a pinned, stale SKILL.md (`claude plugin validate .` warns about this; that warning is expected)
- `src/cli/plugin-manifest.test.ts` guards these invariants in CI; run `claude plugin validate .` locally after editing either manifest

### API docs and README screenshots

- `npm run docs` writes Markdown (`docs/api/`, via `typedoc-plugin-markdown`). `npm run docs:site` (`typedoc --html docs/site`) writes the HTML site that `.github/workflows/docs.yml` deploys to GitHub Pages (https://revo1290.github.io/cc-skill-trace/). Don't switch the workflow back to `docs/api/`: an `actions/deploy-pages` deployment serves files as-is (no Jekyll), so a Markdown-only artifact has no `index.html`
- README screenshots live in `docs/assets/` (excluded from npm by `.npmignore` and the `files` whitelist). Regenerate them with `npm run build && node scripts/capture-screenshots.mjs`, which renders a fabricated, seeded sample store with a sandboxed `HOME`/`CC_STORE_DIR` (never real data). It needs Playwright, which isn't a dependency of this package; pass `--chartjs <file>` when jsDelivr is unreachable

### Commit convention and changelog (#114)

Commits and PR titles follow Conventional Commits; PRs are squash-merged, so the PR title is what lands on `main`. `.github/workflows/commit-lint.yml` validates `github.event.pull_request.title` with `scripts/check-pr-title.mjs` (title passed via env, never interpolated into the shell — it is attacker-controlled on fork PRs).

`scripts/generate-changelog.mjs` runs in `release.yml` after the version bump. It **promotes hand-written `## [Unreleased]` notes as-is** and only groups commit subjects when that section is empty — the changelog's hand-edited prose always wins over a generated commit dump. It also rewrites the link-reference block at the bottom of `CHANGELOG.md`. Both scripts are dependency-free `.mjs` (like `copy-skill.mjs`) so CI can run them without a build; their tests are `src/cli/conventional-commit.test.ts` and `src/cli/changelog.test.ts`.

### Where to add tests

New core logic goes in the corresponding `*.test.ts` file (example: `core/filter.ts` → `core/filter.test.ts`). `npm test` picks up every `src/**/*.test.ts` by glob. End-to-end CLI behavior (real subprocess spawning, sandboxed `HOME`/`CC_STORE_DIR`/`CC_PROJECTS_DIR`) is consolidated in `cli/integration.test.ts`.
