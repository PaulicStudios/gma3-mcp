/**
 * gma3_edit_timecode: single events of a timecode show moved, added, removed or given another cue. Every other event,
 * track, sound and setting stays as it is: nothing is rebuilt.
 *
 * Bridge 0.62.0 adds `timecode.edit edit_events` (events have no command-line address; they are named by their storage
 * position, and by what was read there, so that a show that changed in between is refused). The edits are all planned on
 * one read of the show; the read-back compares the whole show with that plan, the untouched part included.
 */
import { z } from "zod";
import type { Gma3Bridge } from "../bridge.js";
import { asRead, buildResult, commandStep, notRequested, requestStep, stepFromError, unavailable, validationFailure, type OperationResult, type StepResult, type Verification } from "../results.js";
import { ValidationError, Validator, finiteNumber } from "../validate.js";
import { existsMany } from "./common.js";
import type { ToolContext } from "./context.js";
import type { MutationLock } from "../mutations.js";
import { ASSERT_WARNING, decideFlow, type FlowSlot } from "./cueflow.js";
import {
  ACTIONS,
  ASKED_ACTIONS,
  MAX_SECONDS,
  TC_EVENTS_PER_REQUEST,
  actionOf,
  askedAction,
  changeRefusal,
  displaySeconds,
  durationText,
  edit,
  formatTime,
  flowSlots,
  offLanes,
  fpsOf,
  fromRaw,
  pairProblems,
  parseTime,
  readTimecode,
  LENGTH_SETTLES_MS,
  settledLength,
  sequenceAddresses,
  shiftedTracks,
  timeSchema,
  toRaw,
  type Action,
  type AskedAction,
  type Fps,
  type RawEvent,
  type TimecodeRead,
} from "./timecode.js";

const OPS = ["move", "remove", "change", "add"] as const;
type Op = (typeof OPS)[number];
const FIELDS: Record<Op, readonly string[]> = {
  move: ["cue", "at", "action", "from", "until", "nth", "to", "by"],
  remove: ["cue", "at", "action", "from", "until", "nth"],
  change: ["cue", "at", "action", "from", "until", "nth", "new_cue", "new_action"],
  add: ["cue", "at", "action"],
};
const MAX_EDITS = 500;
const MAX_TOUCHED = 2000;
const EDIT_NEEDS_BRIDGE = "the console runs a bridge plugin that cannot move, change or remove single timecode events (needs bridge 0.62.0); update the plugin";

interface Edit {
  op: Op;
  sequence?: number;
  group?: number;
  track?: number;
  cue?: number;
  at?: number;
  /** add: may be auto. */
  action?: AskedAction;
  from?: number;
  until?: number;
  /** The n-th of the matching events, in time order. */
  nth?: number;
  to?: number;
  /** Raw offset, may be negative. */
  by?: number;
  newCue?: number;
  newAction?: NewAction;
}
const NEW_ACTIONS = ["auto", "go", "goto"] as const;
type NewAction = (typeof NEW_ACTIONS)[number];

const cueNo = (field: string, v: unknown): number => finiteNumber(field, typeof v === "string" && /^\d+(\.\d{1,3})?$/.test(v.trim()) ? Number(v) : v, { min: 0.001, max: 9999.999 })!;

export function parseEdit(field: string, raw: unknown, fps: Fps | undefined): Edit {
  if (!raw || typeof raw !== "object") throw new ValidationError(`${field} must be an object with op`, field);
  const o = raw as Record<string, unknown>;
  const op = OPS.find((x) => x === o.op);
  if (!op) throw new ValidationError(`${field}.op must be one of ${OPS.join(", ")}`, `${field}.op`);
  for (const k of Object.keys(o)) if (!["op", "sequence", "group", "track", ...FIELDS[op]].includes(k)) throw new ValidationError(`${field}.${k} does not go with op ${op}`, `${field}.${k}`);
  const out: Edit = { op };
  for (const k of ["sequence", "group", "track", "nth"] as const) if (o[k] !== undefined) out[k] = finiteNumber(`${field}.${k}`, o[k], { integer: true, min: 1, max: 99999 });
  if (op !== "add" && o.action !== undefined) {
    if (typeof o.action !== "string" || !(o.action in ACTIONS)) throw new ValidationError(`${field}.action must be one of ${Object.keys(ACTIONS).join(", ")}`, `${field}.action`);
    out.action = o.action as Action;
  }
  if (o.cue !== undefined) out.cue = cueNo(`${field}.cue`, o.cue);
  if (o.new_action !== undefined) {
    out.newAction = NEW_ACTIONS.find((x) => x === o.new_action);
    if (!out.newAction) throw new ValidationError(`${field}.new_action must be one of ${NEW_ACTIONS.join(", ")}`, `${field}.new_action`);
  }
  if (o.new_cue !== undefined) out.newCue = cueNo(`${field}.new_cue`, o.new_cue);
  for (const k of ["at", "from", "until", "to"] as const) if (o[k] !== undefined) out[k] = parseTime(`${field}.${k}`, o[k], fps).raw;
  if (o.by !== undefined) out.by = toRaw(finiteNumber(`${field}.by`, o.by, { min: -921599, max: 921599 })!);
  if (op === "add") {
    if (out.at === undefined || (o.action === undefined && out.cue === undefined)) throw new ValidationError(`${field}: add needs at, and a cue or an action`, field);
    out.action = askedAction(field, o.action, o.cue);
    return out;
  }
  if (["cue", "at", "action", "from", "until"].every((k) => o[k] === undefined)) throw new ValidationError(`${field}: say which event: cue, at (its time now), action, or from / until for every event in a time range`, field);
  if (out.from !== undefined && out.until !== undefined && out.from > out.until) throw new ValidationError(`${field}: from is after until`, field);
  if (op === "move" && (out.to === undefined) === (out.by === undefined)) throw new ValidationError(`${field}: move needs either to (the new time) or by (seconds, negative = earlier)`, field);
  if (op === "move" && out.to !== undefined && (out.from !== undefined || out.until !== undefined)) throw new ValidationError(`${field}: a time range is moved with by, not to`, field);
  if (op === "change" && out.newCue === undefined && out.newAction === undefined) throw new ValidationError(`${field}: change needs new_cue or new_action`, field);
  return out;
}

/** A place in the show whose events have storage positions. */
const placeOf = (e: { group: number; track: number; range: number; subtrack: number }) => `${e.group}.${e.track}.${e.range}.${e.subtrack}`;
const eventCue = (e: RawEvent): number | null => (e.cue && !e.cue.invalid && typeof e.cue.no === "number" ? e.cue.no / 1000 : null);

