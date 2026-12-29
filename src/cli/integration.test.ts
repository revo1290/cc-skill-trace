// End-to-end CLI tests: spawn the real CLI entry point as a subprocess against
// a fully sandboxed HOME / event store / fake session-log directory, so we
// exercise the actual command wiring (commander options, file I/O, hook
// payload handling) rather than individual functions in isolation (#17, #58, #61).
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile, readFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

// Resolved up front so subprocesses can run from another cwd.
const TSX = import.meta.resolve("tsx/esm");
const CLI_ENTRY = fileURLToPath(new URL("./index.ts", import.meta.url));

function jsonl(entries: object[]): string {
  return `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`;
}

describe("CLI integration", () => {
  let home: string;
  let store: string;
  let projects: string;
  let env: NodeJS.ProcessEnv;

  before(async () => {
    const root = await mkdtemp(join(tmpdir(), "cc-skill-trace-cli-test-"));
    home = join(root, "home");
    store = join(root, "store");
    projects = join(root, "projects", "fake-project");
    await mkdir(home, { recursive: true });
    await mkdir(store, { recursive: true });
    await mkdir(projects, { recursive: true });
    env = {
      ...process.env,
      // node:os homedir() reads $HOME on POSIX but %USERPROFILE% on Windows —
      // set both so the sandbox actually redirects ~/.claude on every platform.
      HOME: home,
      USERPROFILE: home,
      CC_STORE_DIR: store,
      CC_PROJECTS_DIR: join(root, "projects"),
      NO_COLOR: "1",
    };
  });

  after(async () => {
    await rm(join(home, ".."), { recursive: true, force: true });
  });

  function run(args: string[], input?: string): string {
    return execFileSync("node", ["--import", "tsx/esm", CLI_ENTRY, ...args], {
      env, encoding: "utf-8", input: input ?? "", timeout: 15_000,
    });
  }

  it("show prints the empty-state hint when no events exist", () => {
    const out = run(["show"]);
    assert.ok(out.includes("No events yet"));
  });

  it("install registers hooks and the skill under the sandboxed HOME", () => {
    const out = run(["install"]);
    assert.ok(out.includes("PreToolUse hook installed"));
    assert.ok(out.includes("PostToolUse hook installed"));
    assert.ok(out.includes("Skill installed"));
  });

  it("install --check exits 0 once hooks and skill are present", () => {
    // Throws (non-zero exit) if this fails — reaching here is the assertion.
    run(["install", "--check"]);
  });

  it("re-running install does not duplicate the hook entry (#136)", async () => {
    const out = run(["install"]);
    assert.ok(out.includes("PreToolUse hook already registered"));
    const settingsPath = join(home, ".claude", "settings.json");
    const settings = JSON.parse(await readFile(settingsPath, "utf-8"));
    const preCount = settings.hooks.PreToolUse.filter((h) =>
      JSON.stringify(h).includes("cc-skill-trace"),
    ).length;
    assert.equal(preCount, 1, "PreToolUse must contain exactly one cc-skill-trace entry");
  });

  it("hook-capture appends a PreToolUse event and dedups an immediate repeat (#70)", () => {
    const payload = JSON.stringify({
      session_id: "live-sess", tool_name: "Skill",
      tool_input: { skill: "pdf" }, user_invoked: false,
      cwd: "/repo", git_branch: "main",
    });
    const out1 = run(["hook-capture"], payload);
    assert.equal(out1, "{}");
    run(["hook-capture"], payload); // immediate duplicate — must be suppressed

    const json = JSON.parse(run(["show", "--json", "--session", "live-sess"]));
    assert.equal(json.length, 1);
    assert.equal(json[0].skillName, "pdf");
    assert.equal(json[0].recordedVia, "hook");
  });

  it("hook-capture --post marks the outcome on the matching event (#144)", () => {
    const post = JSON.stringify({
      session_id: "live-sess", tool_name: "Skill",
      tool_input: { skill: "pdf" }, tool_response: { is_error: false },
    });
    run(["hook-capture", "--post"], post);
    const [ev] = JSON.parse(run(["show", "--json", "--session", "live-sess"]));
    assert.equal(ev.outcome, "ok");
    assert.ok(typeof ev.durationMs === "number");
  });

  it("hook-capture never throws on malformed stdin", () => {
    const out = run(["hook-capture"], "NOT JSON AT ALL");
    assert.equal(out, "{}");
  });

  it("scan backfills events from a fabricated session log", async () => {
    await writeFile(join(projects, "sess1.jsonl"), jsonl([
      { type: "message", timestamp: "2026-01-05T09:00:00.000Z", sessionId: "sess1", message: { role: "user", content: "help me commit" } },
      { type: "message", timestamp: "2026-01-05T09:00:01.000Z", sessionId: "sess1", message: { role: "assistant", content: [{ type: "tool_use", id: "tu-1", name: "Skill", input: { skill: "commit" } }] } },
    ]));
    const out = run(["scan"]);
    assert.ok(out.includes("Imported 1 new invocations"));
  });

  it("scan is idempotent — re-scanning imports zero new events", () => {
    const out = run(["scan"]);
    assert.ok(out.includes("Imported 0 new invocations"));
    assert.ok(out.includes("enriched 0 existing"));
  });

  it("scan enriches an existing hook-captured event with triggerMessage and an upgraded source instead of duplicating it (#223)", async () => {
    // 1. Real-time hook capture: no triggerMessage available (never delivered
    //    with PreToolUse), and source defaults to "claude" since nothing in
    //    the payload indicates an explicit invocation.
    const out1 = run(["hook-capture"], JSON.stringify({
      session_id: "enrich-sess", tool_name: "Skill",
      tool_input: { skill: "release" }, user_invoked: false,
    }));
    assert.equal(out1, "{}");
    // Captured right after the hook-capture process returns so it lands well
    // inside the (5s) hook/scan dedup window around the hook's own timestamp.
    const preTs = new Date().toISOString();

    // 2. scan reads the full session log for the SAME invocation: it has the
    //    preceding user message (triggerMessage) and an explicit user_invoked
    //    flag (stronger source evidence). The assistant message timestamp is
    //    close to "now" so it falls inside the hook/scan dedup window and is
    //    recognised as the same invocation rather than a new one.
    await writeFile(join(projects, "enrich-sess.jsonl"), jsonl([
      { type: "message", timestamp: preTs, sessionId: "enrich-sess", message: { role: "user", content: "/release please" } },
      { type: "message", timestamp: preTs, sessionId: "enrich-sess", message: { role: "assistant", content: [{ type: "tool_use", id: "tu-enrich", name: "Skill", input: { skill: "release" }, user_invoked: true }] } },
    ]));

    const out2 = run(["scan"]);
    assert.ok(out2.includes("Imported 0 new invocations"), "the matched candidate must not be stored as a second row");
    assert.ok(out2.includes("enriched 1 existing"));

    const events = JSON.parse(run(["show", "--json", "--session", "enrich-sess"]));
    assert.equal(events.length, 1, "still exactly one event for this invocation, not a duplicate");
    const [ev] = events;
    assert.equal(ev.recordedVia, "hook", "the original hook-captured row is kept, patched in place");
    assert.equal(ev.triggerMessage, "/release please");
    assert.equal(ev.source, "user");
  });

  it("stats renders daily activity for the combined event set", () => {
    const out = run(["stats"]);
    assert.ok(out.includes("Daily activity"));
  });

  it("list-skills lists every distinct skill name seen so far", () => {
    const out = run(["list-skills"]);
    assert.ok(out.includes("pdf"));
    assert.ok(out.includes("commit"));
  });

  it("export --format json round-trips valid JSON", () => {
    const out = run(["export", "--format", "json"]);
    const events = JSON.parse(out);
    assert.ok(Array.isArray(events));
    assert.ok(events.length >= 2);
  });

  it("export --format csv includes a UTF-8 BOM by default", () => {
    const out = run(["export", "--format", "csv"]);
    assert.equal(out.charCodeAt(0), 0xfeff);
  });

  it("check --max-auto-rate exits non-zero when the threshold is exceeded", () => {
    assert.throws(() => run(["check", "--max-auto-rate", "0"]));
  });

  it("check --max-auto-rate exits zero when within threshold", () => {
    run(["check", "--max-auto-rate", "100"]); // throws on failure
  });

  it("tag adds a label to an event by ID, retrievable via --tag filter", () => {
    const [ev] = JSON.parse(run(["show", "--json", "--skill", "commit"]));
    run(["tag", ev.id, "--add", "reviewed"]);
    const tagged = JSON.parse(run(["show", "--json", "--tag", "reviewed"]));
    assert.equal(tagged.length, 1);
    assert.equal(tagged[0].id, ev.id);
  });

  it("doctor reports a healthy store", () => {
    const out = run(["doctor"]);
    assert.ok(out.includes("event store healthy") || out.includes("All checks passed"));
  });

  it("uninstall removes only cc-skill-trace hooks and preserves a third-party hook (#129)", async () => {
    const settingsPath = join(home, ".claude", "settings.json");
    const current = JSON.parse(await readFile(settingsPath, "utf-8"));
    current.hooks.PreToolUse.push({
      matcher: "Bash",
      hooks: [{ type: "command", command: "some-other-tool --check" }],
    });
    await writeFile(settingsPath, JSON.stringify(current, null, 2), "utf-8");

    run(["uninstall", "--force"]);

    const after = JSON.parse(await readFile(settingsPath, "utf-8"));
    const commands = JSON.stringify(after.hooks.PreToolUse);
    assert.ok(!commands.includes("cc-skill-trace"));
    assert.ok(commands.includes("some-other-tool --check"));
  });
});

