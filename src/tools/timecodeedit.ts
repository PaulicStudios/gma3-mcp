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
import { asRead, buildResult, commandStep, notRequested, stepFromError, unavailable, validationFailure, type OperationResult, type StepResult, type Verification } from "../results.js";
import { ValidationError, Validator, finiteNumber } from "../validate.js";
import { exists } from "./common.js";
import type { ToolContext } from "./context.js";
import {
  ACTIONS,
  MAX_SECONDS,
  TC_EVENTS_PER_REQUEST,
  actionOf,
  changeRefusal,
  displaySeconds,
  durationText,
  edit,
  formatTime,
  fpsOf,
  fromRaw,
  pairProblems,
  parseTime,
  readTimecode,
  timeSchema,
  toRaw,
  type Action,
  type Fps,
  type RawEvent,
  type TimecodeRead,
} from "./timecode.js";

const OPS = ["move", "remove", "change", "add"] as const;
type Op = (typeof OPS)[number];
const FIELDS: Record<Op, readonly string[]> = {
  move: ["cue", "at", "action", "from", "until", "nth", "to", "by"],
  remove: ["cue", "at", "action", "from", "until", "nth"],
  change: ["cue", "at", "action", "from", "until", "nth", "new_cue"],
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
  action?: Action;
  from?: number;
  until?: number;
  /** The n-th of the matching events, in time order. */
  nth?: number;
  to?: number;
  /** Raw offset, may be negative. */
  by?: number;
  newCue?: number;
}

const cueNo = (field: string, v: unknown): number => finiteNumber(field, typeof v === "string" && /^\d+(\.\d{1,3})?$/.test(v.trim()) ? Number(v) : v, { min: 0.001, max: 9999.999 })!;

export function parseEdit(field: string, raw: unknown, fps: Fps | undefined): Edit {
  if (!raw || typeof raw !== "object") throw new ValidationError(`${field} must be an object with op`, field);
  const o = raw as Record<string, unknown>;
  const op = OPS.find((x) => x === o.op);
  if (!op) throw new ValidationError(`${field}.op must be one of ${OPS.join(", ")}`, `${field}.op`);
  for (const k of Object.keys(o)) if (!["op", "sequence", "group", "track", ...FIELDS[op]].includes(k)) throw new ValidationError(`${field}.${k} does not go with op ${op}`, `${field}.${k}`);
  const out: Edit = { op };
  for (const k of ["sequence", "group", "track", "nth"] as const) if (o[k] !== undefined) out[k] = finiteNumber(`${field}.${k}`, o[k], { integer: true, min: 1, max: 99999 });
  if (o.action !== undefined) {
    if (typeof o.action !== "string" || !(o.action in ACTIONS)) throw new ValidationError(`${field}.action must be one of ${Object.keys(ACTIONS).join(", ")}`, `${field}.action`);
    out.action = o.action as Action;
  }
  if (o.cue !== undefined) out.cue = cueNo(`${field}.cue`, o.cue);
  if (o.new_cue !== undefined) out.newCue = cueNo(`${field}.new_cue`, o.new_cue);
  for (const k of ["at", "from", "until", "to"] as const) if (o[k] !== undefined) out[k] = parseTime(`${field}.${k}`, o[k], fps).raw;
  if (o.by !== undefined) out.by = toRaw(finiteNumber(`${field}.by`, o.by, { min: -921599, max: 921599 })!);
  if (op === "add") {
    if (out.at === undefined || out.action === undefined) throw new ValidationError(`${field}: add needs at and action`, field);
    const needsCue = "cue" in ACTIONS[out.action];
    if (needsCue !== (out.cue !== undefined)) throw new ValidationError(`${field}: ${out.action} ${needsCue ? "needs a cue" : "takes no cue"}`, field);
    return out;
  }
  if (["cue", "at", "action", "from", "until"].every((k) => o[k] === undefined)) throw new ValidationError(`${field}: say which event: cue, at (its time now), action, or from / until for every event in a time range`, field);
  if (out.from !== undefined && out.until !== undefined && out.from > out.until) throw new ValidationError(`${field}: from is after until`, field);
  if (op === "move" && (out.to === undefined) === (out.by === undefined)) throw new ValidationError(`${field}: move needs either to (the new time) or by (seconds, negative = earlier)`, field);
  if (op === "move" && out.to !== undefined && (out.from !== undefined || out.until !== undefined)) throw new ValidationError(`${field}: a time range is moved with by, not to`, field);
  if (op === "change" && out.newCue === undefined) throw new ValidationError(`${field}: change needs new_cue`, field);
  return out;
}

