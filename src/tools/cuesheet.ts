/**
 * gma3_cue_sheet: many cues of a sequence in one short table (name, times, trigger, recipe lines, and on request what
 * chosen fixtures do with tracking counted in).
 * gma3_snapshot: the contents of sequences and presets kept in this server's memory, and later compared with the
 * console: what an edit changed, and that everything else stayed.
 * Both only read the console.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { type Gma3Bridge, isUnknownOp } from "../bridge.js";
import { aheadTimeout, mapAhead } from "../ahead.js";
import { timeToSeconds } from "../results.js";
import { ValidationError, Validator, cueNumber, objectName, objectNumber, oneOf } from "../validate.js";
import { cueText, cueUnread, isSet, listCues, readCue, readCueValues, unconfirmedListings, type CueRead } from "./analysis.js";
import { json, type RegisterTools, type ToolContext } from "./context.js";
import { dataPoolShape, inDataPool } from "./datapool.js";
import { expandFixtures, fixtureRuns } from "./groups.js";
import { readAllChildren } from "./poolusage.js";
import { presetId, readPreset, type ObjectRefInfo, type PresetRow } from "./presets.js";
import { readLineDetails } from "./phaserrecipes.js";
import { LINE_COLUMN_PROPS, columnUnset, linesOf as linesFrom, readColumns, readLines, targetRef, type Line, type LineItem, type Target } from "./recipes.js";
import { valueOf } from "./storedvalues.js";
import { errText } from "../util.js";

type Row = Record<string, unknown>;
const MAX_SHEET_CUES = 200;
const text = (v: unknown) => String(v ?? "").trim();

/** How an out time reads that has no value of its own (onPC 2.5.1 writes "CueTiming"): it follows the in time. */
const INHERITED = /^(cuetiming|infade|indelay|<.*>)$/i;
/** The times of a part that are not a new cue's: zero, empty and "same as the fade" values are left out. */
export function timesOf(timing: Row): Row {
  const out: Row = {};
  for (const [name, k] of [["fade", "cueInFade"], ["delay", "cueInDelay"], ["out_fade", "cueOutFade"], ["out_delay", "cueOutDelay"], ["snap_delay", "snapDelay"]] as const) {
    const raw = text(timing[k]);
    if (!isSet(raw) || (name.startsWith("out_") && INHERITED.test(raw))) continue;
    const s = timeToSeconds(raw);
    // A time that is not a plain number (inherited, by name) is shown as the console writes it.
    if (s === null) out[name] = raw;
    else if (s !== 0) out[name] = s;
  }
  if (isSet(timing.transition) && !/^linear$/i.test(text(timing.transition))) out.transition = text(timing.transition);
  if (isSet(timing.trackingDistance)) out.tracking_distance = text(timing.trackingDistance);
  return out;
}

interface Names {
  groups: Record<string, string>;
  presets: Record<string, string>;
  matricks: Record<string, string>;
}

/** A recipe line in short: "Group 31 < Preset 4.2", its MAtricks, own columns and whatever is not normal. */
export function lineText(l: Line, columns: Row | undefined, names: Names): string {
  const out: string[] = [];
  if (l.selection) {
    out.push(`Group ${l.selection.group}`);
    if (l.selection.name) names.groups[l.selection.group] = l.selection.name;
  } else out.push("no group");
  // A preset's address ends in its pool and number.
  const at = l.values?.addr?.match(/^\d+(?:\.\d+){3}\.(\d+)\.(\d+)$/);
  const preset = at ? `${at[1]}.${at[2]}` : undefined;
  if (preset && l.values?.name) names.presets[preset] = l.values.name;
  out.push(l.values ? `< Preset ${preset ?? JSON.stringify(l.values.name ?? "?")}` : "< no values");
  if (l.matricks) {
    out.push(`MAtricks ${l.matricks.no ?? "?"}`);
    if (l.matricks.no !== undefined && l.matricks.name) names.matricks[l.matricks.no] = l.matricks.name;
  }
  if (l.class !== "StandardRecipe") out.push(`(${l.class})`);
  if (l.enabled === false) out.push("OFF");
  if (l.filter) out.push(`Filter ${JSON.stringify(l.filter)}`);
  if (l.selectionMode && !/^normal$/i.test(l.selectionMode)) out.push(`mode ${l.selectionMode}`);
  if (l.unread?.length) out.push(`(not read: ${l.unread.join(", ")})`);
  const own = LINE_COLUMN_PROPS.filter((p) => columns && !columnUnset(p, columns[p], true)).map((p) => `${p}=${text(columns![p]).replace(/^(-?\d+\.\d*?)0+$/, "$1").replace(/\.$/, "")}`);
  if (own.length) out.push(own.join(" "));
  return out.join(" ");
}