describe("slash-command capture (UserPromptExpansion)", () => {
  let root: string;
  let env: NodeJS.ProcessEnv;
  let settingsPath: string;

  before(async () => {
    root = await mkdtemp(join(tmpdir(), "cc-skill-trace-slash-test-"));
    settingsPath = join(root, ".claude", "settings.json");
    await mkdir(join(root, "bin"), { recursive: true });
    await mkdir(join(root, "projects", "p"), { recursive: true });
    env = {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      CC_STORE_DIR: join(root, "store"),
      CC_PROJECTS_DIR: join(root, "projects"),
      NO_COLOR: "1",
    };
    // Windows spells it "Path"; assigning a second key would leave both.
    const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
    env[pathKey] = `${join(root, "bin")}${delimiter}${env[pathKey]}`;
  });

  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** Put a `claude` that only knows how to print its version first on PATH. */
  async function fakeClaude(version: string) {
    await writeFile(join(root, "bin", "claude"), `#!/bin/sh\necho "${version} (Claude Code)"\n`, { mode: 0o755 });
    await writeFile(join(root, "bin", "claude.cmd"), `@echo ${version} (Claude Code)\r\n`);
  }

  function run(args: string[], input = "", cwd?: string): string {
    return execFileSync("node", ["--import", TSX, CLI_ENTRY, ...args], {
      env, cwd, encoding: "utf-8", input, timeout: 15_000,
    });
  }

  const hooks = async () => JSON.parse(await readFile(settingsPath, "utf-8")).hooks;

  it("never writes the hook for a Claude Code version that would drop the whole settings file", async () => {
    await fakeClaude("2.1.100");
    const out = run(["install"]);
    assert.ok(out.includes("Skipped the UserPromptExpansion hook"));
    assert.deepEqual(Object.keys(await hooks()).sort(), ["PostToolUse", "PreToolUse"]);
    run(["install", "--check"]); // complete for this version — throws otherwise
  });

  it("adds it on re-install once Claude Code supports it, and doctor points that out", async () => {
    await fakeClaude("2.1.110");
    assert.ok(run(["doctor"]).includes("UserPromptExpansion hook not registered"));
    assert.throws(() => run(["install", "--check"]));
    run(["install"]);
    assert.equal((await hooks()).UserPromptExpansion.length, 1);
    run(["install", "--check"]);
  });

  it("doctor fails if Claude Code is then downgraded, and uninstall leaves no trace of the key", async () => {
    await fakeClaude("2.1.63");
    assert.throws(
      () => run(["doctor"]),
      (err: { stdout?: string }) => Boolean(err.stdout?.includes("ignore all of"))
    );
    run(["uninstall", "--force"]);
    assert.ok(!("UserPromptExpansion" in (await hooks())));
  });

  it("never writes it to shared project settings", async () => {
    await fakeClaude("2.1.358");
    const cwd = join(root, "projects", "p");
    run(["install", "--project"], "", cwd);
    const settings = JSON.parse(await readFile(join(cwd, ".claude", "settings.json"), "utf-8"));
    assert.ok(!("UserPromptExpansion" in settings.hooks));
  });

  it("captures a slash command and the tool calls after it, and scan recognises them by ID", async () => {
    const common = { session_id: "s", cwd: "/repo", prompt_id: "p1" };
    run(["hook-capture"], JSON.stringify({
      ...common, hook_event_name: "UserPromptExpansion", expansion_type: "slash_command",
      command_name: "pdf", command_args: "a.pdf",
    }));
    run(["hook-capture"], JSON.stringify({
      ...common, hook_event_name: "UserPromptExpansion", expansion_type: "mcp_prompt", command_name: "mcp",
    }));
    const tool = { ...common, tool_name: "Skill", tool_input: { skill: "pdf", args: "a.pdf" }, tool_use_id: "toolu_1" };
    run(["hook-capture"], JSON.stringify({ ...tool, hook_event_name: "PreToolUse" }));
    run(["hook-capture", "--post"], JSON.stringify({
      ...tool, hook_event_name: "PostToolUse", tool_response: { success: false },
    }));

    const show = () => JSON.parse(run(["show", "--json"]));
    const summary = (events: Array<Record<string, unknown>>) =>
      events.map((e) => [e.id, e.source, e.outcome]).sort();
    const expected = [["slash_p1_pdf", "user", undefined], ["toolu_1", "claude", "error"]];
    assert.deepEqual(summary(show()), expected);

    // Same invocations in the session log, hours off the hook's clock: only the IDs can match them.
    const at = { timestamp: "2026-01-01T00:00:00.000Z", sessionId: "s", gitBranch: "main" };
    await writeFile(join(root, "projects", "p", "s.jsonl"), jsonl([
      { ...at, type: "user", uuid: "u1", turnPromptId: "p1", message: { role: "user", content: "<command-name>/pdf</command-name>\n<command-args>a.pdf</command-args>" } },
      { ...at, type: "user", isMeta: true, invokedSkill: { name: "pdf" }, message: { role: "user", content: [{ type: "text", text: "body" }] } },
      { ...at, type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "Skill", input: { skill: "pdf", args: "a.pdf" } }] } },
    ]));
    assert.ok(run(["scan"]).includes("Imported 0 new invocations (2 already stored), enriched 2 existing"));
    const events = show();
    assert.ok(events.every((e: { gitBranch?: string; triggerMessage?: string }) =>
      e.gitBranch === "main" && e.triggerMessage === "/pdf a.pdf"));

    // The published schema forbids unknown properties, so it has to list every field we write.
    const schemaUrl = new URL("../../schemas/skill-invocation-event.schema.json", import.meta.url);
    const { properties } = JSON.parse(await readFile(schemaUrl, "utf-8"));
    for (const key of events.flatMap(Object.keys)) assert.ok(key in properties, `schema lacks "${key}"`);
  });
});

