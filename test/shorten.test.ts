import { test } from "node:test";
import assert from "node:assert/strict";
import { condense, fixtureRanges, groupFixtures, presetNumber, roundNumber, shortenResult, shortForm, toTable, fullAnswers, shortLines, cueSheetForm, storedValuesForm } from "../src/shorten.ts";

const result = (o: unknown, isError?: boolean) => ({ content: [{ type: "text" as const, text: JSON.stringify(o) }], ...(isError ? { isError } : {}) });
const read = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text);
/** The rows of a table as objects again. */
const expand = (t: any) => (Array.isArray(t) ? t : t.rows.map((r: unknown[]) => ({ ...t.all, ...Object.fromEntries(t.cols.map((c: string, i: number) => [c, r[i]])) })));

test("roundNumber keeps 3 decimals and never turns a small value into 0", () => {
  assert.equal(roundNumber(24.166667461395), 24.167);
  assert.equal(roundNumber(0.0000123456), 0.0000123);
  assert.equal(roundNumber(-0.0004), -0.0004);
  assert.equal(roundNumber(0), 0);
  assert.equal(roundNumber(100), 100);
});

test("fixtureRanges: whole numbers as ranges, cells listed", () => {
  assert.equal(fixtureRanges(["101", "102", "103", "301"]), "101-103, 301");
  assert.equal(fixtureRanges([5, "501.2", "501.3", 6]), "5-6, 501.2, 501.3");
});

test("groupFixtures merges only rows that are equal apart from the fixture", () => {
  const rows = [
    { fixture: "101", attribute: "Tilt", value: 1 },
    { fixture: "102", attribute: "Tilt", value: 1 },
    { fixture: "103", attribute: "Tilt", value: 2 },
  ];
  assert.deepEqual(groupFixtures(rows), [{ fixtures: "101-102", attribute: "Tilt", value: 1 }, { fixtures: "103", attribute: "Tilt", value: 2 }]);
  assert.equal(groupFixtures([rows[0], rows[2]]), null, "nothing to merge");
  assert.equal(groupFixtures([rows[0], rows[0]]), null, "the same fixture twice is not merged away");
  assert.equal(groupFixtures([rows[0], { attribute: "Pan" }]), null);
});

test("toTable: shared fields once, every row recoverable, absent and null never mixed up", () => {
  const list = [1, 2, 3, 4].map((i) => ({ class: "Group", index: i, name: `Group ${i}`, locked: null }));
  const t = toTable(list) as any;
  assert.deepEqual(t.all, { class: "Group", locked: null });
  assert.deepEqual(t.cols, ["index", "name"]);
  assert.deepEqual(expand(t), list.map(({ class: c, locked, index, name }) => ({ class: c, locked, index, name })));
  const mixed = [{ a: 1, some: null, long: "xxxxxxxx" }, { a: 2, long: "xxxxxxxx" }, { a: 3, some: 5, long: "xxxxxxxx" }];
  assert.equal(toTable(mixed), mixed);
});

test("preset: grouped values, the fixture types once, the inspection only when it has something to say", () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({ fixture: String(101 + i), attribute: "Tilt", mode: "selective", value: 24.166667461395, fixtureType: "Spot" }));
  const full = { preset: "2.1", exists: true, name: "FAN", count: 12, rows: [...rows, { fixture: "301", attribute: "Tilt", mode: "selective", value: 0, fixtureType: "Wash" }], dependencies: [], dependencyInspection: { complete: true, depthRead: 0, invalid: [], unreadable: [], tree: [] }, note: "rows are ..." };
  const s = read(shortenResult("gma3_preset", result(full)));
  assert.deepEqual(expand(s.rows), [{ fixtures: "101-112", attribute: "Tilt", mode: "selective", value: 24.167 }, { fixtures: "301", attribute: "Tilt", mode: "selective", value: 0 }]);
  assert.deepEqual(s.fixtureTypes, { Spot: "101-112", Wash: "301" });
  assert.equal(s.dependenciesComplete, true);
  assert.equal(s.note, undefined);
  const broken = { ...full, dependencyInspection: { complete: false, invalid: [{ preset: "4.1" }], unreadable: [], tree: [] } };
  const b = read(shortenResult("gma3_preset", result(broken)));
  assert.equal(b.dependencyInspection.complete, false);
  assert.equal(b.dependenciesComplete, undefined);
});

