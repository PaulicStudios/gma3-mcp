/**
 * gma3_group_switch: macros that fill shared groups from one set of source groups each.
 *
 * A show for several rigs programs on shared groups; one macro per rig fills them:
 *   Copy Group 101 At Group 31 /Overwrite /NoConfirmation
 *   Label Group 31 "Movers"
 *   ...
 *   Cook Sequence 1 Thru 10 /Merge /NoConfirmation
 * Adding or removing one shared group is then the same two lines in every macro. This tool reads those pairs as a table
 * (shared group x macro -> source group) and changes them in all macros in one call; every other line stays as it is.
 * The line edits are gma3_edit_macro_line's own (its checks, writes and read-back). No macro is ever run.
 */
import { z } from "zod";
import { batchOptionShape, duplicates, runBatch } from "../batch.js";
import { HeldLock } from "../mutations.js";
import { asRead, buildResult, commandStep, notRequested, stepFromError, unavailable, validationFailure, type OperationResult, type StepResult, type Verification } from "../results.js";
import { Validator, objectName, objectNumber } from "../validate.js";
import { readObjects } from "./common.js";
import { operation, type RegisterTools, type ToolContext } from "./context.js";
import { MAX_LINES, editMacroLine, executes, macroRef, readMacro, type MacroRead } from "./macros.js";
import { readGroup, type GroupInfo } from "./recipes.js";

const COPY = /^\s*Copy\s+Group\s+(\d+)\s+At\s+Group\s+(\d+)((?:\s+\/\w+)*)\s*$/i;
const LABEL = /^\s*Label\s+Group\s+(\d+)\s+"([^"]*)"((?:\s+\/\w+)*)\s*$/i;
const MAX_MACROS = 10;
const MAX_CHANGES = 50;

export interface SwitchPair {
  target: number;
  source: number;
  /** Macro line numbers. */
  copyLine: number;
  labelLine?: number;
  label?: string;
  enabled: boolean;
}

/** The Copy lines of a macro, each with the Label line of its target group (the first one after it). */
export function switchPairs(lines: ReadonlyArray<{ line: number; command: string; enabled?: boolean | null; execute?: boolean | null }>): SwitchPair[] {
  const out: SwitchPair[] = [];
  for (const l of lines) {
    const c = l.command.match(COPY);
    if (c) out.push({ source: Number(c[1]), target: Number(c[2]), copyLine: l.line, enabled: executes(l) });
    const n = l.command.match(LABEL);
    const p = n && out.find((x) => x.target === Number(n[1]) && x.labelLine === undefined);
    if (n && p) Object.assign(p, { labelLine: l.line, label: n[2] });
  }
  return out;
}

const copyCommand = (source: number, target: number) => `Copy Group ${source} At Group ${target} /Overwrite /NoConfirmation`;
const labelCommand = (target: number, name: string) => `Label Group ${target} "${name}"`;

interface Add {
  group: number;
  name?: string;
  /** One source group per macro. */
  from: number[];
}
type Edit = Record<string, unknown> & { macro: number };