describe("hook-capture cross-process concurrency (#161)", () => {
  // appendEvent uses fs.appendFile (O_APPEND), which POSIX guarantees is
  // atomic for writes below PIPE_BUF — this stress test spawns many real
  // `hook-capture` *processes* concurrently (not just concurrent promises in
  // one process) to verify that guarantee holds in practice: every event
  // survives and events.jsonl parses cleanly with no torn/interleaved lines.
  it("N concurrent hook-capture processes each append exactly one clean event", async () => {
    const root = await mkdtemp(join(tmpdir(), "cc-skill-trace-concurrency-test-"));
    const store = join(root, "store");
    await mkdir(store, { recursive: true });
    const env = { ...process.env, CC_STORE_DIR: store, NO_COLOR: "1" };

    const N = 15;
    const runOne = (i: number) =>
      new Promise<void>((resolvePromise, reject) => {
        const child = spawn("node", ["--import", "tsx/esm", CLI_ENTRY, "hook-capture"], { env });
        const payload = JSON.stringify({
          session_id: `concurrent-sess-${i}`,
          tool_name: "Skill",
          tool_input: { skill: `skill-${i}` },
          user_invoked: false,
        });
        child.stdin.end(payload);
        child.on("error", reject);
        child.on("exit", (code) => (code === 0 ? resolvePromise() : reject(new Error(`exit ${code}`))));
      });

    await Promise.all(Array.from({ length: N }, (_, i) => runOne(i)));

    const raw = await readFile(join(store, "events.jsonl"), "utf-8");
    const lines = raw.split("\n").filter((l) => l.trim());
    assert.equal(lines.length, N, "every process's event must be present with no torn/lost lines");
    const parsed = lines.map((l) => JSON.parse(l)); // throws if any line is corrupted/interleaved
    const sessions = new Set(parsed.map((e) => e.sessionId));
    assert.equal(sessions.size, N, "each event must be distinct — no duplicates or overwrites");

    await rm(root, { recursive: true, force: true });
  });

  // Recording an outcome rewrites the file, so it used to drop events and outcomes
  // that other hook processes wrote between its read and its rename.
  it("loses nothing when PreToolUse and PostToolUse hooks run at the same time", async () => {
    const root = await mkdtemp(join(tmpdir(), "cc-skill-trace-concurrency-test-"));
    const env = { ...process.env, CC_STORE_DIR: root, NO_COLOR: "1" };
    const N = 8;
    const hook = (id: number, ...args: string[]) =>
      new Promise<void>((resolvePromise, reject) => {
        const child = spawn("node", ["--import", "tsx/esm", CLI_ENTRY, "hook-capture", ...args], { env });
        child.stdin.end(JSON.stringify({
          session_id: "s", tool_name: "Skill", tool_input: { skill: `k${id}` }, tool_use_id: `toolu_${id}`,
        }));
        child.on("error", reject);
        child.on("exit", (code) => (code === 0 ? resolvePromise() : reject(new Error(`exit ${code}`))));
      });
    const ids = Array.from({ length: N }, (_, i) => i);
    const seed = ids.map((i) => JSON.stringify({
      id: `toolu_${i}`, timestamp: new Date().toISOString(), sessionId: "s", skillName: `k${i}`, source: "claude",
    }));
    await writeFile(join(root, "events.jsonl"), `${seed.join("\n")}\n`);

    await Promise.all(ids.flatMap((i) => [hook(i, "--post"), hook(i + N)]));

    const events = (await readFile(join(root, "events.jsonl"), "utf-8")).trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(new Set(events.map((e) => e.id)).size, 2 * N, "every event must survive");
    assert.equal(events.filter((e) => e.outcome === "ok").length, N, "every outcome must survive");
    await rm(root, { recursive: true, force: true });
  });
});