const presetNo = (r: ObjectRefInfo | null | undefined) => (r && r.valid !== false && r.pool !== undefined && r.no !== undefined ? `${r.pool}.${r.no}` : undefined);
type Layer = "abs" | "rel";
/** The layers a row stores. Without the bridge's flags: what has a value, and absolute when nothing says so. */
export function layersOf(r: PresetRow): Layer[] {
  const rel = r.hasRelative ?? (typeof r.relative === "number" || presetNo(r.relPreset) !== undefined || !!r.steps?.some((s) => typeof s.relative === "number"));
  const abs = r.hasAbsolute ?? (!rel || typeof r.value === "number" || presetNo(r.absPreset) !== undefined || !!r.steps?.some((s) => typeof s.absolute === "number"));
  return [...(abs || !rel ? ["abs" as const] : []), ...(rel ? ["rel" as const] : [])];
}
/** One stored layer in short: the preset it comes from, or the value; * marks a phaser. */
function valueText(r: PresetRow, layer: Layer, both: boolean): string {
  const key = layer === "abs" ? "absolute" : "relative";
  // With both layers stored, only the one whose steps hold values is the effect.
  const phaser = (r.stepCount ?? 1) > 1 && (!both || !r.steps?.length || r.steps.some((s) => typeof s[key] === "number"));
  const p = presetNo(layer === "abs" ? r.absPreset : r.relPreset) ?? (phaser ? presetNo(r.steps?.find((s) => s.integrated)?.integrated) : undefined);
  const n = (x: number) => String(Math.round(x * 100) / 100);
  const one = layer === "abs" ? r.value : r.relative;
  const v = p !== undefined ? `Preset ${p}` : phaser ? `${r.steps?.length ?? "?"} steps` : typeof one === "number" ? n(one) : "?";
  return `${layer === "rel" ? "relative " : ""}${v}${phaser ? "*" : ""}`;
}

interface CueState {
  unsure?: string;
  /** fixture -> "attribute|layer" -> what holds in the cue. */
  by: Record<string, Map<string, { attribute: string; text: string; tracked: boolean }>>;
}
/** A cue's state in short: value and attributes per fixture; with the state listed before, only what is different now. */
export function stateRow(s: CueState, last?: CueState): Row | undefined {
  const row: Row = {};
  for (const [f, now] of Object.entries(s.by)) {
    const old = last?.by[f];
    if (!now.size) { if (!old || old.size || s.unsure !== last?.unsure) row[f] = s.unsure ? "?" : "-"; continue; }
    const by = new Map<string, string[]>();
    const put = (k: string, a: string) => by.set(k, [...(by.get(k) ?? []), a]);
    for (const [k, x] of now) if (old?.get(k)?.text !== x.text) put(`${!last && x.tracked && !x.text.startsWith("?") ? "~" : ""}${x.text}`, x.attribute);
    for (const [k, x] of old ?? []) if (!now.has(k)) put(`${k.endsWith("|rel") ? "relative " : ""}${s.unsure ? "?" : "-"}`, x.attribute);
    // The cells of one fixture mostly share a value: their attributes are named once.
    if (by.size) row[f] = [...by].map(([k, as]) => `${[...new Set(as.map((a) => a.replace(/\..*$/, "")))].join(",")} ${k}`).join("; ");
  }
  if (s.unsure && s.unsure !== last?.unsure) row.unsure = `values from before are not known: ${s.unsure}`;
  return Object.keys(row).length ? row : undefined;
}

/**
 * What chosen fixtures do in every cue with tracking counted in: a stored value holds until the attribute is stored
 * again, the absolute and the relative layer each on its own; a cue with Release ends everything before it; a Break or
 * an unread cue makes what was before it unknown, a TrackingDistance what its part stored, from the next cue on.
 */
export function foldState(cues: CueRead[], fixtures: string[], tracking: boolean): Map<string, CueState> {
  const now = new Map<string, Map<string, { attribute: string; text: string; from: string; distance: boolean }>>(fixtures.map((f) => [f, new Map()]));
  const out = new Map<string, CueState>();
  let unsure: string | undefined;
  for (const c of cues) {
    const bad = cueUnread(c);
    if (!tracking || /^(yes|true|on)$/i.test(text(c.props.release))) { for (const m of now.values()) m.clear(); unsure = undefined; }
    if (bad || isSet(c.props.break)) { for (const m of now.values()) m.clear(); unsure = bad ? `cue ${c.cue} could not be read` : `cue ${c.cue} has a Break`; }
    for (const p of c.parts) for (const r of p.rows) {
      const [, fid, cell] = r.fixture.match(/^(\d+)(.*)$/) ?? [];
      const f = now.has(r.fixture) ? r.fixture : fid;
      if (f === undefined || !now.has(f)) continue;
      const attribute = f === r.fixture ? r.attribute : `${r.attribute}${cell}`;
      const layers = layersOf(r);
      for (const l of layers) now.get(f)!.set(`${attribute}|${l}`, { attribute, text: valueText(r, l, layers.length > 1), from: c.cue, distance: isSet(p.timing.trackingDistance) });
    }
    out.set(c.cue, {
      unsure,
      by: Object.fromEntries(fixtures.map((f) => [f, new Map([...now.get(f)!].map(([k, x]) => [k, { attribute: x.attribute, tracked: x.from !== c.cue, text: x.from !== c.cue && x.distance ? `? (tracking distance in cue ${x.from})` : x.text }]))])),
    });
  }
  return out;
}