/** Go or Goto with a cue. */
export const callsCue = (e: RawEvent): boolean => ["go", "goto"].includes(actionOf(e.token ?? e.name, e.status) ?? "") && eventCue(e) !== null;

interface Planned {
  event: RawEvent;
  raw?: number;
  newCue?: number;
  newAction?: NewAction;
  remove?: boolean;
}
interface Added {
  group: number;
  track: number;
  sequence: number;
  raw: number;
  action: AskedAction;
  cue?: number;
}

/** What an event has set beside its time, action and cue. */
const settingsOf = (x: Partial<RawEvent>) => ({ ...(x.executeCommand && !/^yes$/i.test(x.executeCommand) ? { executeCommand: x.executeCommand } : {}), ...(x.fadeOverride ? { fadeOverride: x.fadeOverride } : {}), ...(x.note ? { note: x.note } : {}) });

/** Only once auto is decided. */
const tokenOf = (a: AskedAction): string => ACTIONS[a as Action].token;

/** The compared fields of an event. */
const content = (e: RawEvent) => JSON.stringify([e.raw, e.token ?? null, e.status ?? null, e.cue ? [e.cue.sequence ?? null, e.cue.no ?? null, !!e.cue.invalid] : null, e.executeCommand ?? null, e.fadeOverride ?? null, e.note ?? null]);

const problemsOf = (events: RawEvent[]): string[] =>
  pairProblems(events.flatMap((e, i) => { const action = actionOf(e.token ?? e.name, e.status); return action && e.raw !== null ? [{ action, raw: e.raw, seconds: fromRaw(e.raw), order: i }] : []; }));

/** The show as it should read after the edits: per place its events in storage order. */
function expectedEvents(b: TimecodeRead, planned: Planned[], added: Added[]): Map<string, RawEvent[]> {
  const byEvent = new Map(planned.map((p) => [p.event, p]));
  const out = new Map<string, RawEvent[]>();
  const put = (k: string, e: RawEvent) => out.set(k, [...(out.get(k) ?? []), e]);
  for (const e of b.events) {
    const p = byEvent.get(e);
    if (p?.remove) continue;
    put(placeOf(e), { ...e, ...(p?.raw !== undefined ? { raw: p.raw } : {}), ...(p?.newAction ? { token: tokenOf(p.newAction) } : {}), ...(p?.newCue !== undefined ? { cue: { sequence: b.tracks.find((t) => t.group === e.group && t.track === e.track)?.target?.no, no: Math.round(p.newCue * 1000) } } : {}) });
  }
  for (const a of added) {
    const spec = ACTIONS[a.action as Action] as { token: string; status?: string };
    const e = { group: a.group, track: a.track, range: 1, subtrack: expectedSubtrack(b, a.group, a.track), index: 0, raw: a.raw, token: spec.token, ...(spec.status ? { status: spec.status } : {}), ...(a.cue !== undefined ? { cue: { sequence: a.sequence, no: Math.round(a.cue * 1000) } } : {}) } as RawEvent;
    put(placeOf(e), e);
  }
  return out;
}

/** The read after against the plan, the untouched part included. New events are compared by what was asked for. */
export function compareEdited(after: TimecodeRead, before: TimecodeRead, expected: Map<string, RawEvent[]>, addedPer: Map<string, number>): string[] {
  const out = shapeProblems(after, before);
  if (after.truncated) out.push(`only ${after.events.length} of ${after.eventCount} events were read back`);
  if (after.readErrors) out.push(`${after.readErrors} target(s), cue(s) or child list(s) could not be read back`);
  const got = new Map<string, RawEvent[]>();
  for (const e of after.events) got.set(placeOf(e), [...(got.get(placeOf(e)) ?? []), e]);
  for (const k of new Set([...expected.keys(), ...got.keys()])) {
    const want = expected.get(k) ?? [];
    const have = got.get(k) ?? [];
    const [group, track] = k.split(".");
    const where = `track ${track} of group ${group}`;
    if (want.length !== have.length) {
      out.push(`${where} has ${have.length} event(s), ${want.length} expected`);
      continue;
    }
    const firstNew = want.length - (addedPer.get(k) ?? 0);
    want.forEach((w, i) => { if (!sameEvent(w, have[i], i >= firstNew)) out.push(`event ${i + 1} on ${where} reads ${describe(have[i])}, not ${describe(w)}`); });
  }
  return out;
}

/** A new event has the console's own defaults in the fields this tool does not set. */
const sameEvent = (w: RawEvent, h: RawEvent, fresh: boolean): boolean =>
  fresh ? content({ ...w, executeCommand: undefined, fadeOverride: undefined, note: undefined }) === content({ ...h, status: w.status === undefined ? undefined : h.status, executeCommand: undefined, fadeOverride: undefined, note: undefined }) : content(w) === content(h);

/** The tracks and time ranges of the two reads. */
function shapeProblems(after: TimecodeRead, before: TimecodeRead): string[] {
  const out: string[] = [];
  const shape = (r: TimecodeRead) => ({
    "track groups": r.groups.map((g) => [g.group, g.name, g.markers]),
    tracks: r.tracks.map((t) => [t.group, t.track, t.name, t.target?.class, t.target?.no, t.play, t.rec]),
    "time ranges": r.ranges.map((x) => [x.group, x.track, x.range, x.rawStart, x.offset, x.speedFactor]),
  });
  const [a, b] = [shape(after), shape(before)];
  for (const k of Object.keys(a) as Array<keyof typeof a>) if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) out.push(`the ${k} differ from before the edit`);
  return out;
}

/**
 * The positions that show whether an edit did what it should: every changed and new event, and the ones beside each removed
 * one (another event removed instead would move them). null when that is most of a big show: then everything is read.
 */
function touchedPositions(b: TimecodeRead, work: Planned[], expected: Map<string, RawEvent[]>, addedPer: Map<string, number>): Record<string, number[]> | null {
  const out: Record<string, number[]> = {};
  let n = 0;
  for (const [k, want] of expected) {
    const mine = work.filter((p) => placeOf(p.event) === k);
    const gone = mine.filter((p) => p.remove).map((p) => p.event.index).sort((x, y) => x - y);
    const now = (index: number) => index - gone.filter((g) => g < index).length;
    const at = new Set<number>();
    for (const p of mine) if (!p.remove) at.add(now(p.event.index));
    for (const g of gone) for (const i of [now(g) - 1, now(g)]) at.add(i);
    for (let i = want.length - (addedPer.get(k) ?? 0) + 1; i <= want.length; i++) at.add(i);
    out[k] = [...at].filter((i) => i >= 1 && i <= want.length).sort((x, y) => x - y);
    n += out[k].length;
  }
  return n * 2 > b.eventCount + 20 ? null : out;
}