describe("multi-provider install/hook-capture (#v3-multi-provider)", () => {
  let home: string;
  let store: string;
  let env: NodeJS.ProcessEnv;

  before(async () => {
    const root = await mkdtemp(join(tmpdir(), "cc-skill-trace-provider-cli-test-"));
    home = join(root, "home");
    store = join(root, "store");
    await mkdir(home, { recursive: true });
    await mkdir(store, { recursive: true });
    env = { ...process.env, HOME: home, USERPROFILE: home, CC_STORE_DIR: store, NO_COLOR: "1" };
  });

  after(async () => {
    await rm(join(home, ".."), { recursive: true, force: true });
  });

  function run(args: string[], input?: string): string {
    return execFileSync("node", ["--import", "tsx/esm", CLI_ENTRY, ...args], {
      env, encoding: "utf-8", input: input ?? "", timeout: 15_000,
    });
  }

  it("install --provider codex writes a wildcard-matcher hook to ~/.codex/hooks.json", async () => {
    const out = run(["install", "--provider", "codex"]);
    assert.ok(out.includes("best-effort"));
    assert.ok(out.includes("PreToolUse hook installed"));
    const hooksPath = join(home, ".codex", "hooks.json");
    const settings = JSON.parse(await readFile(hooksPath, "utf-8"));
    assert.equal(settings.hooks.PreToolUse[0].matcher, "*");
    assert.ok(settings.hooks.PreToolUse[0].hooks[0].command.includes("--provider codex"));
    // The claude-code settings file must be untouched by a codex install.
    await assert.rejects(readFile(join(home, ".claude", "settings.json"), "utf-8"));
  });

  it("hook-capture --provider codex detects a skill invocation via a SKILL.md path match", async () => {
    const skillDir = join(home, ".codex", "skills", "github");
    await mkdir(skillDir, { recursive: true });
    const skillPath = join(skillDir, "SKILL.md");
    await writeFile(skillPath, "---\nname: github\ndescription: Work with GitHub\n---\n");

    const payload = JSON.stringify({
      session_id: "codex-sess-1",
      cwd: "/repo",
      tool_name: "Bash",
      tool_input: { command: `sed -n '1,220p' ${skillPath}` },
    });
    const out = run(["hook-capture", "--provider", "codex"], payload);
    assert.equal(out, "{}");

    const raw = await readFile(join(store, "events.jsonl"), "utf-8");
    const events = raw
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
    const ev = events.find((e) => e.sessionId === "codex-sess-1");
    assert.ok(ev, "expected an event for codex-sess-1");
    assert.equal(ev.skillName, "github");
    assert.equal(ev.provider, "codex");
    assert.equal(ev.recordedVia, "hook");
    assert.equal(ev.source, "claude");
  });

  it("hook-capture --provider copilot parses the camelCase payload shape", async () => {
    const skillDir = join(home, ".copilot", "skills", "pdf");
    await mkdir(skillDir, { recursive: true });
    const skillPath = join(skillDir, "SKILL.md");
    await writeFile(skillPath, "---\nname: pdf\ndescription: Extract PDF text\n---\n");

    const payload = JSON.stringify({
      sessionId: "copilot-sess-1",
      cwd: "/repo",
      toolName: "shell",
      toolArgs: { command: `cat ${skillPath}` },
    });
    const out = run(["hook-capture", "--provider", "copilot"], payload);
    assert.equal(out, "{}");

    const raw = await readFile(join(store, "events.jsonl"), "utf-8");
    const events = raw
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
    const ev = events.find((e) => e.sessionId === "copilot-sess-1");
    assert.ok(ev, "expected an event for copilot-sess-1");
    assert.equal(ev.skillName, "pdf");
    assert.equal(ev.provider, "copilot");
  });

  it("hook-capture --provider codex is a no-op when the tool call references no known skill", async () => {
    const before = await readFile(join(store, "events.jsonl"), "utf-8");
    const payload = JSON.stringify({
      session_id: "codex-sess-unrelated",
      tool_name: "Bash",
      tool_input: { command: "ls -la" },
    });
    run(["hook-capture", "--provider", "codex"], payload);
    const after = await readFile(join(store, "events.jsonl"), "utf-8");
    assert.equal(before, after, "an unrelated tool call must not append an event");
  });

  it("uninstall --provider codex removes only the codex hook file's entry", async () => {
    const out = run(["uninstall", "--provider", "codex", "--force"]);
    assert.ok(out.includes("removed from"));
    const settings = JSON.parse(await readFile(join(home, ".codex", "hooks.json"), "utf-8"));
    assert.equal((settings.hooks.PreToolUse ?? []).length, 0);
  });
});

