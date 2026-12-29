import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { estimateTokens } from "./analyze.js";
import { expandTilde } from "./utils.js";
import { slashEventId } from "./event-id.js";
import type {
  ContentBlock,
  InvocationOutcome,
  SessionLogEntry,
  SkillInvocationEvent,
  TextContent,
  ToolResult,
  ToolUse,
} from "./types.js";

// Directories a scan should never be pointed at, even if CC_PROJECTS_DIR asks
// for them. The real-world risk is low — the env var is set by the same user
// running the CLI, not an attacker — but rejecting these outright costs
// nothing and matches OSS best practice (#147).
const DISALLOWED_PROJECTS_DIRS = ["/etc", "/sys", "/proc", "/dev"];

/**
 * Resolve and validate a candidate CC_PROJECTS_DIR value: expands `~`,
 * normalizes to an absolute path, and rejects a handful of clearly
 * inappropriate system directories (#147).
 *
 * The disallowed-prefix check runs on the tilde-expanded string with
 * separators normalized to `/`, *before* `path.resolve` — on Windows,
 * `resolve("/etc")` yields a drive-relative `C:\etc`, which would never
 * match a literal `"/etc"` comparison and silently skip the check.
 * @throws {Error} if the resolved path is one of the disallowed roots.
 */
export function validateProjectsDir(raw: string): string {
  const expanded = expandTilde(raw);
  const normalized = expanded.replace(/\\/g, "/");
  const isDisallowed = DISALLOWED_PROJECTS_DIRS.some(
    (d) => normalized === d || normalized.startsWith(`${d}/`)
  );
  if (isDisallowed) {
    throw new Error(`CC_PROJECTS_DIR "${expanded}" is not allowed for security reasons`);
  }
  return resolve(expanded);
}

// Read at call time so tests and CLI can override via CC_PROJECTS_DIR at runtime (#38)
function getProjectsDir(): string {
  const raw = process.env.CC_PROJECTS_DIR ?? join(homedir(), ".claude", "projects");
  return validateProjectsDir(raw);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ─── Concurrency limiter ─────────────────────────────────────────────────────

/**
 * Map over `items` with at most `limit` promises in flight (#138).
 * Preserves input order in the result array.
 */
export async function mapWithLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const results: (R | undefined)[] = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      // biome-ignore lint/style/noNonNullAssertion: i is the pre-increment value of next, checked < items.length above, so items[i] is in bounds.
      results[i] = await fn(items[i]!);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results as R[];
}

// ─── JSONL file helpers ──────────────────────────────────────────────────────

// Entry `type` values used by Claude Code session logs. Kept permissive so a
// format change on the upstream side degrades gracefully rather than dropping
// every file.
const CLAUDE_ENTRY_TYPES = new Set([
  "message",
  "tool_result",
  "summary",
  "user",
  "assistant",
  "system",
]);

/**
 * Cheap heuristic that a `.jsonl` file is actually a Claude Code session log.
 * Only the first few non-empty lines are inspected, so unrelated JSONL files
 * that happen to live under `CC_PROJECTS_DIR` are skipped without being fully
 * read or mis-parsed as skill invocations (#171).
 */
export async function isClaudeSessionFile(filePath: string): Promise<boolean> {
  const stream = createReadStream(filePath, { encoding: "utf-8" });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    let checked = 0;
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (++checked > 5) break;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue; // tolerate a malformed leading line
      }
      if (!parsed || typeof parsed !== "object") continue;
      const obj = parsed as Record<string, unknown>;
      if (typeof obj.sessionId === "string") return true;
      if (typeof obj.type === "string" && CLAUDE_ENTRY_TYPES.has(obj.type)) return true;
      const message = obj.message;
      if (message && typeof message === "object" && "role" in message) return true;
    }
    return false;
  } finally {
    rl.close();
    stream.destroy();
  }
}