/** A place in the show whose events have storage positions. */
const placeOf = (e: { group: number; track: number; range: number; subtrack: number }) => `${e.group}.${e.track}.${e.range}.${e.subtrack}`;
const eventCue = (e: RawEvent): number | null => (e.cue && !e.cue.invalid && typeof e.cue.no === "number" ? e.cue.no / 1000 : null);

interface Planned {
  event: RawEvent;
  raw?: number;
  newCue?: number;
  remove?: boolean;
}
interface Added {
  group: number;
  track: number;
  sequence: number;
  raw: number;
  action: Action;
  cue?: number;
}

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
    put(placeOf(e), { ...e, ...(p?.raw !== undefined ? { raw: p.raw } : {}), ...(p?.newCue !== undefined ? { cue: { sequence: b.tracks.find((t) => t.group === e.group && t.track === e.track)?.target?.no, no: Math.round(p.newCue * 1000) } } : {}) });
  }
  for (const a of added) {
    const spec = ACTIONS[a.action] as { token: string; status?: string };
    const e = { group: a.group, track: a.track, range: 1, subtrack: expectedSubtrack(b, a.group, a.track), index: 0, raw: a.raw, token: spec.token, ...(spec.status ? { status: spec.status } : {}), ...(a.cue !== undefined ? { cue: { sequence: a.sequence, no: Math.round(a.cue * 1000) } } : {}) } as RawEvent;
    put(placeOf(e), e);
  }
  return out;
}

/** The read after against the plan, the untouched part included. New events are compared by what was asked for. */
export function compareEdited(after: TimecodeRead, before: TimecodeRead, expected: Map<string, RawEvent[]>, addedPer: Map<string, number>): string[] {
  const out: string[] = [];
  if (after.truncated) out.push(`only ${after.events.length} of ${after.eventCount} events were read back`);
  if (after.readErrors) out.push(`${after.readErrors} target(s), cue(s) or child list(s) could not be read back`);
  const shape = (r: TimecodeRead) => ({
    "track groups": r.groups.map((g) => [g.group, g.name, g.markers]),
    tracks: r.tracks.map((t) => [t.group, t.track, t.name, t.target?.class, t.target?.no, t.play, t.rec]),
    "time ranges": r.ranges.map((x) => [x.group, x.track, x.range, x.rawStart, x.offset, x.speedFactor]),
  });
  const [a, b] = [shape(after), shape(before)];
  for (const k of Object.keys(a) as Array<keyof typeof a>) if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) out.push(`the ${k} differ from before the edit`);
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
    want.forEach((w, i) => {
      const h = have[i];
      // A new event has the console's own defaults in the fields this tool does not set.
      const same = i < firstNew ? content(w) === content(h) : content({ ...w, executeCommand: undefined, fadeOverride: undefined, note: undefined }) === content({ ...h, status: w.status === undefined ? undefined : h.status, executeCommand: undefined, fadeOverride: undefined, note: undefined });
      if (!same) out.push(`event ${i + 1} on ${where} reads ${describe(h)}, not ${describe(w)}`);
    });
  }
  return out;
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