describe("scan --all-providers (#227)", () => {
  let home: string;
  let store: string;
  let projects: string;
  let env: NodeJS.ProcessEnv;
  const oldCodexMtime = new Date("2020-01-01T00:00:00.000Z");

  before(async () => {
    const root = await mkdtemp(join(tmpdir(), "cc-skill-trace-scan-all-test-"));
    home = join(root, "home");
    store = join(root, "store");
    projects = join(root, "projects", "fake-project");
    await mkdir(home, { recursive: true });
    await mkdir(store, { recursive: true });
    await mkdir(projects, { recursive: true });
    env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CC_STORE_DIR: store,
      CC_PROJECTS_DIR: join(root, "projects"),
      NO_COLOR: "1",
    };

    // Claude Code fixture: one Skill tool_use in a fabricated session log.
    await writeFile(
      join(projects, "sess1.jsonl"),
      jsonl([
        {
          type: "message",
          timestamp: "2026-01-05T09:00:00.000Z",
          sessionId: "cc-sess1",
          message: { role: "user", content: "help me commit" },
        },
        {
          type: "message",
          timestamp: "2026-01-05T09:00:01.000Z",
          sessionId: "cc-sess1",
          message: {
            role: "assistant",
            content: [{ type: "tool_use", id: "tu-1", name: "Skill", input: { skill: "commit" } }],
          },
        },
      ])
    );

    // Codex fixture: an installed skill + a rollout file referencing its SKILL.md path.
    // The rollout file's mtime is pinned to the past so a later test can add a *new*
    // rollout file and prove --resume only picks up files newer than the saved cursor.
    const codexSkillDir = join(home, ".codex", "skills", "github");
    await mkdir(codexSkillDir, { recursive: true });
    const codexSkillPath = join(codexSkillDir, "SKILL.md");
    await writeFile(codexSkillPath, "---\nname: github\ndescription: Work with GitHub\n---\n");

    const codexSessDir = join(home, ".codex", "sessions", "2020", "01", "01");
    await mkdir(codexSessDir, { recursive: true });
    const codexRolloutPath = join(codexSessDir, "rollout-2020-01-01T00-00-00-uuid1.jsonl");
    await writeFile(
      codexRolloutPath,
      jsonl([
        { type: "session_meta", payload: { id: "codex-sess1", cwd: "/repo" } },
        {
          type: "response_item",
          timestamp: "2020-01-01T00:00:36.000Z",
          payload: {
            type: "function_call",
            name: "exec_command",
            call_id: "call_1",
            arguments: JSON.stringify({ cmd: `sed -n '1,220p' ${codexSkillPath}` }),
          },
        },
      ])
    );
    await utimes(codexRolloutPath, oldCodexMtime, oldCodexMtime);

    // Copilot fixture: a skill is installed, but copilot has no scannable session-log
    // format — this proves --all-providers skips it silently rather than erroring.
    const copilotSkillDir = join(home, ".copilot", "skills", "pdf");
    await mkdir(copilotSkillDir, { recursive: true });
    await writeFile(join(copilotSkillDir, "SKILL.md"), "---\nname: pdf\ndescription: PDF tools\n---\n");
  });

  after(async () => {
    await rm(join(home, ".."), { recursive: true, force: true });
  });

  function run(args: string[], input?: string): string {
    return execFileSync("node", ["--import", "tsx/esm", CLI_ENTRY, ...args], {
      env, encoding: "utf-8", input: input ?? "", timeout: 15_000,
    });
  }

  it("rejects --all-providers combined with --provider", () => {
    assert.throws(() => run(["scan", "--all-providers", "--provider", "codex"]));
  });

  it("rejects --all-providers combined with --watch", () => {
    assert.throws(() => run(["scan", "--all-providers", "--watch"]));
  });

  it("--help lists the --all-providers flag", () => {
    const out = run(["scan", "--help"]);
    assert.ok(out.includes("--all-providers"));
  });

  it("scans every scan-capable provider and prints a per-provider summary line, skipping copilot", async () => {
    const out = run(["scan", "--all-providers"]);
    assert.ok(out.includes("claude-code: Imported 1 new invocations"), out);
    assert.ok(out.includes("codex: Imported 1 new invocations"), out);
    assert.ok(!out.includes("copilot"), "copilot has no session logs to scan and must be skipped silently");

    const raw = await readFile(join(store, "events.jsonl"), "utf-8");
    const events = raw
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
    // A missing `provider` field on a stored event always means claude-code (#v3-multi-provider).
    const providers = events.map((e) => e.provider ?? "claude-code").sort();
    assert.deepEqual(providers, ["claude-code", "codex"]);
  });

  it("is idempotent — re-running --all-providers imports zero new events for every provider", () => {
    const out = run(["scan", "--all-providers"]);
    assert.ok(out.includes("claude-code: Imported 0 new invocations"), out);
    assert.ok(out.includes("codex: Imported 0 new invocations"), out);
  });

  it("--resume tracks an independent cursor per provider", async () => {
    // Add a *new* codex rollout file only — claude-code gets nothing new — then
    // verify --resume correctly attributes the new invocation to codex alone,
    // proving lastScanMtimeMs (claude-code) and lastScanMtimeMsByProvider.codex
    // are read/written independently in the --all-providers loop.
    const skillDir = join(home, ".codex", "skills", "github");
    const skillPath = join(skillDir, "SKILL.md");
    const codexSessDir = join(home, ".codex", "sessions", "2026", "01", "05");
    await mkdir(codexSessDir, { recursive: true });
    await writeFile(
      join(codexSessDir, "rollout-2026-01-05T00-00-00-uuid2.jsonl"),
      jsonl([
        { type: "session_meta", payload: { id: "codex-sess2", cwd: "/repo" } },
        {
          type: "response_item",
          timestamp: "2026-01-05T00:00:36.000Z",
          payload: {
            type: "function_call",
            name: "exec_command",
            call_id: "call_2",
            arguments: JSON.stringify({ cmd: `sed -n '1,220p' ${skillPath}` }),
          },
        },
      ])
    );

    const out = run(["scan", "--all-providers", "--resume"]);
    // claude-code has no file newer than its cursor, so nothing is scanned at all
    // (not just zero *new* events) — matches runScanOnce's "No invocations found" branch.
    assert.ok(out.includes("claude-code: No invocations found."), out);
    assert.ok(out.includes("codex: Imported 1 new invocations"), out);

    const state = JSON.parse(await readFile(join(store, "state.json"), "utf-8"));
    assert.ok(typeof state.lastScanMtimeMs === "number");
    assert.ok(typeof state.lastScanMtimeMsByProvider?.codex === "number");
    assert.ok(
      state.lastScanMtimeMsByProvider.codex > oldCodexMtime.getTime(),
      "codex cursor must advance past the pinned old rollout file's mtime"
    );
  });
});