/**
 * Yield the entries of a JSONL file, skipping malformed lines. With `containing`,
 * lines without that text are skipped before the comparatively slow JSON.parse.
 */
export async function* readJsonlFile(
  filePath: string,
  containing?: string
): AsyncGenerator<SessionLogEntry> {
  const rl = createInterface({
    input: createReadStream(filePath, { encoding: "utf-8" }),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed || (containing && !trimmed.includes(containing))) continue;
    try {
      yield JSON.parse(trimmed) as SessionLogEntry;
    } catch {
      // skip malformed lines
    }
  }
}

/** How many session files to read in parallel (`CC_SCAN_CONCURRENCY`, default 8). */
export function scanConcurrency(): number {
  return Math.max(1, parseInt(process.env.CC_SCAN_CONCURRENCY ?? "8", 10) || 8);
}

/** One discovered Claude Code session file. */
export interface SessionFileInfo {
  path: string;
  /** File modification time in epoch ms (used by scan --resume, #165). */
  mtimeMs: number;
}

/** Recursively collect `.jsonl` files below `dir` (missing/unreadable directories yield nothing). */
async function collectJsonl(dir: string, out: SessionFileInfo[]): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectJsonl(full, out);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      try {
        out.push({ path: full, mtimeMs: (await stat(full)).mtimeMs });
      } catch {
        // skip unreadable files
      }
    }
  }
}

/**
 * List session files, optionally scoped to one session ID.
 *
 * Subagents log to their own files under `<sessionId>/subagents/`, next to the
 * main `<sessionId>.jsonl`, so those are listed too: a skill invoked inside a
 * subagent appears nowhere in the main file.
 *
 * Claude Code names session files `<sessionId>.jsonl`, so when a session
 * filter is given we skip unrelated files by name instead of reading every
 * session file (#188). If the naming convention ever changes and the filter
 * matches nothing, callers should fall back to an unscoped listing so the
 * post-read sessionId filter can still recover the session.
 */
export async function listSessionFiles(sessionId?: string): Promise<SessionFileInfo[]> {
  const files: SessionFileInfo[] = [];
  // A rejected (dangerous) CC_PROJECTS_DIR should be a loud, visible error —
  // not silently swallowed into "no session files found" (#147).
  const projectsDir = getProjectsDir();
  let projectDirs: string[];
  try {
    projectDirs = await readdir(projectsDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      process.stderr.write(
        `[cc-skill-trace] Warning: CC_PROJECTS_DIR "${projectsDir}" does not exist\n`
      );
    }
    return files;
  }
  for (const projectDir of projectDirs) {
    const projectPath = join(projectsDir, projectDir);
    try {
      const s = await stat(projectPath);
      if (!s.isDirectory()) continue;
      const sessionFiles = await readdir(projectPath, { withFileTypes: true });
      for (const dirent of sessionFiles) {
        const f = dirent.name;
        if (dirent.isDirectory()) {
          if (sessionId && f !== sessionId) continue;
          await collectJsonl(join(projectPath, f, "subagents"), files);
          continue;
        }
        if (!f.endsWith(".jsonl")) continue;
        if (sessionId && basename(f, ".jsonl") !== sessionId) continue;
        const full = join(projectPath, f);
        try {
          files.push({ path: full, mtimeMs: (await stat(full)).mtimeMs });
        } catch {
          // skip unreadable files
        }
      }
    } catch {
      // skip unreadable dirs
    }
  }
  return files;
}

// ─── Core extraction logic ───────────────────────────────────────────────────

/** Options for {@link extractInvocationsFromFile}. */
export interface ExtractOptions {
  /** Max stored length of triggerMessage (default 300) (#120). */
  triggerMaxLen?: number;
  /** When false, omit triggerMessage entirely (#74). */
  captureTriggerMessages?: boolean;
}

