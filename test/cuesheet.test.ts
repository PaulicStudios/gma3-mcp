import { test } from "node:test";
import assert from "node:assert/strict";
import { startHarness } from "./helpers/tool-harness.ts";
import { registerCueSheetTools } from "../src/tools/cuesheet.ts";
import { fixtureRuns } from "../src/tools/groups.ts";

type Row = Record<string, unknown>;
const ref = (pool: number, no: number, name: string) => ({ valid: true, addr: `14.14.1.5.${pool}.${no}`, addrNative: `P.${pool}.${no}`, name, pool, no });
const FULL = ref(1, 1, "Full");
const RED = ref(4, 2, "Red");
interface Cue { distance?: string; commandOff?: boolean; phaser?: number; name: string; props?: Row; timing?: Row; command?: string; lines?: Row[]; rows?: Row[]; fail?: boolean }

async function setup() {
  const h = await startHarness(registerCueSheetTools);
  const lamp = (f: string, attribute: string, x: Row): Row => ({ fixture: f, attribute, value: 0, stepCount: 1, mode: "selective", ...x });
  const cues = new Map<number, Cue>([
    [1, { name: "Start", timing: { cueInFade: "2.00", transition: "SCurve" }, command: "Off Sequence 9", lines: [{ g: 31, p: FULL }], rows: [lamp("101", "Dimmer", { value: 100, absPreset: FULL }), lamp("201", "Dimmer", { value: 100, absPreset: FULL })] }],
    [2, { name: "Red", lines: [{ g: 32, p: RED, mtx: 3, XBlock: "2" }], rows: [lamp("101", "ColorRGB_R", { value: 100, absPreset: RED }), lamp("101", "ColorRGB_G", { value: 0, absPreset: RED })] }],
    [2.5, { name: "Wave", props: { trigType: "Follow", note: "breakdown" }, rows: [lamp("101", "Dimmer", { value: null, stepCount: 2, steps: [{ step: 1, absolute: 0 }, { step: 2, absolute: 100 }] })] }],
    [3, { name: "End", props: { release: "Yes" }, rows: [lamp("201", "Dimmer", { value: 30.001 })] }],
  ]);
  const presets = new Map<string, { name: string; rows: Row[] }>([["4.2", { name: "Red", rows: [lamp("101", "ColorRGB_R", { value: 100 }), lamp("102", "ColorRGB_R", { value: 100 }), lamp("103", "ColorRGB_R", { value: 100 })] }]]);
  const state = { show: "demo", failLines: false, failPreset: false, partList: false };
  h.fake.on("ping", () => ({ bridgeVersion: "0.62.0" }));
  h.fake.on("show.files", () => ({ current: state.show }));
  h.fake.on("children", (a) => {
    const at = String(a.ref);
    if (at === "Sequence 5") { const items = [...cues].map(([no, c], i) => ({ name: c.name, class: "Cue", index: i + 3, fields: { No: Math.round(no * 1000) } })); return { total: items.length, offset: 0, count: items.length, items }; }
    if (at === "DataPool.PresetPools.4") { const items = [...presets].map(([k, p]) => ({ name: p.name, class: "Preset", index: Number(k.split(".")[1]) })); if (state.partList) return { total: items.length + 5, offset: 0, count: 0, items: [], enumerationError: "stopped" }; return { total: items.length, offset: 0, count: items.length, items }; }
    if (/^Preset 4\.\d+$/.test(at)) return { total: 0, offset: 0, count: 0, items: [] };
    const step = at.match(/^Sequence 5 Cue ([\d.]+) Part 0\.1\.1(\.1)?$/);
    if (step) return { total: 1, offset: 0, count: 1, items: [{ class: "Step", index: 1, fields: { ACCELX: 0, Preset: { class: "Preset", addr: "14.14.1.5.1.1" } } }] };
    const m = at.match(/^Sequence 5 Cue ([\d.]+) Part 0$/);
    const c = m && cues.get(Number(m[1]));
    if (!c) throw new Error(`no object found for '${at}'`);
    if (state.failLines) throw new Error("the console is busy");
    const items = (c.lines ?? []).map((l, i) => ({ class: "StandardRecipe", index: i + 1, name: "Recipe", fields: a.asText === false
      ? { Name: "Recipe", Enabled: true, Selection: { class: "Group", index: l.g, name: `Group name ${String(l.g)}` }, Values: { class: "Preset", ...(l.p as Row) }, MAtricks: l.mtx ? { class: "MAtrick", index: l.mtx, name: "Pairs" } : null, SelectionMode: "Normal", SelectionFromValue: false }
      : { XBlock: l.XBlock ?? "None", FadeFromX: "None" } }));
    if (c.phaser !== undefined) items.push({ class: "PhaserRecipe", index: 1, name: "Effect", fields: { Name: "Effect", Enabled: true, Selection: { class: "Group", index: 31, addr: "14.14.1.6.31", name: "Group name 31" }, Values: null, MAtricks: null, SelectionMode: "Normal", SPEEDX: c.phaser } } as never);
    return { total: items.length, offset: 0, count: items.length, items };
  });
  h.fake.on("cueContents", (a) => {
    const c = cues.get(Number(String(a.ref).match(/Cue ([\d.]+)$/)![1]))!;
    if (c.fail) throw new Error("timeout");
    return {
      sequence: { tracking: "Yes" },
      cue: { name: c.name, trigType: "Go", trigTime: "0.00", release: "No", break: "", note: "", ...(c.props ?? {}) },
      parts: [{ part: 0, name: c.name, timing: { cueInFade: "0.00", cueInDelay: "0.00", cueOutFade: "CueTiming", cueOutDelay: "CueTiming", snapDelay: "None", transition: "Linear", trackingDistance: c.distance ?? "", ...(c.timing ?? {}) }, command: { text: c.command ?? "", enabled: !c.commandOff, delay: "0.00" }, mib: {}, ownDataPresent: true, recipes: (c.lines ?? []).map((l, i) => ({ index: i + 1, selection: `Group ${String(l.g)}` })), otherChildren: c.phaser !== undefined ? [{ class: "PhaserRecipe", name: "Effect" }] : [] }],
    };
  });
  h.fake.on("preset.read", (a) => {
    const p = String(a.ref).match(/^Preset ([\d.]+)$/);
    if (p && state.failPreset) throw new Error("timeout");
    if (p) { const x = presets.get(p[1]); if (!x) throw new Error("no objects found"); return { ref: a.ref, ...x, dependencies: [] }; }
    return { rows: cues.get(Number(String(a.ref).match(/Cue ([\d.]+) Part/)![1]))!.rows ?? [], byFixtures: true };
  });
  return { h, cues, presets, state, lamp, sheet: (args: Row) => h.callJson("gma3_cue_sheet", args), snap: (args: Row) => h.callJson("gma3_snapshot", args) };
}

