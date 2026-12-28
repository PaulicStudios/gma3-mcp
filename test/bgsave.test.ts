/** Saving in the background: what the answer waits for, what the next change waits for, and where a failure is said. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { savesDone, savesInBackground, startSave, takeSaveProblems } from "../src/bgsave.ts";
import { withFollowUps } from "../src/followup.ts";
import { withProgress } from "../src/progress.ts";
import { startHarness, type Harness } from "./helpers/tool-harness.ts";

process.env.GMA3_AFTER_SAVE_HOOK = "";
type Row = Record<string, any>;
const result = (over: Row = {}) => ({ outcome: "succeeded", summary: "Saved.", verification: { status: "matched" }, steps: [], ...over }) as any;

test("the switch", () => {
  assert.equal(savesInBackground({}), true);
  for (const v of ["off", "0", "false", " No "]) assert.equal(savesInBackground({ GMA3_SAVE_BACKGROUND: v }), false);
});

test("startSave: a refusal is returned, a queued save is not waited for, a later failure is kept once", async () => {
  assert.equal((await startSave("gma3_x", async () => result({ outcome: "failed", summary: "a dialog is open" })))!.summary, "a dialog is open");
  assert.deepEqual(takeSaveProblems(), [], "said in its own answer");
  let end!: (r: any) => void;
  const going = await startSave("gma3_x", (queued) => { queued(); return new Promise((r) => (end = r)); });
  assert.equal(going, undefined);
  assert.deepEqual(takeSaveProblems(), []);
  end(result({ outcome: "partial", summary: "no file", verification: { status: "mismatched" } }));
  await savesDone();
  assert.match(takeSaveProblems().join(), /after gma3_x is NOT confirmed: no file/);
  assert.deepEqual(takeSaveProblems(), []);
  await startSave("gma3_x", async (queued) => { queued(); throw new Error("gone"); });
  await savesDone();
  assert.match(takeSaveProblems().join(), /failed: gone/);
  await startSave("gma3_x", async (queued) => { queued(); return result({ steps: [{ name: "backup", status: "failed" }] }); });
  await savesDone();
  assert.equal(takeSaveProblems().length, 1, "a missing backup copy counts");
  await startSave("gma3_x", async (queued) => { queued(); return result(); });
  await savesDone();
  assert.deepEqual(takeSaveProblems(), []);
});

/** A console that takes 300 ms to write the file, or never does. */
function files(h: Harness, o: { modal?: boolean; writes?: boolean } = {}) {
  const f = { time: 100, saves: 0 };
  h.fake.on("show.files", () => ({ current: "Test", path: "/shows", listed: true, files: [{ name: "Test", file: "Test.show", size: 10, time: f.time, localTime: `wall ${f.time}` }], now: 200, localNow: "wall 200", modalKnown: true, modal: o.modal ? { class: "MessageBox", name: "Box", title: "Other", buttons: ["OK"] } : false }));
  h.fake.on("show.save", () => { f.saves++; if (o.writes !== false) setTimeout(() => { f.time = 201; }, 300); return { queued: true, command: "SaveShow", now: 200 }; });
  return f;
}
const run = async (h: Harness) => {
  const t0 = Date.now();
  const x = await withFollowUps(() => h.ctx, "gma3_edit_cues", { save: true }, async () => ({ content: [{ type: "text" as const, text: JSON.stringify({ operation: "x", outcome: "succeeded", summary: "done", verification: { status: "matched" }, steps: [] }) }], isError: false }));
  return { ms: Date.now() - t0, r: JSON.parse(x.content[0].text) as Row };
};

test("save on a write tool: answered before the file is written; the next change waits for the save", async () => {
  const h = await startHarness(() => {}, { requestTimeoutMs: 1000 });
  try {
    const f = files(h);
    const { ms, r } = await run(h);
    assert.match(r.saved, /is saving the show now/);
    assert.equal(f.time, 100, `not written yet after ${ms} ms`);
    let seen = 0;
    await h.ctx.mutations.run(async () => { seen = f.time; });
    assert.equal(seen, 201, "the next change came after the file");
    await savesDone();
    assert.deepEqual(takeSaveProblems(), []);
  } finally { await h.close(); }
});

test("no progress after the answer; wait_stopped waits for a running save first", async () => {
  const h = await startHarness(() => {}, { requestTimeoutMs: 1000 });
  try {
    const f = files(h);
    let after = 0;
    let done = false;
    const extra = { _meta: { progressToken: 1 }, sendNotification: async () => { if (done) after++; } };
    await withProgress(extra, () => run(h));
    done = true;
    h.fake.on("timecode.read", () => { assert.equal(f.time, 201, "looked before the save was done"); return { playing: true, settings: {}, groups: [], tracks: [], ranges: [], subtracks: [], events: [], eventCount: 0, truncated: false }; });
    const x = await withFollowUps(() => h.ctx, "gma3_edit_cues", { wait_stopped: { timecode: 1, seconds: 0 } }, async () => { throw new Error("must not run"); });
    assert.match(x.content[0].text, /still plays/);
    assert.equal(after, 0);
  } finally { await h.close(); }
});

test("an open dialog is still said at once; with the switch off the answer has the finished save", async () => {
  const h = await startHarness(() => {}, { requestTimeoutMs: 1000 });
  try {
    const f = files(h, { modal: true });
    const { r } = await run(h);
    assert.match(r.saved, /^NO: .*dialog is open/s);
    assert.match(String(r.warnings), /NOT saved/);
    assert.equal(f.saves, 0);
    files(h);
    process.env.GMA3_SAVE_BACKGROUND = "off";
    assert.match((await run(h)).r.saved, /^Saved Test\.show/);
  } finally { delete process.env.GMA3_SAVE_BACKGROUND; await h.close(); }
});
