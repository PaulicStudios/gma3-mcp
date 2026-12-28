import { test } from "node:test";
import assert from "node:assert/strict";
import { READ_AHEAD, aheadTimeout, mapAhead, readAhead } from "../src/ahead.ts";

/** src/ahead.ts: order, the window, exact stops, and no read left running after a failure or an early exit. */

const later = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("read-ahead: results come in the order of the source, with at most `window` running", async () => {
  let running = 0;
  let most = 0;
  const run = async (n: number) => {
    most = Math.max(most, ++running);
    await later(n % 3 === 0 ? 12 : 2);
    running--;
    return n * 10;
  };
  const items = Array.from({ length: 20 }, (_, i) => i);
  assert.deepEqual(await mapAhead(items, run), items.map((n) => n * 10));
  assert.equal(most, READ_AHEAD);
  most = 0;
  assert.deepEqual(await mapAhead(items, run, 1), items.map((n) => n * 10));
  assert.equal(most, 1);
  assert.deepEqual(await mapAhead([], run), []);
});

test("read-ahead: an item is taken from the source only when there is room, also from an async source", async () => {
  let taken = 0;
  async function* source() {
    for (let i = 0; i < 10; i++) {
      taken++;
      yield i;
    }
  }
  const got: number[] = [];
  for await (const { item } of readAhead(source(), async () => later(1), 3)) {
    got.push(item);
    assert.ok(taken <= got.length + 2, `${taken} taken when ${got.length} were handled`);
  }
  assert.equal(got.length, 10);
});

test("read-ahead: a failure surfaces at its own place, after the reads before it, and the sent reads are awaited", async () => {
  let done = 0;
  const got: number[] = [];
  await assert.rejects(async () => {
    for await (const { item } of readAhead([0, 1, 2, 3, 4, 5], async (n) => {
      await later(n === 1 ? 1 : 8);
      done++;
      if (n === 1) throw new Error("read 1 failed");
    })) got.push(item);
  }, /read 1 failed/);
  assert.deepEqual(got, [0]);
  const after = done;
  await later(20);
  assert.equal(done, after, "nothing was left running");
});

test("read-ahead: leaving the loop early awaits what was sent and closes the source", async () => {
  let started = 0;
  let done = 0;
  let closed = false;
  function* source() {
    try {
      for (let i = 0; ; i++) yield i;
    } finally {
      closed = true;
    }
  }
  for await (const { item } of readAhead(source(), async () => {
    started++;
    await later(5);
    done++;
  })) if (item === 1) break;
  assert.equal(done, started);
  assert.equal(closed, true);
});

test("read-ahead: a source that fails ends the scan with its error", async () => {
  function* source() {
    yield 1;
    throw new Error("source failed");
  }
  await assert.rejects(mapAhead(source(), async (n) => n), /source failed/);
});

test("aheadTimeout: a read waits for the ones sent before it", () => {
  assert.equal(aheadTimeout(1000), 1000 * READ_AHEAD);
  assert.equal(aheadTimeout(1000, 1), 1000);
});
