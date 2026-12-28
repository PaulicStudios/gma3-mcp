import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { startHarness } from "./helpers/tool-harness.ts";
import { registerCueWorkTools, waitStopped } from "../src/tools/cuework.ts";
import { registerCueTools } from "../src/tools/cues.ts";
import { followUpShape, withFollowUps, writtenCues } from "../src/followup.ts";
import { changeLogPath, changeOf, logChange, readChanges } from "../src/changelog.ts";
import { mergeProblems } from "../src/tools/phasers.ts";

type Row = Record<string, unknown>;
interface L { group: number; preset: string }
interface C { name: string; lines: L[]; hard?: string; step?: string; phaserLine?: boolean }

/** Sequence 5 with recipe lines, Presets 6.1 / 6.2 / 6.3 / 4.1 on fixture 101, Timecode 7 with goto events. */
async function setup() {
  const h = await startHarness((s, c) => { registerCueWorkTools(s, c); registerCueTools(s, c); });
  const cues = new Map<string, C>([
    ["1", { name: "One", lines: [{ group: 31, preset: "6.1" }, { group: 32, preset: "6.1" }] }],
    ["2", { name: "Two", lines: [{ group: 31, preset: "6.2" }], hard: "6.1" }],
    ["2.5", { name: "Drop", lines: [{ group: 32, preset: "6.1" }] }],
    ["3", { name: "End", lines: [] }],
  ]);
  const st = { cues, secondTrack: false, events: [["1", 0], ["2.5", 4], ["2.5", 6, "Go+"], ["3", 8, "Go+"]] as Array<[string, number, string?]>, commands: [] as string[], playing: false as unknown, cooks: true, ignoreRemove: false, refuse: undefined as RegExp | undefined, failCue: "" };
  const cooked = new Map<string, string[]>();
  const cook = (c: string) => cooked.set(c, cues.get(c)!.lines.map((l) => l.preset));
  for (const c of cues.keys()) cook(c);
  const addr = (p: string) => `14.14.1.5.${p}`;
  const pref = (p: string) => ({ valid: true, addr: addr(p), pool: Number(p.split(".")[0]), no: Number(p.split(".")[1]), name: `P${p}` });
  const cueOf = (ref: string) => ref.match(/^Sequence 5 Cue ([\d.]+)(?: Part 0(?:\.\d+)?)?$/);
  h.fake.on("ping", () => ({ bridgeVersion: "0.62.0", showfile: "demo" }));
  h.fake.on("children", (a) => {
    const ref = String(a.ref);
    if (ref === "Sequence 5") { const items = [...cues].map(([no, c], i) => ({ name: c.name, class: "Cue", index: i + 3, fields: a.asText === false ? { No: Math.round(Number(no) * 1000) } : { No: no, TrigType: "Go" } })); return { total: items.length, offset: 0, count: items.length, items }; }
    const c = cues.get(cueOf(ref)?.[1] ?? "");
    if (!c) throw new Error(`no object found for '${ref}'`);
    const items = c.lines.map((l, i) => ({ class: "StandardRecipe", index: i + 1, name: "Recipe", fields: a.asText === false
      ? { Name: "Recipe", Enabled: true, Selection: { class: "Group", index: l.group, name: `G${l.group}`, addr: `g.${l.group}` }, Values: { class: "Preset", name: `P${l.preset}`, addr: addr(l.preset) }, MAtricks: "", Filter: "", SelectionMode: "Normal", SelectionFromValue: false, FailedCookedPart: "None", EmptyLastCooking: false, X: "None", Y: "None", Z: "None" }
      : Object.fromEntries(((a.fields as string[]) ?? []).map((k) => [k, "None"])) }));
    return { total: items.length, offset: 0, count: items.length, items };
  });
  h.fake.on("cueContents", (a) => {
    const no = cueOf(String(a.ref))![1];
    if (no === st.failCue) throw new Error("the console is busy");
    const c = cues.get(no)!;
    return { sequence: { tracking: "Yes" }, cue: { name: c.name }, parts: [{ part: 0, name: c.name, timing: {}, command: {}, mib: {}, ownDataPresent: true, recipes: c.lines.map((_, i) => ({ index: i + 1, class: "StandardRecipe" })), ...(c.phaserLine ? { otherChildren: [{ class: "PhaserRecipe", name: "x" }] } : {}) }] };
  });
  const stepRow = (p: string) => ({ fixture: "120", sfIndex: 20, attribute: "Zoom", mode: "selective", value: null, stepCount: 2, cooked: false, steps: [{ step: 1, absolute: 0, integrated: pref(p) }, { step: 2, absolute: 5 }] });
  const row = (p: string, isCooked: boolean, i = 0) => ({ fixture: String(101 + i), sfIndex: 1 + i, attribute: "Zoom", mode: "selective", value: Number(p.split(".")[1]) * 10, stepCount: 1, cooked: isCooked, absPreset: pref(p) });
  h.fake.on("preset.read", (a) => {
    const ref = String(a.ref);
    const no = cueOf(ref)?.[1];
    if (no) { const c = cues.get(no)!; return { ref, class: "Part", rows: [...(cooked.get(no) ?? []).map((p, i) => row(p, true, i)), ...(c.hard ? [row(c.hard, false, 8)] : []), ...(c.step ? [stepRow(c.step)] : [])], dependencies: [], byFixtures: true }; }
    const p = ref.replace(/^Preset /, "").replace("14.14.1.5.", "");
    if (!["6.1", "6.2", "6.3", "4.1"].includes(p)) throw new Error(`no object found for '${ref}'`);
    return { ref, class: "Preset", addr: addr(p), pool: { no: Number(p.split(".")[0]) }, no: Number(p.split(".")[1]), rows: [{ fixture: "G", sfIndex: 0, attribute: "Zoom", mode: "universal", value: 10 }], dependencies: [], types: {} };
  });
  h.fake.on("group.read", (a) => ({ truncated: false, items: [{ fixture: String(a.ref) === "Group 31" ? "101" : "102", sfIndex: String(a.ref) === "Group 31" ? 1 : 2 }] }));
  h.fake.on("fixtureAttributes", () => ({ total: 1, offset: 0, count: 1, attributes: [{ attribute: "Zoom" }] }));
  h.fake.on("objects", (a) => {
    const no = cueOf(String(a.ref))?.[1];
    return { items: no && !cues.has(no) ? [] : [{ name: no ? cues.get(no)!.name : String(a.ref), fields: {} }] };
  });
  h.fake.on("cmd", (a) => {
    const c = String(a.command);
    st.commands.push(c);
    if (st.refuse?.test(c)) return { feedback: "Illegal object" };
    let m = c.match(/^Assign Preset ([\d.]+) At Sequence 5 Cue ([\d.]+) Part 0\.(\d+)$/);
    if (m) { cues.get(m[2])!.lines[Number(m[3]) - 1].preset = m[1]; const no = m[2]; if (st.cooks) setTimeout(() => cook(no), 120); }
    if ((m = c.match(/^Delete Sequence 5 Cue ([\d.]+) /))) cues.delete(m[1]);
    return { feedback: "OK" };
  });
  h.fake.on("timecode.read", (a) => {
    if (a.timecode !== 7) throw new Error("[not-found] Timecode does not exist");
    const place = { group: 1, track: 1, range: 1 };
    return { no: 7, settings: { Name: "Song", RawDuration: 100 * 16777216, Lock: "" }, ...(st.playing === undefined ? {} : { playing: st.playing }), groups: [{ group: 1 }], truncated: false, eventCount: st.events.length,
      tracks: (st.secondTrack ? [1, 2] : [1]).map((track) => ({ group: 1, track, name: `T${track}`, target: { class: "Sequence", no: 5, addr: "seq.5" } })), ranges: (st.secondTrack ? [1, 2] : [1]).map((track) => ({ ...place, track, rawStart: 0, offset: "0.00", speedFactor: "1.0" })), subtracks: [{ ...place, subtrack: 1, class: "CmdSubTrack", count: st.events.length }],
      events: st.events.map(([cue, s, token = "Goto"], i) => ({ ...place, subtrack: 1, index: i + 1, raw: s * 16777216, token, name: token, cue: { sequence: 5, no: Math.round(Number(cue) * 1000), addr: `cue.${cue}` } })) };
  });
  h.fake.on("timecode.edit", (a) => {
    if (a.check) return { checked: true };
    if (!st.ignoreRemove) for (const x of [...((a.removes as Array<{ index: number }>) ?? [])].sort((p, q) => q.index - p.index)) st.events.splice(x.index - 1, 1);
    return { changed: 0, removed: 1 };
  });
  return { h, st, swap: (a: Row) => h.callJson("gma3_swap_preset", { sequence: 5, preset: "6.1", with: "6.3", ...a }), del: (a: Row) => h.callJson("gma3_delete_cue", { sequence: 5, ...a }) };
}