interface SheetPart { part?: number | null; timing?: Row; command?: Row; lines?: LineItem[]; recipes?: unknown[]; otherChildren?: unknown[]; unread?: string }
interface Sheet { cues: SheetCue[]; unnumbered: number; more?: number; beyond: number[]; changed?: boolean }
interface SheetCue { no: number; name?: string | null; props?: Row; parts?: SheetPart[]; unread?: string }
const SHEET_FIELDS = ["Enabled", "Selection", "Values", "MAtricks", "Filter", "SelectionMode"];

/**
 * The chosen cues with their recipe lines, many per request (bridge 0.65.0); null when the bridge cannot. `no` is the
 * cue number times 1000; `more` is the first cue beyond MAX_SHEET_CUES.
 */
async function readSheet(bridge: Gma3Bridge, sequence: number, which: { from?: string; to?: string; cues?: string[] }, t: number): Promise<Sheet | null> {
  const k = (x: string | undefined) => (x === undefined ? undefined : Math.round(Number(x) * 1000));
  const args = { ref: `Sequence ${sequence}`, from: k(which.from), to: k(which.to), cues: which.cues?.map((c) => k(c)), limit: MAX_SHEET_CUES, fields: SHEET_FIELDS, columns: LINE_COLUMN_PROPS };
  const fresh = (): Sheet => ({ cues: [], unnumbered: 0, beyond: [] });
  let out = fresh();
  let total: number | undefined;
  let again = false;
  for (let resume: number | undefined, held = 0; ; ) {
    let r: { cues?: SheetCue[]; unnumbered?: number; next?: number; more?: number; held?: number; total?: number; beyond?: number[] };
    try {
      r = (await bridge.request("cue.sheet", { ...args, resume, held }, t)) as typeof r;
    } catch (err) {
      if (isUnknownOp(err)) return null;
      throw new Error(`Sequence ${sequence} could not be read: ${errText(err)}`);
    }
    // Places are counted: a cue stored or deleted in between moves the rest. Read afresh, once.
    if (total !== undefined && r.total !== total) {
      if (!again) { again = true; out = fresh(); total = resume = undefined; held = 0; continue; }
      out.changed = true;
    }
    total = r.total;
    out.cues.push(...(r.cues ?? []));
    out.beyond.push(...(r.beyond ?? []));
    out.unnumbered += r.unnumbered ?? 0;
    out.more ??= r.more;
    if (r.next === undefined) break;
    if (r.next <= (resume ?? 0)) throw new Error(`Sequence ${sequence} could not be read: the bridge does not go on after cue ${out.cues.length}`);
    resume = r.next;
    held = r.held ?? out.cues.length;
  }
  out.cues.sort((a, b) => a.no - b.no);
  return out;
}