describe("unused", () => {
  let root: string;
  let env: NodeJS.ProcessEnv;

  before(async () => {
    root = await mkdtemp(join(tmpdir(), "cc-skill-trace-unused-cli-"));
    const project = join(root, "projects", "fake-project");
    await mkdir(join(root, "home"), { recursive: true });
    await mkdir(project, { recursive: true });
    await mkdir(join(root, "store"), { recursive: true });
    env = {
      ...process.env,
      HOME: join(root, "home"),
      USERPROFILE: join(root, "home"),
      CC_STORE_DIR: join(root, "store"),
      CC_PROJECTS_DIR: join(root, "projects"),
      NO_COLOR: "1",
    };
    const base = { sessionId: "s1", cwd: "/repo", timestamp: "2026-12-01T10:00:00.000Z" };
    await writeFile(join(project, "s1.jsonl"), jsonl([
      { type: "user", message: { role: "user", content: "please commit" }, uuid: "u1", ...base },
      {
        type: "attachment", uuid: "a1", ...base,
        attachment: {
          type: "skill_listing", skillCount: 4, isInitial: true,
          content: "- commit: Commits.\n- forked: Runs in a fork.\n- idle: Never used.\n- pp:gamma: Plugin skill.",
          names: ["commit", "forked", "idle", "pp:gamma"],
        },
      },
      {
        type: "assistant", uuid: "b1", ...base,
        message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Skill", input: { skill: "commit" } }] },
      },
    ]));
    // Known only to the hook: `context: fork` skills can't be recognised in the logs.
    await writeFile(join(root, "store", "events.jsonl"), jsonl([
      { v: 3, id: "h1", timestamp: base.timestamp, sessionId: "s1", skillName: "forked", source: "user", cwd: "/repo", recordedVia: "hook" },
    ]));
  });

  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function run(...args: string[]): string {
    return execFileSync("node", ["--import", "tsx/esm", CLI_ENTRY, "unused", ...args], {
      env, encoding: "utf-8", input: "", timeout: 15_000, stdio: ["pipe", "pipe", "ignore"],
    });
  }

  it("combines session logs and the event store without writing to it", async () => {
    const storeFile = join(root, "store", "events.jsonl");
    const storeBefore = await readFile(storeFile, "utf-8");
    const report = JSON.parse(run("--json"));
    assert.deepEqual(report.neverFired.map((s) => s.name).sort(), ["idle", "pp:gamma"]);
    assert.deepEqual(report.manualOnly.map((s) => s.name), ["forked"]);
    assert.equal(await readFile(storeFile, "utf-8"), storeBefore);
  });

  it("--overrides prints a valid settings snippet", () => {
    assert.deepEqual(JSON.parse(run("--overrides")), {
      skillOverrides: { forked: "user-invocable-only", idle: "user-invocable-only" },
    });
  });

  it("--since and --cwd narrow down the sessions", () => {
    assert.equal(JSON.parse(run("--json", "--since", "2026-12-02")).sessions, 0);
    assert.equal(JSON.parse(run("--json", "--cwd", "/elsewhere")).sessions, 0);
    assert.equal(JSON.parse(run("--json", "--cwd", "/repo")).sessions, 1);
  });
});

