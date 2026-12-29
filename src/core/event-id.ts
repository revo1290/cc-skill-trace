// Event IDs are derived from identifiers Claude Code hands to hooks *and* writes
// to its session logs, so a hook-captured event and the scanned copy of the same
// invocation get the same ID and need no fuzzy matching.

const SLASH_PREFIX = "slash_";
const TOOL_USE_PREFIX = "toolu_";

/**
 * ID for a skill the user ran as a slash command. `promptId` is what both the
 * hook payload and recent logs carry; `fallback` (unique per invocation) is
 * used when it is missing. The skill name is included because one prompt can
 * expand several commands.
 */
export function slashEventId(
  skillName: string,
  promptId: string | undefined,
  fallback: string
): string {
  return `${SLASH_PREFIX}${promptId ?? fallback}_${skillName}`;
}

/** Was this event a slash command typed by the user, as opposed to a `Skill` tool call? */
export function isSlashEventId(id: string): boolean {
  return id.startsWith(SLASH_PREFIX);
}

/**
 * Do these two IDs prove the events are different invocations, however close in
 * time they are? Events recorded before IDs were derived this way have random
 * UUIDs, which prove nothing either way.
 */
export function idsConflict(a: string, b: string): boolean {
  if (a === b) return false;
  if (isSlashEventId(a) !== isSlashEventId(b)) return true;
  return a.startsWith(TOOL_USE_PREFIX) && b.startsWith(TOOL_USE_PREFIX);
}
