/**
 * Work on many cues in one call:
 *   gma3_swap_preset  another preset in the recipe lines of many cues
 *   deleteCues        gma3_delete_cue with a list: the cues and, with timecode, their events
 *   waitStopped       waits until a timecode show no longer plays (used by the follow-ups in src/followup.ts)
 * Every edit goes through the single tools' own functions (their checks and read-back), in one span of the lock.
 */
import { z } from "zod";
import type { Gma3Bridge } from "../bridge.js";
import { aheadTimeout, mapAhead } from "../ahead.js";
import { hasUncertainStep, itemOk, runBatch } from "../batch.js";
import { HeldLock } from "../mutations.js";
import { asRead, buildResult, unavailable, validationFailure, type OperationResult, type StepResult } from "../results.js";
import { Validator, cueNumber, finiteNumber, objectNumber } from "../validate.js";
import { listCues, readCue, type CueRead } from "./analysis.js";
import { deleteCue } from "./cues.js";
import { operation, type RegisterTools, type ToolContext } from "./context.js";
import { presetId } from "./presets.js";
import { editRecipe, readLines, type Line } from "./recipes.js";
import { actionOf, readTimecode } from "./timecode.js";
import { callsCue, editTimecode } from "./timecodeedit.js";

type Row = Record<string, unknown>;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
export const MAX_SWAPS = 100;
export const MAX_DELETES = 100;

const failedRead = (name: string, error: string): StepResult => asRead({ name, status: "failed", error: `${error}; nothing was sent` });
const refuse = (op: string, target: Row, why: string): OperationResult =>
  buildResult({ operation: op, target, steps: [failedRead("check", why)], verification: unavailable("nothing was sent"), summary: `${op} was not performed; nothing was sent: ${why}` });

/** Cue numbers of a list, or the reason they are not. */
const cueList = (v: Validator, raw: unknown): string[] => {
  if (!Array.isArray(raw) || !raw.length) return v.fail("cues must be a non-empty list of cue numbers"), [];
  return [...new Set(raw.map((c, i) => String(Number(v.check(() => cueNumber(`cues[${i}]`, c))))))];
};

const linePreset = (l: Line): string | undefined => {
  // ShowData.DataPools.1.PresetPools: a preset of another data pool is another preset.
  const at = l.values?.addr?.match(/^\d+\.\d+\.1\.\d+\.(\d+)\.(\d+)$/);
  return at ? `${at[1]}.${at[2]}` : undefined;
};

/** Whether a stored row refers to the preset: its absolute or relative value, or a step of its effect. */
const refersTo = (r: CueRead["parts"][number]["rows"][number], id: string): boolean =>
  [r.absPreset, r.relPreset, ...(r.steps ?? []).map((s) => s.integrated)].some((x) => x && x.valid !== false && `${x.pool}.${x.no}` === id);

/** How long the console may take to cook an edited line by itself before the swap calls it not done. */
const COOK_WAIT = { tries: 8, ms: 400 };