export async function cueSheet(ctx0: ToolContext, raw: Row): Promise<unknown> {
  const v = new Validator();
  const sequence = v.check(() => objectNumber("sequence", raw.sequence));
  const from = v.check(() => cueNumber("from", raw.from, { optional: true }));
  const to = v.check(() => cueNumber("to", raw.to, { optional: true }));
  let only: string[] | undefined;
  if (raw.cues !== undefined) {
    if (!Array.isArray(raw.cues) || !raw.cues.length || from !== undefined || to !== undefined) v.fail("cues must be a non-empty list, without from/to");
    else only = raw.cues.map((c, i) => String(Number(v.check(() => cueNumber(`cues[${i}]`, c)))));
  }
  let state: string[] | undefined;
  const everyone = raw.state === "all";
  if (everyone) state = [];
  else if (raw.state !== undefined) {
    if (!Array.isArray(raw.state) || !raw.state.length) v.fail('state must list fixture ids or "a Thru b" ranges');
    else state = [...new Set(raw.state.flatMap((f, i) => v.check(() => expandFixtures(`state[${i}]`, f)) ?? []))];
    if (state && state.length > 12) v.fail(`state: ${state.length} fixtures; at most 12, or "all" (fixtures that do the same are shown together)`);
  }
  const ctx = v.check(() => inDataPool(ctx0, raw as { data_pool?: number }));
  if (!v.ok || sequence === undefined || !ctx) throw new ValidationError(v.errors.join("; "), "input");
  const { bridge } = ctx;
  const t = aheadTimeout(ctx.requestTimeoutMs);
  const problems: string[] = [];
  const sheet = await readSheet(bridge, sequence, { from, to, cues: only }, t);
  // Every cue: for the state, or to choose from with an older bridge.
  const list = !sheet || state ? await listCues(bridge, sequence, t) : { cues: [], complete: true, answered: true, reason: undefined };
  if (!list.answered && !list.cues.length) throw new Error(`Sequence ${sequence} could not be read: ${list.reason ?? "no answer"}`);
  if (!list.complete) problems.push(`the cue listing is incomplete: ${list.reason}`);
  else if (sheet?.unnumbered) problems.push(`the cue listing is incomplete: ${sheet.unnumbered} cue(s) of Sequence ${sequence} without a readable number`);
  const read = new Map(sheet?.cues.map((c) => [cueText(c.no / 1000), c]));
  let pick = sheet
    ? sheet.cues.map((c) => ({ no: c.no / 1000, cue: cueText(c.no / 1000), name: c.name ?? null }))
    : list.cues.filter((c) => (only ? only.includes(c.cue) : (from === undefined || c.no >= Number(from) - 1e-9) && (to === undefined || c.no <= Number(to) + 1e-9)));
  if (sheet?.changed) problems.push(`Sequence ${sequence} changed while it was read: cues may be missing or listed twice`);
  const there = new Set([...pick.map((p) => p.cue), ...(sheet?.beyond ?? []).map((n) => cueText(n / 1000))]);
  const gone = only?.filter((c) => !there.has(c)) ?? [];
  if (gone.length) problems.push(`not in Sequence ${sequence}: cue ${gone.join(", ")}`);
  let next = sheet?.more !== undefined ? cueText(sheet.more / 1000) : undefined;
  if (pick.length > MAX_SHEET_CUES) { next = pick[MAX_SHEET_CUES].cue; pick = pick.slice(0, MAX_SHEET_CUES); }
  if (next) problems.push(`the first ${MAX_SHEET_CUES} cues; go on with from: ${next}`);

  // The state needs the values of every cue before the first one asked for, too.
  let states: Map<string, CueState> | undefined;
  const full = new Map<string, CueRead>();
  let tracking = true;
  if (state && pick.length) {
    const upTo = list.cues.filter((c) => c.no <= pick[pick.length - 1].no);
    const slim = await readCueValues(bridge, sequence, pick[pick.length - 1].no, everyone ? undefined : state, pick.map((c) => c.no), t);
    const read = slim ? slim.cues : await mapAhead(upTo, (c) => readCue(bridge, sequence, c.cue, t));
    // An older bridge: the whole cues, which the sheet then needs not read again.
    if (!slim) for (const c of read) full.set(c.cue, c);
    else {
      const got = new Set(read.map((c) => c.cue));
      const lost = upTo.filter((c) => !got.has(c.cue)).map((c) => c.cue);
      if (lost.length) throw new Error(`the values of cue ${lost.slice(0, 10).join(", ")} were not answered`);
    }
    const wide = slim ? slim.wide : read.filter((c) => c.parts.some((p) => p.rows.some((r) => r.mode === "global" || r.mode === "universal"))).map((c) => c.cue);
    for (const c of slim ? read : []) if (cueUnread(c)) problems.push(`cue ${c.cue}: ${cueUnread(c)}`);
    if (wide.length) problems.push(`state: global or universal values in cue ${wide.slice(0, 10).join(", ")}${wide.length > 10 ? ", ..." : ""} apply to more fixtures than the one they are stored on; they are shown on that one only`);
    tracking = read.every((c) => c.tracking !== false);
    if (read.length && read.every((c) => c.tracking === null)) problems.push("whether the sequence tracks could not be read; tracking was assumed on");
    if (everyone) state = [...new Set(read.flatMap((c) => c.parts.flatMap((p) => p.rows.map((r) => r.fixture.match(/^\d+/)?.[0] ?? r.fixture))))].sort((a, b) => Number(a) - Number(b) || (a < b ? -1 : 1));
    states = foldState(read, state, tracking);
  }
  const names: Names = { groups: {}, presets: {}, matricks: {} };
  const cues = await mapAhead(pick, async (c) => {
    try {
      const own = full.get(c.cue);
      const got = read.get(c.cue);
      if (got?.unread) throw new Error(got.unread);
      const cc: { cue?: Row; parts?: SheetPart[] } = got ? { cue: got.props, parts: got.parts } : own ? { cue: own.props, parts: own.parts } : ((await bridge.request("cueContents", { ref: `Sequence ${sequence} Cue ${c.cue}` }, t)) as { cue?: Row; parts?: SheetPart[] });
      if (own?.error) throw new Error(own.error);
      const p = cc.cue ?? {};
      const out: Row = { cue: c.cue, name: c.name };
      const trig = text(p.trigType);
      if (trig && !/^go$/i.test(trig)) out.trigger = isSet(p.trigTime) && timeToSeconds(text(p.trigTime)) !== 0 ? `${trig} ${text(p.trigTime)}` : trig;
      if (/^(yes|true|on)$/i.test(text(p.release))) out.release = true;
      if (isSet(p.break)) out.break = text(p.break);
      if (text(p.note)) out.note = text(p.note);
      const parts = cc.parts ?? [];
      for (const part of parts) {
        const no = part.part ?? 0;
        const target = { kind: "part" as const, sequence, cue: c.cue, part: no };
        const cell: Row = timesOf((part.timing ?? {}) as Row);
        const cmd = (part.command ?? {}) as Row;
        if (text(cmd.text)) cell.command = `${text(cmd.text)}${cmd.enabled === false ? " (off)" : ""}${isSet(cmd.delay) && timeToSeconds(text(cmd.delay)) !== 0 ? ` (delay ${text(cmd.delay)})` : ""}`;
        if (part.unread) throw new Error(`part ${no}: ${part.unread}`);
        let lines: Line[] = [];
        let cols = new Map<number, Row>();
        if (part.lines) {
          lines = linesFrom(part.lines);
          cols = new Map(part.lines.map((l, i) => [l.index ?? i + 1, l.fields ?? {}]));
        } else if (part.recipes?.length || part.otherChildren?.length) {
          // Phaser recipe lines are among the other children.
          const [some, c2] = await Promise.all([readLines(bridge, target, t), readColumns(bridge, target, LINE_COLUMN_PROPS, t)]);
          lines = some ?? [];
          cols = c2;
        }
        if (lines.length) cell.lines = lines.map((l) => lineText(l, cols.get(l.line), names));
        if (no === 0) Object.assign(out, cell);
        else out[`part ${no}`] = cell;
      }
      return out;
    } catch (err) {
      problems.push(`cue ${c.cue}: ${errText(err)}`);
      return { cue: c.cue, name: c.name, unread: true };
    }
  });
  // A long list mostly repeats itself: after the first cue only what is different from the cue listed before.
  let last: CueState | undefined;
  for (const c of cues as Row[]) {
    const now = states?.get(String(c.cue));
    if (!now || c.unread) continue;
    const row = stateRow(now, last);
    if (row) c.state = row;
    last = now;
  }
  return {
    sequence,
    cues,
    ...Object.fromEntries(Object.entries(names).filter(([, m]) => Object.keys(m).length)),
    ...(states ? { stateLegend: `what each fixture does, tracking counted in: all of it at the first cue (~ tracks in from an earlier one), then only what is different from the cue listed before; * is an effect, - nothing (any more), ? not known${tracking ? "" : "; the sequence has Tracking off"}` } : {}),
    complete: problems.length === 0,
    ...(problems.length ? { problems } : {}),
    ...(next ? { next } : {}),
  };
}