/** Concatenated text of a message, ignoring tool_result/tool_use/image blocks. */
function messageText(entry: SessionLogEntry): string {
  const content = entry.message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((b): b is TextContent => b.type === "text")
    .map((b) => b.text)
    .join(" ");
}

/** A `/name args` prompt, decoded from the markup Claude Code logs it as. */
interface SlashCommand {
  name: string;
  args?: string;
}

/**
 * Claude Code does not log a typed slash command verbatim, but as
 * `<command-name>/pdf</command-name>` + `<command-args>…</command-args>`
 * (2.0.x omits the leading slash).
 */
function parseSlashCommand(text: string): SlashCommand | undefined {
  const name = /<command-name>\s*\/?([^<]+?)\s*<\/command-name>/.exec(text)?.[1];
  if (!name) return undefined;
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1]?.trim();
  return { name, args: args || undefined };
}

/** Output of `/local` and `!bash` commands, which is logged with role "user" too. */
const COMMAND_OUTPUT_RE = /^\s*<(local-command-[a-z]+|bash-stdout|bash-stderr)>/;

/**
 * The prompt a user-role entry carries, or undefined when nobody typed it.
 *
 * Most user-role entries are not prompts: tool results, injected skill bodies
 * and other harness context (`isMeta`), compaction summaries and local command
 * output all share the role. Treating them as the trigger is what used to
 * leave `triggerMessage` empty whenever Claude ran any tool before the skill.
 */
function promptText(entry: SessionLogEntry): string | undefined {
  if (entry.message?.role !== "user" || entry.isMeta || entry.isCompactSummary) return undefined;
  const text = messageText(entry);
  if (!text.trim() || COMMAND_OUTPUT_RE.test(text)) return undefined;
  const slash = parseSlashCommand(text);
  return slash ? `/${slash.name}${slash.args ? ` ${slash.args}` : ""}` : text;
}

/** Do two entries belong to the same thread (main conversation, or the same subagent)? */
function sameThread(a: SessionLogEntry, b: SessionLogEntry): boolean {
  return Boolean(a.isSidechain) === Boolean(b.isSidechain) && a.agentId === b.agentId;
}

const SKILL_BODY_PREFIX = "Base directory for this skill:";

/**
 * The injected skill body that follows a slash-command prompt at `index`.
 * Built-in commands (`/clear`, `/model`, …) use the same `<command-name>`
 * markup but inject no skill, so this is what tells the two apart.
 */
function skillBodyAfter(entries: SessionLogEntry[], index: number): SessionLogEntry | undefined {
  for (const next of entries.slice(index + 1)) {
    if (!next.message) continue; // attachments, bookkeeping entries, …
    if (!next.isMeta) return undefined;
    if (next.invokedSkill || messageText(next).startsWith(SKILL_BODY_PREFIX)) return next;
  }
  return undefined;
}

/** What the Skill tool returns once the actual skill body is injected as a separate entry. */
function isSkillLaunchNotice(text: string): boolean {
  return /^Launching skill: \S+$/.test(text.trim());
}

/**
 * Extract all skill invocations from a single JSONL session file: `Skill` tool
 * calls made by Claude, and skills the user ran directly as a slash command
 * (which never go through the `Skill` tool).
 * For each invocation we also capture the prompt that preceded it
 * so we can show "why did this trigger".
 */