/** compareEdited for a read of the touched positions: those events, the number of events per place, tracks and time ranges. */
function compareTouched(after: TimecodeRead, before: TimecodeRead, expected: Map<string, RawEvent[]>, addedPer: Map<string, number>, at: Record<string, number[]>): string[] {
  const out = shapeProblems(after, before);
  if (after.readErrors) out.push(`${after.readErrors} target(s), cue(s) or child list(s) could not be read back`);
  const counts = new Map(after.subtracks.map((s) => [placeOf(s), Number(s.count ?? NaN)]));
  for (const k of new Set([...expected.keys(), ...counts.keys()])) if ((counts.get(k) ?? 0) !== (expected.get(k)?.length ?? 0)) out.push(`track ${k.split(".")[1]} of group ${k.split(".")[0]} has ${counts.get(k) ?? 0} event(s), ${expected.get(k)?.length ?? 0} expected`);
  const got = new Map(after.events.map((e) => [`${placeOf(e)}:${e.index}`, e]));
  for (const [k, list] of Object.entries(at)) for (const i of list) {
    const want = expected.get(k)!;
    const h = got.get(`${k}:${i}`);
    if (!h) out.push(`event ${i} of ${k} was not read back`);
    else if (!sameEvent(want[i - 1], h, i > want.length - (addedPer.get(k) ?? 0))) out.push(`event ${i} on track ${k.split(".")[1]} of group ${k.split(".")[0]} reads ${describe(h)}, not ${describe(want[i - 1])}`);
  }
  return out;
}

/**
 * The show as the last edit left it, for the next edit in a row. Used only for edits that name each event by its time and
 * leave nothing to choose (namesExactly): a cue, a time range or action auto depends on every event as it is now. And only when the show's tracks, targets, time ranges,
 * settings and number of events per track still read the same; and each event an edit touches is compared with the console
 * right before it is written, a difference makes the edit start over with a full read. Forgotten KEEP_MS after the last full read and by
 * every other change this server sends (MutationLock.changes).
 */
const KEEP_MS = 120_000;
let kept: { bridge: Gma3Bridge; lock: MutationLock; changes: number; n: number; read: TimecodeRead; at: number } | undefined;
const outline = (r: TimecodeRead) => JSON.stringify([Object.entries(r.settings).filter(([k]) => !["Cursor"].includes(k)).sort(([x], [y]) => (x < y ? -1 : 1)), r.groups, r.tracks, r.ranges, r.subtracks, r.eventCount]);

/** Whether an edit says which event it means, and what becomes of it, without a look at the other events. */
const namesExactly = (e: Edit | undefined): boolean =>
  !!e && (e.op === "add" ? e.action !== undefined && e.action !== "auto" : e.at !== undefined && e.from === undefined && e.until === undefined && e.nth === undefined && e.newAction !== "auto");

async function readForEdit({ bridge, mutations: lock }: ToolContext, n: number, t: number, fresh: boolean): Promise<{ read: TimecodeRead | null; known: boolean; readAt: number }> {
  const k = kept;
  if (!fresh && k && k.bridge === bridge && k.lock === lock && k.changes === lock.changes && k.n === n && Date.now() - k.at < KEEP_MS) {
    const now = await readTimecode(bridge, n, t, "structure");
    if (now && !now.readErrors && outline(now) === outline(k.read)) return { read: { ...now, events: k.read.events, truncated: false }, known: true, readAt: k.at };
  }
  kept = undefined;
  const readAt = Date.now();
  return { read: await readTimecode(bridge, n, t, "events"), known: false, readAt };
}

/** The whole show after a verified edit: the plan, with what was read back in its place. */
function keepRead({ bridge, mutations: lock }: ToolContext, n: number, since: number, after: TimecodeRead, expected: Map<string, RawEvent[]>): void {
  const got = new Map(after.events.map((e) => [`${placeOf(e)}:${e.index}`, e]));
  const events = [...expected].flatMap(([k, xs]) => xs.map((x, i) => got.get(`${k}:${i + 1}`) ?? { ...x, index: i + 1 }));
  const { only: _only, ...rest } = after;
  kept = { bridge, lock, changes: lock.changes, n, at: since, read: { ...rest, events } };
}

const describe = (e: RawEvent, fps?: Fps) => `${actionOf(e.token ?? e.name, e.status) ?? e.token ?? "?"}${eventCue(e) !== null ? ` cue ${eventCue(e)}` : ""} at ${e.raw === null ? "?" : formatTime(e.raw, fps)}`;