// ---------------------------------------------------------------------------
// gma3_snapshot
// ---------------------------------------------------------------------------

/** What is kept of one cue or preset: a hash per aspect and per fixture. */
interface Kept {
  name: string | null;
  aspects: Record<string, string>;
  fixtures: Record<string, string>;
  /** It could not be read completely: neither the same nor changed. */
  unread?: true;
}
interface Snapshot {
  name: string;
  show: string | null;
  taken: string;
  sequences: number[];
  pools: number[];
  presets: string[];
  dataPool?: number;
  /** "Sequence 5 Cue 2" / "Preset 4.1" -> its content. */
  items: Map<string, Kept>;
}
const MAX_SNAPSHOTS = 10;

const stable = (x: unknown): unknown => (Array.isArray(x) ? x.map(stable) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x as Row).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, y]) => [k, stable(y)])) : typeof x === "number" ? Math.round(x * 1000) / 1000 : x);
const hash = (x: unknown) => createHash("sha1").update(JSON.stringify(stable(x)) ?? "").digest("base64").slice(0, 12);
/** A stored value without the names of its presets: a renamed preset does not change the cues that use it. */
function unnamed(r: PresetRow): Row {
  const bare = (x: ObjectRefInfo | null | undefined) => (x ? { valid: x.valid, addr: x.addr, addrNative: x.addr ?? x.addrNative } as ObjectRefInfo : x);
  const { preset: _p, relPreset: _r, stepPresets: _s, ...rest } = valueOf({ ...r, absPreset: bare(r.absPreset), relPreset: bare(r.relPreset), ...(r.steps ? { steps: r.steps.map((s) => ({ ...s, integrated: bare(s.integrated) })) } : {}) }, { identity: true });
  return rest;
}
/** Every recipe line of a cue part or preset with its own columns and, for phaser lines, steps and speed; without names. */
async function linesOf(bridge: Gma3Bridge, target: Target, t: number): Promise<unknown[]> {
  const lines = (await readLines(bridge, target, t)) ?? [];
  if (!lines.length) return [];
  const unread = lines.flatMap((l) => l.unread ?? []);
  if (unread.length) throw new Error(`${[...new Set(unread)].join(", ")} of a line could not be read`);
  const columns = target.kind === "part" || lines.some((l) => l.class === "StandardRecipe") ? await readColumns(bridge, target, LINE_COLUMN_PROPS, t) : new Map<number, Row>();
  const phasers = lines.some((l) => l.class === "PhaserRecipe") ? await readLineDetails(bridge, targetRef(target), t) : null;
  return lines.map((l) => [l.line, l.class, l.enabled, l.selection?.group ?? null, l.values?.addr ?? null, l.matricks?.no ?? null, l.filter, l.selectionMode ?? null, l.selectionFromValue ?? null, columns.get(l.line) ?? null, phasers?.find((p) => p.line === l.line) ?? null]);
}
function byFixture(rows: Array<{ part: number | null; row: PresetRow }>): Record<string, string> {
  const by = new Map<string, unknown[]>();
  for (const { part, row: r } of rows) { const k = r.fixture; by.set(k, [...(by.get(k) ?? []), [part, r.attribute, r.mode ?? null, r.cooked ?? null, r.fade ?? null, r.delay ?? null, unnamed(r)]]); }
  return Object.fromEntries([...by].map(([f, xs]) => [f, hash(xs.map((x) => JSON.stringify(stable(x))).sort())]));
}

