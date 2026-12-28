import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { startHarness, type Harness } from "./helpers/tool-harness.ts";
import { MAX_VALUE_SOURCES, registerStoredValueTools, valueCell, valueRows } from "../src/tools/storedvaluetable.ts";

type Row = Record<string, unknown>;
const RED = { valid: true, addr: "14.14.1.4.4.1", name: "Red", pool: 4, no: 1 };
const row = (fixture: string, attribute: string, value: number, extra: Row = {}): any => ({ fixture, attribute, value, stepCount: 1, ...extra });

/** Presets by "pool.number"; Sequence 1's cues with their parts' rows. */
class Show {
  presets = new Map<string, Row>();
  cues = new Map<number, { name: string; parts: Array<{ part: number; rows: any[]; own?: boolean; fail?: string; truncated?: boolean }> }>();
  install(h: Harness) {
    h.fake.on("children", (args) => {
      if (args.ref !== "Sequence 1") throw new Error(`no object found for '${args.ref}'`);
      const items = [{ name: "CueZero", class: "Cue", fields: { No: 0 } }, ...[...this.cues].map(([no, c]) => ({ name: c.name, class: "Cue", fields: { No: no * 1000 } }))];
      return { total: items.length, offset: 0, count: items.length, items };
    });
    h.fake.on("cueContents", (args) => {
      const c = this.cues.get(Number(String(args.ref).match(/^Sequence 1 Cue ([\d.]+)$/)?.[1]));
      if (!c) throw new Error(`no object found for '${args.ref}'`);
      return { ref: args.ref, sequence: { name: "Main" }, cue: { name: c.name }, parts: c.parts.map((p) => ({ part: p.part, ownDataPresent: p.own ?? p.rows.length > 0 })) };
    });
    h.fake.on("preset.read", (args) => {
      const ref = String(args.ref);
      const p = this.presets.get(ref.replace("Preset ", ""));
      if (p) return { ref, dependencies: [], ...p };
      const m = ref.match(/^Sequence 1 Cue ([\d.]+) Part (\d+)$/);
      const part = m && this.cues.get(Number(m[1]))?.parts.find((x) => x.part === Number(m[2]));
      if (!part) throw new Error(`no object found for '${ref}'`);
      if (part.fail) throw new Error(part.fail);
      return { ref, rows: part.rows, dependencies: [], truncated: part.truncated === true };
    });
  }
}

let h: Harness;
let show: Show;
before(async () => {
  h = await startHarness(registerStoredValueTools);
});
after(() => h.close());
beforeEach(() => {
  h.fake.reset();
  show = new Show();
  show.install(h);
});
const read = (args: Row) => h.callJson("gma3_stored_values", args);

test("cells and rows: fixtures with the same values share a row, a preset value names its preset, phasers keep their fields", () => {
  assert.equal(valueCell(row("1", "Dimmer", 50, { cooked: true })), 50);
  assert.equal(valueCell(row("1", "R", 100, { absPreset: RED })), '100 = Preset 4.1 "Red"');
  assert.deepEqual(valueCell(row("1", "Dimmer", 50, { fade: 2 })), { value: 50, fade: 2 });
  assert.deepEqual(valueCell({ fixture: "1", attribute: "Tilt", stepCount: 2, steps: [{ step: 1, absolute: 0 }, { step: 2, absolute: 100 }], phase: 90 }), { steps: 2, stepValues: [0, 100], phase: 90 });
  const rows = valueRows([row("10", "Tilt", 5), row("9", "Dimmer", 0), row("9", "Tilt", 5), row("10", "Dimmer", 0), row("11", "Dimmer", 0), row("12.2", "Dimmer", 7)]);
  assert.deepEqual(rows, [{ fixtures: "9-10", Dimmer: 0, Tilt: 5 }, { fixtures: "11", Dimmer: 0 }, { fixtures: "12.2", Dimmer: 7 }]);
});

test("several presets in one call; a missing or cut one makes the answer incomplete", async () => {
  show.presets.set("4.1", { name: "Red", rows: [row("1", "R", 100), row("2", "R", 100)] });
  show.presets.set("4.2", { name: "Cut", rows: [row("1", "R", 1)], truncated: true });
  const { result } = await read({ presets: ["4.1", "4.1"] });
  assert.deepEqual(result, { complete: true, values: [{ ref: "Preset 4.1", name: "Red", rows: [{ fixtures: "1-2", R: 100 }] }] });
  const bad = await read({ presets: ["4.1", "4.2", "4.9"] });
  assert.equal(bad.result.complete, false);
  assert.match(bad.result.problems.join(), /Preset 4\.2: more than 1 values.*Preset 4\.9: does not exist/);
  assert.equal(bad.result.values.length, 3);
});

