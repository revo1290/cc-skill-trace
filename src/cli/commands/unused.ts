import chalk from "chalk";
import type { Command } from "commander";
import { applyFilter } from "../../core/filter.js";
import { extractAllInvocations } from "../../core/parser.js";
import { readEvents } from "../../core/store.js";
import {
  extractAllSkillListings,
  findUnusedSkills,
  suggestSkillOverrides,
} from "../../core/unused.js";
import { renderUnused } from "../format.js";
import { parseDateOpt, parseLimitOpt } from "../options.js";
import { makeProgressRenderer } from "./scan.js";

export function registerUnusedCommand(program: Command): void {
  program
    .command("unused")
    .description("Find skills that take up context in every session but never fire")
    .option(
      "--since <date>",
      'Only look at sessions from this date — ISO or human ("30d", "2 weeks ago")',
      parseDateOpt
    )
    .option("--cwd <path>", "Only look at sessions in this working directory (prefix)")
    .option("--min-sessions <n>", "Skip skills listed in fewer than <n> sessions", parseLimitOpt)
    .option("--overrides", "Print only a skillOverrides snippet for settings.json")
    .option("--json", "Output as JSON")
    .addHelpText(
      "after",
      `
Claude Code tells the model the name and description of every available skill at
the start of each session. This command compares those listings with the recorded
invocations. It reads the session logs directly, so it works without "install"
or "scan", and it never changes anything.

Claude Code only (2.1.94 or later; older versions don't log the listing).
`
    )
    .action(
      async (opts: {
        since?: string;
        cwd?: string;
        minSessions?: string;
        overrides?: boolean;
        json?: boolean;
      }) => {
        const { since, cwd } = opts;
        const listings = (await extractAllSkillListings()).filter(
          (l) => (!since || l.timestamp >= since) && (!cwd || (l.cwd ?? "").startsWith(cwd))
        );
        // The logs alone miss what only a hook can see (`context: fork` skills) and
        // sessions Claude Code has already cleaned up; the store alone misses
        // everything from before `install`. Either is proof that a skill is in use.
        const scanned = await extractAllInvocations({
          since,
          captureTriggerMessages: false,
          onProgress: makeProgressRenderer(),
        });
        const stored = await readEvents({ since, cwd, provider: "claude-code" });
        const known = new Set(stored.map((e) => e.id));
        const events = [
          ...stored,
          ...applyFilter(scanned, { cwd }).filter((e) => !known.has(e.id)),
        ];

        const report = findUnusedSkills(listings, events, {
          minSessions: opts.minSessions ? parseInt(opts.minSessions, 10) : undefined,
        });

        if (opts.overrides) {
          const skillOverrides = suggestSkillOverrides(report);
          process.stdout.write(`${JSON.stringify({ skillOverrides }, null, 2)}\n`);
          process.stderr.write(
            chalk.gray(
              "  Merge this into ~/.claude/settings.json (Claude Code 2.1.129 or later).\n"
            )
          );
          return;
        }
        if (opts.json) {
          process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
          return;
        }
        console.log(renderUnused(report));
      }
    );
}
