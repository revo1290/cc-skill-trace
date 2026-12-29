import { basename } from "node:path";
import { estimateTokens } from "./analyze.js";
import { listSessionFiles, mapWithLimit, readJsonlFile, scanConcurrency } from "./parser.js";
import type { LogAttachment, SkillInvocationEvent } from "./types.js";

// ─── Reading skill listings from session logs ────────────────────────────────

/** One skill as it was presented to the model. */
export interface ListedSkill {
  name: string;
  /** Estimated tokens its name + description take up in the model's context. */
  tokens: number;
  /**
   * The description was cut short or left out, which Claude Code does to keep the
   * listing within its size limits (or because `skillOverrides` says "name-only").
   */
  truncated: boolean;
}

/** A batch of skills Claude Code announced to the model during a session. */
export interface SkillListing {
  sessionId: string;
  timestamp: string;
  cwd?: string;
  skills: ListedSkill[];
}

/** Text Claude Code puts around the entries; it belongs to no skill. */
const LISTING_NOTE_RE =
  /^(The skills below are served by MCP servers|End of the skills that MCP servers serve|This list is shortened)/;

/** Skill name at the start of an entry, for logs that don't record the names separately. */
const ENTRY_NAME_RE = /^- ([^\s:]+(?::[^\s:]+)*)(?=:(?:\s|$)|$)/;

/**
 * Split a `skill_listing` attachment into its skills.
 *
 * Entries look like `- name: description`, `- name (display name): description`
 * or just `- name`. Descriptions may span lines and contain bullets of their
 * own, so entry starts are matched against `names` where the log has it (Claude
 * Code 2.1.200 does, 2.1.140 doesn't). Without it a description line such as
 * `- word: …` can't be told apart from a skill.
 */
