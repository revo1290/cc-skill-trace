// Detection of cc-skill-trace's own PreToolUse hook entry inside a
// Claude Code settings.json. Kept in its own module so it can be unit-tested
// without importing the CLI entrypoint (which runs `program.parse()` on load).

import { isNewerVersion } from "./ui.js";

/** The command string cc-skill-trace registers as its PreToolUse hook. */
export const CC_HOOK_COMMAND = "cc-skill-trace hook-capture";

/**
 * First Claude Code version on which registering a hook event it may not know
 * is verified to be harmless.
 *
 * Older versions (verified: 2.0.30 through 2.1.100) validate settings.json as
 * a whole and silently ignore *all* of it — permission rules included — when
 * `hooks` contains an unknown event name. So `UserPromptExpansion` must never
 * be written unless we know which version is going to read the file.
 */
export const MIN_VERSION_FOR_EXPANSION_HOOK = "2.1.110";

/** May the `UserPromptExpansion` hook be registered for this Claude Code version? */
export function supportsExpansionHook(version: string | undefined): boolean {
  return version !== undefined && !isNewerVersion(MIN_VERSION_FOR_EXPANSION_HOOK, version);
}

/**
 * Detect whether a PreToolUse hook entry is the cc-skill-trace capture hook.
 *
 * We inspect the nested `hooks[].command` fields directly instead of doing a
 * substring search over the whole serialized entry. A serialized-object search
 * (`JSON.stringify(h).includes("cc-skill-trace")`) matches any hook that merely
 * mentions the string anywhere — e.g. in an unrelated hook's `description` —
 * causing `install` to skip registration and `uninstall` to delete the wrong
 * hook. Matching the command field avoids both. (#187)
 */
export function isCcSkillTraceHook(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") return false;
  const hooks = (entry as { hooks?: unknown }).hooks;
  if (!Array.isArray(hooks)) return false;
  return hooks.some((hk) => {
    if (!hk || typeof hk !== "object") return false;
    const command = (hk as { command?: unknown }).command;
    return typeof command === "string" && command.includes(CC_HOOK_COMMAND);
  });
}