/** `coming`: cues ("Sequence S Cue C") the caller creates before the real call, so a preview does not miss them. */
export async function editTimecode(ctx: ToolContext, raw: EditTimecodeArgs, coming: ReadonlySet<string> = new Set()): Promise<OperationResult> {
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

  const body = async (): Promise<OperationResult> => {
    const steps: StepResult[] = [];
    const warnings: string[] = [];
    const refuse = (name: string, error: string, extra?: Record<string, unknown>) => {
      steps.push(asRead({ name, status: "failed", error }));
      return buildResult({ operation: op, target, steps, warnings, summary: `${op} was not performed; nothing was sent: ${error}`, extra });
    };

    // 1. The show as it is.
    let before: TimecodeRead | null;
    try {
      before = await readTimecode(bridge, n, t);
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
        report.push({ edit: i, op: "add", sequence, action: e.action, ...(e.cue !== undefined ? { cue: e.cue } : {}), at: formatTime(e.at!, fps) });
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
          if (actionOf(x.token ?? x.name, x.status) !== "goto" && eventCue(x) === null) return void errors.push(`${f}: ${describe(x, fps)} names no cue; remove it and add a goto`);
          if (x.cue && !x.cue.invalid && x.cue.sequence !== sequence) return void errors.push(`${f}: ${describe(x, fps)} names a cue of Sequence ${x.cue.sequence}, not of the track's sequence; change it by hand`);
          p.newCue = e.newCue;
        }
        planned.set(x, p);
      }
      const one = hits[0];
      const who = (x: RawEvent) => ({ action: actionOf(x.token ?? x.name, x.status) ?? x.token, ...(eventCue(x) !== null ? { cue: eventCue(x) } : {}), at: formatTime(x.raw!, fps) });
      // What the edit overwrites or deletes cannot be read any more: every such event, with its exact time and own settings.
      const old = (x: RawEvent) => ({ ...who(x), raw: x.raw, ...(x.executeCommand && !/^yes$/i.test(x.executeCommand) ? { executeCommand: x.executeCommand } : {}), ...(x.fadeOverride ? { fadeOverride: x.fadeOverride } : {}), ...(x.note ? { note: x.note } : {}) });
      const row: Record<string, unknown> = { edit: i, op: e.op, sequence };
      if (e.op === "remove") Object.assign(row, hits.length === 1 ? old(one) : { events: hits.length, removed: hits.map(old) });
      else {
        Object.assign(row, hits.length === 1 ? { ...who(one), raw: one.raw } : e.op === "change" ? { events: hits.length, before: hits.map(old) } : { events: hits.length, first: who(one), last: who(hits[hits.length - 1]) });
        if (e.op === "move") Object.assign(row, hits.length === 1 ? { to: formatTime(planned.get(one)!.raw!, fps) } : { bySeconds: fromRaw(e.by!) });
        else row.newCue = e.newCue;
      }
      report.push(row);
    });
    if (planned.size + added.length > MAX_TOUCHED) errors.push(`${planned.size + added.length} events; at most ${MAX_TOUCHED} per call`);
    if (errors.length) return refuse("plan", `${errors.slice(0, 10).join("; ")}${errors.length > 10 ? `; and ${errors.length - 10} more` : ""}`);
    // An event that already is as asked needs no write.
    const work = [...planned.values()].filter((p) => p.remove || (p.raw !== undefined && p.raw !== p.event.raw) || (p.newCue !== undefined && p.newCue !== eventCue(p.event)));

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
    for (const r of refs) {
      if (raw.preview === true && coming.has(r)) continue;
      const e = await exists(bridge, r);
      if (e.exists === "unknown") return refuse("check_cues", `${r} could not be checked: ${e.error}`);
      if (!e.exists) missing.push(r);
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
        count: b.events.filter((x) => placeOf(x) === k).length,
        new: subtrack === expectedSubtrack(b, group, track) && range === 1 ? added.filter((a) => a.group === group && a.track === track).length : 0,
        changes: mine.filter((p) => !p.remove).map((p) => ({ ...was(p), ...(p.raw !== undefined ? { raw: p.raw } : {}), ...(p.newCue !== undefined ? { cue: `Sequence ${sequence} Cue ${p.newCue}` } : {}) })),
        // From the end, so that a later request's positions stay true.
        removes: mine.filter((p) => p.remove).sort((x, y) => y.event.index - x.event.index).map(was),
      };
    });
    const chunks = <T>(xs: T[]): T[][] => Array.from({ length: Math.ceil(xs.length / TC_EVENTS_PER_REQUEST) }, (_, i) => xs.slice(i * TC_EVENTS_PER_REQUEST, (i + 1) * TC_EVENTS_PER_REQUEST));
    let bridgeProblem: string | undefined;
    for (const pl of places) {
      for (const [key, part] of [...chunks(pl.changes).map((c) => ["changes", c] as const), ...chunks(pl.removes).map((c) => ["removes", c] as const)]) {
        if (bridgeProblem) break;
        const s = await edit(bridge, { ...pl.at, count: pl.count, [key]: part, check: true }, t, "check_events");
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
    const counts = { moved: work.filter((p) => !p.remove && p.raw !== undefined && p.raw !== p.event.raw).length, changed: work.filter((p) => p.newCue !== undefined && p.newCue !== eventCue(p.event)).length, removed: work.filter((p) => p.remove).length, added: added.length };
    const said = `${counts.moved} moved, ${counts.changed} given another cue, ${counts.removed} removed, ${counts.added} added`;
    const untouched = b.eventCount - work.length;
    const extra: Record<string, unknown> = { edits: report, counts: { ...counts, untouched } };
    if (raw.preview === true) {
      if (bridgeProblem) warnings.push(`the real call would be refused: ${bridgeProblem}`);
      return buildResult({ operation: op, target, steps, warnings, summary: `Preview only; nothing was sent. ${ref}: ${said}; ${untouched} event(s) stay as they are.`, extra: { ...extra, preview: true } });
    }
    if (bridgeProblem) return refuse("check_events", bridgeProblem, extra);
    if (!work.length && !added.length) return buildResult({ operation: op, target, steps, verification: { status: "matched", checked: "every named event already reads as asked" }, warnings, summary: `${ref} already is as asked; nothing was sent.`, extra });

    // 5. Changes, then new events, then removals (positions from the end; new events are stored after all others).
    let ok = true;
    const push = (s: StepResult) => (steps.push(s), (ok = s.status === "succeeded"));
    for (const [i, pl] of places.entries()) for (const [k, part] of chunks(pl.changes).entries()) if (ok) push(await edit(bridge, { ...pl.at, count: pl.count, changes: part }, t, `change_events_${i + 1}.${k + 1}`));
    for (const key of [...new Set(added.map((a) => `${a.group}.${a.track}`))]) {
      const mine = added.filter((a) => `${a.group}.${a.track}` === key);
      const events = mine.map((a) => { const s = ACTIONS[a.action] as { token: string; status?: string }; return { raw: a.raw, token: s.token, ...(s.status ? { status: s.status } : {}), ...(a.cue !== undefined ? { cue: `Sequence ${a.sequence} Cue ${a.cue}` } : {}) }; });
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
      if (raw.verify !== false || !ok || keep !== undefined) await sleep(150);
      // After a failed step too: the part that is stored may have moved the end.
      if (keep !== undefined) {
        after = await readTimecode(bridge, n, t);
        const got = after?.settings.RawDuration;
        if (after && last(after.events) <= keep && (typeof got !== "number" || Math.abs(fromRaw(got) - fromRaw(keep)) > 0.01)) {
          const set = await commandStep(bridge, "duration", `Set ${ref} Property "Duration" "${durationText(fromRaw(keep))}"`, t);
          steps.push(set);
          if (set.status !== "succeeded") ok = false;
          await sleep(150);
          after = null;
        }
      }
      if (raw.verify !== false || !ok) {
        after ??= await readTimecode(bridge, n, t);
        steps.push(asRead({ name: "read_back", status: "succeeded", op: "timecode.read" }));
        const addedPer = new Map<string, number>();
        for (const a of added) { const k = `${a.group}.${a.track}.1.${expectedSubtrack(b, a.group, a.track)}`; addedPer.set(k, (addedPer.get(k) ?? 0) + 1); }
        const problems = after ? compareEdited(after, b, expected, addedPer) : [`${ref} does not exist any more`];
        if (after && keep !== undefined) {
          const got = after.settings.RawDuration;
          if (typeof got !== "number" || Math.abs(fromRaw(got) - fromRaw(keep)) > 0.01) problems.unshift(`the show's length reads ${typeof got === "number" ? formatTime(got, fps) : "nothing"}, it was ${formatTime(keep, fps)}`);
        }
        const checked = `the whole ${ref} against the plan: the edited events, every other event, and that the tracks, targets, sounds and the start, offset and speed of the time ranges are unchanged${keep !== undefined ? ", the length too" : ""}`;
        verification = problems.length ? { status: "mismatched", checked, detail: `${problems.slice(0, 12).join("; ")}${problems.length > 12 ? `; and ${problems.length - 12} more` : ""}` } : { status: "matched", checked };
        if (after) extra.show = { eventCount: after.eventCount, durationSeconds: typeof after.settings.RawDuration === "number" ? fromRaw(after.settings.RawDuration) : null };
      }
    } catch (err) {
      steps.push(asRead(stepFromError("read_back", err, { op: "timecode.read" })));
      verification = unavailable("the show could not be read back");
    }
    if (!ok) warnings.push("a step failed: some of the edits may be stored. Read the show (gma3_timecodes) before sending the rest");
    return buildResult({ operation: op, target, steps, verification, warnings, ...(ok && verification.status !== "mismatched" ? { summary: `${ref}: ${said}; ${untouched} event(s) left as they were${verification.status === "matched" ? ", read back and compared" : ""}.` } : {}), extra });
  };
  return raw.preview === true ? body() : ctx.mutations.run(body);
}