test("a sheet names only what is set; names of groups and presets once", async () => {
  const s = await setup();
  try {
    const { result, isError, text } = await s.sheet({ sequence: 5 });
    assert.equal(isError, false, text);
    assert.equal(result.complete, true, text);
    assert.deepEqual(result.cues.map((c: Row) => c.cue), ["1", "2", "2.5", "3"]);
    const one = result.cues[0];
    assert.equal(one.fade, 2);
    assert.equal(one.transition, "SCurve");
    assert.equal(one.command, "Off Sequence 9");
    assert.deepEqual(one.lines, ["Group 31 < Preset 1.1"]);
    assert.equal(["trigger", "snap_delay", "delay", "out_fade", "out_delay", "tracking_distance"].some((k) => k in one), false, "out times that follow the in times are not named");
    assert.deepEqual(result.cues[1].lines, ["Group 32 < Preset 4.2 MAtricks 3 XBlock=2"]);
    assert.equal(result.cues[1].fade, undefined);
    assert.match(result.cues[2].trigger, /^Follow/);
    assert.equal(result.cues[2].note, "breakdown");
    assert.equal(result.cues[3].release, true);
    assert.deepEqual(result.groups, { 31: "Group name 31", 32: "Group name 32" });
    assert.deepEqual(result.presets, { "1.1": "Full", "4.2": "Red" });
    assert.deepEqual(result.matricks, { 3: "Pairs" });
    // The stored values are only read for state.
    assert.equal(s.h.fake.requests.some((r) => r.op === "preset.read"), false);
    assert.deepEqual((await s.sheet({ sequence: 5, from: 2, to: 2.9 })).result.cues.map((c: Row) => c.cue), ["2", "2.5"]);
    const some = (await s.sheet({ sequence: 5, cues: [3, 9] })).result;
    assert.equal(some.complete, false);
    assert.match(some.problems[0], /cue 9/);
  } finally {
    await s.h.close();
  }
});