export async function extractInvocationsFromFile(
  filePath: string,
  opts: ExtractOptions = {}
): Promise<SkillInvocationEvent[]> {
  const maxLen = opts.triggerMaxLen ?? 300;
  const capture = opts.captureTriggerMessages ?? true;
  const events: SkillInvocationEvent[] = [];

  // Skip files that are not Claude Code session logs so a stray `.jsonl`
  // under CC_PROJECTS_DIR is not parsed as skill invocations (#171).
  if (!(await isClaudeSessionFile(filePath))) {
    if (process.env.CC_DEBUG) {
      process.stderr.write(`[cc-skill-trace] skipping non-session file: ${filePath}\n`);
    }
    return events;
  }

  const entries: SessionLogEntry[] = [];

  for await (const entry of readJsonlFile(filePath)) {
    entries.push(entry);
  }

  // The injected skill body names the Skill call it belongs to. Index them up
  // front: parallel calls interleave, so "the next entry" is not reliable.
  const bodyByToolUseId = new Map<string, SessionLogEntry>();
  for (const entry of entries) {
    if (entry.isMeta && entry.sourceToolUseID) bodyByToolUseId.set(entry.sourceToolUseID, entry);
  }

  for (let i = 0; i < entries.length; i++) {
    // biome-ignore lint/style/noNonNullAssertion: i is bounded by entries.length above.
    const entry = entries[i]!;
    if (!entry.message) continue;
    const msg = entry.message;

    if (msg.role === "user") {
      const prompt = promptText(entry);
      const slash = prompt === undefined ? undefined : parseSlashCommand(messageText(entry));
      const body = slash && skillBodyAfter(entries, i);
      if (!slash || !body) continue;
      const skillName = body.invokedSkill?.name ?? slash.name;
      events.push({
        id: slashEventId(skillName, entry.turnPromptId, entry.uuid ?? entry.timestamp),
        timestamp: entry.timestamp,
        sessionId: entry.sessionId ?? basename(filePath, ".jsonl"),
        skillName,
        skillArgs: slash.args,
        source: "user",
        triggerMessage: capture ? prompt?.slice(0, maxLen) : undefined,
        injectedTokens: estimateTokens(messageText(body)),
        cwd: entry.cwd,
        gitBranch: entry.gitBranch,
        recordedVia: "scan",
      });
      continue;
    }

    if (msg.role !== "assistant") continue;
    if (typeof msg.content === "string") continue;

    const skillCalls = (msg.content as ContentBlock[]).filter(
      (block): block is ToolUse => block.type === "tool_use" && block.name === "Skill"
    );
    if (skillCalls.length === 0) continue;

    // Find the most recent prompt before this entry
    let triggerMessage: string | undefined;
    for (let j = i - 1; j >= 0 && triggerMessage === undefined; j--) {
      // biome-ignore lint/style/noNonNullAssertion: j starts at i - 1 (i < entries.length from the outer loop) and only decreases while j >= 0, so it stays in bounds.
      const prev = entries[j]!;
      if (sameThread(prev, entry)) triggerMessage = promptText(prev)?.slice(0, maxLen);
    }

    for (const call of skillCalls) {
      const skillName = String(call.input.skill ?? call.input.name ?? "unknown");
      const skillArgs = call.input.args ? String(call.input.args) : undefined;

      // Detect user-invoked vs Claude auto-invoked.
      // Prefer the authoritative `user_invoked` flag if Claude Code recorded it
      // on the tool_use block or the entry — this matches how the real-time
      // hook-capture path determines `source`. Fall back to inferring from the
      // preceding message text only when the flag is absent (#177).
      const explicitUserInvoked =
        typeof call.user_invoked === "boolean"
          ? call.user_invoked
          : typeof entry.user_invoked === "boolean"
            ? entry.user_invoked
            : undefined;

      const bareSkillName = skillName.includes(":")
        ? (skillName.split(":").pop() ?? skillName)
        : skillName;
      const slashCmdRe = new RegExp(
        `^/(${escapeRegExp(skillName)}|${escapeRegExp(bareSkillName)})(\\s|$)`,
        "i"
      );
      const isUserInvoked =
        explicitUserInvoked ?? slashCmdRe.test(triggerMessage?.trimStart() ?? "");

      // Estimate injectedTokens from the injected skill body, or — for logs
      // that have no such entry — from the tool_result that follows this call (#34).
      const body = bodyByToolUseId.get(call.id);
      let injectedTokens = body ? estimateTokens(messageText(body)) : undefined;
      let outcome: InvocationOutcome | undefined;
      for (let j = i + 1; j < Math.min(i + 4, entries.length); j++) {
        // biome-ignore lint/style/noNonNullAssertion: j < Math.min(i + 4, entries.length) guarantees j is in bounds.
        const next = entries[j]!;
        if (!next.message) continue;
        if (next.message.role !== "user") break;
        const content = next.message.content;
        if (typeof content === "string") break;
        const result = (content as ContentBlock[]).find(
          (b): b is ToolResult => b.type === "tool_result" && b.tool_use_id === call.id
        );
        if (result) {
          const text =
            typeof result.content === "string"
              ? result.content
              : (result.content as Array<{ type: string; text?: string }>)
                  .filter((b) => b.type === "text")
                  .map((b) => b.text ?? "")
                  .join("");
          outcome = result.is_error ? "error" : "ok";
          if (
            injectedTokens === undefined &&
            text &&
            !result.is_error &&
            !isSkillLaunchNotice(text)
          )
            injectedTokens = estimateTokens(text);
          break;
        }
      }

      events.push({
        id: call.id,
        timestamp: entry.timestamp,
        sessionId: entry.sessionId ?? basename(filePath, ".jsonl"),
        skillName,
        skillArgs,
        source: isUserInvoked ? "user" : "claude",
        triggerMessage: capture ? triggerMessage : undefined,
        injectedTokens,
        cwd: entry.cwd,
        gitBranch: entry.gitBranch,
        recordedVia: "scan",
        outcome,
      });
    }
  }

  return events;
}

