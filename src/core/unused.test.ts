import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SkillInvocationEvent } from "./types.js";
import {
  extractSkillListingsFromFile,
  findUnusedSkills,
  parseSkillListing,
  skillNamespace,
  suggestSkillOverrides,
} from "./unused.js";
import type { SkillListing } from "./unused.js";

function listing(sessionId: string, day: number, names: string[], cwd = "/repo"): SkillListing {
  return {
    sessionId,
    cwd,
    timestamp: `2026-12-${String(day).padStart(2, "0")}T10:00:00.000Z`,
    skills: names.map((name) => ({ name, tokens: 10, truncated: false })),
  };
}

function run(skillName: string, source: "claude" | "user" = "claude"): SkillInvocationEvent {
  return {
    id: `${skillName}-${source}`, timestamp: "2026-12-01T10:00:00.000Z", sessionId: "s", skillName, source,
  };
}

const names = (skills: Array<{ name: string }>) => skills.map((s) => s.name);

// Shapes below are copied from logs written by real Claude Code versions, given a
// skill `beta` whose description is "First line of beta.\n- bullet: inside beta".
describe("parseSkillListing", () => {
  it("uses the logged names, so bullets inside a description aren't skills (2.1.200)", () => {
    const skills = parseSkillListing({
      type: "skill_listing",
      content:
        "- alpha: Formats alpha files. Use when alpha.\n- beta: First line of beta.\n- bullet: inside beta - when beta is needed\n- run: Launch the app",
      names: ["alpha", "beta", "run"],
    });
    assert.deepEqual(names(skills), ["alpha", "beta", "run"]);
    assert.ok(skills[1]!.tokens > skills[0]!.tokens, "the bullet's text counts towards beta");
  });

  it("falls back to entry syntax when the log has no names (2.1.100)", () => {
    const skills = parseSkillListing({
      type: "skill_listing",
      content:
        "- claude-api: Build Claude API apps.\nTRIGGER when: code imports `anthropic`\n- pp:gamma: Gamma plugin skill.\n- alpha: Formats alpha files.",
    });
    assert.deepEqual(names(skills), ["claude-api", "pp:gamma", "alpha"]);
  });

  it("handles display names, name-only entries and names that prefix each other", () => {
    const skills = parseSkillListing({
      type: "skill_listing",
      content: "- hook (startup:hook): Starts.\n- figma:use: Draw\n- beta\n- figma: Root skill",
      names: ["figma", "hook", "figma:use", "beta"],
    });
    assert.deepEqual(names(skills), ["hook", "figma:use", "beta", "figma"]);
    assert.deepEqual(names(skills.filter((s) => s.truncated)), ["beta"], "description left out");
  });

  it("doesn't charge the surrounding notes to a skill (2.1.358)", () => {
    const plain = parseSkillListing({
      type: "skill_listing", content: "- a: One.\n- V:b: \"Two…\"", names: ["a", "V:b"],
    });
    const withNotes = parseSkillListing({
      type: "skill_listing",
      content:
        "- a: One.\n\nThe skills below are served by MCP servers. Use them as any other skill.\n- V:b: \"Two…\"\nEnd of the skills that MCP servers serve. If …\n\nThis list is shortened to save room: …",
      names: ["a", "V:b"],
    });
    assert.deepEqual(withNotes, plain);
    assert.deepEqual(plain.map((s) => s.truncated), [false, true]);
  });

  it("returns nothing for a listing without text", () => {
    assert.deepEqual(parseSkillListing({ type: "skill_listing" }), []);
  });
});