test("state follows tracking, a Release and an unreadable cue", async () => {
  const s = await setup();
  try {
    const st = async (args: Row) => (await s.sheet({ sequence: 5, state: [101, 201], ...args })).result;
    const all = await st({});
    assert.deepEqual(all.cues.map((c: Row) => (c.state as Row)[101]), ["Dimmer Preset 1.1", "ColorRGB_R,ColorRGB_G Preset 4.2", "Dimmer 2 steps*", "-"]);
    assert.equal(201 in all.cues[2].state, false, "the same as in the cue before");
    assert.equal(all.cues[3].state[201], "Dimmer 30");
    // A later part of the list still knows what came before.
    assert.equal((await st({ cues: [2] })).cues[0].state[201], "Dimmer ~Preset 1.1");
    s.cues.get(2)!.fail = true;
    const bad = await st({});
    assert.equal(bad.complete, false);
    assert.equal(bad.cues[2].state[201], "?");
    assert.match(bad.cues[2].state.unsure, /cue 2 could not be read/);
    assert.equal(bad.cues[3].state.unsure, undefined, "a Release cue starts afresh");
  } finally {
    await s.h.close();
  }
});

test("state from cue.values: many cues per request, the same answer as from the whole cues", async () => {
  const s = await setup();
  try {
    const args = { sequence: 5, state: [101, 201] };
    const whole = (await s.sheet(args)).result;
    const all = (await s.sheet({ sequence: 5, state: "all" })).result;
    s.h.fake.requests.length = 0;
    s.h.fake.on("cue.values", (a) => {
      const list = [...s.cues].filter(([no]) => no * 1000 <= Number(a.to));
      const at = Number(a.resume ?? 1);
      const want = a.fixtures as string[] | undefined;
      return {
        tracking: "Yes",
        cues: list.slice(at - 1, at + 1).map(([no, c]) => ({ no: no * 1000, name: c.name, release: c.props?.release ?? "No", break: "", parts: [{ part: 0, ownData: true, trackingDistance: c.distance ?? "", rows: (c.rows ?? []).filter((r) => !want || want.includes(String(r.fixture))) }] })),
        ...(at + 2 <= list.length ? { next: at + 2 } : {}),
      };
    });
    assert.deepEqual((await s.sheet(args)).result, whole);
    assert.equal(s.h.fake.requests.filter((r) => r.op === "cue.values").length, 2);
    assert.equal(s.h.fake.requests.some((r) => r.op === "preset.read"), false);
    assert.deepEqual((await s.sheet({ sequence: 5, state: "all" })).result, all);
    // Only the listed cue is read whole.
    s.h.fake.requests.length = 0;
    assert.equal((await s.sheet({ ...args, cues: [2] })).result.cues[0].state[201], "Dimmer ~Preset 1.1");
    assert.equal(s.h.fake.requests.filter((r) => r.op === "cueContents").length, 1);
    s.h.fake.on("cue.values", () => ({ tracking: "Yes", cues: [1, 2].map((no) => ({ no: no * 1000, name: "x", release: "No", break: "", parts: [{ part: 0, ownData: true, trackingDistance: "", rows: [], ...(no === 2 ? { unread: "no table" } : {}) }] })) }));
    const blind = (await s.sheet({ ...args, cues: [2] })).result;
    assert.equal(blind.complete, false, "a listed cue that was not read, too");
    s.h.fake.on("cue.values", () => ({ tracking: "Yes", cues: [] }));
    const lost = await s.sheet(args);
    assert.equal(lost.isError, true);
    assert.match(lost.text, /the values of cue 1, 2, 2\.5, 3 were not answered/);
  } finally {
    await s.h.close();
  }
});