test("listing: fields as columns, the address once, and kept where it says more than the index", () => {
  const item = (cue: number, line: number) => ({ class: "StandardRecipe", index: line, addr: `14.14.1.7.22.${cue}.0.${line}`, addrNative: "ShowData.x", childCount: 0, name: `line ${line}`, fields: { Selection: "Spot", Values: `v${line}` } });
  const s = shortForm("gma3_objects", { offset: 0, count: 4, total: 9, truncated: true, note: "truncated: 4 of 9", items: [item(1000, 1), item(1000, 2), item(2000, 1), item(2000, 2)] }) as any;
  assert.equal(s.addrPrefix, "14.14.1.7.22.");
  assert.deepEqual(expand(s.items).map((r: any) => r.addr), ["1000.0.1", "1000.0.2", "2000.0.1", "2000.0.2"]);
  assert.equal(s.truncated, true);
  assert.equal(s.total, 9);
  assert.equal(s.note, "truncated: 4 of 9");
  assert.ok(!JSON.stringify(s).includes("ShowData"));
  const pool = shortForm("gma3_pool", { count: 3, items: [1, 2, 3].map((i) => ({ class: "Group", index: i, addr: `14.14.1.6.${i}`, addrNative: "x", childCount: 0, name: `G${i}`, fields: { No: String(i), Name: `G${i}` } })) }) as any;
  assert.equal(pool.addrPrefix, "14.14.1.6.<index>");
  assert.deepEqual(pool.items.cols, ["index", "name"]);
});

test("cue contents: the preset number stays, other data pools keep their address", () => {
  const line = (i: number, addr: string) => ({ index: i, selection: "Spot", preset: "OPEN", presetRef: { addr, name: "OPEN", class: "Preset", addrNative: "x" }, presetResolved: true, values: "OPEN", matricks: null });
  const s = shortForm("gma3_cue_contents", {
    tool: "gma3_cue_contents", supportedMode: "recipes ...", source: "...",
    parts: [{ part: 0, timing: { cueFade: "0.00", cueDelay: null, indivFade: "0.20" }, recipes: [line(1, "14.14.1.5.3.3"), line(2, "14.14.2.5.3.3")], storedValuesRead: { status: "incomplete", reason: "values_limit" } }],
  }) as any;
  const p = s.parts[0];
  assert.equal(p.recipes[0].preset, "3.3");
  assert.equal(p.recipes[0].presetName, "OPEN");
  assert.equal(p.recipes[1].presetRef.addr, "14.14.2.5.3.3");
  assert.deepEqual(p.timing, { cueDelay: null, indivFade: "0.20" }, "a value that could not be read stays");
  assert.match(s.timingNote, /0\.00/);
  assert.equal(p.storedValuesRead.status, "incomplete");
  assert.equal(presetNumber("14.14.1.7.4.12"), null);
});

test("edit_recipe: a verified edit lists the changed lines; anything else comes back whole", () => {
  const line = (n: number, name: string) => ({ line: n, name, selection: { group: 1, name: "Spot" }, values: { addr: `14.14.1.5.2.${n}`, name }, status: { failedCookedPart: "None", emptyLastCooking: false } });
  const full = { operation: "edit_recipe", outcome: "succeeded", summary: "ok", verification: { status: "matched" }, linesBefore: [line(1, "a"), line(2, "b"), line(3, "c")], linesAfter: [line(1, "a"), { ...line(2, "b"), name: "new" }, line(3, "c")], steps: [{ name: "read_lines", status: "succeeded" }] };
  const s = read(shortenResult("gma3_edit_recipe", result(full)));
  assert.equal(s.unchangedLines, 2);
  assert.deepEqual(s.linesAfter.map((l: any) => l.name), ["new"]);
  assert.equal(s.linesBefore[0].values.preset, "2.2");
  assert.equal(s.steps, undefined);
  const failed = result({ ...full, outcome: "partial" }, true);
  assert.equal(shortenResult("gma3_edit_recipe", failed), failed);
  const unverified = read(shortenResult("gma3_edit_recipe", result({ ...full, verification: { status: "unavailable", detail: "no reply" } })));
  assert.ok(unverified.steps, "without a matched read-back the steps stay");
  assert.equal(expand(unverified.linesAfter).length, 3);
});

test("status: short while all is well, whole when the build is stale, the bridge is away or input is held", () => {
  const input = { enabled: false, moduleInputEnabled: false, holds: 0, unresolved: 0, note: "long" };
  const full = { server: { version: "0.1.0", build: { state: "current", stamp: { commit: "abcdef0123" } } }, bridge: { connected: true, bridgeVersion: "0.61.0", showfile: "MY SHOW", show: { saveNeeded: true, fileStatus: "ShowLoaded" }, lua: { enabled: false, bounded: false, note: "long" }, input }, help: { dir: "/x" } };
  const s = shortForm("gma3_status", full) as any;
  assert.equal(s.bridge.showfile, "MY SHOW");
  assert.deepEqual(s.bridge.show, { saveNeeded: true, fileStatus: "ShowLoaded" });
  assert.equal(s.server.build.commit, "abcdef0");
  assert.equal(s.bridge.input, "off, nothing held");
  assert.deepEqual((shortForm("gma3_status", { ...full, bridge: { ...full.bridge, input: { ...input, holds: 1 } } }) as any).bridge.input.holds, 1);
  const stale = { ...full, server: { build: { state: "stale", reason: "old", action: "npm run build" } } };
  assert.equal((shortForm("gma3_status", stale) as any).server.build.action, "npm run build");
  const away = { ...full, bridge: { connected: false, error: "refused", hint: "start it" } };
  assert.deepEqual(shortForm("gma3_status", away), away);
});