function keptCue(c: CueRead, lines: unknown[]): Kept {
  const { name, note, trigType, trigTime, trigSound, ...other } = c.props;
  return {
    name: c.name,
    aspects: {
      name: hash(name), note: hash(note), trigger: hash([trigType, trigTime, trigSound]), "other cue settings": hash(other),
      times: hash(c.parts.map((p) => [p.part, p.timing])), command: hash(c.parts.map((p) => [p.part, p.command])), MIB: hash(c.parts.map((p) => [p.part, p.mib])),
      "recipe lines": hash(lines),
    },
    fixtures: byFixture(c.parts.flatMap((p) => p.rows.map((row) => ({ part: p.part, row })))),
  };
}

const showName = async (bridge: Gma3Bridge, t: number): Promise<string | null> => {
  const r = (await bridge.request("show.files", {}, t).catch(() => null)) as { current?: unknown } | null;
  return typeof r?.current === "string" ? r.current : null;
};

async function take(ctx: ToolContext, scope: Pick<Snapshot, "sequences" | "pools" | "presets">): Promise<{ items: Map<string, Kept>; problems: string[]; partial: string[] }> {
  const { bridge } = ctx;
  const t = aheadTimeout(ctx.requestTimeoutMs);
  const items = new Map<string, Kept>();
  const problems: string[] = [];
  /** What could not be listed completely ("Sequence 5 ", "Preset 4."): nothing there is called added or removed. */
  const partial: string[] = [];
  const unconfirmed = await unconfirmedListings(bridge, t);
  if (unconfirmed) problems.push(unconfirmed);
  for (const s of scope.sequences) {
    const list = await listCues(bridge, s, t);
    if (!list.complete) { problems.push(`Sequence ${s}: ${list.reason ?? "its cues could not be listed"}`); partial.push(`Sequence ${s} `); }
    await mapAhead(list.cues, async (x) => {
      const c = await readCue(bridge, s, x.cue, t);
      let bad = cueUnread(c);
      if (bad) problems.push(`${c.ref}: ${bad}`);
      // The lines' own MAtricks columns and phaser lines are not part of the cue read.
      const lines: unknown[] = [];
      for (const p of c.parts) if (p.part !== null && (p.recipes.length || p.otherChildren?.length)) {
        try {
          lines.push([p.part, await linesOf(bridge, { kind: "part", sequence: s, cue: x.cue, part: p.part }, t)]);
        } catch (err) {
          bad = errText(err);
          problems.push(`${c.ref} part ${p.part}: its recipe lines could not be read: ${errText(err)}`);
        }
      }
      items.set(c.ref, { ...keptCue(c, lines), ...(bad ? { unread: true as const } : {}) });
    });
  }
  const presets = [...scope.presets];
  for (const p of scope.pools) {
    const kids = await readAllChildren(bridge, `DataPool.PresetPools.${p}`, {}, t);
    if (!kids.complete) { problems.push(`preset pool ${p}: ${kids.reason ?? "it could not be listed"}`); partial.push(`Preset ${p}.`); }
    for (const k of kids.items) if (typeof k?.index === "number" && !presets.includes(`${p}.${k.index}`)) presets.push(`${p}.${k.index}`);
  }
  await mapAhead(presets, async (p) => {
    try {
      const r = await readPreset(bridge, `Preset ${p}`, t);
      if (!r) return;
      if (r.truncated) problems.push(`Preset ${p} was read only in part`);
      const [pool, number] = p.split(".").map(Number);
      const lines = await linesOf(bridge, { kind: "preset", pool, number }, t);
      items.set(`Preset ${p}`, { name: r.name ?? null, aspects: { name: hash(r.name ?? null), mode: hash(r.presetMode ?? null), "recipe lines": hash(lines) }, fixtures: byFixture(r.rows.map((row) => ({ part: 0, row }))), ...(r.truncated ? { unread: true as const } : {}) });
    } catch (err) {
      problems.push(`Preset ${p}: ${errText(err)}`);
      items.set(`Preset ${p}`, { name: null, aspects: {}, fixtures: {}, unread: true });
    }
  });
  return { items, problems, partial };
}