describe("merge command (#226)", () => {
  // Own sandbox, independent of the shared "CLI integration" store above —
  // merge reads its sources from explicit file paths, not CC_STORE_DIR.
  let root: string;
  let env: NodeJS.ProcessEnv;

  before(async () => {
    root = await mkdtemp(join(tmpdir(), "cc-skill-trace-merge-test-"));
    const home = join(root, "home");
    await mkdir(home, { recursive: true });
    env = { ...process.env, HOME: home, USERPROFILE: home, NO_COLOR: "1" };
  });

  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function run(args: string[]): string {
    return execFileSync("node", ["--import", "tsx/esm", CLI_ENTRY, ...args], {
      env,
      encoding: "utf-8",
      timeout: 15_000,
    });
  }

  function makeEvent(overrides: Record<string, unknown> = {}) {
    return {
      id: "id",
      timestamp: "2026-01-01T00:00:00.000Z",
      sessionId: "sess",
      skillName: "skill",
      source: "claude",
      ...overrides,
    };
  }

  it("fails with a clear error via fail() when --out is omitted", () => {
    const fixture = join(root, "solo.jsonl");
    assert.throws(() => run(["merge", fixture]), /--out/);
  });

  it("fails clearly instead of crashing when a source does not exist", () => {
    const missing = join(root, "does-not-exist.jsonl");
    const out = join(root, "never-written", "events.jsonl");
    try {
      run(["merge", missing, "--out", out]);
      assert.fail("expected merge to exit non-zero for a missing source");
    } catch (err) {
      const stderr = (err as { stderr?: Buffer | string }).stderr?.toString() ?? "";
      assert.ok(stderr.includes("not found") || stderr.includes("not readable"), stderr);
      assert.ok(
        !/at .*\.(ts|js):\d+/.test(stderr),
        `expected a clean error, not a raw stack trace: ${stderr}`
      );
    }
  });

  it("merges a JSONL file and a JSON export-array file, deduping by ID and sorting by timestamp", async () => {
    const fixtureA = join(root, "alice-events.jsonl");
    const fixtureB = join(root, "bob-events.json");
    const outDir = join(root, "team-store");
    const out = join(outDir, "events.jsonl");

    await writeFile(
      fixtureA,
      `${JSON.stringify(makeEvent({ id: "shared", timestamp: "2026-02-01T00:00:00.000Z" }))}\n` +
        `${JSON.stringify(makeEvent({ id: "alice-only", timestamp: "2026-02-03T00:00:00.000Z" }))}\n`,
      "utf-8"
    );
    // JSON array, the shape written by `export --format json`.
    await writeFile(
      fixtureB,
      JSON.stringify([
        makeEvent({ id: "shared", timestamp: "2026-02-01T00:00:00.000Z" }), // duplicate of fixtureA
        makeEvent({ id: "bob-only", timestamp: "2026-02-02T00:00:00.000Z" }),
      ]),
      "utf-8"
    );

    const stdout = run(["merge", fixtureA, fixtureB, "--out", out]);
    assert.ok(stdout.includes("Merged"));
    assert.ok(stdout.includes("3 events"));
    assert.ok(stdout.includes("1 duplicate"));

    const written = (await readFile(out, "utf-8"))
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l));
    assert.deepEqual(
      written.map((e) => e.id),
      ["shared", "bob-only", "alice-only"],
      "sorted by timestamp, one copy of the duplicate id"
    );

    // The whole point of writing events.jsonl into its own directory: the
    // result is readable back through the ordinary --store flag (#226).
    const statsOut = run(["stats", "--store", outDir]);
    assert.ok(statsOut.includes("Daily activity"));
    const shown = JSON.parse(run(["show", "--json", "--store", outDir]));
    assert.equal(shown.length, 3);
  });

  it("refuses to overwrite an existing --out file without --force", async () => {
    const fixture = join(root, "overwrite-src.jsonl");
    const out = join(root, "overwrite-target", "events.jsonl");
    await writeFile(fixture, `${JSON.stringify(makeEvent({ id: "a" }))}\n`, "utf-8");

    run(["merge", fixture, "--out", out]); // first write succeeds
    assert.throws(() => run(["merge", fixture, "--out", out]), /Refusing to overwrite/);
    run(["merge", fixture, "--out", out, "--force"]); // --force skips the prompt
  });
});