test("swap: every line of the chosen cues, the others stay, and the call waits until the console cooked them", async () => {
  const { h, st, swap } = await setup();
  try {
    const p = await swap({ all_cues: true, preview: true });
    assert.equal(p.result.lines.length, 3, p.text);
    assert.deepEqual(st.commands, []);
    const { result, isError, text } = await swap({ from: 1, to: 2.5 });
    assert.equal(isError, false, text);
    assert.equal(result.outcome, "succeeded", text);
    assert.deepEqual(result.cues, ["1", "2.5"]);
    assert.deepEqual(st.commands, ["Assign Preset 6.3 At Sequence 5 Cue 1 Part 0.1", "Assign Preset 6.3 At Sequence 5 Cue 1 Part 0.2", "Assign Preset 6.3 At Sequence 5 Cue 2.5 Part 0.1"]);
    assert.match(result.warnings.join(), /cue 2 also hold\(s\) values of Preset 6\.1 outside recipe lines/);
    assert.match(result.summary, /3 recipe line\(s\) of 2 cue\(s\)/);
  } finally { await h.close(); }
});

test("swap: only some groups; stops at the first refusal; a cue the console does not cook is named", async () => {
  const { h, st, swap } = await setup();
  try {
    const g = await swap({ cues: [1], groups: [32] });
    assert.equal(g.isError, false, g.text);
    assert.deepEqual(st.cues.get("1")!.lines.map((l) => l.preset), ["6.1", "6.3"]);
    st.refuse = /Cue 1 /;
    const f = await swap({ all_cues: true });
    assert.equal(f.isError, true);
    assert.equal(st.cues.get("2.5")!.lines[0].preset, "6.1", "nothing after the failure");
    st.refuse = undefined;
    st.cooks = false;
    const c = await swap({ cues: ["2.5"] });
    assert.equal(c.result.outcome, "partial", c.text);
    assert.match(c.result.warnings.join(), /cue 2\.5 still hold\(s\) the old preset/);
  } finally { await h.close(); }
});