test("a snapshot finds exactly what changed", async () => {
  const s = await setup();
  try {
    const saved = await s.snap({ action: "save", name: "before", sequences: [5], preset_pools: [4] });
    assert.deepEqual(saved.result, { saved: true, name: "before", show: "demo", cues: 4, presets: 1 });
    const same = (await s.snap({ action: "compare", name: "before" })).result;
    assert.match(same.summary, /^Nothing changed; 5 /);
    // Rounding noise is no change.
    s.cues.get(3)!.rows![0].value = 30.0011;
    assert.match((await s.snap({ action: "compare", name: "before" })).result.summary, /^Nothing changed/);
    s.cues.get(1)!.timing!.cueInFade = "3.00";
    s.cues.get(2)!.lines![0].XBlock = "4";
    s.cues.delete(2.5);
    s.cues.set(4, { name: "New" });
    for (const r of s.presets.get("4.2")!.rows) r.value = 50;
    const d = (await s.snap({ action: "compare", name: "before" })).result;
    assert.deepEqual(d.changed, [
      { ref: "Sequence 5 Cue 1", name: "Start", what: ["times"] },
      { ref: "Sequence 5 Cue 2", name: "Red", what: ["recipe lines"] },
      { ref: "Preset 4.2", name: "Red", values: "101 Thru 103" },
    ]);
    assert.deepEqual(d.added, ["Sequence 5 Cue 4"]);
    assert.deepEqual(d.removed, ["Sequence 5 Cue 2.5"]);
    assert.equal((await s.snap({ action: "list" })).result.snapshots.length, 1);
    s.state.show = "other";
    assert.equal((await s.snap({ action: "compare", name: "before" })).isError, true);
    assert.deepEqual(s.h.fake.commands, []);
  } finally {
    await s.h.close();
  }
});

test("an incomplete read is never kept; an incomplete comparison says so", async () => {
  const s = await setup();
  try {
    assert.equal((await s.snap({ action: "compare", name: "x" })).isError, true);
    assert.equal((await s.snap({ action: "save", name: "x" })).isError, true);
    s.state.failLines = true;
    const no = (await s.snap({ action: "save", name: "x", sequences: [5] })).result;
    assert.equal(no.saved, false);
    s.state.failLines = false;
    assert.equal((await s.snap({ action: "save", name: "x", sequences: [5] })).result.saved, true);
    s.cues.get(2)!.fail = true;
    const d = (await s.snap({ action: "compare", name: "x" })).result;
    assert.equal(d.complete, false);
    assert.match(d.summary, /NOT everything could be read/);
    assert.equal(d.changed, undefined, "a cue that could not be read is not called changed");
  } finally {
    await s.h.close();
  }
});

test("fixture ids in short", () => {
  assert.equal(fixtureRuns(["103", "101", "102", "301", "302", "501.1", "501.2"]), "101 Thru 103 + 301 + 302 + 2 cell(s) of 501");
});