/** The line edits of one macro, in order, each against the macro as the ones before it left it. */
export function planSwitch(macro: number, lines: ReadonlyArray<{ line: number; command: string; enabled?: boolean | null; execute?: boolean | null }>, add: Array<{ group: number; name?: string; source: number }>, remove: number[]): Edit[] {
  const work = lines.map((l) => l.command);
  const off = lines.map((l) => l.enabled === false || l.execute === false);
  const edits: Edit[] = [];
  const pairs = () => switchPairs(work.map((command, i) => ({ line: i + 1, command })));
  const insert = (at: number, command: string) => { edits.push({ macro, action: "insert", line: at, command, raw: true }); work.splice(at - 1, 0, command); off.splice(at - 1, 0, false); };
  // A line that is switched off fills nothing: it is switched on again.
  const set = (at: number, command: string) => {
    if (work[at - 1] === command && !off[at - 1]) return;
    edits.push({ macro, action: "set", line: at, ...(work[at - 1] !== command ? { command, raw: true } : {}), ...(off[at - 1] ? { enabled: true, execute: true } : {}) });
    work[at - 1] = command;
    off[at - 1] = false;
  };
  for (const g of remove) {
    const p = pairs().find((x) => x.target === g);
    if (!p) continue;
    for (const at of [p.copyLine, ...(p.labelLine !== undefined ? [p.labelLine] : [])].sort((a, b) => b - a)) { edits.push({ macro, action: "remove", line: at, allow_unresolved_dependents: true }); work.splice(at - 1, 1); off.splice(at - 1, 1); }
  }
  for (const a of add) {
    const all = pairs();
    const p = all.find((x) => x.target === a.group);
    if (p) {
      set(p.copyLine, p.source !== a.source ? copyCommand(a.source, a.group) : work[p.copyLine - 1]);
      if (a.name !== undefined) p.labelLine !== undefined ? set(p.labelLine, p.label !== a.name ? labelCommand(a.group, a.name) : work[p.labelLine - 1]) : insert(p.copyLine + 1, labelCommand(a.group, a.name));
      continue;
    }
    // After the last pair; in a macro without one before the first Cook, else at the end.
    const cook = work.findIndex((c) => /^\s*Cook\b/i.test(c));
    const at = all.length ? Math.max(...all.map((x) => Math.max(x.copyLine, x.labelLine ?? 0))) + 1 : cook >= 0 ? cook + 1 : work.length + 1;
    insert(at, copyCommand(a.source, a.group));
    if (a.name !== undefined) insert(at + 1, labelCommand(a.group, a.name));
  }
  return edits;
}

/** shared group -> its name and the source group per macro (null: the macro does not fill it). */
function tableOf(macros: MacroRead[], only?: number[]) {
  const per = macros.map((m) => switchPairs(m.lines ?? []));
  const targets = [...new Set(per.flat().map((p) => p.target))].filter((g) => !only || only.includes(g)).sort((a, b) => a - b);
  return {
    cols: ["group", "name", ...macros.map((m) => m.ref)],
    rows: targets.map((g) => [g, per.map((ps) => ps.find((p) => p.target === g)?.label).find((x) => x !== undefined) ?? null, ...per.map((ps) => { const p = ps.find((x) => x.target === g); return !p ? null : p.enabled ? p.source : `${p.source} (line off)`; })]),
  };
}