test("swap: a part that keeps the old preset in another line is judged by the new values; other uses are named", async () => {
  const { h, st, swap } = await setup();
  try {
    st.cues.get("2")!.hard = undefined;
    st.cues.get("2")!.step = "6.1";
    st.cues.get("3")!.phaserLine = true;
    const p = await swap({ all_cues: true, preview: true });
    assert.match(p.text, /cue 2 also hold\(s\) values of Preset 6\.1/);
    assert.match(p.text, /cue 3 hold\(s\) phaser recipe lines/);
    st.cooks = false;
    const no = await swap({ cues: [1], groups: [32] });
    assert.equal(no.result.verification.status, "unavailable", no.text);
    assert.match(no.result.summary, /NOT confirmed as cooked: cue 1/);
    st.cooks = true;
    const yes = await swap({ cues: [1], groups: [31] });
    assert.equal(yes.result.verification.status, "matched", yes.text);
    assert.match(yes.result.summary, /read back and cooked/);
  } finally { await h.close(); }
});

test("delete several cues: a sequence on two tracks of the timecode show", async () => {
  const { h, st, del } = await setup();
  try {
    st.secondTrack = true;
    const { isError, text } = await del({ cues: ["2.5"], timecode: 7 });
    assert.equal(isError, false, text);
    assert.deepEqual(st.events, [["1", 0], ["3", 8, "Go+"]]);
  } finally { await h.close(); }
});

test("delete several cues: a go event that loses the cue before it is named; one that then follows is not", async () => {
  const { h, st, del } = await setup();
  try {
    st.events = [["1", 0], ["2.5", 4], ["3", 8, "Go+"]];
    const a = await del({ cues: ["2.5"], timecode: 7 });
    assert.equal(a.isError, false, a.text);
    assert.match(a.result.warnings.join(), /go to cue 3, but it is not certain/, "cue 2 exists and is never called");
  } finally { await h.close(); }
  const two = await setup();
  try {
    two.st.events = [["1", 0], ["2", 2], ["2.5", 4, "Go+"], ["3", 8, "Go+"]];
    const b = await two.del({ cues: ["2.5"], timecode: 7 });
    assert.equal(b.isError, false, b.text);
    assert.equal(b.result.warnings, undefined);
  } finally { await two.h.close(); }
});