/** Options for {@link extractAllInvocations}. */
export interface ExtractAllOptions extends ExtractOptions {
  /** Only include events with timestamp >= this ISO string. */
  since?: string;
  /** Only include events from this session. */
  sessionId?: string;
  /** Only process session files modified after this epoch ms (scan --resume, #165). */
  modifiedAfterMs?: number;
  /** Restrict the scan to these files (used by scan --watch, #128). */
  files?: string[];
  /** Progress callback: (done, total, currentFile) (#140). */
  onProgress?: (done: number, total: number, file?: string) => void;
}

/**
 * Scan all Claude Code session files and return skill invocation events.
 * Processes files with a concurrency limit to avoid overwhelming the OS.
 */
export async function extractAllInvocations(
  opts: ExtractAllOptions = {}
): Promise<SkillInvocationEvent[]> {
  let fileInfos = await listSessionFiles(opts.sessionId);
  // Fallback: if a session filter matched no files by name (e.g. Claude Code's
  // file-naming convention changed), scan everything so the post-read sessionId
  // filter below can still recover the session. (#188)
  if (opts.sessionId && fileInfos.length === 0) {
    fileInfos = await listSessionFiles();
  }
  if (opts.modifiedAfterMs != null) {
    const modifiedAfterMs = opts.modifiedAfterMs;
    fileInfos = fileInfos.filter((f) => f.mtimeMs > modifiedAfterMs);
  }
  let files = fileInfos.map((f) => f.path);
  if (opts.files) {
    const allow = new Set(opts.files);
    files = files.filter((f) => allow.has(f));
  }
  const allEvents: SkillInvocationEvent[] = [];
  let done = 0;

  await mapWithLimit(files, scanConcurrency(), async (file) => {
    try {
      const events = await extractInvocationsFromFile(file, opts);
      for (const ev of events) {
        if (opts.since && ev.timestamp < opts.since) continue;
        if (opts.sessionId && ev.sessionId !== opts.sessionId) continue;
        allEvents.push(ev);
      }
    } catch {
      // skip unreadable files
    }
    opts.onProgress?.(++done, files.length, file);
  });

  return allEvents.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

/** Newest mtime among the given session files (helper for scan --resume, #165). */
export function newestMtimeMs(files: SessionFileInfo[]): number {
  return files.reduce((max, f) => Math.max(max, f.mtimeMs), 0);
}