test("state: the relative layer runs on its own, a tracking distance makes what tracks unknown", async () => {
  const s = await setup();
  try {
    const FRONT = ref(2, 1, "Front");
    const CIRCLE = ref(21, 3, "Circle");
    const pan = (x: Row) => s.lamp("101", "Pan", x);
    const steps = [{ step: 1, relative: -5 }, { step: 2, relative: 5 }];
    s.cues.clear();
    s.cues.set(1, { name: "a", rows: [pan({ value: 40, hasAbsolute: true, hasRelative: false, absPreset: FRONT })] });
    s.cues.set(2, { name: "b", rows: [pan({ value: null, hasAbsolute: false, hasRelative: true, relPreset: CIRCLE, stepCount: 2, steps })] });
    s.cues.set(3, { name: "c", rows: [pan({ value: 60, hasAbsolute: true, hasRelative: true, relPreset: CIRCLE, stepCount: 2, steps })], distance: "1" });
    s.cues.set(4, { name: "d" });
    s.cues.set(5, { name: "e", rows: [pan({ value: 10, mode: "global" })] });
    const { result } = await s.sheet({ sequence: 5, state: [101] });
    assert.deepEqual(result.cues.map((c: Row) => (c.state as Row)[101]), [
      "Pan Preset 2.1",
      "Pan relative Preset 21.3*",
      "Pan 60",
      "Pan ? (tracking distance in cue 3)",
      "Pan 10",
    ]);
    assert.equal(result.cues[2].tracking_distance, "1");
    assert.match(result.problems.join(), /global or universal values in cue 5/);
  } finally {
    await s.h.close();
  }
});

test("phaser recipe lines and a switched-off command are shown, and a changed phaser line is found", async () => {
  const s = await setup();
  try {
    s.cues.set(6, { name: "Fx", phaser: 0.5, command: "Off Sequence 9", commandOff: true });
    const { result } = await s.sheet({ sequence: 5, cues: [6] });
    assert.match(result.cues[0].lines[0], /^Group 31 .*\(PhaserRecipe\)/);
    assert.equal(result.cues[0].command, "Off Sequence 9 (off)");
    assert.equal((await s.snap({ action: "save", name: "x", sequences: [5] })).result.saved, true);
    s.cues.get(6)!.phaser = 1;
    assert.deepEqual((await s.snap({ action: "compare", name: "x" })).result.changed, [{ ref: "Sequence 5 Cue 6", name: "Fx", what: ["recipe lines"] }]);
  } finally {
    await s.h.close();
  }
});

test("a renamed preset is one change; what could not be read or listed is never called removed", async () => {
  const s = await setup();
  try {
    assert.equal((await s.snap({ action: "save", name: "x", sequences: [5], preset_pools: [4] })).result.saved, true);
    s.presets.get("4.2")!.name = "Crimson";
    for (const r of s.cues.get(2)!.rows!) r.absPreset = { ...RED, name: "Crimson", addrNative: "P.4.Crimson" };
    (s.cues.get(2)!.lines![0].p as Row) = { ...RED, name: "Crimson" };
    assert.deepEqual((await s.snap({ action: "compare", name: "x" })).result.changed, [{ ref: "Preset 4.2", name: "Crimson", what: ["name"] }]);
    for (const k of ["failPreset", "partList"] as const) {
      s.state[k] = true;
      const d = (await s.snap({ action: "compare", name: "x" })).result;
      assert.equal(d.complete, false, k);
      assert.equal(d.removed, undefined, k);
      s.state[k] = false;
    }
  } finally {
    await s.h.close();
  }
});

