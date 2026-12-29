import { randomUUID } from "node:crypto";
import { link, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";

// Every hook runs in its own process, and PostToolUse hooks and scans rewrite
// events.jsonl, so an append from one process can land in the file another one is
// about to replace. All writers therefore take this lock. It is a plain file
// created with O_EXCL: no dependency, and it works on every platform.

const LOCK_FILE_NAME = "events.jsonl.lock";

/** Age after which a lock is abandoned when we can't tell whether its owner still runs. */
const STALE_MS = 10_000;
/** Same, when a process with the owner's PID is alive (PIDs get reused). */
const STALE_ALIVE_MS = 60_000;

/** Errors that mean "someone holds it". Windows reports a file being deleted as EPERM/EACCES. */
const HELD_CODES = new Set(["EEXIST", "EPERM", "EACCES", "EBUSY"]);

/** Options accepted by {@link withStoreLock}. */
export interface StoreLockOptions {
  /** How long to wait for the lock, in ms. */
  waitMs: number;
  /** What to do when the wait runs out: give up with an error, or run anyway. */
  onTimeout: "throw" | "proceed";
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function isStale(owner: string, ageMs: number): boolean {
  const [pid, host] = owner.split("\n");
  // A PID only means something on the machine that wrote it (the store may be on a shared mount).
  if (!pid || host !== hostname()) return ageMs > STALE_MS;
  return !isAlive(Number(pid)) || ageMs > STALE_ALIVE_MS;
}

/** Remove the lock if its owner is gone. */
async function breakStaleLock(path: string): Promise<void> {
  let owner: string;
  try {
    owner = await readFile(path, "utf-8");
    if (!isStale(owner, Date.now() - (await stat(path)).mtimeMs)) return;
  } catch {
    return; // released in the meantime
  }
  // Rename first: of several processes that judged the same lock stale, one wins.
  const grave = `${path}.${randomUUID()}`;
  try {
    await rename(path, grave);
    // Another process may have replaced the stale lock since we read it. Give that one back.
    if ((await readFile(grave, "utf-8")) !== owner) await link(grave, path);
  } catch {
    // lost the race
  } finally {
    await rm(grave, { force: true });
  }
}

/**
 * Run `fn` while holding the store's cross-process write lock. `dir` must exist.
 * Not reentrant: `fn` must not take the lock again.
 */
export async function withStoreLock<T>(
  dir: string,
  opts: StoreLockOptions,
  fn: () => Promise<T>
): Promise<T> {
  const path = join(dir, LOCK_FILE_NAME);
  const token = `${process.pid}\n${hostname()}\n${randomUUID()}`;
  const deadline = Date.now() + opts.waitMs;
  let held = false;
  while (!held) {
    try {
      await writeFile(path, token, { flag: "wx" });
      held = true;
    } catch (err) {
      if (!HELD_CODES.has((err as NodeJS.ErrnoException).code ?? "")) throw err;
      await breakStaleLock(path);
      if (Date.now() >= deadline) {
        if (opts.onTimeout === "proceed") break;
        throw new Error(
          `The event store is locked by another process (${path}). If none is running, delete that file.`
        );
      }
      await new Promise((r) => setTimeout(r, 5 + Math.random() * 15));
    }
  }
  try {
    return await fn();
  } finally {
    // Leave the lock alone if it was judged stale and taken over.
    if (held && (await readFile(path, "utf-8").catch(() => "")) === token) {
      await rm(path, { force: true }).catch(() => {});
    }
  }
}