test("swap: refusals send nothing", async () => {
  const { h, st, swap } = await setup();
  try {
    for (const [a, why] of [
      [{}, /say which cues/], [{ cues: [9] }, /not in Sequence 5: cue 9/], [{ cues: [1], with: "6.1" }, /same preset/], [{ cues: [1], with: "4.1" }, /different pools/],
      [{ cues: [3] }, /no recipe line/], [{ all_cues: true, from: 1 }, /all_cues goes without/],
    ] as Array<[Row, RegExp]>) { const r = await swap(a); assert.equal(r.isError, true, JSON.stringify(a)); assert.match(r.text, why); }
    st.failCue = "2";
    assert.match((await swap({ all_cues: true })).text, /not everything could be read: cue 2/);
    assert.deepEqual(st.commands, []);
  } finally { await h.close(); }
});

test("delete several cues: the timecode events first, every one of a cue; a missing cue refuses all", async () => {
  const { h, st, del } = await setup();
  try {
    const miss = await del({ cues: [3, 8], timecode: 7 });
    assert.match(miss.text, /not in Sequence 5: cue 8/);
    assert.equal(st.events.length, 4);
    const { result, isError, text } = await del({ cues: ["2.5", 3], timecode: 7 });
    assert.equal(isError, false, text);
    assert.deepEqual([...st.cues.keys()], ["1", "2"]);
    assert.deepEqual(st.events, [["1", 0]]);
    assert.match(result.summary, /2 cue\(s\) deleted: 2\.5 "Drop", 3 "End"; 3 cue event\(s\) removed/);
    assert.equal((await del({ cue: 2 })).isError, false, "the single form still works");
    assert.equal((await del({ cue: 1, cues: [1] })).isError, true);
    assert.equal((await del({})).isError, true);
  } finally { await h.close(); }
});

test("delete several cues: events that stay keep the cues; a failed delete stops", async () => {
  const { h, st, del } = await setup();
  try {
    st.ignoreRemove = true;
    const r = await del({ cues: [3], timecode: 7 });
    assert.equal(r.isError, true);
    assert.match(r.text, /No cue was deleted/);
    assert.equal(st.cues.has("3"), true);
    st.refuse = /Delete Sequence 5 Cue 1 /;
    const s = await del({ cues: [1, 2] });
    assert.equal(s.isError, true);
    assert.equal(st.cues.has("2"), true);
  } finally { await h.close(); }
});

test("wait: returns when the timecode stops, gives up after the time, and says when it cannot be read", async () => {
  const { h, st } = await setup();
  try {
    st.playing = true;
    setTimeout(() => { st.playing = false; }, 150);
    assert.ok("waited" in (await waitStopped(h.bridge, 7, 5, 400)));
    st.playing = true;
    assert.match((await waitStopped(h.bridge, 7, 0.1, 400) as { error: string }).error, /still plays/);
    st.playing = undefined;
    assert.match((await waitStopped(h.bridge, 7, 1, 400) as { error: string }).error, /could not be read/);
    assert.match((await waitStopped(h.bridge, 8, 1, 400) as { error: string }).error, /does not exist/);
  } finally { await h.close(); }
});

const ok = { operation: "x", outcome: "succeeded", summary: "done", verification: { status: "matched" }, steps: [] };
const answer = (r: Row, isError = false) => ({ content: [{ type: "text" as const, text: JSON.stringify(r) }], isError });

test("follow-ups: no save after a failure, a bad label or a playing timecode; the tool never sees the extra arguments", async () => {
  const { h, st } = await setup();
  try {
    const seen: Row[] = [];
    const go = async (args: Row, r: Row = ok, bad = false) => { const x = await withFollowUps(() => h.ctx, "gma3_edit_cues", args, async (a) => { seen.push(a); return answer(r, bad); }); return { text: x.content[0].text, isError: x.isError, r: x.isError && !bad ? null : JSON.parse(x.content[0].text) as Row }; };
    assert.deepEqual((await go({ a: 1, now: false })).r, ok);
    assert.deepEqual(seen.pop(), { a: 1 });
    assert.match(String((await go({ save: true }, { ...ok, outcome: "partial" }, true)).r!.saved), /^NO/);
    assert.match(String((await go({ save: true }, { ...ok, verification: { status: "unavailable" } })).r!.saved), /^NO/);
    // The save itself fails here (the fake has no show files): said, and warned about.
    const s = (await go({ save: true })).r!;
    assert.match(String(s.saved), /^NO/);
    assert.match(String(s.warnings), /NOT saved/);
    const n = seen.length;
    st.playing = true;
    assert.match((await go({ wait_stopped: { timecode: 7, seconds: 0 } })).text, /still plays.*Nothing was sent/);
    assert.equal((await go({ save: "a/b" })).isError, true);
    assert.equal((await go({ save: true, preview: true })).isError, true);
    assert.equal(seen.length, n, "nothing ran");
  } finally { await h.close(); }
});