export function compareKept(before: Map<string, Kept>, after: Map<string, Kept>, partial: string[] = []) {
  const changed: Row[] = [];
  let same = 0;
  const listedInPart = (k: string) => partial.some((p) => k.startsWith(p));
  for (const [ref, b] of before) {
    const a = after.get(ref);
    if (!a || a.unread) continue;
    const what = Object.keys(b.aspects).filter((k) => a.aspects[k] !== b.aspects[k]);
    const fixtures = [...new Set([...Object.keys(b.fixtures), ...Object.keys(a.fixtures)])].filter((f) => a.fixtures[f] !== b.fixtures[f]);
    if (!what.length && !fixtures.length) { same++; continue; }
    changed.push({ ref, ...(a.name ? { name: a.name } : {}), ...(what.length ? { what } : {}), ...(fixtures.length ? { values: fixtureRuns(fixtures) } : {}) });
  }
  return { same, changed, added: [...after.keys()].filter((k) => !before.has(k) && !listedInPart(k)), removed: [...before.keys()].filter((k) => !after.has(k) && !listedInPart(k)) };
}

export async function snapshot(ctx0: ToolContext, raw: Row, kept: Map<string, Snapshot>): Promise<unknown> {
  const v = new Validator();
  const action = v.check(() => oneOf("action", raw.action, ["save", "compare", "list"] as const));
  if (action === "list") return { snapshots: [...kept.values()].map((s) => ({ name: s.name, taken: s.taken, show: s.show, items: s.items.size })) };
  const name = v.check(() => objectName("name", raw.name));
  const listOf = <T>(field: string, one: (f: string, x: unknown) => T): T[] => {
    if (raw[field] === undefined) return [];
    if (!Array.isArray(raw[field]) || !(raw[field] as unknown[]).length) return v.fail(`${field} must be a non-empty list`), [];
    return [...new Set((raw[field] as unknown[]).map((x, i) => v.check(() => one(`${field}[${i}]`, x))).filter((x) => x !== undefined) as T[])];
  };
  const sequences = listOf("sequences", (f, x) => objectNumber(f, x)!);
  const pools = listOf("preset_pools", (f, x) => objectNumber(f, x)!);
  const presets = listOf("presets", (f, x) => { const p = presetId(f, x); return `${p.pool}.${p.number}`; });
  const any = sequences.length + pools.length + presets.length > 0;
  if (action === "save" && !any && v.ok) v.fail("save needs sequences, preset_pools and/or presets");
  if (action === "compare" && (any || raw.data_pool !== undefined)) v.fail("compare reads what the snapshot holds: give only its name");
  const old = name === undefined ? undefined : kept.get(name);
  if (action === "compare" && v.ok && !old) v.fail(`no snapshot ${JSON.stringify(name)} (there are: ${[...kept.keys()].join(", ") || "none"}; they are kept until the server restarts)`);
  if (!v.ok || !name) throw new ValidationError(v.errors.join("; "), "input");
  const ctx = inDataPool(ctx0, { data_pool: action === "compare" ? old!.dataPool : (raw.data_pool as number | undefined) });
  const show = await showName(ctx0.bridge, ctx.requestTimeoutMs);
  if (action === "save") {
    const { items, problems } = await take(ctx, { sequences, pools, presets });
    if (problems.length) return { saved: false, problems: problems.slice(0, 20), summary: "Nothing was kept: not everything could be read, so a later comparison would prove nothing." };
    const missing = presets.filter((p) => !items.has(`Preset ${p}`));
    kept.delete(name);
    kept.set(name, { name, show, taken: new Date().toISOString(), sequences, pools, presets, ...(raw.data_pool !== undefined ? { dataPool: raw.data_pool as number } : {}), items });
    while (kept.size > MAX_SNAPSHOTS) kept.delete(kept.keys().next().value!);
    return { saved: true, name, show, cues: [...items.keys()].filter((k) => k.startsWith("Sequence")).length, presets: [...items.keys()].filter((k) => k.startsWith("Preset")).length, ...(missing.length ? { notInTheShow: missing } : {}) };
  }
  if (old!.show !== show) throw new Error(`the snapshot was taken in show ${JSON.stringify(old!.show)}, now ${JSON.stringify(show)} is loaded`);
  const { items, problems, partial } = await take(ctx, old!);
  const d = compareKept(old!.items, items, partial);
  const total = d.changed.length + d.added.length + d.removed.length;
  return {
    name,
    taken: old!.taken,
    complete: problems.length === 0,
    summary: `${total === 0 ? "Nothing changed" : `${d.changed.length} changed, ${d.added.length} added, ${d.removed.length} removed`}; ${d.same} cue(s) and preset(s) are the same${problems.length ? "; NOT everything could be read" : ""}.`,
    ...(d.changed.length ? { changed: d.changed.slice(0, 200) } : {}),
    ...(d.added.length ? { added: d.added.slice(0, 200) } : {}),
    ...(d.removed.length ? { removed: d.removed.slice(0, 200) } : {}),
    ...([d.changed, d.added, d.removed].some((x) => x.length > 200) ? { notShown: [d.changed, d.added, d.removed].reduce((n, x) => n + Math.max(0, x.length - 200), 0) } : {}),
    ...(problems.length ? { problems: problems.slice(0, 20) } : {}),
  };
}