export interface EditTimecodeArgs {
  timecode: unknown;
  edits: unknown;
  sequence?: unknown;
  group?: unknown;
  track?: unknown;
  fps?: unknown;
  allow_unpaired?: boolean;
  preview?: boolean;
  verify?: boolean;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * `around`: cues ("Sequence S Cue C") the caller creates for this call (a preview does not miss them), and cues it deletes
 * right after it (Go and Goto are judged without them).
 */
export async function editTimecode(ctx: ToolContext, raw: EditTimecodeArgs, around: { coming?: ReadonlySet<string>; leaving?: ReadonlySet<string> } = {}): Promise<OperationResult> {
  const op = "edit_timecode";
  const v = new Validator();
  const n = v.check(() => finiteNumber("timecode", raw.timecode, { integer: true, min: 1, max: 99999 }));
  const fps = v.check(() => fpsOf("fps", raw.fps));
  const whole = (k: "sequence" | "group" | "track") => (raw[k] === undefined ? undefined : v.check(() => finiteNumber(k, raw[k], { integer: true, min: 1, max: 99999 })));
  const defaults = { sequence: whole("sequence"), group: whole("group"), track: whole("track") };
  const list = Array.isArray(raw.edits) && raw.edits.length ? raw.edits : (v.fail("edits must be a non-empty list"), []);
  if (list.length > MAX_EDITS) v.fail(`at most ${MAX_EDITS} edits per call`);
  const edits = list.slice(0, MAX_EDITS).map((e, i) => v.check(() => parseEdit(`edits[${i}]`, e, fps)));
  const target: Record<string, unknown> = { timecode: raw.timecode };
  if (!v.ok || n === undefined) return validationFailure(op, target, v.errors);
  const ref = `Timecode ${n}`;
  target.ref = ref;
  const bridge: Gma3Bridge = ctx.bridge;
  const t = ctx.requestTimeoutMs;

  let known = false;
  let readAt = 0;
  // Without the lock another change can be under way.
  const exact = edits.every(namesExactly) && !(raw.preview === true && ctx.mutations.busy);
  let sent = false;
  const body = async (fresh = false): Promise<OperationResult> => {
    const steps: StepResult[] = [];
    const warnings: string[] = [];
    const refuse = (name: string, error: string, extra?: Record<string, unknown>) => {
      steps.push(asRead({ name, status: "failed", error }));
      return buildResult({ operation: op, target, steps, warnings, summary: `${op} was not performed; nothing was sent: ${error}`, extra });
    };

    // 1. The show as it is.
    let before: TimecodeRead | null;
    try {
      ({ read: before, known, readAt } = await readForEdit(ctx, n, t, fresh || !exact));
    } catch (err) {
      return refuse("read_timecode", err instanceof Error ? err.message : String(err));
    }
    if (!before) return refuse("read_timecode", `${ref} does not exist`);
    const b = before;
    const no = changeRefusal(b, ref);
    if (no) return refuse("read_timecode", no);
    if (b.readErrors) return refuse("read_timecode", `${b.readErrors} target(s), cue(s) or child list(s) of ${ref} could not be read; nothing is changed on a show that was not read completely`);
    steps.push(asRead({ name: "read_timecode", status: "succeeded", op: "timecode.read", detail: { events: b.eventCount } }));

    // 2. Every edit on that read: an earlier edit of the call does not move the events a later one names.
    const errors: string[] = [];
    const planned = new Map<RawEvent, Planned & { by: Set<Op> }>();
    const added: Added[] = [];
    const report: Array<Record<string, unknown>> = [];
    /** Where the report names an event that is changed or removed. */
    const rows = new Map<RawEvent, Record<string, unknown>>();
    /** What the report says once Go or Goto is chosen. */
    const chosen: Array<() => void> = [];
    const tolerance = fps ? toRaw(0.5 / fps) : toRaw(0.005);
    edits.forEach((e, i) => {
      if (!e) return;
      const f = `edits[${i}]`;
      const want = { sequence: e.sequence ?? defaults.sequence, group: e.group ?? defaults.group, track: e.track ?? defaults.track };
      const tracks = b.tracks.filter((x) => x.target?.class === "Sequence" && !x.target.invalid && (want.sequence === undefined || x.target.no === want.sequence) && (want.group === undefined || x.group === want.group) && (want.track === undefined || x.track === want.track));
      const all = b.tracks.filter((x) => x.target?.class === "Sequence").map((x) => `group ${x.group} track ${x.track} = Sequence ${x.target!.no}`).join(", ");
      if (!tracks.length) return void errors.push(`${f}: no such sequence track (the show has ${all || "none"})`);
      if (tracks.length > 1) return void errors.push(`${f}: ${tracks.length} sequence tracks match; give sequence, or group and track (the show has ${all})`);
      const tr = tracks[0];
      const sequence = tr.target!.no as number;
      if (e.op === "add") {
        const ranges = b.ranges.filter((x) => x.group === tr.group && x.track === tr.track).length;
        if (ranges !== 1) return void errors.push(`${f}: the track has ${ranges} time ranges; events are added to a track with one only`);
        added.push({ group: tr.group, track: tr.track, sequence, raw: e.at!, action: e.action!, ...(e.cue !== undefined ? { cue: e.cue } : {}) });
        const a = added[added.length - 1];
        const line: Record<string, unknown> = { edit: i, op: "add", sequence, action: e.action, ...(e.cue !== undefined ? { cue: e.cue } : {}), at: formatTime(e.at!, fps) };
        chosen.push(() => void (line.action = a.action));
        report.push(line);
        return;
      }
      const command = new Set(b.subtracks.filter((s) => s.class === "CmdSubTrack").map(placeOf));
      const here = b.events.filter((x) => x.group === tr.group && x.track === tr.track && command.has(placeOf(x)) && x.raw !== null).sort((x, y) => x.raw! - y.raw! || x.index - y.index);
      const range = e.from !== undefined || e.until !== undefined;
      let hits = here.filter(
        (x) =>
          (e.cue === undefined || eventCue(x) === e.cue) &&
          (e.action === undefined || actionOf(x.token ?? x.name, x.status) === e.action) &&
          (e.at === undefined || Math.abs(x.raw! - e.at) <= tolerance) &&
          (e.from === undefined || x.raw! >= e.from - tolerance) &&
          (e.until === undefined || x.raw! <= e.until + tolerance),
      );
      const names = (xs: RawEvent[]) => `${xs.slice(0, 4).map((x) => describe(x, fps)).join(", ")}${xs.length > 4 ? ", ..." : ""}`;
      if (!hits.length) {
        const near = e.at === undefined ? [] : [...here].sort((x, y) => Math.abs(x.raw! - e.at!) - Math.abs(y.raw! - e.at!)).slice(0, 3);
        const uncued = e.cue !== undefined && !here.some((x) => eventCue(x) !== null) ? " (its events name no cue, they are Go and the like: use at)" : "";
        return void errors.push(`${f}: no event of Sequence ${sequence} matches${uncued}${near.length ? `; the nearest: ${names(near)}` : ""}`);
      }
      if (e.nth !== undefined) {
        if (e.nth > hits.length) return void errors.push(`${f}: nth ${e.nth}, but ${hits.length} event(s) match`);
        hits = [hits[e.nth - 1]];
      }
      if (hits.length > 1 && !range) return void errors.push(`${f}: ${hits.length} events match (${names(hits)}); add at, or nth (1 = the first of them), or from / until to mean all of them`);
      for (const x of hits) {
        const p = planned.get(x) ?? { event: x, by: new Set<Op>() };
        if (p.by.has(e.op) || p.remove || (e.op === "remove" && p.by.size)) return void errors.push(`${f}: ${describe(x, fps)} is already named by another edit`);
        p.by.add(e.op);
        if (e.op === "remove") p.remove = true;
        if (e.op === "move") {
          p.raw = e.to ?? x.raw! + e.by!;
          if (p.raw > toRaw(MAX_SECONDS)) return void errors.push(`${f}: ${describe(x, fps)} would move beyond 255h59m59s`);
          if (p.raw < 0) return void errors.push(`${f}: ${describe(x, fps)} would move before the start of the show`);
        }
        if (e.op === "change") {
          const action = actionOf(x.token ?? x.name, x.status);
          // In a time range a new action is for the cue events; the others stay.
          if (range && e.newAction && e.newCue === undefined && !(eventCue(x) !== null && (action === "go" || action === "goto"))) { p.by.delete("change"); continue; }
          if (eventCue(x) === null && (action !== "goto" || e.newCue === undefined)) return void errors.push(`${f}: ${describe(x, fps)} names no cue; remove it and add one with its cue`);
          if (e.newAction && action !== "go" && action !== "goto") return void errors.push(`${f}: ${describe(x, fps)} is neither go nor goto; remove it and add another`);
          if (x.cue && !x.cue.invalid && x.cue.sequence !== sequence) return void errors.push(`${f}: ${describe(x, fps)} names a cue of Sequence ${x.cue.sequence}, not of the track's sequence; change it by hand`);
          if (e.newCue !== undefined) p.newCue = e.newCue;
          if (e.newAction) p.newAction = e.newAction;
        }
        planned.set(x, p);
      }
      const one = hits[0];
      const who = (x: RawEvent) => ({ action: actionOf(x.token ?? x.name, x.status) ?? x.token, ...(eventCue(x) !== null ? { cue: eventCue(x) } : {}), at: formatTime(x.raw!, fps) });
      // What the edit overwrites or deletes cannot be read any more: every such event, with its exact time and own settings.
      const old = (x: RawEvent) => {
        const r = { ...who(x), raw: x.raw, ...settingsOf(x) };
        rows.set(x, r);
        return r;
      };
      const row: Record<string, unknown> = { edit: i, op: e.op, sequence };
      if (e.op === "remove") Object.assign(row, hits.length === 1 ? (old(one), rows.set(one, row), { ...who(one), raw: one.raw, ...settingsOf(one) }) : { events: hits.length, removed: hits.map(old) });
      else {
        Object.assign(row, hits.length === 1 ? { ...who(one), raw: one.raw } : e.op === "change" ? { events: hits.length, before: hits.map(old) } : { events: hits.length, first: who(one), last: who(hits[hits.length - 1]) });
        if (e.op === "move") Object.assign(row, hits.length === 1 ? { to: formatTime(planned.get(one)!.raw!, fps) } : { bySeconds: fromRaw(e.by!) });
        else {
          if (e.newCue !== undefined) row.newCue = e.newCue;
          if (e.newAction) chosen.push(() => {
            const mine = hits.flatMap((x) => (planned.get(x)?.newAction ? [planned.get(x)!] : []));
            const cues = (a: string) => mine.filter((p) => p.newAction === a).map((p) => p.newCue ?? eventCue(p.event));
            Object.assign(row, hits.length === 1 ? { newAction: mine[0]?.newAction } : { events: mine.length, go: cues("go"), goto: cues("goto") });
          });
        }
      }
      report.push(row);
    });
    if (planned.size + added.length > MAX_TOUCHED) errors.push(`${planned.size + added.length} events; at most ${MAX_TOUCHED} per call`);
    if (errors.length) return refuse("plan", `${errors.slice(0, 10).join("; ")}${errors.length > 10 ? `; and ${errors.length - 10} more` : ""}`);
    // Go or Goto, per sequence, on the show as it will be.
    const flowBefore = flowSlots(b);
    const slots = flowBefore.flatMap((x): FlowSlot[] => {
      const p = planned.get(x.was as RawEvent);
      if (!p) return [x];
      if (p.remove) return [];
      return [{ ...x, raw: p.raw ?? x.raw, action: p.newAction ?? (p.newCue !== undefined && x.action === null ? actionOf(p.event.token ?? p.event.name, p.event.status) : x.action), cue: p.newCue ?? x.cue, own: !!p.newAction, changed: true, ...(p.newAction === "auto" ? { put: (a: "go" | "goto") => void (p.newAction = a) } : {}) }];
    });
    // At the same time: storage order, new events last.
    slots.push(...added.map((a): FlowSlot => ({ raw: a.raw, lane: `${a.group}.${a.track}`, sequence: a.sequence, action: a.action, cue: a.cue ?? null, own: true, changed: true, ...(a.action === "auto" ? { put: (x: "go" | "goto") => void (a.action = x) } : {}) })));
    // The events of a switched off track do not run, so they do not count for the others.
    const touched = new Set([...slots.filter((x) => x.changed), ...flowBefore.filter((x) => planned.has(x.was as RawEvent))].map((x) => x.lane));
    const quiet = new Set([...offLanes(b)].filter((x) => !touched.has(x)));
    const judge = (xs: FlowSlot[], was: FlowSlot[], about?: ReadonlySet<string>) => decideFlow(bridge, { slots: xs, before: was, about, shifted: shiftedTracks(b), addresses: sequenceAddresses(b), coming: around.coming, leaving: around.leaving }, t);
    // Edits on switched on and switched off tracks in one call: the ones that run are judged without the others, and those
    // then as if switched on, beside what the first are now.
    const dark = new Set([...offLanes(b)].filter((x) => touched.has(x)));
    const mixed = dark.size > 0 && [...touched].some((x) => !dark.has(x));
    const loud = (x: FlowSlot) => !quiet.has(x.lane) && (!mixed || !dark.has(x.lane));
    const flow = await judge(slots.filter(loud), flowBefore.filter(loud));
    if (mixed && !flow.undecided.length) {
      const settled = slots.map((x): FlowSlot => {
        if (!loud(x) || !x.changed) return x;
        const p = x.was ? planned.get(x.was as RawEvent) : undefined;
        const a = x.was ? undefined : added.find((y) => `${y.group}.${y.track}` === x.lane && y.raw === x.raw && (y.cue ?? null) === x.cue);
        const action = p?.newAction ?? ((x.action as string) === "auto" ? a?.action : undefined) ?? x.action;
        return { ...x, action, own: false, changed: false, put: undefined };
      });
      const heard = (x: FlowSlot) => !quiet.has(x.lane);
      const second = await judge(settled.filter(heard), flowBefore.filter(heard), dark);
      flow.undecided.push(...second.undecided);
      flow.warnings.push(...second.warnings.filter((x) => !flow.warnings.includes(x)));
    }
    if (flow.undecided.length) return refuse("check_cues", `${flow.undecided.join("; ")}, so go or goto cannot be chosen; give the action`);
    warnings.push(...flow.warnings);
    if (b.settings.AssertPrevEvents === "No" && ([...planned.values()].some((p) => p.newAction === "go") || added.some((a) => a.action === "go" && a.cue !== undefined))) warnings.push(ASSERT_WARNING);
    for (const f of chosen) f();
    const newToken = (p: Planned) => p.newAction !== undefined && tokenOf(p.newAction) !== p.event.token;
    // An event that already is as asked needs no write.
    const work = [...planned.values()].filter((p) => p.remove || newToken(p) || (p.raw !== undefined && p.raw !== p.event.raw) || (p.newCue !== undefined && p.newCue !== eventCue(p.event)));

    // 3. What the result would be.
    const expected = expectedEvents(b, work, added);
    const trackKeys = [...new Set([...work.map((p) => `${p.event.group}.${p.event.track}`), ...added.map((a) => `${a.group}.${a.track}`)])];
    const onTrack = (xs: Iterable<RawEvent>, k: string) => [...xs].filter((x) => `${x.group}.${x.track}` === k);
    const wanted = [...expected.values()].flat();
    for (const k of trackKeys) {
      const now = problemsOf(onTrack(wanted, k));
      const was = new Set(problemsOf(onTrack(b.events, k)));
      const fresh = now.filter((x) => !was.has(x));
      if (fresh.length) {
        if (raw.allow_unpaired !== true) return refuse("plan", `the edits leave ${fresh.join("; ")} (pass allow_unpaired: true to store it anyway)`);
        warnings.push(`unpaired press/release accepted: ${fresh.join("; ")}`);
      }
      const touched = new Set([...work.filter((p) => !p.remove && p.raw !== undefined).map((p) => p.raw!), ...added.map((a) => a.raw)]);
      const times = onTrack(wanted, k).filter((x) => x.raw !== null && touched.has(x.raw)).map((x) => x.raw!);
      const same = [...new Set(times.filter((x, i) => times.indexOf(x) !== i))];
      if (same.length) warnings.push(`several events of one track at ${same.slice(0, 4).map((x) => formatTime(x, fps)).join(", ")}: the console runs them in the order they are stored`);
      const [g, tk] = k.split(".").map(Number);
      const shifted = b.ranges.filter((x) => x.group === g && x.track === tk && (x.rawStart !== 0 || displaySeconds(x.offset) !== 0));
      if (shifted.length) warnings.push(`track ${tk} of group ${g} has a time range with its own start or offset: times are the events' stored times, as gma3_timecodes shows them`);
    }
    const refs = [...new Set([...added.filter((a) => a.cue !== undefined).map((a) => `Sequence ${a.sequence} Cue ${a.cue}`), ...work.filter((p) => p.newCue !== undefined).map((p) => `Sequence ${b.tracks.find((x) => x.group === p.event.group && x.track === p.event.track)!.target!.no} Cue ${p.newCue}`)])];
    const missing: string[] = [];
    for (const { ref: r, found } of await existsMany(bridge, refs.filter((r) => !(raw.preview === true && around.coming?.has(r))), t)) {
      if (found.exists === "unknown") return refuse("check_cues", `${r} could not be checked: ${found.error}`);
      if (!found.exists) missing.push(r);
    }
    if (missing.length) return refuse("check_cues", `not in the show: ${missing.join(", ")}`);

    // 4. The requests: changes and removals per place, checked by the bridge before the first write.
    const places = [...new Set(work.map((p) => placeOf(p.event)))].map((k) => {
      const mine = work.filter((p) => placeOf(p.event) === k);
      const { group, track, range, subtrack } = mine[0].event;
      const sequence = b.tracks.find((x) => x.group === group && x.track === track)!.target!.no;
      const was = (p: Planned) => ({ index: p.event.index, was: { raw: p.event.raw, token: p.event.token, ...(p.event.status !== undefined ? { status: p.event.status } : {}), cue: p.event.cue ? (p.event.cue.invalid ? "invalid" : String(p.event.cue.addr ?? "")) : "" } });
      return {
        at: { timecode: n, action: "edit_events", group, track, range, subtrack },
        was,
        count: b.events.filter((x) => placeOf(x) === k).length,
        new: subtrack === expectedSubtrack(b, group, track) && range === 1 ? added.filter((a) => a.group === group && a.track === track).length : 0,
        changes: mine.filter((p) => !p.remove && (p.raw !== undefined || p.newCue !== undefined)).map((p) => ({ ...was(p), ...(p.raw !== undefined ? { raw: p.raw } : {}), ...(p.newCue !== undefined ? { cue: `Sequence ${sequence} Cue ${p.newCue}` } : {}) })),
        // From the end, so that a later request's positions stay true.
        removes: mine.filter((p) => p.remove).sort((x, y) => y.event.index - x.event.index).map(was),
        // The bridge's edit_events has no action: the event's Token is set by its address.
        tokens: mine.filter((p) => !p.remove && newToken(p)).map((p) => ({ ref: `${ref}.${group}.${track}.${range}.${subtrack}.${p.event.index}`, p })),
      };
    });
    const chunks = <T>(xs: T[]): T[][] => Array.from({ length: Math.ceil(xs.length / TC_EVENTS_PER_REQUEST) }, (_, i) => xs.slice(i * TC_EVENTS_PER_REQUEST, (i + 1) * TC_EVENTS_PER_REQUEST));
    let bridgeProblem: string | undefined;
    for (const pl of places) {
      // An event that only gets another action is checked with the time it has.
      const looks = [...pl.changes, ...pl.tokens.filter(({ p }) => p.raw === undefined && p.newCue === undefined).map(({ p }) => ({ ...pl.was(p), raw: p.event.raw }))];
      for (const [key, part] of [...chunks(looks).map((c) => ["changes", c] as const), ...chunks(pl.removes).map((c) => ["removes", c] as const)]) {
        if (bridgeProblem) break;
        const s = await edit(bridge, { ...pl.at, count: pl.count, [key]: part, check: true }, t, "check_events");
        // A packed read leaves out an event's own settings: the bridge names them before the event is changed or removed.
        for (const x of ((s.detail as { extras?: Array<Partial<RawEvent>> } | undefined)?.extras ?? [])) {
          const e = work.find((p) => placeOf(p.event) === placeOf({ ...pl.at, index: 0 } as unknown as RawEvent) && p.event.index === x.index)?.event;
          if (e) Object.assign(rows.get(e) ?? {}, settingsOf(x));
        }
        if (s.status !== "succeeded") bridgeProblem = /action must be|unknown op|older bridge/i.test(s.error ?? "") ? EDIT_NEEDS_BRIDGE : (s.error ?? "the check got no answer");
      }
    }
    const oldRaw = b.settings.RawDuration;
    const last = (xs: RawEvent[]) => Math.max(0, ...xs.map((x) => x.raw ?? 0));
    const newLast = last(wanted);
    // A length of its own (longer than the last event, as with a song) stays; the console may let it follow the events.
    // Event times count from the start of their time range: with a start, an offset or a speed the end of the show is not
    // simply the last stored time, and the length is left to the console.
    const plain = b.ranges.every((x) => x.rawStart === 0 && displaySeconds(x.offset) === 0 && Number(x.speedFactor) === 1 || !b.events.some((ev) => ev.group === x.group && ev.track === x.track && ev.range === x.range) && !added.some((a) => a.group === x.group && a.track === x.track));
    const ownLength = plain && typeof oldRaw === "number" && fromRaw(oldRaw) - fromRaw(last(b.events)) > 0.01;
    const keep = ownLength && newLast <= (oldRaw as number) ? (oldRaw as number) : undefined;
    if (typeof oldRaw !== "number") warnings.push(`the length of ${ref} could not be read, so whether it stayed the same is not checked`);
    else if (!plain) warnings.push("a time range with events has its own start, offset or speed (or could not be read): the length of the show is left to the console; check it");
    else if (ownLength && keep === undefined) warnings.push(`the last event is now at ${formatTime(newLast, fps)}, after the show's length of ${formatTime(oldRaw, fps)}`);
    const counts: { moved: number; changed: number; actions?: number; removed: number; added: number } = { moved: work.filter((p) => !p.remove && p.raw !== undefined && p.raw !== p.event.raw).length, changed: work.filter((p) => p.newCue !== undefined && p.newCue !== eventCue(p.event)).length, ...(work.some(newToken) ? { actions: work.filter(newToken).length } : {}), removed: work.filter((p) => p.remove).length, added: added.length };
    const said = `${counts.moved} moved, ${counts.changed} given another cue, ${counts.actions ? `${counts.actions} set to go or goto, ` : ""}${counts.removed} removed, ${counts.added} added`;
    const untouched = b.eventCount - work.length;
    const extra: Record<string, unknown> = { edits: report, counts: { ...counts, untouched } };
    if (raw.preview === true) {
      if (bridgeProblem && known) return body(true);
      if (bridgeProblem) warnings.push(`the real call would be refused: ${bridgeProblem}`);
      return buildResult({ operation: op, target, steps, warnings, summary: `Preview only; nothing was sent. ${ref}: ${said}; ${untouched} event(s) stay as they are.`, extra: { ...extra, preview: true } });
    }
    if (bridgeProblem) return refuse("check_events", bridgeProblem, extra);
    if (!work.length && !added.length) return buildResult({ operation: op, target, steps, verification: { status: "matched", checked: "every named event already reads as asked" }, warnings, summary: `${ref} already is as asked; nothing was sent.`, extra });

    const addedPer = new Map<string, number>();
    for (const a of added) { const k = `${a.group}.${a.track}.1.${expectedSubtrack(b, a.group, a.track)}`; addedPer.set(k, (addedPer.get(k) ?? 0) + 1); }
    const positions = touchedPositions(b, work, expected, addedPer);
    // Everything will be read back: then it is compared with a full read of now, not with the kept one.
    if (known && !positions) return body(true);
    kept = undefined;
    sent = true;

    // 5. Changes, then actions (each event looked at just before), then new events, then removals (positions from the end; new events are stored after all others).
    let ok = true;
    const push = (s: StepResult) => (steps.push(s), (ok = s.status === "succeeded"));
    for (const [i, pl] of places.entries()) for (const [k, part] of chunks(pl.changes).entries()) if (ok) push(await edit(bridge, { ...pl.at, count: pl.count, changes: part }, t, `change_events_${i + 1}.${k + 1}`));
    for (const { ref: at, p } of places.flatMap((pl) => pl.tokens)) if (ok) push(await setAction(bridge, at, p, t));
    for (const key of [...new Set(added.map((a) => `${a.group}.${a.track}`))]) {
      const mine = added.filter((a) => `${a.group}.${a.track}` === key);
      const events = mine.map((a) => { const s = ACTIONS[a.action as Action] as { token: string; status?: string }; return { raw: a.raw, token: s.token, ...(s.status ? { status: s.status } : {}), ...(a.cue !== undefined ? { cue: `Sequence ${a.sequence} Cue ${a.cue}` } : {}) }; });
      for (const [k, part] of chunks(events).entries()) if (ok) push(await edit(bridge, { timecode: n, action: "add_events", group: mine[0].group, track: mine[0].track, range: 1, events: part }, t, `add_events_${key}.${k + 1}`));
    }
    for (const [i, pl] of places.entries()) {
      let count = pl.count + pl.new;
      for (const [k, part] of chunks(pl.removes).entries()) if (ok) {
        push(await edit(bridge, { ...pl.at, count, removes: part }, t, `remove_events_${i + 1}.${k + 1}`));
        count -= part.length;
      }
    }

    // 6. The length, then everything against the plan. A failed edit is read back too: what is in the show counts.
    let verification: Verification = notRequested();
    try {
      let after: TimecodeRead | null = null;
      // The console moves the end to the last event a frame later (probe SB-08).
      if (raw.verify !== false || !ok || keep !== undefined) await sleep(LENGTH_SETTLES_MS);
      // After a failed step too: the part that is stored may have moved the end.
      if (keep !== undefined) {
        // Without the events: every stored time, old or new, is within the length that is kept.
        const now = await readTimecode(bridge, n, t, "structure");
        const got = now?.settings.RawDuration;
        if (now && (typeof got !== "number" || Math.abs(fromRaw(got) - fromRaw(keep)) > 0.01)) {
          const set = await commandStep(bridge, "duration", `Set ${ref} Property "Duration" "${durationText(fromRaw(keep))}"`, t);
          steps.push(set);
          if (set.status !== "succeeded") ok = false;
          await sleep(LENGTH_SETTLES_MS);
        }
      }
      if (raw.verify !== false || !ok) {
        // Only what the edits touched, and the number of all others; everything after a failed step or a difference.
        const at = ok ? positions : null;
        let problems: string[] = [];
        if (at) {
          after = await readTimecode(bridge, n, t, at);
          if (after?.only) problems = compareTouched(after, b, expected, addedPer, at);
        }
        if (!at || (after && (problems.length || !after.only))) {
          if (!at || after?.only) after = await readTimecode(bridge, n, t, "events");
          problems = after ? compareEdited(after, b, expected, addedPer) : [];
        }
        if (!after) problems = [`${ref} does not exist any more`];
        if (after && keep !== undefined) await settledLength(bridge, n, t, after, keep);
        steps.push(asRead({ name: "read_back", status: "succeeded", op: "timecode.read" }));
        if (after && keep !== undefined) {
          const got = after.settings.RawDuration;
          if (typeof got !== "number" || Math.abs(fromRaw(got) - fromRaw(keep)) > 0.01) problems.unshift(`the show's length reads ${typeof got === "number" ? formatTime(got, fps) : "nothing"}, it was ${formatTime(keep, fps)}`);
        }
        const checked = `${after?.only ? `${ref} against the plan: the edited events and the ones beside removed ones, the number of events on every track` : `the whole ${ref} against the plan: the edited events, the time, action and cue of every other event`}, and that the tracks, targets, sounds and the start, offset and speed of the time ranges are unchanged${keep !== undefined ? ", the length too" : ""}`;
        verification = problems.length ? { status: "mismatched", checked, detail: `${problems.slice(0, 12).join("; ")}${problems.length > 12 ? `; and ${problems.length - 12} more` : ""}` } : { status: "matched", checked };
        if (after?.only && ok && !problems.length) keepRead(ctx, n, readAt, after, expected);
        if (after) extra.show = { eventCount: after.eventCount, durationSeconds: typeof after.settings.RawDuration === "number" ? fromRaw(after.settings.RawDuration) : null };
      }
    } catch (err) {
      steps.push(asRead(stepFromError("read_back", err, { op: "timecode.read" })));
      verification = unavailable("the show could not be read back");
    }
    if (known && verification.status === "mismatched") warnings.push("the events were last read in full before an earlier edit: a difference on an event this call did not name can also be a change made at the console since then");
    if (!ok) warnings.push("a step failed: some of the edits may be stored. Read the show (gma3_timecodes) before sending the rest");
    return buildResult({ operation: op, target, steps, verification, warnings, ...(ok && verification.status !== "mismatched" ? { summary: `${ref}: ${said}; ${untouched} event(s) left as they were${verification.status === "matched" ? ", read back and compared" : ""}.` } : {}), extra });
  };
  // Refused, or nothing to do, on the kept read, which can be behind the console: once more from a full read. Nothing was written.
  const attempt = async () => {
    const r = await body();
    return known && !sent && (raw.preview !== true || r.outcome === "failed") ? body(true) : r;
  };
  return raw.preview === true ? attempt() : ctx.mutations.run(attempt, { counted: false });
}

/** One event's action through its Token, after a look that the address still is that event. */
async function setAction(bridge: Gma3Bridge, ref: string, p: Planned, t: number): Promise<StepResult> {
  const name = `action_of_event_${p.event.index}`;
  try {
    const r = (await bridge.request("objects", { ref, fields: ["RawTime", "Token"], asText: false, limit: 2 }, t)) as { items?: Array<{ class?: string; fields?: Record<string, unknown> }> } | null;
    const it = r?.items?.length === 1 ? r.items[0] : undefined;
    if (!it || (it.class !== undefined && it.class !== "CmdEvent") || Number(it.fields?.RawTime) !== (p.raw ?? p.event.raw) || (p.event.tokenCode !== undefined && Number(it.fields?.Token) !== p.event.tokenCode)) return { name, status: "failed", op: "objects", error: `${ref} is not the event that was read before (${describe(p.event)}); its action was not set` };
  } catch (err) {
    return { ...asRead(stepFromError(name, err, { op: "objects" })), name };
  }
  const token = tokenOf(p.newAction!);
  return requestStep(bridge, name, "set", { ref, property: "Token", value: token }, (res) => {
    const got = String((res as { value?: unknown } | null)?.value ?? "").trim();
    return got === token ? { name, status: "succeeded", op: "set" } : { name, status: "failed", op: "set", error: `the console did not take ${token} on ${ref}: it reads ${JSON.stringify(got)}` };
  }, t);
}

/** The subtrack new events go to: the first command subtrack of time range 1, or a new one after the others. */
function expectedSubtrack(b: TimecodeRead, group: number, track: number): number {
  const subs = b.subtracks.filter((s) => s.group === group && s.track === track && s.range === 1);
  return subs.find((s) => s.class === "CmdSubTrack")?.subtrack ?? subs.length + 1;
}

/**
 * The edits that put each cue's one event (go or goto with that cue) at its time: moved, with the action it has, when the
 * track has one; added when it has none, as go or goto, whichever fits there.
 */
export async function gotoEdits(bridge: Gma3Bridge, timecode: number, sequence: number, cues: Array<{ cue: string; at: number }>, t: number): Promise<{ edits: Array<Record<string, unknown>> } | { error: string }> {
  const b = await readTimecode(bridge, timecode, t, "events");
  if (!b) return { error: `Timecode ${timecode} does not exist` };
  if (b.readErrors || b.truncated) return { error: `Timecode ${timecode} could not be read completely` };
  const many: string[] = [];
  const edits = cues.map(({ cue, at }) => {
    const mine = b.events.filter((e) => callsCue(e) && eventCue(e) === Number(cue) && e.cue?.sequence === sequence);
    if (mine.length > 1) many.push(cue);
    return mine.length ? { op: "move", action: actionOf(mine[0].token ?? mine[0].name, mine[0].status), cue, to: at } : { op: "add", cue, at };
  });
  return many.length ? { error: `Timecode ${timecode} has several events for cue ${many.join(", ")}; move them with gma3_edit_timecode` } : { edits };
}

const NEW = "add: the new event's";
/** A function: timecode.ts and this module import each other, so nothing here runs while they load. */
export const editTimecodeSchema = () => ({
  timecode: z.number(),
  edits: z.array(
    z.object({
      op: z.enum(OPS),
      cue: z.union([z.number(), z.string()]).optional().describe(`The cue a go or goto event names; ${NEW} cue`),
      at: timeSchema.optional().describe(`The event's time now; ${NEW} time`),
      action: z.enum(ASKED_ACTIONS).optional().describe("add: leave it out for a cue (auto: go or goto, whichever fits)"),
      nth: z.number().optional().describe("Of several matching events the n-th, in time order"),
      from: timeSchema.optional(),
      until: timeSchema.optional(),
      to: timeSchema.optional().describe("move: the new time"),
      by: z.number().optional().describe("move: seconds, negative = earlier"),
      new_cue: z.union([z.number(), z.string()]).optional(),
      new_action: z.enum(NEW_ACTIONS).optional().describe("change: go, goto, or auto (whichever fits each event)"),
      sequence: z.number().optional(),
      group: z.number().optional(),
      track: z.number().optional(),
    }),
  ),
  sequence: z.number().optional().describe("Default track for all edits: the one of this sequence. Needed only when the show has several."),
  group: z.number().optional(),
  track: z.number().optional(),
  fps: z.number().optional(),
  allow_unpaired: z.boolean().optional(),
  preview: z.boolean().optional(),
  verify: z.boolean().optional(),
});