describe("report --watch (#228)", () => {
  // Spawns the real CLI, talks to the server it starts over HTTP, and checks
  // that appending to the store is reflected without restarting anything.
  let root: string;
  let store: string;
  let env: NodeJS.ProcessEnv;

  before(async () => {
    root = await mkdtemp(join(tmpdir(), "cc-skill-trace-watch-test-"));
    const home = join(root, "home");
    store = join(root, "store");
    await mkdir(home, { recursive: true });
    await mkdir(store, { recursive: true });
    env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      CC_STORE_DIR: store,
      NO_COLOR: "1",
    };
  });

  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function event(overrides: Record<string, unknown> = {}) {
    return {
      v: 3,
      id: "w1",
      timestamp: "2026-01-01T00:00:00.000Z",
      sessionId: "sess",
      skillName: "pdf",
      source: "claude",
      ...overrides,
    };
  }

  it("serves a live report that picks up newly appended events", async () => {
    const eventsFile = join(store, "events.jsonl");
    await writeFile(eventsFile, `${JSON.stringify(event())}\n`, "utf-8");

    const child = spawn(
      "node",
      ["--import", "tsx/esm", CLI_ENTRY, "report", "--watch", "--no-open", "--interval", "250"],
      { env, stdio: ["ignore", "pipe", "pipe"] }
    );

    try {
      // The first stdout line carries the bound URL (the port is ephemeral).
      const url = await new Promise<string>((resolve, reject) => {
        let buf = "";
        const timer = setTimeout(() => reject(new Error(`no URL in output: ${buf}`)), 20_000);
        child.stdout.on("data", (chunk) => {
          buf += String(chunk);
          const match = /(http:\/\/127\.0\.0\.1:\d+\/)/.exec(buf);
          if (match?.[1]) {
            clearTimeout(timer);
            resolve(match[1]);
          }
        });
        child.on("exit", (code) => reject(new Error(`CLI exited early (${code}): ${buf}`)));
      });

      const page = await fetch(url).then((r) => r.text());
      assert.ok(page.includes('id="livePill"'), "served page is not in live mode");

      const before = await fetch(new URL("api/data", url)).then((r) => r.json());
      assert.equal(before.data.stats.total, 1);

      await writeFile(
        eventsFile,
        `${JSON.stringify(event())}\n${JSON.stringify(event({ id: "w2", skillName: "xlsx" }))}\n`,
        "utf-8"
      );

      // Poll the same endpoint the browser polls until the store change lands.
      const deadline = Date.now() + 15_000;
      let after = before;
      while (Date.now() < deadline && after.signature === before.signature) {
        after = await fetch(new URL("api/data", url)).then((r) => r.json());
      }
      assert.notEqual(after.signature, before.signature, "signature never changed");
      assert.equal(after.data.stats.total, 2);
      assert.equal(after.data.stats.uniqueSkills, 2);
    } finally {
      child.kill("SIGINT");
      await new Promise((resolve) => child.on("close", resolve));
    }
  });

  it("rejects --watch combined with --share", () => {
    assert.throws(
      () =>
        execFileSync("node", ["--import", "tsx/esm", CLI_ENTRY, "report", "--watch", "--share"], {
          env,
          encoding: "utf-8",
          timeout: 15_000,
        }),
      /cannot be combined/
    );
  });

  it("rejects an out-of-range --port", () => {
    assert.throws(
      () =>
        execFileSync(
          "node",
          ["--import", "tsx/esm", CLI_ENTRY, "report", "--watch", "--port", "99999"],
          { env, encoding: "utf-8", timeout: 15_000 }
        ),
      /Invalid --port/
    );
  });
});