const failed = (err: unknown) => ({ content: [{ type: "text" as const, text: errText(err) }], isError: true });

export const registerCueSheetTools: RegisterTools = (server, ctx) => {
  server.registerTool(
    "gma3_cue_sheet",
    {
      title: "Many cues of a sequence in one short table",
      description:
        "Read-only. The cues of a sequence (all, cues or from/to; up to 200 per call): name, note, trigger when it is not Go, fade, delay, out times and transition when they are set, the command, and the recipe lines in short (\"Group 31 < Preset 4.2 MAtricks 3 XBlock=2\": group, values, then only what differs from a plain line), with the names of the groups, presets and MAtricks once at the end. " +
        "state: \"all\" or a few fixtures (up to 12): what each of them does in every cue with tracking counted in, as preset or value per attribute; all of it at the first cue listed (~ marks what tracks in from an earlier one), after that only what is different from the cue listed before; * marks an effect, the relative layer is named on its own. It reads every cue from the start of the sequence. It is computed from stored data: a cue with Release ends what was before, after a Break it says unknown, as for values of a part with a TrackingDistance from the next cue on, and other running sequences are not seen. " +
        "complete: false with problems when something could not be read. Every stored value: gma3_stored_values; the difference of two cues: gma3_cue_diff.",
      inputSchema: {
        ...dataPoolShape,
        sequence: z.number(),
        cues: z.array(z.union([z.number(), z.string()])).optional(),
        from: z.union([z.number(), z.string()]).optional(),
        to: z.union([z.number(), z.string()]).optional(),
        state: z.union([z.literal("all"), z.array(z.union([z.number(), z.string()]))]).optional().describe('Fixtures whose tracked state is shown per cue; "all": every fixture that stores something.'),
      },
    },
    async (args) => { try { return json(await cueSheet(ctx, args as Row)); } catch (err) { return failed(err); } },
  );

  const kept = new Map<string, Snapshot>();
  server.registerTool(
    "gma3_snapshot",
    {
      title: "Remember sequences and presets, then see what an edit changed",
      description:
        "Read-only on the console: it changes nothing there. action save keeps the content of sequences (every cue: name, note, trigger, times, command, recipe lines, stored values) and presets (preset_pools whole, or presets) under a name in this server's memory; compare reads the same objects again and names each cue or preset that is different, with what differs (times, recipe lines, ...; values: the fixtures), what was added or removed, and how many stayed the same. " +
        "Use it around an edit that must leave the rest alone. For the values themselves: gma3_cue_diff, gma3_stored_values. Numbers are compared to three decimals. Snapshots live until the server restarts (the last 10) and only compare within the same show file; this is no backup and cannot restore anything (gma3_save_show makes one). A large sequence takes a while (about 0.2 s per cue).",
      inputSchema: {
        ...dataPoolShape,
        action: z.enum(["save", "compare", "list"]),
        name: z.string().optional(),
        sequences: z.array(z.number()).optional(),
        preset_pools: z.array(z.number()).optional().describe("Whole preset pools by number (2 = Position, 4 = Color)."),
        presets: z.array(z.string()).optional(),
      },
    },
    async (args) => { try { return json(await snapshot(ctx, args as Row, kept)); } catch (err) { return failed(err); } },
  );
};