test("the selection grid keeps every fixture in its own row: the order is the content", () => {
  const items = [1, 2, 3].map((i) => ({ order: i, fixture: String(100 + i), x: 0, y: 0, z: 0 }));
  const s = shortForm("gma3_selection_grid", { group: 1, count: 3, items, note: "x" }) as any;
  assert.deepEqual(expand(s.items).map((r: any) => r.fixture), ["101", "102", "103"]);
});

test("not shortened: errors, plain text, tools without a short form, answers that would not get shorter", () => {
  for (const [tool, r] of [
    ["gma3_preset", result({ preset: "1.1", note: "x" }, true)],
    ["gma3_preset", { content: [{ type: "text" as const, text: "plain" }] }],
    ["gma3_preset", { content: [{ type: "text" as const, text: "{broken" }] }],
    ["gma3_dump", result({ note: "x", value: 1.23456 })],
    ["gma3_patch_list", result({ total: 0, fixtures: [] })],
  ] as const) assert.equal(shortenResult(tool, r), r);
  assert.deepEqual(condense({ a: [1.23456, "x", null] }), { a: [1.235, "x", null] });
  assert.equal(fullAnswers({ GMA3_FULL_ANSWERS: "1" }), true);
  assert.equal(fullAnswers({}), false);
});

test("cues of several sequences: one short listing each, a missing sequence keeps its error", () => {
  const items = [1, 2, 3].map((i) => ({ class: "Cue", index: i, name: `C${i}`, addr: `14.14.1.7.1.${i}000`, addrNative: "x", childCount: 1, fields: { No: String(i), TrigType: "Go" } }));
  const s = shortForm("gma3_cues", { count: 3, sequences: [{ sequence: 1, count: 3, playback: { active: true }, items }, { sequence: 2, count: 0, items: [] }, { sequence: 404, error: "no object found" }] }) as any;
  assert.deepEqual(expand(s.sequences[0].items).map((r: any) => [r.name, r.TrigType]), [["C1", "Go"], ["C2", "Go"], ["C3", "Go"]]);
  assert.deepEqual(s.sequences[0].playback, { active: true });
  assert.equal(s.sequences[2].error, "no object found");
});

test("a wheel's selectors: shared fields once, every slot's channel sets and DMX ranges kept", () => {
  const sel = (channelSet: string, dmxFrom: number, dmxTo: number) => ({ mode: "Mode 1", channel: "Head_Gobo1", attribute: "Gobo1", channelSet, bits: 8, dmxFrom, dmxTo });
  const slots = [{ index: 1, name: "open", selectedBy: [sel("open", 0, 7), sel("open spin", 128, 135)] }, { index: 2, name: "dots", selectedBy: [sel("dots", 8, 15)] }, { index: 3, name: "unused", selectedBy: [] }];
  const w = (shortForm("gma3_patch_type_structure", { wheels: [{ index: 1, name: "G1", slots }] }) as any).wheels[0];
  assert.deepEqual(w.selectedByAll, { mode: "Mode 1", channel: "Head_Gobo1", attribute: "Gobo1", bits: 8 });
  assert.deepEqual(expand(w.slots).map((s: any) => s.selectedBy.map((r: unknown[]) => ({ ...w.selectedByAll, ...Object.fromEntries(w.selectedByCols.map((c: string, i: number) => [c, r[i]])) }))), slots.map((s) => s.selectedBy));
});

const batch = (over: object = {}) => ({
  operation: "store_group", outcome: "succeeded", summary: "3 item(s): 3 succeeded", verification: { status: "matched" }, detailHint: "x",
  warnings: [1, 2, 3].map((i) => `item ${i}: commands that name Group ${i} are not changed`),
  items: [1, 2, 3].map((i) => ({ item: i, target: `Group ${i}`, outcome: "succeeded", verification: "matched", summary: "store_group succeeded. read-back matched." })),
  steps: [1, 2, 3].map((i) => ({ name: `item ${i}: Group ${i}`, status: "succeeded" })), ...over,
});

test("a write in which everything succeeded: the targets and each warning once, no steps", () => {
  const s = shortForm("gma3_store_group", batch()) as any;
  assert.deepEqual(expand(s.items), [1, 2, 3].map((i) => ({ outcome: "succeeded", verification: "matched", target: `Group ${i}` })));
  assert.deepEqual(s.warnings, ["items 1-3: commands that name <target> are not changed"]);
  assert.equal(s.steps, undefined);
  const own = shortForm("gma3_store_group", batch({ warnings: ["item 1: a", "item 2: b", "general", "general"] })) as any;
  assert.deepEqual(own.warnings, ["item 1: a", "item 2: b", "general"]);
});