export async function groupSwitch(ctx: ToolContext, raw: Record<string, unknown>): Promise<OperationResult> {
  const op = "group_switch";
  const v = new Validator();
  const numbers = (field: string, x: unknown, max: number): number[] => {
    if (!Array.isArray(x) || !x.length || x.length > max) return v.fail(`${field} must be a list of 1 to ${max} numbers`), [];
    const out = x.map((n, i) => v.check(() => objectNumber(`${field}[${i}]`, n, { max: 99999 })) ?? 0);
    const dup = duplicates(out.map(String));
    if (dup.length) v.fail(`${field}: ${dup.join(", ")} given more than once`);
    return out;
  };
  const macros = numbers("macros", raw.macros, MAX_MACROS);
  const remove = raw.remove === undefined ? [] : numbers("remove", raw.remove, MAX_CHANGES);
  const add: Add[] = [];
  if (raw.add !== undefined) {
    if (!Array.isArray(raw.add) || !raw.add.length || raw.add.length > MAX_CHANGES) v.fail(`add must be a list of 1 to ${MAX_CHANGES} {group, name?, from}`);
    else raw.add.forEach((x, i) => {
      const r = (x ?? {}) as Record<string, unknown>;
      const f = `add[${i}]`;
      const extra = Object.keys(r).filter((k) => !["group", "name", "from"].includes(k));
      if (extra.length) v.fail(`${f}: ${extra.join(", ")} not known (group, name, from)`);
      const group = v.check(() => objectNumber(`${f}.group`, r.group, { max: 9999 }));
      const name = v.check(() => objectName(`${f}.name`, r.name, { optional: true }));
      if (name?.includes('"')) v.fail(`${f}.name must not hold a double quote`);
      const from = Array.isArray(r.from) ? r.from : [r.from];
      if (from.length !== macros.length) return void v.fail(`${f}.from must name one source group per macro, in the order of macros (${macros.length})`);
      const sources = from.map((n, k) => v.check(() => objectNumber(`${f}.from[${k}]`, n, { max: 9999 })) ?? 0);
      if (group !== undefined && sources.includes(group)) v.fail(`${f}: Group ${group} cannot be its own source`);
      if (group !== undefined) add.push({ group, name, from: sources });
    });
  }
  const both = duplicates([...add.map((a) => a.group), ...remove].map(String));
  if (both.length) v.fail(`group ${both.join(", ")} given more than once in add and remove`);
  const apply = raw.apply === undefined ? undefined : v.check(() => objectNumber("apply", raw.apply, { max: 99999 }));
  if (apply !== undefined && (!macros.includes(apply) || !add.length)) v.fail("apply names one of macros, together with add: its copies of the added groups are also made now");
  const target = { macros: raw.macros };
  if (!v.ok) return validationFailure(op, target, v.errors);
  const { bridge } = ctx;
  const t = ctx.requestTimeoutMs;
  const change = add.length > 0 || remove.length > 0;

  const body = async (): Promise<OperationResult> => {
    const steps: StepResult[] = [];
    const warnings: string[] = [];
    const refuse = (name: string, error: string, extra?: Record<string, unknown>) => buildResult({ operation: op, target, steps: [...steps, asRead({ name, status: "failed", error })], warnings, summary: `${op}: nothing was sent: ${error}`, extra });
    let before: MacroRead[];
    const cache = new Map<number, GroupInfo>();
    try {
      before = [];
      for (const n of macros) before.push(await readMacro(bridge, n, t));
      const problem = before.map((m) => (!m.exists ? `${m.ref} does not exist` : m.incomplete ? `${m.ref}: ${m.incomplete}` : change && m.locked !== false ? `${m.ref} is locked (or its lock could not be read)` : change && m.runState !== "idle" ? `${m.ref} is running (or its state could not be read)` : "")).filter(Boolean);
      const twice = before.flatMap((m) => duplicates(switchPairs(m.lines ?? []).map((p) => String(p.target))).map((g) => `${m.ref} fills Group ${g} more than once`));
      if (problem.length) return refuse("read_macros", problem.join("; "));
      if (twice.length && change) return refuse("read_macros", `${twice.join("; ")}: edit it by hand (gma3_edit_macro_line)`);
      if (twice.length) warnings.push(...twice.map((x) => `${x}; the table shows the first copy`));
      steps.push(asRead({ name: "read_macros", status: "succeeded", op: "children", detail: { macros: macros.length } }));
      if (!change) return buildResult({ operation: op, target, steps, warnings, verification: notRequested(), summary: `${macros.length} macro(s) read; nothing was sent.`, extra: { table: tableOf(before) } });
      const absent = remove.filter((g) => !before.some((m) => switchPairs(m.lines!).some((p) => p.target === g)));
      if (absent.length) return refuse("check_groups", `no macro fills Group ${absent.join(", ")}`, { table: tableOf(before) });
      const missing: string[] = [];
      for (const n of new Set(add.flatMap((a) => a.from))) {
        const g = await readGroup(bridge, n, t, cache);
        if (!g.exists) missing.push(`Group ${n}`);
        else if (!g.members.length && !g.unreadable) warnings.push(`Group ${n} is empty: the macro that copies it leaves the shared group empty`);
      }
      if (missing.length) return refuse("check_groups", `not in the show: ${missing.join(", ")}`);
      for (const a of add) if (!(await readGroup(bridge, a.group, t, cache)).exists && a.group !== undefined && apply === undefined) warnings.push(`Group ${a.group} does not exist yet: it is created when one of the macros runs`);
      steps.push(asRead({ name: "check_groups", status: "succeeded", op: "group.read" }));
    } catch (err) {
      return refuse("read", stepFromError("read", err).error ?? "the read failed");
    }
    const plans = before.map((m, i) => planSwitch(m.macro, m.lines!, add.map((a) => ({ group: a.group, name: a.name, source: a.from[i] })), remove));
    const long = before.find((m, i) => m.lines!.length + plans[i].filter((e) => e.action === "insert").length > MAX_LINES);
    if (long) return refuse("plan", `${long.ref} would have more than ${MAX_LINES} lines`);
    const edits = plans.flat();
    for (const e of edits) if (e.enabled) warnings.push(`Macro ${e.macro} line ${e.line} is switched off; it is switched on, so that the macro fills the group`);
    const said = `${edits.length} line edit(s) in ${plans.filter((p) => p.length).length} of ${macros.length} macro(s)`;
    if (raw.preview === true) return buildResult({ operation: op, target, steps, warnings, summary: `Preview only; nothing was sent: ${said}.`, extra: { preview: true, plan: edits.map((e) => `Macro ${e.macro} ${e.action} line ${e.line}${e.command !== undefined ? `: ${e.command}` : ""}${e.enabled ? " (switched on)" : ""}`) } });

    const held: ToolContext = { ...ctx, mutations: new HeldLock() };
    let verification: Verification = { status: "matched", checked: "every macro already reads as asked" };
    let ok = true;
    let items: unknown;
    if (edits.length) {
      const batch = await runBatch(op, edits.map((e) => ({ label: `Macro ${e.macro} ${e.action} ${e.line}`, key: `Macro ${e.macro}`, run: () => editMacroLine(held, e as never) })), { stopOnFailure: raw.stop_on_failure === true, detail: raw.detail === true });
      steps.push(...batch.steps);
      verification = batch.verification;
      ok = batch.outcome === "succeeded" && verification.status === "matched";
      if (!ok || raw.detail === true) items = batch.items;
    }
    const extra: Record<string, unknown> = { edits: edits.length, ...(items ? { items } : {}) };
    // The macros as they are now, against what was asked.
    try {
      const after: MacroRead[] = [];
      for (const n of macros) after.push(await readMacro(bridge, n, t));
      steps.push(asRead({ name: "read_back", status: "succeeded", op: "children" }));
      // After an edit only the groups it names; without a change the call returns them all.
      if (add.length) extra.table = tableOf(after, add.map((a) => a.group));
      extra.groupsPerMacro = after.map((m) => switchPairs(m.lines ?? []).length);
      if (ok) {
        const wrong = after.flatMap((m, i) => {
          const ps = switchPairs(m.lines ?? []);
          return [
            ...remove.filter((g) => ps.some((p) => p.target === g)).map((g) => `${m.ref} still fills Group ${g}`),
            ...add.filter((a) => !ps.some((p) => p.target === a.group && p.source === a.from[i] && p.enabled && (a.name === undefined || p.label === a.name))).map((a) => `${m.ref} does not fill Group ${a.group} from Group ${a.from[i]}`),
          ];
        });
        if (wrong.length) verification = { status: "mismatched", checked: "the copies and labels asked for", detail: wrong.join("; ") };
      }
    } catch (err) {
      steps.push(asRead(stepFromError("read_back", err, { op: "children" })));
      verification = unavailable("the macros could not be read back");
    }
    if (verification.status !== "matched") ok = false;
    // apply: the copies of one macro for the added groups, now. Nothing else of the macro runs.
    let applied = "";
    if (apply !== undefined) {
      const k = macros.indexOf(apply);
      if (!ok) steps.push({ name: "apply", status: "skipped", error: "not attempted: the macros do not read as asked" });
      else {
        const wrong: string[] = [];
        for (const a of add) {
          const s = await commandStep(bridge, `copy_group_${a.group}`, copyCommand(a.from[k], a.group), t);
          steps.push(s);
          if (s.status !== "succeeded") { ok = false; verification = unavailable(`filling Group ${a.group} did not succeed`); break; }
          if (a.name !== undefined) {
            const l = await commandStep(bridge, `label_group_${a.group}`, labelCommand(a.group, a.name), t);
            steps.push(l);
            if (l.status !== "succeeded") { ok = false; verification = unavailable(`naming Group ${a.group} did not succeed`); break; }
          }
          try {
            const got = await readGroup(bridge, a.group, t, new Map());
            const want = cache.get(a.from[k])!;
            if (got.truncated || want.truncated || got.unreadable || want.unreadable) verification = unavailable(`the lamps of Group ${a.group} could not all be compared`);
            else if (JSON.stringify(got.members.map((m) => m.sfIndex)) !== JSON.stringify(want.members.map((m) => m.sfIndex))) wrong.push(`Group ${a.group} does not hold the lamps of Group ${a.from[k]}`);
            if (a.name !== undefined) {
              const name = (await readObjects(bridge, `Group ${a.group}`, ["Name"], 1))?.items?.[0]?.fields?.Name;
              if (String(name ?? "").trim() !== a.name) wrong.push(`Group ${a.group} is named ${JSON.stringify(name ?? null)}`);
            }
          } catch (err) {
            steps.push(asRead(stepFromError(`read_group_${a.group}`, err, { op: "group.read" })));
            verification = unavailable(`Group ${a.group} could not be read back`);
          }
        }
        if (wrong.length) verification = { status: "mismatched", checked: "the filled groups", detail: wrong.join("; ") };
        applied = ok ? ` ${add.length} group(s) filled now as ${macroRef(apply)} does; recipe lines that use them are cooked again by the console a moment later.` : " Filling the groups now stopped; see steps.";
      }
    }
    return buildResult({ operation: op, target, steps, verification, warnings, ...(ok && verification.status === "matched" ? { summary: `${said}, read back and matched; no macro was run.${applied}` } : {}), extra });
  };
  return !change || raw.preview === true ? body() : ctx.mutations.run(body);
}