describe("extractSkillListingsFromFile", () => {
  let dir: string;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "cc-skill-trace-unused-"));
  });
  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("reads main-conversation listings only and survives malformed lines", async () => {
    const base = { type: "attachment", timestamp: "2026-12-01T10:00:00.000Z", sessionId: "s1", cwd: "/repo" };
    const attachment = { type: "skill_listing", content: "- a: One.", skillCount: 1, isInitial: true, names: ["a"] };
    const file = join(dir, "s1.jsonl");
    await writeFile(file, [
      JSON.stringify({ type: "user", message: { role: "user", content: 'what is "skill_listing"?' }, ...base }),
      '{"broken "skill_listing"',
      JSON.stringify({ ...base, isSidechain: false, attachment }),
      JSON.stringify({ ...base, isSidechain: true, agentId: "x", attachment }),
      JSON.stringify({ ...base, attachment: { type: "date" } }),
    ].join("\n"));
    const listings = await extractSkillListingsFromFile(file);
    assert.equal(listings.length, 1);
    assert.equal(listings[0]!.cwd, "/repo");
    assert.deepEqual(names(listings[0]!.skills), ["a"]);
  });
});

describe("findUnusedSkills", () => {
  it("separates never-fired, user-only and used skills", () => {
    const report = findUnusedSkills(
      [listing("s1", 1, ["idle", "byhand", "auto", "both"])],
      [run("byhand", "user"), run("byhand", "user"), run("auto"), run("both"), run("both", "user")]
    );
    assert.deepEqual(names(report.neverFired), ["idle"]);
    assert.deepEqual(report.manualOnly.map((s) => [s.name, s.userRuns]), [["byhand", 2]]);
    assert.equal(report.latestSession?.skills, 4);
    assert.equal(report.latestSession?.neverFired, 1);
    assert.equal(report.latestSession?.neverFiredTokens, 10);
  });

  it("merges a session's later listings into the first and counts sessions", () => {
    const report = findUnusedSkills(
      [listing("s1", 1, ["a"]), listing("s1", 1, ["b"]), listing("s2", 2, ["a", "b"])],
      []
    );
    assert.equal(report.sessions, 2);
    assert.deepEqual(report.neverFired.map((s) => s.sessions), [2, 2]);
  });

  it("drops skills removed since, everywhere they were listed", () => {
    const report = findUnusedSkills(
      [
        listing("s1", 1, ["global", "kept"], "/a"),
        listing("s2", 2, ["global", "kept", "only-b"], "/b"),
        listing("s3", 3, ["kept"], "/a"), // `global` is gone; /b hasn't been opened since
      ],
      []
    );
    assert.deepEqual(names(report.neverFired), ["kept", "only-b"]);
  });

  it("credits a bare-name invocation to the plugin skill, but not when the name exists", () => {
    const events = [run("xlsx")];
    assert.deepEqual(names(findUnusedSkills([listing("s", 1, ["p:xlsx"])], events).neverFired), []);
    assert.deepEqual(
      names(findUnusedSkills([listing("s", 1, ["p:xlsx", "xlsx"])], events).neverFired), ["p:xlsx"]
    );
  });

  it("only calls a plugin unused when none of its skills was ever used", () => {
    const report = findUnusedSkills(
      [listing("s", 1, ["p:a", "p:b", "q:a", "q:b", "r:a"])], [run("q:a"), run("r:a", "user")]
    );
    assert.deepEqual(report.unusedPlugins, ["p"]);
  });

  it("honors minSessions and handles an empty log", () => {
    const listings = [listing("s1", 1, ["old"]), listing("s2", 2, ["old", "new"])];
    assert.deepEqual(names(findUnusedSkills(listings, [], { minSessions: 2 }).neverFired), ["old"]);
    assert.equal(findUnusedSkills([], []).latestSession, undefined);
  });
});

describe("suggestSkillOverrides", () => {
  it("keeps /name working and leaves out plugin skills, which the setting doesn't affect", () => {
    const report = findUnusedSkills(
      [listing("s", 1, ["idle", "byhand", "plugin:skill", "apps/web:deploy"])], [run("byhand", "user")]
    );
    assert.deepEqual(suggestSkillOverrides(report), {
      "apps/web:deploy": "user-invocable-only",
      byhand: "user-invocable-only",
      idle: "user-invocable-only",
    });
    assert.equal(skillNamespace("plugin:skill"), "plugin");
    assert.equal(skillNamespace("apps/web:deploy"), undefined);
  });
});