test("a write with any failed, unverified or odd part keeps its steps, items and warnings", () => {
  const items = batch().items;
  for (const over of [
    { verification: { status: "mismatched" } },
    { outcome: "partial" },
    { items: [items[0], { ...items[1], verification: "mismatched", summary: "read-back MISMATCHED: x" }, items[2]] },
    { steps: [{ name: "a", status: "skipped" }] },
  ]) {
    const s = shortForm("gma3_store_group", batch(over)) as any;
    assert.ok(s.steps, JSON.stringify(over).slice(0, 60));
    assert.equal(s.warnings.length, 3);
  }
});

test("save_show: name, size and time from the summary; a failed read-back stays whole", () => {
  const full = { operation: "save_show", outcome: "succeeded", summary: "Saved A.show (10 bytes, 2026-01-01 10:00:00 console time).", current: "A", dialog: "none (x)", path: "/shows", target: { name: "A" }, verification: { status: "matched", checked: "A.show", expected: { file: "A.show" }, actual: { size: 10 } }, file: { size: 10 }, previous: { current: "A" }, steps: [{ name: "save", status: "succeeded" }], hook: { started: true } };
  assert.deepEqual(shortForm("gma3_save_show", full), { outcome: "succeeded", summary: full.summary, verification: { status: "matched" }, hook: { started: true } });
  const bad = { ...full, verification: { ...full.verification, status: "unavailable" } };
  assert.deepEqual(shortForm("gma3_save_show", bad), bad);
});

test("fixture output: values that could not be read stay null, and the reason stays", () => {
  const ch = (a: string, i: number) => ({ attribute: a, address: i, value: null, percent: null, default: "000000" });
  const s = shortForm("gma3_fixture_output", { tool: "x", notes: ["n"], limitations: ["universe 1 not granted"], channels: [ch("Pan", 1), ch("Tilt", 2), ch("Dimmer", 3)] }) as any;
  assert.equal(s.channels.all.value, null);
  assert.deepEqual(s.limitations, ["universe 1 not granted"]);
  assert.equal(expand(s.channels).length, 3);
});

const clean = (o: Record<string, unknown>) => ({ operation: "x", outcome: "succeeded", summary: "x succeeded. read-back matched.", verification: { status: "matched", checked: "c" }, steps: [{ name: "a", status: "succeeded" }], ...o });

test("store_macro: checked references in one line, a skipped one and raw lines named", () => {
  const ref = (line: number, over = {}) => ({ line, raw: false, refs: [{ ref: `Group ${line}`, status: "exists" }], skipped: [], ...over });
  const s = shortForm("gma3_store_macro", clean({ references: [ref(1), ref(2), ref(3, { raw: true, refs: [] })] })) as any;
  assert.deepEqual(s.references, { checked: "all exist", rawLines: "3" });
  assert.equal(s.steps, undefined);
  const open = ref(2, { skipped: ["Sequence 1 Thru"] });
  assert.deepEqual((shortForm("gma3_store_macro", clean({ references: [ref(1), open] })) as any).references, { checked: "all exist, apart from the lines listed", lines: [open] });
  const failed = { ...clean({ references: [ref(1)] }), outcome: "failed" };
  assert.deepEqual(shortForm("gma3_store_macro", failed), failed);
});

test("store_recipe_cues: one line per cue part; a cook that is not clean keeps everything", () => {
  const item = (c: number) => ({ item: c, target: `Sequence 1 Cue ${c} Part 0`, outcome: "succeeded", verification: "matched", summary: `Sequence 1 Cue ${c} Part 0: 4 line(s) written in place of 1; 4 line(s) read back, matched.` });
  const cook = (c: number, over = {}) => ({ target: `Sequence 1 Cue ${c} Part 0`, outcome: "succeeded", verification: "matched", ...over });
  const full = clean({ target: { sequence: 1, mode: "replace", cues: [1, 2] }, items: [item(1), item(2)], cook: [cook(1), cook(2)], warnings: ["Group 4 is empty", "cook: Sequence 1 Cue 1 Part 0 line 1: not predicted", "cook: Sequence 1 Cue 2 Part 0 line 3: not predicted"] });
  const s = shortForm("gma3_store_recipe_cues", full) as any;
  assert.deepEqual(s.items, ["Cue 1: 4 line(s) written in place of 1", "Cue 2: 4 line(s) written in place of 1"]);
  assert.equal(s.cook, "2 cue part(s), all succeeded and matched");
  assert.deepEqual(s.warnings, ["Group 4 is empty", "cook: not predicted (cue 1 line 1, 2 line 3)"]);
  const bad = { ...full, cook: [cook(1), cook(2, { verification: "mismatched", summary: "x" })] };
  assert.ok((shortForm("gma3_store_recipe_cues", bad) as any).steps);
});