export async function swapPreset(ctx: ToolContext, raw: Row): Promise<OperationResult> {
  const op = "swap_preset";
  const v = new Validator();
  const sequence = v.check(() => objectNumber("sequence", raw.sequence));
  const id = (field: string) => v.check(() => { const p = presetId(field, raw[field]); return `${p.pool}.${p.number}`; });
  const old = id("preset");
  const now = id("with");
  if (old && now && old === now) v.fail("with is the same preset");
  if (old && now && old.split(".")[0] !== now.split(".")[0] && raw.other_pool !== true) v.fail(`Preset ${old} and Preset ${now} are in different pools, so they control different attributes; pass other_pool: true if that is meant`);
  const only = raw.cues === undefined ? undefined : cueList(v, raw.cues);
  const from = v.check(() => cueNumber("from", raw.from, { optional: true }));
  const to = v.check(() => cueNumber("to", raw.to, { optional: true }));
  const ranged = from !== undefined || to !== undefined;
  if ((only !== undefined) === ranged && raw.all_cues !== true) v.fail("say which cues: cues (a list), from and/or to, or all_cues: true");
  if (raw.all_cues === true && (only || ranged)) v.fail("all_cues goes without cues, from and to");
  const groups = raw.groups === undefined ? undefined : Array.isArray(raw.groups) && raw.groups.length ? raw.groups.map((g, i) => v.check(() => objectNumber(`groups[${i}]`, g))) : (v.fail("groups must be a non-empty list of group numbers"), undefined);
  const target: Row = { sequence: raw.sequence, preset: raw.preset, with: raw.with };
  if (!v.ok || sequence === undefined || !old || !now) return validationFailure(op, target, v.errors);
  const { bridge } = ctx;
  const t = aheadTimeout(ctx.requestTimeoutMs);

  const body = async (): Promise<OperationResult> => {
    const list = await listCues(bridge, sequence, t);
    if (!list.answered || !list.complete) return refuse(op, target, `the cues of Sequence ${sequence} could not be listed completely (${list.reason ?? "no answer"})`);
    const gone = only?.filter((c) => !list.cues.some((x) => x.cue === c)) ?? [];
    if (gone.length) return refuse(op, target, `not in Sequence ${sequence}: cue ${gone.join(", ")}`);
    const pick = list.cues.filter((c) => (only ? only.includes(c.cue) : (from === undefined || c.no >= Number(from) - 1e-9) && (to === undefined || c.no <= Number(to) + 1e-9)));
    const hits: Array<{ cue: string; part: number; line: number; group?: number }> = [];
    const hard: string[] = [];
    const others: string[] = [];
    const bad: string[] = [];
    /** Cooked values of the new preset per part before the swap. */
    const newBefore = new Map<string, number>();
    await mapAhead(pick, async (c) => {
      const read = await readCue(bridge, sequence, c.cue, t);
      if (read.error) return void bad.push(`cue ${c.cue}: ${read.error}`);
      for (const p of read.parts) {
        if (p.part === null || p.unread) { bad.push(`cue ${c.cue} part ${p.part ?? "?"}: ${p.unread ?? "no number"}`); continue; }
        // Values stored by hand with the old preset are not in a recipe line and stay.
        if (p.rows.some((r) => !r.cooked && refersTo(r, old))) hard.push(c.cue);
        if (p.otherChildren?.length) others.push(c.cue);
        newBefore.set(`${c.cue}|${p.part}`, p.rows.filter((r) => r.cooked && refersTo(r, now)).length);
        if (!p.recipes.length && !p.otherChildren?.length) continue;
        try {
          for (const l of (await readLines(bridge, { kind: "part", sequence, cue: c.cue, part: p.part }, t)) ?? [])
            if (l.class === "StandardRecipe" && linePreset(l) === old && (!groups || (l.selection && groups.includes(Number(l.selection.group))))) hits.push({ cue: c.cue, part: p.part, line: l.line, ...(l.selection ? { group: Number(l.selection.group) } : {}) });
        } catch (err) {
          bad.push(`cue ${c.cue}: ${errText(err)}`);
        }
      }
    });
    if (bad.length) return refuse(op, target, `not everything could be read: ${bad.slice(0, 5).join("; ")}`);
    hits.sort((a, b) => Number(a.cue) - Number(b.cue) || a.part - b.part || a.line - b.line);
    const warnings = [
      ...(hard.length ? [`cue ${[...new Set(hard)].join(", ")} also hold(s) values of Preset ${old} outside recipe lines; those stay`] : []),
      ...(others.length ? [`cue ${[...new Set(others)].join(", ")} hold(s) phaser recipe lines, which were not looked at`] : []),
    ];
    const lines = hits.map((h) => ({ cue: h.cue, ...(h.part ? { part: h.part } : {}), line: h.line, ...(h.group !== undefined ? { group: h.group } : {}) }));
    if (!hits.length) return refuse(op, target, `no recipe line in the ${pick.length} cue(s) uses Preset ${old}${groups ? ` with group ${groups.join(", ")}` : ""}${warnings.length ? `; ${warnings[0]}` : ""}`);
    if (hits.length > MAX_SWAPS) return refuse(op, target, `${hits.length} lines use Preset ${old}; at most ${MAX_SWAPS} per call: narrow with cues or from/to`);
    if (raw.preview === true) return buildResult({ operation: op, target, steps: [asRead({ name: "read_lines", status: "succeeded" })], warnings, summary: `Preview only; nothing was sent: ${hits.length} line(s) in ${new Set(hits.map((h) => h.cue)).size} cue(s) would use Preset ${now} instead of Preset ${old}.`, extra: { preview: true, lines } });

    const held: ToolContext = { ...ctx, mutations: new HeldLock() };
    const batch = await runBatch(
      op,
      hits.map((h) => ({ label: `Cue ${h.cue}${h.part ? ` Part ${h.part}` : ""} line ${h.line}`, key: `${h.cue}.${h.part}`, run: () => editRecipe(held, { target: { sequence, cue: h.cue, part: h.part }, action: "set", line: h.line, values: now } as unknown as Parameters<typeof editRecipe>[1]) })),
      { stopOnFailure: true, detail: raw.detail === true, warnings },
    );
    const done = batch.outcome === "succeeded" && batch.verification.status === "matched";
    // The console cooks an edited line itself, a moment later: the stored values are watched until the old preset is gone.
    let waiting: string[] = [];
    let unconfirmed: string[] = [];
    if (done) {
      // A line of another group may still use the old preset: there only new values of the new preset can show the cook.
      const parts = [...new Map(hits.map((h) => [`${h.cue}|${h.part}`, h])).values()];
      const kept = new Set<string>();
      for (const h of parts) for (const l of (await readLines(bridge, { kind: "part", sequence, cue: h.cue, part: h.part }, t).catch(() => null)) ?? []) if (linePreset(l) === old) kept.add(`${h.cue}|${h.part}`);
      type Hit = (typeof hits)[number];
      const state = (h: Hit, c: CueRead): "old" | "no new" | "ok" => {
        const p = c.parts.find((x) => x.part === h.part);
        const k = `${h.cue}|${h.part}`;
        if (c.error !== undefined || !p || p.unread) return "no new";
        const cooked = p.rows.filter((r) => r.cooked);
        if (!kept.has(k) && cooked.some((r) => refersTo(r, old))) return "old";
        const fresh = cooked.filter((r) => refersTo(r, now)).length;
        return fresh > (kept.has(k) ? newBefore.get(k) ?? 0 : 0) ? "ok" : "no new";
      };
      let open = parts;
      let last = new Map<Hit, ReturnType<typeof state>>();
      for (let i = 0; open.length && i < COOK_WAIT.tries; i++) {
        if (i) await sleep(COOK_WAIT.ms);
        const read = await mapAhead(open, async (h) => ({ h, c: await readCue(bridge, sequence, h.cue, t) }));
        last = new Map(read.map(({ h, c }) => [h, state(h, c)]));
        open = open.filter((h) => last.get(h) !== "ok");
      }
      waiting = [...new Set(open.filter((h) => last.get(h) === "old").map((h) => h.cue))];
      unconfirmed = [...new Set(open.filter((h) => last.get(h) !== "old").map((h) => h.cue))];
    }
    const all = [...(batch.warnings ?? []).filter((w) => !/the console re-cooked the target/.test(w)), ...(waiting.length ? [`cue ${waiting.join(", ")} still hold(s) the old preset's values: cook them with gma3_cook_recipes`] : []), ...(unconfirmed.length ? [`cue ${unconfirmed.join(", ")}: the lines are changed, but no new cooked value of Preset ${now} was found; a later line may cover it, or the cue is not cooked`] : [])];
    const { warnings: _w, ...rest } = batch;
    return {
      ...rest,
      target,
      ...(done ? { summary: `Preset ${old} -> Preset ${now} in ${hits.length} recipe line(s) of ${new Set(hits.map((h) => h.cue)).size} cue(s), lines read back${waiting.length || unconfirmed.length ? `; NOT confirmed as cooked: cue ${[...waiting, ...unconfirmed].join(", ")}` : " and cooked"}.` } : {}),
      ...(done && waiting.length ? { outcome: "partial" as const } : {}),
      ...(done && !waiting.length && unconfirmed.length ? { verification: unavailable(`cooked values not confirmed in cue ${unconfirmed.join(", ")}`) } : {}),
      ...(done ? { items: undefined, lines } : {}),
      cues: [...new Set(hits.map((h) => h.cue))],
      ...(all.length ? { warnings: all } : {}),
    };
  };
  return raw.preview === true ? body() : ctx.mutations.run(body);
}