/** The subtrack new events go to: the first command subtrack of time range 1, or a new one after the others. */
function expectedSubtrack(b: TimecodeRead, group: number, track: number): number {
  const subs = b.subtracks.filter((s) => s.group === group && s.track === track && s.range === 1);
  return subs.find((s) => s.class === "CmdSubTrack")?.subtrack ?? subs.length + 1;
}

/** The edits that put each cue's one goto event at its time: moved when the track has one, added when it has none. */
export async function gotoEdits(bridge: Gma3Bridge, timecode: number, sequence: number, cues: Array<{ cue: string; at: number }>, t: number): Promise<{ edits: Array<Record<string, unknown>> } | { error: string }> {
  const b = await readTimecode(bridge, timecode, t);
  if (!b) return { error: `Timecode ${timecode} does not exist` };
  if (b.readErrors || b.truncated) return { error: `Timecode ${timecode} could not be read completely` };
  const many: string[] = [];
  const edits = cues.map(({ cue, at }) => {
    const n = b.events.filter((e) => actionOf(e.token ?? e.name, e.status) === "goto" && eventCue(e) === Number(cue) && e.cue?.sequence === sequence).length;
    if (n > 1) many.push(cue);
    return n ? { op: "move", action: "goto", cue, to: at } : { op: "add", action: "goto", cue, at };
  });
  return many.length ? { error: `Timecode ${timecode} has several goto events for cue ${many.join(", ")}; move them with gma3_edit_timecode` } : { edits };
}

const NEW = "add: the new event's";
/** A function: timecode.ts and this module import each other, so nothing here runs while they load. */
export const editTimecodeSchema = () => ({
  timecode: z.number(),
  edits: z.array(
    z.object({
      op: z.enum(OPS),
      cue: z.union([z.number(), z.string()]).optional().describe(`Cue of a goto event; ${NEW} cue`),
      at: timeSchema.optional().describe(`The event's time now; ${NEW} time`),
      action: z.enum(Object.keys(ACTIONS) as [Action, ...Action[]]).optional(),
      nth: z.number().optional().describe("Of several matching events the n-th, in time order"),
      from: timeSchema.optional(),
      until: timeSchema.optional(),
      to: timeSchema.optional().describe("move: the new time"),
      by: z.number().optional().describe("move: seconds, negative = earlier"),
      new_cue: z.union([z.number(), z.string()]).optional(),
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