test("cue.sheet: many cues per request, the same answer as cue by cue; an older bridge is read the old way", async () => {
  const s = await setup();
  try {
    s.cues.get(3)!.phaser = 1;
    s.cues.get(1)!.commandOff = true;
    const calls = [{ sequence: 5 }, { sequence: 5, from: 2, to: 2.9 }, { sequence: 5, cues: [3, 9] }, { sequence: 5, state: [101, 201] }];
    const old = [];
    for (const c of calls) old.push((await s.sheet(c)).result);
    const asked: Row[] = [];
    s.h.fake.on("cue.sheet", async (a) => {
      asked.push(a);
      const list = [...s.cues];
      const out: Row[] = [];
      const at = Number(a.resume ?? 1);
      for (const [no, c] of list.slice(at - 1, at + 1)) {
        const k = no * 1000;
        if ((a.from !== undefined && k < Number(a.from)) || (a.to !== undefined && k > Number(a.to)) || (a.cues && !(a.cues as number[]).includes(k))) continue;
        const ref = `Sequence 5 Cue ${no}`;
        const whole = s.h.fake.handlerFor("cueContents")!({ ref }) as { cue: Row; parts: Row[] };
        const lines = s.h.fake.handlerFor("children")!({ ref: `${ref} Part 0`, asText: false }) as { items: Row[] };
        const cols = s.h.fake.handlerFor("children")!({ ref: `${ref} Part 0` }) as { items: Row[] };
        out.push({ no: k, name: c.name, props: whole.cue, parts: [{ part: 0, timing: whole.parts[0].timing, command: whole.parts[0].command, lines: lines.items.map((l, i) => ({ ...l, fields: { ...(cols.items[i].fields as Row), ...(l.fields as Row) } })) }] });
      }
      return { cues: out, unnumbered: 0, held: Number(a.held ?? 0) + out.length, ...(at + 2 <= list.length ? { next: at + 2 } : {}) };
    });
    s.h.fake.requests.length = 0;
    for (const [i, c] of calls.entries()) assert.deepEqual((await s.sheet(c)).result, old[i], JSON.stringify(c));
    assert.equal(asked.length, 8, "two requests per sheet here");
    assert.deepEqual([asked[2].from, asked[2].to, asked[4].cues, asked[1].held], [2000, 2900, [3000, 9000], 2]);
    assert.equal(s.h.fake.requests.some((r) => r.op === "cueContents"), true, "the state is still read from the whole cues here");
    s.h.fake.requests.length = 0;
    await s.sheet({ sequence: 5 });
    assert.deepEqual(s.h.fake.requests.map((r) => r.op).filter((o) => o !== "ping"), ["cue.sheet", "cue.sheet"], "the listing is not needed");
    s.h.fake.on("cue.sheet", () => ({ cues: [{ no: 1000, name: "a", props: {}, parts: [{ part: 0, lines: [], unread: "its recipe lines could not be listed" }] }, { no: 2000, name: "b", props: {}, parts: [], unread: "its parts could not be listed" }], unnumbered: 1, more: 3000 }));
    const bad = (await s.sheet({ sequence: 5 })).result;
    assert.equal(bad.complete, false);
    assert.deepEqual(bad.cues.map((c: Row) => c.unread), [true, true]);
    assert.match(bad.problems.join("\n"), /1 cue\(s\) of Sequence 5 without a readable number[^]*go on with from: 3[^]*recipe lines could not be listed[^]*parts could not be listed/);
    assert.equal(bad.next, "3");
    // The cues moved between two answers: read afresh once, then said.
    const cue = (no: number) => ({ no: no * 1000, name: "x", props: {}, parts: [] });
    let answers: Row[] = [{ cues: [cue(1)], total: 6, next: 2 }, { cues: [cue(3)], total: 5 }, { cues: [cue(2), cue(3)], total: 5 }];
    s.h.fake.on("cue.sheet", () => answers.shift());
    const moved = (await s.sheet({ sequence: 5 })).result;
    assert.deepEqual([moved.cues.map((c: Row) => c.cue), moved.complete], [["2", "3"], true]);
    answers = [{ cues: [cue(1)], total: 6, next: 2 }, { cues: [], total: 5 }, { cues: [cue(2)], total: 5, next: 2 }, { cues: [cue(3)], total: 6 }];
    assert.match((await s.sheet({ sequence: 5 })).result.problems.join(), /changed while it was read/);
    answers = [{ cues: [cue(1)], total: 5, more: 2000, beyond: [2000] }];
    const over = (await s.sheet({ sequence: 5, cues: [1, 2, 9] })).result;
    assert.match(over.problems.join("; "), /not in Sequence 5: cue 9; .*go on with from: 2/);
    // Another data pool is asked for by its own name.
    s.h.fake.on("cue.sheet", (a) => ({ cues: [], total: 0, ref: assert.match(String(a.ref), /^DataPool 2 Sequence 5$/) }));
    assert.equal((await s.sheet({ sequence: 5, data_pool: 2 })).isError, false);
    s.h.fake.on("cue.sheet", () => { throw new Error("[bad-args] Sequence 5 is not a sequence"); });
    const none = await s.sheet({ sequence: 5 });
    assert.equal(none.isError, true);
    assert.match(none.text, /Sequence 5 could not be read/);
  } finally {
    await s.h.close();
  }
});