test("follow-ups: which tools take which arguments, and which cues a call wrote", () => {
  assert.deepEqual(Object.keys(followUpShape("gma3_store_recipe_cues")), ["save", "wait_stopped", "now"]);
  assert.deepEqual(Object.keys(followUpShape("gma3_save_show")), ["wait_stopped"]);
  assert.deepEqual(followUpShape("gma3_status"), {});
  assert.deepEqual(writtenCues("gma3_store_recipe_cues", { sequence: 5, cook: "merge", cues: [{ cue: 1 }, { cue: "2.50" }] }, {}), { sequence: 5, cues: ["1", "2.5"] });
  assert.equal(writtenCues("gma3_store_recipe_cues", { sequence: 5, cues: [{ cue: 1 }] }, {}), null);
  assert.equal(writtenCues("gma3_cook_recipes", { target: { preset: "4.1" } }, {}), null);
});

test("change log: writes only, private input never, found again by words, tool and time", async () => {
  assert.equal(changeLogPath({ GMA3_CHANGE_LOG: "off" }), null);
  assert.equal(changeOf("gma3_status", {}, answer({ bridge: true })), null);
  assert.equal(changeOf("gma3_edit_cues", {}, answer({ ...ok, preview: true })), null);
  assert.equal(changeOf("gma3_edit_cues", {}, answer({ ...ok, outcome: "failed", summary: "x was not performed; nothing was sent" }, true)), null);
  const typed = changeOf("gma3_type", { text: "geheim" }, answer({ ...ok, summary: "typed geheim" }));
  assert.equal(JSON.stringify(typed).includes("geheim"), false);
  const partly = changeOf("gma3_store_group", {}, answer({ ...ok, outcome: "partial", summary: "2 item(s): 1 succeeded. First problem: Group 2 was not attempted; nothing was sent" }, true));
  assert.equal(partly?.outcome, "partial", "a batch that wrote something is logged");
  const said = JSON.stringify(changeOf("gma3_command", { command: 'SetUserVariable "pw" "hush"; Go+ Sequence 1' }, { content: [{ type: "text", text: "OK" }] }));
  assert.equal(said.includes("hush"), false);
  assert.match(said, /Go\+ Sequence 1/);
  const dir = await mkdtemp(path.join(tmpdir(), "gma3-log-"));
  try {
    const file = path.join(dir, "sub", "c.jsonl");
    const a = changeOf("gma3_store_preset", { preset: "2.13", detail: true }, answer({ ...ok, summary: 'Preset 2.13 "up"' }), new Date("2030-01-01T10:00:00Z"))!;
    assert.deepEqual(a.input, { preset: "2.13" });
    await logChange(file, { ...a, show: "demo" });
    await logChange(file, { ...changeOf("gma3_command", { command: "Off Sequence 1" }, { content: [{ type: "text", text: "OK" }] }, new Date("2030-01-02T10:00:00Z"))!, show: "other" });
    assert.equal((await readFile(file, "utf8")).trim().split("\n").length, 2);
    const found = (await readChanges(file, { contains: ["2.13", "UP"], input: true })) as { changes: Row[] };
    assert.deepEqual(found.changes.map((c) => [c.tool, c.show, c.input]), [["store_preset", "demo", { preset: "2.13" }]]);
    assert.equal(((await readChanges(file, { since: "2030-01-02T00:00:00Z" })) as Row).matching, 1);
    assert.equal(((await readChanges(file, { tool: "gma3_command", show: "demo" })) as Row).matching, 0);
    assert.equal(((await readChanges(path.join(dir, "none"), {})) as Row).matching, 0);
    await assert.rejects(readChanges(file, { since: "gestern" }));
  } finally { await rm(dir, { recursive: true }); }
});

test("the same problem on many fixtures is said once", () => {
  const p = [101, 102, 103].map((f) => `${f} Pan step 1: relative 1.11 % expected, 0.2 read`);
  assert.equal(mergeProblems(p), `${p[0]} (and alike on 2 more: 102, 103)`);
  assert.equal(mergeProblems(["a", "b"]), "a; b");
});