test("edit_cues: cues and names, what was checked once; one odd cue keeps everything", () => {
  const cue = (n: number, status = "matched") => ({ cue: String(n), status: "stored", name: `N${n}`, verification: { status, checked: `cue ${n}: CueInFade`, expected: { CueInFade: 1 }, actual: { CueInFade: "1.00" } } });
  const s = shortForm("gma3_edit_cues", clean({ target: { sequence: 1, cues: ["1", "2"] }, cues: [cue(1), cue(2)], wipedTrigTimes: [{ cue: "1", time: 2 }] })) as any;
  assert.deepEqual(s.cues, [{ cue: "1", name: "N1" }, { cue: "2", name: "N2" }]);
  assert.equal(s.verification.checked, "per cue: CueInFade");
  assert.deepEqual(s.wipedTrigTimes, [{ cue: "1", time: 2 }]);
  assert.ok((shortForm("gma3_edit_cues", clean({ cues: [cue(1), cue(2, "mismatched")] })) as any).steps);
});

test("build_timecode: events counted per track, problems of the show kept", () => {
  const events = [1, 2, 3, 4].map((n) => ({ at: `0:00:0${n}`, seconds: n, action: "go" }));
  const s = shortForm("gma3_build_timecode", clean({ plan: [{ track: 1, sequence: 5, events }], sounds: [{ track: 2, sound: 1 }], show: { name: "S", durationSeconds: 9, eventCount: 4, tracks: [{}], problems: ["group 1 track 3 has no target"] } })) as any;
  assert.deepEqual(s.plan, [{ track: 1, sequence: 5, events: 4, first: events[0], last: events[3] }]);
  assert.deepEqual(s.show, { name: "S", durationSeconds: 9, eventCount: 4, problems: ["group 1 track 3 has no target"] });
  assert.deepEqual(s.sounds, [{ track: 2, sound: 1 }]);
});

test("programmer: scanned fixtures as ranges, only when the scan was complete", () => {
  const scannedFixtures = [{ subfixtureIndex: 0, fid: "None", name: "Univ" }, ...[101, 102, 103].map((n) => ({ subfixtureIndex: n, fid: String(n), name: `L${n}`, attributes: ["Dimmer"] }))];
  const full = { tool: "t", notes: ["n"], coverage: { complete: true }, fixturesTruncated: false, total: 0, rows: [], scannedFixtures };
  assert.equal((shortForm("gma3_programmer", full) as any).scannedFixtures, "101-103 and 1 without a fixture ID");
  assert.equal(expand((shortForm("gma3_programmer", { ...full, coverage: { complete: false } }) as any).scannedFixtures).length, 4);
});

test("layouts: elements as flat rows, every property recoverable", () => {
  const el = (i: number) => ({ index: i, addr: `1.2.${i}`, class: "Element", object: { class: "Fixture", name: `L${i}`, addr: `9.${i}` }, props: { PosX: i * 10, Width: 50 } });
  const s = shortForm("gma3_layouts", { layout: 1, elements: [el(1), el(2), el(3)] }) as any;
  assert.deepEqual(expand(s.elements)[1], { class: "Element", index: 2, object: "L2", objectClass: "Fixture", objectAddr: "9.2", PosX: 20, Width: 50 });
  assert.equal(s.addrPrefix, "1.2.<index>");
});

test("a refused call: its reasons once, equal ones merged, nothing lost", () => {
  const errs = ['names[4] contains ".", which is removed', 'names[5] contains ".", which is removed', "fade must be >= 0"];
  const full = { operation: "edit_cues", outcome: "failed", summary: `edit_cues was not attempted: ${errs.join("; ")}`, validationErrors: errs };
  assert.deepEqual(read(shortenResult("gma3_edit_cues", result(full, true))), { operation: "edit_cues", outcome: "failed", summary: 'edit_cues was not attempted: names[4], names[5]: contains ".", which is removed; fade must be >= 0' });
  const other = { ...full, summary: "something else" };
  assert.deepEqual(read(shortenResult("gma3_edit_cues", result(other, true))), other);
});

const wrote = (extra: Record<string, unknown>) => ({ operation: "x", outcome: "succeeded", summary: "x succeeded.", target: {}, verification: { status: "matched", checked: "all" }, steps: [{ name: "do", status: "succeeded", op: "cmd", command: "Do" }], ...extra });

