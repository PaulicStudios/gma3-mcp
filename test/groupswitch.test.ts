import { test } from "node:test";
import assert from "node:assert/strict";
import { startHarness } from "./helpers/tool-harness.ts";
import { planSwitch, registerGroupSwitchTools, switchPairs } from "../src/tools/groupswitch.ts";

const copy = (a: number, b: number) => `Copy Group ${a} At Group ${b} /Overwrite /NoConfirmation`;
const label = (g: number, n: string) => `Label Group ${g} "${n}"`;
const COOK = "Cook Sequence 1 Thru 10 /Merge /NoConfirmation";

async function setup() {
  const h = await startHarness(registerGroupSwitchTools);
  const macros = new Map<number, string[]>([
    [11, ["Off Sequence 1", copy(101, 31), label(31, "Movers"), copy(102, 32), label(32, "Wash"), COOK]],
    [12, ["Off Sequence 1", copy(201, 31), label(31, "Movers"), copy(202, 32), label(32, "Wash"), COOK]],
  ]);
  const groups = new Map<number, { name: string; lamps: number[] }>([[101, 1], [102, 2], [103, 3], [201, 11], [202, 12], [203, 13], [31, 1], [32, 2]].map(([g, l]) => [g, { name: `Group ${g}`, lamps: [l, l + 100] }]));
  const commands: string[] = [];
  const state = { lock: "", dropSet: false, ignoreCopy: false, off: new Set<string>() };
  h.fake.on("objects", (args) => {
    const ref = String(args.ref);
    const m = ref.match(/^Macro (\d+)(?:\.(\d+))?$/);
    if (m && macros.has(Number(m[1]))) return { items: [{ class: m[2] ? "MacroLine" : "Macro", name: ref, fields: m[2] ? { Wait: "Follow" } : { Name: ref, Note: "", Lock: state.lock, CLI: "Yes", LineNo: "" } }] };
    const g = ref.match(/^Group (\d+)$/);
    if (g && groups.has(Number(g[1]))) return { items: [{ name: ref, fields: { Name: groups.get(Number(g[1]))!.name } }] };
    throw new Error(`no object found for '${ref}'`);
  });
  h.fake.on("children", (args) => ({ items: macros.get(Number(String(args.ref).slice(6)))!.map((c, i) => ({ index: i + 1, class: "MacroLine", name: `MacroLine ${i + 1}`, fields: { Name: `MacroLine ${i + 1}`, Note: "", Command: c, Wait: "Follow", Enabled: !state.off.has(`${String(args.ref).slice(6)}.${i + 1}`), AddToCmdline: false, Execute: true } })) }));
  h.fake.on("group.read", (args) => {
    const g = groups.get(Number(String(args.ref).slice(6)));
    if (!g) throw new Error(`no object found for '${args.ref}'`);
    return { items: g.lamps.map((l) => ({ fixture: String(l), sfIndex: l })) };
  });
  h.fake.on("set", (args) => {
    const [, m, l] = String(args.ref).match(/^Macro (\d+)\.(\d+)$/)!;
    if (args.property === "Command") { if (!state.dropSet) macros.get(Number(m))![Number(l) - 1] = String(args.value); return { value: macros.get(Number(m))![Number(l) - 1] }; }
    if (args.property === "Enabled" && /^(yes|true)$/i.test(String(args.value))) state.off.delete(`${m}.${l}`);
    return { value: args.value };
  });
  h.fake.on("cmd", (args) => {
    const c = String(args.command);
    commands.push(c);
    let m: RegExpMatchArray | null;
    if ((m = c.match(/^(?:Insert|Store) Macro (\d+)\.(\d+)/))) macros.get(Number(m[1]))!.splice(Number(m[2]) - 1, 0, "");
    else if ((m = c.match(/^Delete Macro (\d+)\.(\d+)/))) macros.get(Number(m[1]))!.splice(Number(m[2]) - 1, 1);
    else if ((m = c.match(/^Copy Group (\d+) At Group (\d+)/))) { if (!state.ignoreCopy) groups.set(Number(m[2]), { name: `Group ${m[2]}`, lamps: [...groups.get(Number(m[1]))!.lamps] }); }
    else if ((m = c.match(/^Label Group (\d+) "(.*)"$/))) groups.get(Number(m[1]))!.name = m[2];
    else throw new Error(`unexpected command ${c}`);
    return { feedback: "OK" };
  });
  return { h, macros, groups, commands, state, call: (args: Record<string, unknown>) => h.callJson("gma3_group_switch", { macros: [11, 12], ...args }) };
}

