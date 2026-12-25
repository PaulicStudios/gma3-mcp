import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { startHarness, type Harness } from "./helpers/tool-harness.ts";
import { registerCloneTool, rowsFor } from "../src/tools/clone.ts";

/**
 * gma3_clone_fixtures against a fake console that copies like onPC 2.5.1.1 did (2026-12-25): one preset per command,
 * "OK" whatever happened, global rows held once per fixture type. The bridge ops and the presets' rows are the shapes
 * preset.read returned there.
 */
type Row = { fixture: string; attribute: string; mode: string; value?: number; fixtureType?: string };
const TYPES: Record<number, string> = { 301: "Old Spot", 302: "Old Spot", 101: "New Spot", 102: "New Spot", 103: "New Spot", 104: "New Spot", 900: "Par" };

let h: Harness;
let presets: Record<string, { name: string; lock?: string; rows: Row[]; deps?: unknown[]; truncated?: boolean }>;
/** Attributes a type has; "Prism" is only on the old one. */
const attributes = (fid: number) => ["Pan", "Tilt", "Zoom", "Gobo1", "Shutter1", ...(TYPES[fid] === "Old Spot" ? ["Prism"] : [])];
let broken: "zoom" | "" | "nothing" | "bystander" | "wrong";
const row = (fid: number, attribute: string, value: number, mode = "selective"): Row => ({ fixture: String(fid), attribute, mode, value, fixtureType: TYPES[fid] });

function clone(cmd: string) {
  const m = cmd.match(/^Clone Fixture (.+?) At Fixture (.+?) If Preset (\d+\.\d+) \/NoConfirmation \/(Merge|MergeHighPriority)$/);
  if (!m) return "Syntax Error";
  const list = (s: string) => {
    const r = s.match(/^(\d+) Thru (\d+)$/);
    return r ? Array.from({ length: Number(r[2]) - Number(r[1]) + 1 }, (_, i) => Number(r[1]) + i) : s.split(" + ").map(Number);
  };
  const [src, dst, p] = [list(m[1]), list(m[2]), presets[m[3]]];
  if (broken === "nothing") return "OK";
  dst.forEach((to, i) => {
    for (const r of p.rows.filter((x) => (x.mode === "global" ? x.fixtureType === TYPES[src[i]] : x.fixture === String(src[i])))) {
      // The new type has no Prism.
      if (r.attribute === "Prism") continue;
      const holder = r.mode === "global" ? Math.min(...Object.keys(TYPES).map(Number).filter((f) => TYPES[f] === TYPES[to])) : to;
      // /Merge keeps what the destination has.
      if (m[4] === "Merge" && p.rows.some((x) => x.fixture === String(holder) && x.attribute === r.attribute)) continue;
      p.rows = p.rows.filter((x) => !(x.fixture === String(holder) && x.attribute === r.attribute));
      p.rows.push({ ...row(holder, r.attribute, r.value! + (broken === "wrong" ? 5 : 0), r.mode) });
    }
  });
  if (broken === "zoom") p.rows = p.rows.filter((r) => r.attribute !== "Zoom");
  if (broken === "bystander") p.rows.find((r) => r.fixture === "900")!.value = 1;
  return "OK";
}

before(async () => {
  h = await startHarness(registerCloneTool);
});
after(() => h.close());
beforeEach(() => {
  h.fake.reset();
  broken = "";
  presets = {
    "2.1": { name: "Pos", rows: [row(301, "Pan", 10), row(301, "Tilt", 20), row(302, "Pan", 30), row(302, "Tilt", 40), row(900, "Pan", 50)] },
    "5.1": { name: "Strobe", rows: [row(301, "Shutter1", 68.6, "global")] },
    "3.1": { name: "Gobo", rows: [row(301, "Gobo1", 5), row(301, "Prism", 9)] },
    "4.1": { name: "Red", rows: [row(900, "ColorRGB_R", 100)] },
  };
  h.fake.on("patch.list", () => ({ total: 7, fixtures: Object.entries(TYPES).map(([fid, type]) => ({ fid: Number(fid), name: `F${fid}`, type })) }));
  h.fake.on("preset.read", (a) => {
    const id = String(a.ref).replace("Preset ", "");
    const p = presets[id];
    if (!p) throw new Error("no objects found");
    return { ref: a.ref, name: p.name, lock: p.lock ?? "", rows: p.rows.map((r) => ({ ...r })), dependencies: p.deps ?? [], ...(p.truncated ? { truncated: true } : {}) };
  });
  h.fake.on("cmd", (a) => ({ command: a.command, feedback: clone(String(a.command)) }));
  h.fake.on("fixtureAttributes", (a) => {
    const list = attributes(Number(String(a.ref).split(" ")[1]));
    return { total: list.length, count: list.length, attributes: list.map((attribute) => ({ attribute })) };
  });
});