test("other writes: a clean one loses its steps and the expected values; a step with something to say, a real warning and an unclean result stay", () => {
  const serial = "Commands are serialised against other mutations from this MCP server only; another console operator can still change it.";
  const clean: any = shortForm("gma3_set_color", wrote({ warnings: [serial, "real"], verification: { status: "matched", checked: "all", expected: [1], actual: { rows: 2 } } }));
  assert.deepEqual(clean, { operation: "x", outcome: "succeeded", summary: "x succeeded.", target: {}, verification: { status: "matched", checked: "all", actual: { rows: 2 } }, warnings: ["real"] });
  const settled = { name: "write", status: "succeeded", op: "set", detail: { replyLost: true, confirmedBy: "the dialog" } };
  assert.deepEqual((shortForm("gma3_patch_retype", wrote({ steps: [{ name: "a", status: "succeeded", detail: { queued: true } }, settled] })) as any).steps, [settled]);
  for (const v of [{ status: "mismatched", expected: 1, actual: 2 }, { status: "unavailable" }, { status: "not_requested" }]) {
    const r = wrote({ verification: v });
    assert.deepEqual(shortForm("gma3_set_color", r), r);
  }
  const skipped = wrote({ steps: [{ name: "a", status: "skipped", error: "why" }] });
  assert.deepEqual(shortForm("gma3_image_add", skipped), skipped);
});

test("fixtures that were placed, moved or renamed are listed once as they are now; the old state stays", () => {
  const pose = (x: number) => ({ position: { x, y: 0, z: 2.123456 }, rotation: { x: 0, y: 0, z: 0 }, quaternion: [0, 0, 0, 1] });
  const placed: any = shortForm("gma3_place_fixtures", wrote({ axes: { x: "..." }, restore: [{ fid: 1, position: { x: 9, y: 0, z: 0 } }], target: { fids: [1], unit: "m" }, verification: { status: "matched", actual: [1] }, fixtures: [{ fid: 1, name: "A", from: "placements[0]", position: { x: 1 }, before: pose(9), after: { fid: 1, name: "A", ...pose(1), mirror_mesh: false } }] }));
  assert.deepEqual(placed.fixtures, [{ fid: 1, name: "A", position: { x: 1, y: 0, z: 2.12346 }, rotation: { x: 0, y: 0, z: 0 }, mirror_mesh: false }]);
  assert.deepEqual(placed.restore, [{ fid: 1, position: { x: 9, y: 0, z: 0 } }]);
  const moved: any = shortForm("gma3_patch_move", wrote({ target: { fids: [1, 2], parent: 7 }, fixtures: [{ fid: 1, parentFid: 7, before: pose(1), after: pose(2), world: pose(1) }] }));
  assert.deepEqual(moved.fixtures, [{ fid: 1, parentFid: 7, position: { x: 1, y: 0, z: 2.12346 }, rotation: { x: 0, y: 0, z: 0 } }]);
  const set: any = shortForm("gma3_patch_set", wrote({ target: { edits: [{ fid: 1, name: "B" }] }, before: [{ fid: 1, name: "A" }], after: [{ fid: 1, name: "B" }], verification: { status: "matched", expected: [1], actual: [2] } }));
  assert.deepEqual([set.before, set.after, set.verification], [[{ fid: 1, name: "A" }], [{ fid: 1, name: "B" }], { status: "matched" }]);
});

test("cues from looks say once what was checked per cue; cooked cues with the same counts share a row", () => {
  const cue = (n: string) => ({ cue: n, name: `N${n}`, status: "stored", verification: { status: "matched", checked: `cue ${n}: looks; the values stored in Sequence 9 Cue ${n} Part 0` } });
  const s: any = shortForm("gma3_store_cues", wrote({ valueCheck: "long", cues: [cue("1"), cue("2.5")] }));
  assert.deepEqual(s.cues, [{ cue: "1", name: "N1" }, { cue: "2.5", name: "N2.5" }]);
  assert.equal(s.verification.perCue, "cue <n>: looks; the values stored in Sequence 9 Cue <n> Part 0");
  const bad = wrote({ valueCheck: "long", cues: [{ ...cue("1"), verification: { status: "mismatched" } }] });
  assert.deepEqual((shortForm("gma3_store_cues", bad) as any).cues, bad.cues);
  const at = (c: number, expectedCooked: number) => ({ target: `Sequence 9 Cue ${c} Part 0`, lines: 1, expectedCooked });
  assert.deepEqual((shortForm("gma3_cook_recipes", wrote({ affected: [at(1, 2), at(2, 2), at(3, 5), at(4, 2)] })) as any).affected, [{ target: "Sequence 9 Cue 1-2, 4", lines: 1, expectedCooked: 2 }, { target: "Sequence 9 Cue 3", lines: 1, expectedCooked: 5 }]);
});

