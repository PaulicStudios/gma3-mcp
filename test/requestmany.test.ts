import { test } from "node:test";
import assert from "node:assert/strict";
import { startHarness } from "./helpers/tool-harness.js";
import { SILENT } from "./helpers/fake-bridge.js";
import { runPlanned, sendMany, type PlannedStep } from "../src/requestmany.js";
import { commandStep } from "../src/results.js";
import { scopedBridge } from "../src/tools/datapool.js";
import { setPropertyMany } from "../src/tools/setproperty.js";

const start = () => startHarness(() => {}, { requestTimeoutMs: 150 });
const planOf = (...commands: string[]): PlannedStep[] => commands.map((command) => ({ name: command, request: { op: "cmd", args: { command } }, run: (b) => commandStep(b, command, command, 150) }));
const statuses = (r: { steps: Array<{ status: string }> }) => r.steps.map((s) => s.status);

test("many steps are one request; a refused command ends them and the rest is skipped", async () => {
  const h = await start();
  try {
    h.fake.withBatch().on("cmd", (a) => ({ command: a.command, feedback: String(a.command).includes("Bad") ? "Illegal object" : "OK" }));
    const good = await runPlanned(h.bridge, planOf("One", "Two", "Three"), 150);
    assert.equal(good.outcome, "succeeded");
    assert.equal(h.fake.requests.filter((r) => r.op === "batch").length, 1);
    assert.deepEqual(h.fake.commands, ["One", "Two", "Three"]);
    h.fake.requests.length = 0;
    const bad = await runPlanned(h.bridge, planOf("One", "Bad", "Three"), 150);
    assert.deepEqual(statuses(bad), ["succeeded", "failed", "skipped"]);
    assert.deepEqual(h.fake.commands, ["One", "Bad"], "nothing is sent after a refused command");
  } finally {
    await h.close();
  }
});

test("a used up budget goes on with the next request; every step runs once", async () => {
  const h = await start();
  try {
    h.fake.withBatch(2).on("cmd", (a) => ({ command: a.command, feedback: "OK" }));
    assert.equal((await runPlanned(h.bridge, planOf("1", "2", "3", "4", "5"), 150)).outcome, "succeeded");
    assert.deepEqual(h.fake.commands, ["1", "2", "3", "4", "5"]);
  } finally {
    await h.close();
  }
});

test("a step that ends the frame is the last of its request", async () => {
  const h = await start();
  try {
    h.fake.withBatch().on("cmd", (a) => ({ command: a.command, feedback: "OK" }));
    const plan = planOf("Make", "A", "B");
    plan[0].request.endsFrame = true;
    assert.equal((await runPlanned(h.bridge, plan, 150)).outcome, "succeeded");
    assert.deepEqual(h.fake.requests.filter((r) => r.op === "batch").map((r) => (r.args.steps as unknown[]).length), [2]);
    assert.deepEqual(h.fake.commands, ["Make", "A", "B"]);
  } finally {
    await h.close();
  }
});

test("a bridge without batch gets the steps one by one and is asked only once", async () => {
  const h = await start();
  try {
    if (process.env.GMA3_TEST_BATCH) return;
    h.fake.on("cmd", (a) => ({ command: a.command, feedback: "OK" }));
    for (let k = 0; k < 2; k++) assert.equal((await runPlanned(scopedBridge(h.bridge, 2), planOf("Fixture 1", "Fixture 2"), 150)).outcome, "succeeded");
    assert.equal(h.fake.requests.filter((r) => r.op === "batch").length, 1);
    assert.equal(h.fake.commands.length, 4);
  } finally {
    await h.close();
  }
});

test("a batch without a reply: no step is called skipped, nothing is sent again", async () => {
  const h = await start();
  try {
    h.fake.withBatch().on("cmd", (a) => (a.command === "Two" ? SILENT : { command: a.command, feedback: "OK" }));
    const r = await runPlanned(h.bridge, planOf("One", "Two", "Three"), 150);
    assert.deepEqual(statuses(r), ["unknown", "unknown", "unknown"]);
    assert.match(String(r.steps[1].error), /whether it ran is not known/);
    assert.equal(r.outcome, "unknown");
    assert.equal(h.fake.requests.filter((x) => x.op === "batch").length, 1);
  } finally {
    await h.close();
  }
});

test("in another data pool every step of a batch is addressed there", async () => {
  const h = await start();
  try {
    h.fake.withBatch().on("cmd", (a) => ({ command: a.command, feedback: "OK" })).on("objects", () => ({ items: [] }));
    await sendMany(scopedBridge(h.bridge, 2), [{ op: "cmd", args: { command: "Assign Group 1 At Sequence 5 Cue 1 Part 0.1" } }, { op: "objects", args: { ref: "Preset 4.1" } }], () => true);
    assert.deepEqual(h.fake.requests.filter((r) => r.op !== "batch").map((r) => r.args.command ?? r.args.ref), ["Assign DataPool 2 Group 1 At DataPool 2 Sequence 5 Cue 1 Part 0.1", "DataPool 2 Preset 4.1"]);
  } finally {
    await h.close();
  }
});

test("one property on many objects: few requests; a lost one says which writes are not known", async () => {
  const h = await start();
  try {
    const values = new Map<string, string>();
    let silentAt = "";
    h.fake.withBatch().on("objects", (a) => ({ items: [{ name: String(a.ref), fields: Object.fromEntries((a.fields as string[]).map((f) => [f, f === "Pan" ? (values.get(String(a.ref)) ?? "Off") : f === "SystemLocked" ? "No" : ""])) }] }));
    h.fake.on("set", (a) => { if (a.ref === silentAt) return SILENT; values.set(String(a.ref), String(a.value)); return { value: String(a.value), readOk: true }; });
    const ok = await setPropertyMany(h.bridge, { refs: ["Fixture 1 Thru 30"], property: "Pan", value: "On" });
    assert.equal(ok.result.verification, "verified", JSON.stringify(ok.result));
    assert.equal(values.size, 30);
    assert.equal(h.fake.requests.filter((r) => r.op === "batch").length, 2);
    silentAt = "Fixture 3";
    const long = await setPropertyMany(h.bridge, { refs: ["Fixture 1 Thru 60"], property: "Pan", value: "Off" });
    assert.match(String(long.result.stopped), /to Fixture 33 Pan, sent together/, "the 100th request is only the read before write 34");
    assert.match(String(long.result.summary), /27 not sent/);
    const lost = await setPropertyMany(h.bridge, { refs: ["Fixture 1 Thru 4"], property: "Pan", value: "Off" });
    assert.equal(lost.failed, true);
    assert.equal(lost.result.verification, "failed");
    assert.match(String(lost.result.stopped), /from Fixture 1 Pan to Fixture 4 Pan, sent together, were applied is unknown/);
  } finally {
    await h.close();
  }
});

test("clearing a text: nothing is written after a write that could not be read back", async () => {
  const h = await start();
  try {
    const sets: string[] = [];
    h.fake.withBatch().on("objects", (a) => ({ items: [{ name: String(a.ref), fields: Object.fromEntries((a.fields as string[]).map((f) => [f, f === "Note" ? "old" : f === "SystemLocked" ? "No" : ""])) }] }));
    h.fake.on("set", (a) => { sets.push(String(a.ref)); return { readOk: false, readError: "busy" }; });
    const r = await setPropertyMany(h.bridge, { refs: ["Fixture 1 Thru 3"], property: "Note", value: "" });
    assert.deepEqual(sets, ["Fixture 1"]);
    assert.match(String(r.result.stopped), /could not be read back/);
  } finally {
    await h.close();
  }
});