test("pairs and plan: existing pairs are changed in place, new ones go after the last pair, others stay", () => {
  const lines = (cs: string[]) => cs.map((command, i) => ({ line: i + 1, command }));
  assert.deepEqual(switchPairs(lines(["copy group 5 at group 9", label(9, "x"), "Copy Group 1 Thru 3 At Group 7"])), [{ source: 5, target: 9, copyLine: 1, enabled: true, labelLine: 2, label: "x" }]);
  assert.deepEqual(planSwitch(3, lines([copy(1, 9), label(9, "x"), COOK]), [{ group: 9, name: "x", source: 1 }], []), [], "already as asked");
  assert.deepEqual(planSwitch(3, lines([copy(1, 9), COOK]), [{ group: 9, name: "x", source: 2 }], []).map((e) => [e.action, e.line, e.command]), [["set", 1, copy(2, 9)], ["insert", 2, label(9, "x")]]);
  assert.deepEqual(planSwitch(3, lines(["Off Sequence 1", COOK]), [{ group: 9, source: 2 }], []).map((e) => [e.action, e.line]), [["insert", 2]]);
});

test("reads the table; adds, renames and removes groups in every macro; apply fills the group now", async () => {
  const s = await setup();
  try {
    const read = await s.call({});
    assert.deepEqual(read.result.table, { cols: ["group", "name", "Macro 11", "Macro 12"], rows: [[31, "Movers", 101, 201], [32, "Wash", 102, 202]] });
    const args = { add: [{ group: 33, name: "Beams", from: [103, 203] }, { group: 31, name: "Heads", from: [101, 201] }], remove: [32] };
    const plan = await s.call({ ...args, preview: true });
    assert.equal(plan.result.plan.length, 10);
    assert.deepEqual(s.commands, []);
    const r = await s.call({ ...args, apply: 12 });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.result.verification.status, "matched", r.text);
    assert.deepEqual(s.macros.get(11), ["Off Sequence 1", copy(101, 31), label(31, "Heads"), copy(103, 33), label(33, "Beams"), COOK]);
    assert.deepEqual(s.macros.get(12), ["Off Sequence 1", copy(201, 31), label(31, "Heads"), copy(203, 33), label(33, "Beams"), COOK]);
    assert.deepEqual(r.result.table.rows, [[31, "Heads", 101, 201], [33, "Beams", 103, 203]]);
    assert.deepEqual(r.result.groupsPerMacro, [2, 2]);
    assert.deepEqual(s.groups.get(33), { name: "Beams", lamps: [13, 113] });
    assert.ok(r.text.length < 2500, `${r.text.length} characters`);
    assert.ok(!s.commands.some((c) => /^(Go|Call|Cook|Macro)/.test(c)));
    const again = await s.call({ add: args.add });
    assert.match(again.result.summary, /^0 line edit\(s\)/);
  } finally { await s.h.close(); }
});

test("refusals send nothing; an edit that did not arrive stops the apply", async () => {
  const s = await setup();
  try {
    for (const [args, re] of [
      [{ add: [{ group: 33, from: [103] }] }, /one source group per macro/],
      [{ add: [{ group: 33, from: [103, 999] }] }, /not in the show: Group 999/],
      [{ add: [{ group: 31, from: [31, 201] }] }, /its own source/],
      [{ add: [{ group: 31, from: [101, 201] }], remove: [31] }, /more than once in add and remove/],
      [{ remove: [77] }, /no macro fills Group 77/],
      [{ apply: 11 }, /together with add/],
      [{ macros: [11, 99] }, /Macro 99 does not exist/],
    ] as const) assert.match((await s.call(args as never)).text, re);
    s.state.lock = "UL";
    assert.match((await s.call({ remove: [32] })).text, /locked/);
    s.state.lock = "";
    assert.deepEqual(s.commands, []);
    s.state.dropSet = true;
    const r = await s.call({ add: [{ group: 33, name: "Beams", from: [103, 203] }], apply: 11 });
    assert.equal(r.isError, true);
    assert.equal(r.result.verification.status, "mismatched");
    assert.ok(!s.commands.some((c) => c.startsWith("Copy")));
    s.state.dropSet = false;
    s.state.ignoreCopy = true;
    s.groups.set(33, { name: "Beams", lamps: [9] });
    const late = await s.call({ add: [{ group: 34, name: "New", from: [101, 201] }, { group: 32, from: [102, 202] }], remove: [], apply: undefined });
    assert.match(late.text, /remove must be a list/);
    const ignored = await s.call({ add: [{ group: 31, from: [103, 203] }], apply: 11 });
    assert.equal(ignored.isError, true, ignored.text);
    assert.equal(ignored.result.verification.status, "mismatched", "a copy the console says OK to but does not do is found by reading the group");
  } finally { await s.h.close(); }
});

test("a copy line that is switched off fills nothing: it is switched on, not called as asked", async () => {
  const s = await setup();
  try {
    s.state.off.add("11.2");
    assert.equal((await s.call({})).result.table.rows[0][2], "101 (line off)");
    const r = await s.call({ add: [{ group: 31, from: [101, 201] }] });
    assert.equal(r.isError, false, r.text);
    assert.equal(r.result.edits, 1);
    assert.match(r.text, /Macro 11 line 2 is switched off/);
    assert.equal(s.state.off.size, 0);
    assert.equal(r.result.table.rows[0][2], 101);
  } finally { await s.h.close(); }
});