/** gma3_delete_cue with cues: every cue must exist; with timecode their events go first. */
export async function deleteCues(ctx: ToolContext, raw: Row): Promise<OperationResult> {
  const op = "delete_cue";
  const v = new Validator();
  const sequence = v.check(() => objectNumber("sequence", raw.sequence));
  const cues = cueList(v, raw.cues);
  if (raw.cue !== undefined) v.fail("give cue or cues, not both");
  if (raw.use_selected_sequence !== undefined) v.fail("with cues, give sequence");
  if (cues.length > MAX_DELETES) v.fail(`cues: at most ${MAX_DELETES} per call`);
  const timecode = raw.timecode === undefined ? undefined : v.check(() => finiteNumber("timecode", raw.timecode, { integer: true, min: 1, max: 99999 }));
  if (timecode !== undefined && raw.data_pool !== undefined) v.fail("timecode goes without data_pool");
  const target: Row = { sequence: raw.sequence, cues: raw.cues, ...(raw.timecode !== undefined ? { timecode: raw.timecode } : {}) };
  if (!v.ok || sequence === undefined) return validationFailure(op, target, v.errors);
  const t = ctx.requestTimeoutMs;
  return ctx.mutations.run(async () => {
    const list = await listCues(ctx.bridge, sequence, t);
    if (!list.answered || !list.complete) return refuse(op, target, `the cues of Sequence ${sequence} could not be listed completely (${list.reason ?? "no answer"})`);
    const gone = cues.filter((c) => !list.cues.some((x) => x.cue === c));
    if (gone.length) return refuse(op, target, `not in Sequence ${sequence}: cue ${gone.join(", ")}`);
    const held: ToolContext = { ...ctx, mutations: new HeldLock() };
    let events: OperationResult | undefined;
    let removed = 0;
    if (timecode !== undefined) {
      const tc = await readTimecode(ctx.bridge, timecode, t, "events");
      if (!tc) return refuse(op, target, `Timecode ${timecode} does not exist`);
      if (tc.readErrors || tc.truncated) return refuse(op, target, `Timecode ${timecode} could not be read completely`);
      const edits = cues.flatMap((cue) => {
        const mine = tc.events.filter((e) => callsCue(e) && e.cue!.sequence === sequence && e.cue!.no === Math.round(Number(cue) * 1000));
        // Numbered within its track, as gma3_edit_timecode counts them.
        const seen = new Map<string, number>();
        const kind = (e: (typeof mine)[number]) => `${e.group}.${e.track}.${actionOf(e.token ?? e.name, e.status)}`;
        const count = (e: (typeof mine)[number]) => mine.filter((x) => kind(x) === kind(e)).length;
        return mine.map((e) => {
          const k = kind(e);
          seen.set(k, (seen.get(k) ?? 0) + 1);
          return { op: "remove", action: actionOf(e.token ?? e.name, e.status), cue, group: e.group, track: e.track, ...(count(e) > 1 ? { nth: seen.get(k) } : {}) };
        });
      });
      removed = edits.length;
      if (edits.length) {
        events = await editTimecode(held, { timecode, edits }, { leaving: new Set(cues.map((c) => `Sequence ${sequence} Cue ${Number(c)}`)) });
        if (!itemOk(events) || events.verification.status !== "matched") return { ...events, operation: op, target, summary: `No cue was deleted: ${events.summary}` };
      }
    }
    const batch = await runBatch(op, cues.map((cue) => ({ label: `Cue ${cue}`, run: () => deleteCue(held, { sequence, cue, ...(raw.data_pool !== undefined ? { data_pool: raw.data_pool } : {}) } as Parameters<typeof deleteCue>[1]) })), { stopOnFailure: true, detail: raw.detail === true });
    const names = cues.map((c) => list.cues.find((x) => x.cue === c)).map((c) => `${c!.cue}${c!.name ? ` ${JSON.stringify(c!.name)}` : ""}`);
    const clean = batch.outcome === "succeeded" && batch.verification.status === "matched";
    if (!clean && removed && batch.outcome === "failed" && !hasUncertainStep(batch)) batch.outcome = "partial";
    return {
      ...batch,
      target,
      summary: clean ? `${cues.length} cue(s) deleted: ${names.join(", ")}${timecode !== undefined ? `; ${removed} cue event(s) removed from Timecode ${timecode}` : ""}.` : `${removed ? `${removed} cue event(s) removed from Timecode ${timecode}. ` : ""}${batch.summary}`,
      ...(clean && raw.detail !== true ? { items: undefined } : {}),
      ...(events?.warnings?.length || batch.warnings?.length ? { warnings: [...(batch.warnings ?? []), ...(events?.warnings ?? [])] } : {}),
    };
  });
}