export function parseSkillListing(attachment: LogAttachment): ListedSkill[] {
  if (typeof attachment.content !== "string") return [];
  const pending = attachment.names && new Set(attachment.names);

  const entryName = (line: string): string | undefined => {
    if (!line.startsWith("- ")) return undefined;
    if (!pending) return ENTRY_NAME_RE.exec(line)?.[1];
    for (const name of pending) {
      if (line.startsWith(name, 2) && /^(:(\s|$)| \(|$)/.test(line.slice(2 + name.length))) {
        pending.delete(name);
        return name;
      }
    }
    return undefined;
  };

  const entries: Array<{ name: string; lines: string[] }> = [];
  let current: { name: string; lines: string[] } | undefined;
  for (const line of attachment.content.split("\n")) {
    const name = entryName(line);
    if (name !== undefined) {
      current = { name, lines: [line] };
      entries.push(current);
    } else if (LISTING_NOTE_RE.test(line)) {
      current = undefined;
    } else {
      current?.lines.push(line);
    }
  }
  return entries.map(({ name, lines }) => {
    const text = lines.join("\n").trimEnd();
    return {
      name,
      tokens: estimateTokens(text),
      truncated: text === `- ${name}` || /…"?$/.test(text),
    };
  });
}

/**
 * Read the skill listings in one session file. Subagents get a listing of their
 * own; those are skipped, because they repeat the main conversation's skills.
 */
export async function extractSkillListingsFromFile(filePath: string): Promise<SkillListing[]> {
  const listings: SkillListing[] = [];
  for await (const entry of readJsonlFile(filePath, '"skill_listing"')) {
    if (entry.attachment?.type !== "skill_listing" || entry.isSidechain) continue;
    listings.push({
      sessionId: entry.sessionId ?? basename(filePath, ".jsonl"),
      timestamp: entry.timestamp,
      cwd: entry.cwd,
      skills: parseSkillListing(entry.attachment),
    });
  }
  return listings;
}

/** Read the skill listings of all Claude Code sessions, oldest first. */
export async function extractAllSkillListings(): Promise<SkillListing[]> {
  const files = await listSessionFiles();
  const perFile = await mapWithLimit(files, scanConcurrency(), (f) =>
    extractSkillListingsFromFile(f.path).catch(() => [])
  );
  return perFile.flat().sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

// ─── Finding skills that cost context without being used ─────────────────────

/** A listed skill that Claude has never invoked by itself. */
export interface UnusedSkill {
  name: string;
  /** Estimated tokens it takes up in every session, per its most recent listing. */
  tokens: number;
  /** Number of sessions that listed it. */
  sessions: number;
  /** When a session last listed it (ISO timestamp). */
  lastListed: string;
  /** How often the user ran it as `/name`. */
  userRuns: number;
}

/** Result of {@link findUnusedSkills}. */
export interface UnusedSkillsReport {
  /** Sessions with a skill listing, i.e. the evidence this report rests on. */
  sessions: number;
  /** Timestamp of the oldest of those sessions. */
  since?: string;
  /** What the most recent session spent on its skill listing. */
  latestSession?: {
    sessionId: string;
    timestamp: string;
    cwd?: string;
    skills: number;
    tokens: number;
    neverFired: number;
    neverFiredTokens: number;
    /** Skills that have been used, but whose description was cut short or left out in this session. */
    truncatedInUse: number;
  };
  /** Listed, but never invoked by anyone. Most expensive first. */
  neverFired: UnusedSkill[];
  /** Only ever run by the user as `/name`, so Claude doesn't need the listing. */
  manualOnly: UnusedSkill[];
  /**
   * Plugins and MCP servers of which no listed skill was ever invoked, so that
   * disabling them loses nothing as far as skills are concerned.
   */
  unusedPlugins: string[];
}

/** Options for {@link findUnusedSkills}. */
export interface FindUnusedOptions {
  /** Ignore skills listed in fewer sessions than this (default 1). */
  minSessions?: number;
}

interface ListedSession {
  sessionId: string;
  timestamp: string;
  cwd?: string;
  skills: Map<string, ListedSkill>;
}

/** Merge each session's listings: Claude Code announces skills found later in a batch of their own. */
function groupBySession(listings: SkillListing[]): ListedSession[] {
  const sessions = new Map<string, ListedSession>();
  for (const l of [...listings].sort((a, b) => a.timestamp.localeCompare(b.timestamp))) {
    let session = sessions.get(l.sessionId);
    if (!session) {
      session = { sessionId: l.sessionId, timestamp: l.timestamp, cwd: l.cwd, skills: new Map() };
      sessions.set(l.sessionId, session);
    }
    for (const skill of l.skills) session.skills.set(skill.name, skill);
  }
  return [...sessions.values()];
}

/** Count invocations per listed skill, by who started them. */
function countRuns(
  events: SkillInvocationEvent[],
  listed: Iterable<string>
): Map<string, { auto: number; user: number }> {
  const runs = new Map([...listed].map((name) => [name, { auto: 0, user: 0 }]));
  // A plugin skill (`plugin:name`) can also be invoked by its bare name.
  const byBareName = new Map<string, string[]>();
  for (const name of runs.keys()) {
    const bare = name.slice(name.lastIndexOf(":") + 1);
    byBareName.set(bare, [...(byBareName.get(bare) ?? []), name]);
  }
  for (const ev of events) {
    const names = runs.has(ev.skillName) ? [ev.skillName] : (byBareName.get(ev.skillName) ?? []);
    for (const name of names) {
      const count = runs.get(name);
      if (count) count[ev.source === "user" ? "user" : "auto"]++;
    }
  }
  return runs;
}

/**
 * Find skills that take up context in every session although Claude never
 * invokes them.
 *
 * Skills that have since been removed or hidden are left out: a skill counts as
 * gone once a later session, in a directory that used to list it, no longer does.
 */
export function findUnusedSkills(
  listings: SkillListing[],
  events: SkillInvocationEvent[],
  opts: FindUnusedOptions = {}
): UnusedSkillsReport {
  const sessions = groupBySession(listings);

  const seen = new Map<string, UnusedSkill & { cwds: Set<string | undefined> }>();
  for (const session of sessions) {
    for (const skill of session.skills.values()) {
      const entry = seen.get(skill.name);
      seen.set(skill.name, {
        name: skill.name,
        tokens: skill.tokens,
        sessions: (entry?.sessions ?? 0) + 1,
        lastListed: session.timestamp,
        userRuns: 0,
        cwds: (entry?.cwds ?? new Set()).add(session.cwd),
      });
    }
  }

  const latestByCwd = new Map(sessions.map((s) => [s.cwd, s.timestamp]));
  const runs = countRuns(events, seen.keys());

  const neverFired: UnusedSkill[] = [];
  const manualOnly: UnusedSkill[] = [];
  for (const { cwds, ...skill } of seen.values()) {
    const { auto = 0, user = 0 } = runs.get(skill.name) ?? {};
    if (auto > 0 || skill.sessions < (opts.minSessions ?? 1)) continue;
    if ([...cwds].some((cwd) => (latestByCwd.get(cwd) ?? "") > skill.lastListed)) continue;
    (user > 0 ? manualOnly : neverFired).push({ ...skill, userRuns: user });
  }
  const byCost = (a: UnusedSkill, b: UnusedSkill) =>
    b.tokens - a.tokens || a.name.localeCompare(b.name);

  const isUsed = (name: string) => {
    const count = runs.get(name);
    return count !== undefined && count.auto + count.user > 0;
  };
  const usedPlugins = new Set([...seen.keys()].filter(isUsed).map(skillNamespace));
  const unusedPlugins = new Set(
    neverFired.map((s) => skillNamespace(s.name)).filter((ns) => ns !== undefined)
  );
  for (const ns of usedPlugins) if (ns) unusedPlugins.delete(ns);

  const latest = sessions.at(-1);
  let latestSession: UnusedSkillsReport["latestSession"];
  if (latest) {
    const skills = [...latest.skills.values()];
    const sum = (list: ListedSkill[]) => list.reduce((n, s) => n + s.tokens, 0);
    const idle = skills.filter((s) => !isUsed(s.name));
    latestSession = {
      sessionId: latest.sessionId,
      timestamp: latest.timestamp,
      cwd: latest.cwd,
      skills: skills.length,
      tokens: sum(skills),
      neverFired: idle.length,
      neverFiredTokens: sum(idle),
      truncatedInUse: skills.filter((s) => s.truncated && isUsed(s.name)).length,
    };
  }

  return {
    sessions: sessions.length,
    since: sessions[0]?.timestamp,
    latestSession,
    neverFired: neverFired.sort(byCost),
    manualOnly: manualOnly.sort(byCost),
    unusedPlugins: [...unusedPlugins].sort(),
  };
}

/**
 * The plugin or MCP server a skill comes from (`figma` for `figma:figma-use`),
 * or undefined for a standalone skill. Skills from a nested `.claude/skills` are
 * prefixed too, but with a path (`apps/web:deploy`).
 */
export function skillNamespace(name: string): string | undefined {
  const scope = name.includes(":") ? name.slice(0, name.indexOf(":")) : "";
  return scope && !scope.includes("/") ? scope : undefined;
}

/**
 * The `skillOverrides` setting that hides a report's skills from the model but
 * keeps `/name` working (Claude Code 2.1.129 or later; 2.1.128 ignores it).
 *
 * Plugin skills are left out: Claude Code never applies `skillOverrides` to them,
 * so the only way is to disable the plugin. MCP skills are left out as well,
 * since their names look the same.
 */
export function suggestSkillOverrides(
  report: UnusedSkillsReport
): Record<string, "user-invocable-only"> {
  const names = [...report.neverFired, ...report.manualOnly]
    .map((s) => s.name)
    .filter((name) => !skillNamespace(name));
  return Object.fromEntries(names.sort().map((name) => [name, "user-invocable-only"]));
}