export const registerGroupSwitchTools: RegisterTools = (server, ctx) => {
  server.registerTool(
    "gma3_group_switch",
    {
      title: "Macros that fill shared groups per rig or venue: read, add and remove groups in all of them",
      description:
        "For macros that fill shared groups from one set of source groups each (line pairs `Copy Group <source> At Group <shared> /Overwrite /NoConfirmation` and `Label Group <shared> \"name\"`, usually followed by a Cook). Without add and remove: read-only, a table shared group x macro with the source group (null: not filled). " +
        "add: [{group, name?, from: [one source group per macro, in the order of macros]}] writes the pair into every macro: new pairs after the last pair (in a macro without one before its first Cook), an existing pair gets the new source and name. remove: [groups] takes the pair out of every macro. All other lines stay. " +
        "Before anything is sent the macros are read (refused when locked, running or missing, or when one fills a group twice) and the source groups must exist. The edits are gma3_edit_macro_line's, each read back; at the end the table is read again and compared. No macro is run. apply: <macro> also makes that macro's copies of the added groups now (this overwrites those shared groups' lamps). preview: true lists the line edits.",
      inputSchema: {
        macros: z.array(z.number()).describe("The macros, one per rig or venue."),
        add: z.array(z.object({ group: z.number().describe("The shared group."), name: z.string().optional(), from: z.array(z.number()).describe("Source group per macro.") }).passthrough()).optional(),
        remove: z.array(z.number()).optional().describe("Shared groups the macros stop filling (the groups themselves stay)."),
        apply: z.number().optional().describe("Also fill the added groups now, as this macro would."),
        preview: z.boolean().optional(),
        ...batchOptionShape,
      },
    },
    async (args) => operation(() => groupSwitch(ctx, args as Record<string, unknown>)),
  );
};