/** Waits until the timecode show stands still: null when it does, otherwise why not. */
export async function waitStopped(bridge: Gma3Bridge, timecode: number, seconds: number, t: number): Promise<{ waited: number } | { error: string }> {
  const start = Date.now();
  for (;;) {
    const r = await readTimecode(bridge, timecode, t, "structure");
    if (!r) return { error: `Timecode ${timecode} does not exist` };
    const waited = Math.round((Date.now() - start) / 1000);
    if (r.playing === false) return { waited };
    if (typeof r.playing !== "boolean") return { error: `whether Timecode ${timecode} plays could not be read` };
    if (Date.now() - start >= seconds * 1000) return { error: `Timecode ${timecode} still plays after ${waited} s` };
    await sleep(Math.min(1000, Math.max(20, seconds * 1000 - (Date.now() - start))));
  }
}

export const registerCueWorkTools: RegisterTools = (server, ctx) => {
  server.registerTool(
    "gma3_swap_preset",
    {
      title: "Use another preset in the recipe lines of many cues",
      description:
        "In the cues of one sequence (cues, from and/or to, or all_cues: true), every standard recipe line whose values are Preset `preset` gets Preset `with` instead (groups: only lines of these groups). The other lines, their MAtricks, times and names stay. All cues are read first; nothing is sent when one cannot be read or a named cue is missing. " +
        "Each line is changed as gma3_edit_recipe does and read back; it stops at the first failure. The console cooks the changed lines itself; the stored values are read until they show it, and a cue that does not is named. Values that hold the old preset outside a recipe line stay and are named. Both presets must be of one pool unless other_pool: true. At most 100 lines per call. preview: true lists the lines and sends nothing. No undo: swap back with the two presets exchanged.",
      inputSchema: {
        sequence: z.number(),
        preset: z.string().describe('The preset used now, as the string "6.3".'),
        with: z.string().describe("The preset to use instead."),
        cues: z.array(z.union([z.number(), z.string()])).optional(),
        from: z.union([z.number(), z.string()]).optional(),
        to: z.union([z.number(), z.string()]).optional(),
        all_cues: z.boolean().optional(),
        groups: z.array(z.number()).optional(),
        other_pool: z.boolean().optional(),
        preview: z.boolean().optional(),
        detail: z.boolean().optional(),
      },
    },
    (args) => operation(() => swapPreset(ctx, args as Row)),
  );
};