test("a confirmed cook is counts per cue; a problem or a value stored by hand keeps the full lists", () => {
  const line = { line: 1, class: "StandardRecipe", enabled: true, selection: "Group 3", members: "1-4", values: "Preset 4.1", matricks: null, problems: [] as string[] };
  const cov = (cookedCount: number, uncookedCount = 0) => ({ cooked: [{ fixtures: "1-4", attributes: ["Dimmer"] }], uncooked: [], cookedCount, uncookedCount });
  const answer = (over: any = {}, after: any = cov(4)) => wrote({
    affected: ["1", "2"].map((c) => ({ target: `Sequence 9 Cue ${c} Part 0`, lines: [line], coverageBefore: cov(3), expectedCooked: 4, ...over })),
    results: ["1", "2"].map((c) => ({ target: `Sequence 9 Cue ${c} Part 0`, coverage: after })),
  });
  const short = (r: any): any => shortForm("gma3_cook_recipes", r);
  const s = short(answer());
  assert.deepEqual(s.affected, [{ target: "Sequence 9 Cue 1-2", lines: 1, cooked: 4 }]);
  assert.equal(s.results, undefined);
  for (const r of [answer({ coverageBefore: cov(3, 1) }), answer({}, cov(4, 2)), answer({ deletedUncooked: ["1 Pan"] }), answer({ lines: [{ ...line, problems: ["Group 3 is empty"] }] }), answer({ lines: [{ ...line, notPredicted: "why" }] }), { ...answer(), verification: { status: "mismatched" } }]) {
    assert.ok(short(r).results, "the read-back stays");
    assert.ok(JSON.stringify(short(r)).includes("coverageBefore"));
  }
});

test("reads: choice lists that are in a schema go, fixed notes go, a scan's own limits stay, a variable is not rounded", () => {
  const e: any = shortForm("gma3_executor_settings", { allowedFunctions: { a: ["Go+", "Off"], b: ["Go+", "Off"], c: ["X"] }, protection: { page: { property: "Lock", locked: true, protects: "..." } } });
  assert.deepEqual(e, { protection: { page: { locked: true } } });
  assert.deepEqual(shortForm("gma3_preset_usage", { complete: false, limitations: ["executors are those of every page of the data pool whose assigned object is the sequence", "part 3 was not read"] }), { complete: false, limitations: ["part 3 was not read"] });
  assert.equal((shortForm("gma3_tags", { note: "n", tags: [{ protectUnreadable: true }] }) as any).note, "n");
  assert.equal((shortForm("gma3_variables", { variables: [{ value: 1.23456789 }] }) as any).variables[0].value, 1.23456789);
});

test("executors: the assigned object in one text, playback only when it plays", () => {
  const e = (x: object) => ({ name: "Main", number: 101, faderMaster: 99.976, faderText: "99%", Key: "Go+", assigned: { name: "Main", class: "Sequence", index: 22, addr: "1.2", hasActivePlayback: false, currentCue: null, ...x } });
  const [idle, on, other] = [{ lastCue: { no: 5, name: "End" } }, { hasActivePlayback: true, currentCue: { no: 2, name: "Red" } }, { observedCue: 3 }].map((x) => (shortForm("gma3_executors", { executors: [e(x)] }) as any).executors[0]);
  assert.deepEqual(idle, { number: 101, faderText: "99%", Key: "Go+", assigned: 'Sequence 22 "Main"', lastCue: "5 End" });
  assert.deepEqual([on.active, on.currentCue], [true, "2 Red"]);
  assert.equal(other.assigned.observedCue, 3, "anything unknown stays as it was");
});

test("types, programmer references, timecode steps: only what says something", () => {
  const types: any = shortForm("gma3_patch_types", { types: [{ no: 1, name: "Par", shortName: "Par", guid: "AA", modes: [{ no: 1, name: "8ch", breaks: 1, breakChannels: [8], cells: 0, footprint: 8 }] }, { no: 2, name: "Bar", shortName: "B", guid: "BB", modes: [{ no: 1, name: "x", breaks: 2, breakChannels: [8, 4], cells: 12, footprint: 12 }] }] });
  assert.deepEqual(types.types[0], { no: 1, name: "Par", modes: [{ no: 1, name: "8ch", footprint: 8 }] });
  assert.deepEqual(types.types[1].modes[0].breakChannels, [8, 4]);
  assert.equal(types.types[1].shortName, "B");
  const p: any = shortForm("gma3_programmer", { rows: [{ fid: "1", value: 100, absPreset: { name: "Full", addrNative: "ShowData.DataPools.Default.PresetPools.Dimmer.Full" } }, { fid: "2", value: 1, absPreset: { name: "A", addrNative: "elsewhere" } }] });
  assert.equal(p.rows[0].absPreset, 'Dimmer "Full"');
  assert.deepEqual(p.rows[1].absPreset, { name: "A", addrNative: "elsewhere" });
  const added = { name: "add", status: "succeeded", detail: { added: [{ time: 1, note: "", cue: 3 }] } };
  assert.equal((shortForm("gma3_edit_timecode", wrote({ steps: [added] })) as any).steps, undefined);
  assert.equal((shortForm("gma3_edit_timecode", wrote({ steps: [{ ...added, note: "said" }] })) as any).steps.length, 1);
});