const call = (args: Record<string, unknown>) => h.callJson("gma3_clone_fixtures", args);

test("two lamps to four: one command per block and preset, values read back, presets without values skipped", async () => {
  const { result, isError, text } = await call({ from: [301, 302], to: [101, 102, 103, 104], presets: ["2.1", "4.1"] });
  assert.equal(isError, false, text);
  assert.equal(result.verification.status, "matched");
  assert.deepEqual(h.fake.commands, [
    "Clone Fixture 301 Thru 302 At Fixture 101 Thru 102 If Preset 2.1 /NoConfirmation /Merge",
    "Clone Fixture 301 Thru 302 At Fixture 103 Thru 104 If Preset 2.1 /NoConfirmation /Merge",
  ]);
  assert.equal(presets["2.1"].rows.find((r) => r.fixture === "104" && r.attribute === "Tilt")!.value, 40);
  assert.deepEqual(result.presets, [{ preset: "2.1", name: "Pos", copied: 8 }]);
  assert.deepEqual(result.skipped, [{ preset: "4.1", reason: "holds nothing for FID 301, 302" }]);
  // Again: everything is there already.
  const again = await call({ from: [301, 302], to: [101, 102, 103, 104], presets: ["2.1"] });
  assert.equal(again.result.verification.status, "matched");
  assert.match(again.result.summary, /Nothing to copy; nothing was sent/);
  assert.equal(h.fake.commands.length, 2);
});

test("a global value is found from any fixture of the type and set for the whole destination type", async () => {
  const { result, text } = await call({ from: [302], to: [103], presets: ["5.1"] });
  assert.equal(result.verification.status, "matched", text);
  assert.match(result.warnings.join(" "), /global values: they are set for every fixture of type New Spot/);
  assert.equal(presets["5.1"].rows.find((r) => r.fixture === "101")!.value, 68.6);
});

test("an attribute the destination does not have is a warning, not a failure", async () => {
  const { result } = await call({ from: [301], to: [101], presets: ["3.1"] });
  assert.equal(result.verification.status, "matched");
  assert.deepEqual(result.presets[0].notCopied, ["Prism"]);
  assert.match(result.warnings.join(" "), /Prism is not an attribute of every destination/);
});

test("other values at the destination need replace: true; preview lists them and sends nothing", async () => {
  presets["2.1"].rows.push(row(101, "Pan", 99));
  const no = await call({ from: [301], to: [101], presets: ["2.1"] });
  assert.equal(no.result.outcome, "failed");
  assert.match(no.result.summary, /already has other values in Preset 2\.1 \(FID 101\); pass replace: true/);
  const pv = await call({ from: [301], to: [101], presets: ["2.1"], preview: true });
  assert.equal(pv.isError, false);
  assert.deepEqual(pv.result.plan, [{ preset: "2.1", name: "Pos", replaces: [{ fid: 101, attributes: ["Pan"] }] }]);
  assert.equal(pv.result.commands.length, 1);
  assert.deepEqual(h.fake.commands, []);
  const yes = await call({ from: [301], to: [101], presets: ["2.1"], replace: true });
  assert.equal(yes.result.verification.status, "matched");
  assert.deepEqual(yes.result.presets[0].replaced, [{ fid: 101, attributes: ["Pan"] }]);
  assert.equal(presets["2.1"].rows.find((r) => r.fixture === "101" && r.attribute === "Pan")!.value, 10);
  assert.deepEqual(h.fake.commands, ["Clone Fixture 301 At Fixture 101 If Preset 2.1 /NoConfirmation /MergeHighPriority"]);
});

