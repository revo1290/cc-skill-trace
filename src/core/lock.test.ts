import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { withStoreLock } from "./lock.js";

describe("withStoreLock", () => {
  let dir: string;
  let lockPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "cc-skill-trace-lock-test-"));
    lockPath = join(dir, "events.jsonl.lock");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("runs holders one at a time and leaves nothing behind", async () => {
    let running = 0;
    let maxRunning = 0;
    await Promise.all(
      Array.from({ length: 10 }, () =>
        withStoreLock(dir, { waitMs: 10_000, onTimeout: "throw" }, async () => {
          maxRunning = Math.max(maxRunning, ++running);
          await new Promise((r) => setTimeout(r, 3));
          running--;
        })
      )
    );
    assert.equal(maxRunning, 1);
    assert.deepEqual(await readdir(dir), []);
  });

  it("releases the lock when the callback throws", async () => {
    const opts = { waitMs: 0, onTimeout: "throw" } as const;
    await assert.rejects(
      withStoreLock(dir, opts, async () => {
        throw new Error("boom");
      }),
      /boom/
    );
    assert.equal(await withStoreLock(dir, opts, async () => "ok"), "ok");
  });

  it("takes over the lock of a process that no longer runs", async () => {
    // Above the largest PID any supported platform hands out.
    await writeFile(lockPath, `2147483646\n${hostname()}\ndead`);
    const result = await withStoreLock(dir, { waitMs: 1000, onTimeout: "throw" }, async () => "ok");
    assert.equal(result, "ok");
    assert.deepEqual(await readdir(dir), []);
  });

  it("respects a live owner: throws or proceeds after the wait, and keeps its lock", async () => {
    const owner = `${process.pid}\n${hostname()}\nother`;
    await writeFile(lockPath, owner);
    await assert.rejects(
      withStoreLock(dir, { waitMs: 50, onTimeout: "throw" }, async () => "never"),
      /locked by another process/
    );
    const result = await withStoreLock(dir, { waitMs: 50, onTimeout: "proceed" }, async () => "ran");
    assert.equal(result, "ran");
    assert.equal(await readFile(lockPath, "utf-8"), owner);
  });

  it("doesn't judge an owner on another machine by its PID", async () => {
    await writeFile(lockPath, "2147483646\nsome-other-host\nx");
    await assert.rejects(
      withStoreLock(dir, { waitMs: 50, onTimeout: "throw" }, async () => "never"),
      /locked by another process/
    );
  });
});