test("recipe lines: one group or the same presets joined, the order kept, own settings in brackets", () => {
  assert.equal(shortLines(["Group 31 < Preset 4.2", "Group 31 < Preset 6.1 XBlock=2", "Group 32 < Preset 4.2", "Group 32 < Preset 6.1 XBlock=2"]), "31+32 < 4.2, 6.1 (XBlock=2)");
  assert.equal(shortLines(["Group 31 < Preset 4.2", "Group 32 < Preset 4.3", "Group 31 < Preset 6.1"]), "31 < 4.2; 32 < 4.3; 31 < 6.1", "a later line wins, so it does not move up");
  assert.equal(shortLines(["Group 31 < Preset 4.2", "odd line"]), "31 < 4.2; odd line");
});

test("cue sheet: fixtures that do the same together; a state that is not text stays", () => {
  const s = cueSheetForm({ cues: [{ cue: "1", lines: ["Group 1 < Preset 4.2"], state: { 1: "ColorRGB_B,ColorRGB_G,ColorRGB_R Preset 4.2", 2: "ColorRGB_B,ColorRGB_G,ColorRGB_R Preset 4.2", 3: "Dimmer 0" } }], stateLegend: "~ tracks in" }) as any;
  assert.equal(s.cues[0].state, "1-2: RGB P4.2 | 3: Dimmer 0");
  assert.match(s.legend, /own settings.*~ tracks in/);
  assert.deepEqual((cueSheetForm({ cues: [{ cue: "1", state: { 1: { odd: 1 } } }] }) as any).cues[0].state, { 1: { odd: 1 } });
});

test("stored values: an effect as one text; rows that differ only in the phase joined, other differences not", () => {
  const wave = (phase: number, speed = 1) => ({ steps: 2, stepValues: [0, 100], stepWidth: [100, 100], speed, phase, preset: 'Preset 21.3 "wave"' });
  const s = storedValuesForm({ values: [{ ref: "Cue 1", rows: [{ fixtures: "1", Dimmer: wave(0) }, { fixtures: "2", Dimmer: wave(180) }, { fixtures: "3", Dimmer: wave(0, 2) }] }] }) as any;
  assert.deepEqual(s.values[0].rows, [{ Dimmer: "0/100, speed 1, phase 0; 180, = P21.3", fixtures: "1; 2" }, { fixtures: "3", Dimmer: "0/100, speed 2, phase 0, = P21.3" }]);
  assert.deepEqual(s.presets, { "21.3": "wave" });
  const two = storedValuesForm({ values: [{ ref: "x", rows: [{ fixtures: "1", Pan: wave(0), Tilt: wave(90) }, { fixtures: "2", Pan: wave(180), Tilt: wave(270) }] }] }) as any;
  assert.equal(two.values[0].rows.length, 2, "two phases per fixture are not joined");
});

test("cues: the cue's own number, never the address, which holds the next cue's", () => {
  const s = shortForm("gma3_cues", { total: 1, count: 1, offset: 0, items: [{ name: "A", class: "Cue", index: 3, addr: "Sequence 1 Cue 2", childCount: 1, fields: { No: "1.000", Name: "A" } }] });
  assert.equal(JSON.stringify(s).includes("Cue 2"), false);
  assert.match(JSON.stringify(s), /"cue":"1(\.000)?"/);
});

test("snapshot: cues that changed alike in one row", () => {
  const s = shortForm("gma3_snapshot", { changed: ["1", "2", "3"].map((c) => ({ ref: `Sequence 1 Cue ${c}`, name: c, what: ["times"] })).concat([{ ref: "Preset 4.1", name: "r", what: ["name"] }]) });
  assert.match(JSON.stringify(s), /Sequence 1 Cue 1, 2, 3/);
  assert.match(JSON.stringify(s), /Preset 4\.1/);
});

test("timecode: frame times stay when fps was given; what is left out is named", () => {
  const show = (fps?: number) => ({ ...(fps ? { fps } : {}), timecode: 1, source: { autoStart: "Yes" }, playback: { loopMode: "Off" }, tracks: [{ sequence: 5, target: { class: "Sequence", no: 5 }, events: [{ index: 1, seconds: 1.5, time: "0:00:01:15", token: "Goto", action: "goto", cue: { sequence: 5, cue: 2 } }] }] });
  assert.match(JSON.stringify(shortForm("gma3_timecodes", show(30))), /0:00:01:15/);
  const s = JSON.stringify(shortForm("gma3_timecodes", show()));
  assert.doesNotMatch(s, /0:00:01:15/);
  assert.match(s, /detail: true/);
});