test("cues of a sequence: a range, filters, parts with data, and what could not be read", async () => {
  show.cues.set(1, { name: "One", parts: [{ part: 0, rows: [row("101", "Dimmer", 100, { cooked: true }), row("102", "Dimmer", 100), row("103", "Tilt", 20)] }, { part: 1, rows: [] }] });
  show.cues.set(2.5, { name: "Two", parts: [{ part: 0, rows: [] }, { part: 1, rows: [row("101", "Dimmer", 10)] }] });
  show.cues.set(4, { name: "Four", parts: [{ part: 0, rows: [], own: true, fail: "broken" }] });
  const range = await read({ sequence: 1, from: 1, to: 3 });
  assert.equal(range.result.complete, true, JSON.stringify(range.result));
  assert.deepEqual(range.result.values, [
    { ref: "Cue 1", name: "One", fromRecipes: 1, notFromRecipes: 2, rows: [{ fixtures: "101-102", Dimmer: 100 }, { fixtures: "103", Tilt: 20 }] },
    { ref: "Cue 2.5 Part 1", name: "Two", rows: [{ fixtures: "101", Dimmer: 10 }] },
  ]);
  const narrow = await read({ sequence: 1, cues: [1], fixtures: "101 Thru 102", attributes: ["dimmer", "Iris"] });
  assert.deepEqual(narrow.result.values[0].rows, [{ fixtures: "101-102", Dimmer: 100 }]);
  assert.deepEqual(narrow.result.attributesNotFound, ["iris"]);
  const bad = await read({ sequence: 1, cues: [4, 7] });
  assert.equal(bad.result.complete, false);
  assert.match(bad.result.problems.join(), /Cue 4: broken.*Cue 7: .*no object found/);
});

test("max_rows and a long range: what is left out is said, next goes on", async () => {
  for (let i = 1; i <= MAX_VALUE_SOURCES + 2; i++) show.cues.set(i, { name: `C${i}`, parts: [{ part: 0, rows: [row("1", "Dimmer", i), row("2", "Dimmer", 0)] }] });
  const r = await read({ sequence: 1, from: 1, max_rows: 3 });
  assert.equal(r.result.complete, false);
  assert.deepEqual(r.result.next, { from: String(MAX_VALUE_SOURCES + 1) });
  assert.match(r.result.problems.join(), /117 row\(s\) over max_rows 3/);
  assert.deepEqual(r.result.values.slice(0, 3).map((x: any) => [x.rows.length, x.rowsLeftOut ?? 0]), [[2, 0], [1, 1], [0, 2]]);
});

test("wrong arguments are refused before anything is read", async () => {
  for (const [args, re] of [
    [{}, /give either presets/],
    [{ presets: ["4.1"], sequence: 1, cues: [1] }, /give either presets/],
    [{ sequence: 1 }, /give either cues/],
    [{ sequence: 1, cues: [1], from: 2 }, /give either cues/],
    [{ presets: ["4"] }, /presets\[0\]/],
    [{ presets: ["4.1"], fixtures: "Group 3" }, /groups are not expanded/],
    [{ presets: ["4.1"], attributes: ["a b"] }, /attributes\[0\]/],
  ] as const) {
    const r = await h.call("gma3_stored_values", args);
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, re);
  }
  assert.equal(h.fake.requests.length, 0);
});

test("global and universal values are rows of their own and pass the fixtures filter; presets of two pools stay apart; a reversed range is refused", async () => {
  show.presets.set("4.1", { name: "Red", byFixtures: true, truncated: false, rows: [row("101", "R", 100, { mode: "Global", fixtureType: "Spot" }), row("101", "G", 5), row("105", "G", 5)] });
  const g = await read({ presets: ["4.1"], fixtures: "105" });
  assert.deepEqual(g.result.values[0].rows, [{ fixtures: "101", mode: "global", fixtureType: "Spot", R: 100 }, { fixtures: "105", G: 5 }]);
  const other = { ...RED, addr: "14.14.2.4.4.1" };
  assert.equal(valueRows([row("1", "R", 100, { absPreset: RED }), row("2", "R", 100, { absPreset: other })]).length, 2);
  const types = valueRows([row("1", "R", 5, { mode: "Global", fixtureType: "A|x" }), row("2", "R", 5, { mode: "Global", fixtureType: "A|y" })]);
  assert.deepEqual(types.map((x) => x.fixtureType), ["A|x", "A|y"]);
  const back = await read({ sequence: 1, from: 10, to: 1 });
  assert.equal(back.isError, true);
  assert.match(back.text, /from 10 is after to 1/);
});