test("the console's OK is not taken for a copy: nothing copied, a wrong value and a changed bystander are mismatches", async () => {
  for (const [how, why] of [["nothing", /nothing was copied from FID 301 to FID 101/], ["wrong", /FID 101 does not have FID 301's value for Pan \(15 instead of 10 %\), Tilt \(25 instead of 20 %\); it is another fixture type/], ["bystander", /other values changed: 900 Pan/]] as const) {
    broken = how;
    const { result, isError } = await call({ from: [301], to: [101], presets: ["2.1"], replace: true });
    assert.equal(isError, true, how);
    assert.equal(result.verification.status, "mismatched");
    assert.match(result.verification.detail, why);
  }
});

test("refusals send nothing: bad lists, missing fixtures and presets, a locked or incomplete preset", async () => {
  presets["2.2"] = { name: "Locked", lock: "UL", rows: [row(301, "Pan", 1)] };
  presets["2.3"] = { name: "Cut", truncated: true, rows: [row(301, "Pan", 1)] };
  for (const [args, why] of [
    [{ from: [], to: [101], presets: ["2.1"] }, /from must list/],
    [{ from: [301, 302], to: [101, 102, 103], presets: ["2.1"] }, /as many as from, or a multiple/],
    [{ from: [301], to: [301], presets: ["2.1"] }, /in from and in to/],
    [{ from: [301], to: [101, 101], presets: ["2.1"] }, /lists a fixture twice/],
    [{ from: [301], to: [101], presets: ["2.1", "2.1"] }, /appears twice/],
    [{ from: [301], to: [101], presets: ["2"] }, /presets\[0\] must be/],
    [{ from: [301], to: [777], presets: ["2.1"] }, /not in the patch: FID 777/],
    [{ from: [301], to: [101], presets: ["9.9"] }, /Preset 9\.9 does not exist/],
    [{ from: [301], to: [101], presets: ["2.2"] }, /Preset 2\.2 is locked/],
    [{ from: [301], to: [101], presets: ["2.3"] }, /not read completely/],
  ] as const) {
    const { result } = await call(args as unknown as Record<string, unknown>);
    assert.equal(result.outcome, "failed", JSON.stringify(args));
    assert.match([...(result.validationErrors ?? []), result.summary].join(" "), why);
  }
  assert.deepEqual(h.fake.commands, []);
});

test("a command that fails stops the rest; what was sent is still read back", async () => {
  let n = 0;
  h.fake.on("cmd", (a) => ({ command: a.command, feedback: ++n === 2 ? "Error: refused" : clone(String(a.command)) }));
  const { result, isError } = await call({ from: [301], to: [101], presets: ["2.1", "3.1", "5.1"] });
  assert.equal(isError, true);
  assert.equal(result.outcome, "partial");
  assert.equal(n, 2);
  assert.match(result.verification.detail, /Preset 3\.1: nothing was copied/);
  assert.deepEqual(result.presets.map((p: { preset: string; copied: number }) => [p.preset, p.copied]), [["2.1", 2], ["3.1", 0]]);
});

test("rowsFor: a fixture's own row wins over its type's global one; the patch list's type may carry a number", () => {
  const rows = [row(301, "Dimmer", 50, "global"), row(302, "Dimmer", 80)];
  assert.equal(rowsFor(rows, 301, "3 Old Spot").get("|Dimmer")!.value, 50);
  assert.equal(rowsFor(rows, 302, "Old Spot").get("|Dimmer")!.value, 80);
  assert.equal(rowsFor(rows, 101, "New Spot").size, 0);
});

test("a value the destination had before does not count as copied, and a lost one is a mismatch", async () => {
  presets["2.1"].rows.push(row(101, "Pan", 10), row(101, "Zoom", 7));
  broken = "nothing";
  let r = await call({ from: [301], to: [101], presets: ["2.1"] });
  assert.equal(r.result.verification.status, "mismatched");
  assert.match(r.result.verification.detail, /FID 101 got nothing for Tilt/);
  assert.equal(r.result.presets[0].copied, 0);
  // The clone works but takes the destination's own Zoom value with it.
  broken = "zoom";
  r = await call({ from: [301], to: [101], presets: ["2.1"] });
  assert.equal(r.result.verification.status, "mismatched");
  assert.match(r.result.verification.detail, /other values changed: 101 Zoom/);
});

test("an attribute that did not arrive is a mismatch when the destination's attributes cannot be read", async () => {
  h.fake.on("fixtureAttributes", () => { throw new Error("raised"); });
  const { result } = await call({ from: [301], to: [101], presets: ["3.1"] });
  assert.equal(result.verification.status, "mismatched");
  assert.match(result.verification.detail, /got nothing for Prism/);
  // A channel whose attribute did not resolve could be the missing one.
  h.fake.on("fixtureAttributes", () => ({ total: 2, count: 2, attributes: [{ attribute: "Gobo1" }, { uiChannel: 2 }] }));
  presets["3.1"].rows = [row(301, "Gobo1", 5), row(301, "Prism", 9)];
  const unnamed = await call({ from: [301], to: [101], presets: ["3.1"] });
  assert.match(unnamed.result.verification.detail, /got nothing for Prism/);
});
