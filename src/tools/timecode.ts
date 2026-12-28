/**
 * SB-08: timecode shows from structured timestamps.
 *
 *   gma3_timecodes           read-only: the timecode pool, or one show (settings, source, track groups, tracks with
 *                            their targets, time ranges, events with exact times, actions and cues) and its problems;
 *                            optionally the 16 timecode slots
 *   gma3_build_timecode      create a show, replace its tracks or append tracks: sequence tracks of cue events at
 *                            explicit times; never plays or records
 *   gma3_edit_timecode       move, add, remove or re-cue single events; the rest stays (timecodeedit.ts, bridge 0.62.0)
 *   gma3_timecode_transport  play (Go), stop (Off), rewind (Top) or seek (Cursor), then observe the cursor and the target
 *                            sequences and check the events crossed against what they should have done
 *
 * Bridge 0.25.0 adds `timecode.read` and `timecode.edit` (events have no command-line address). Console facts this module
 * relies on (onPC 2.5.1, docs/probes/sb-08-timecode-macos-2.5.1.md):
 *   - Show > TrackGroup (with a MarkerTrack and Tracks) > Track (Target) > TimeRange > CmdSubTrack > CmdEvent. A new
 *     TrackGroup brings one Track, a new Track one TimeRange, a frame later; a subtrack needs a target set a frame earlier.
 *   - An event's time is RawTime = seconds * 2^24 (1/16777216 s). Events keep their storage order, not time order; the show
 *     runs them by time, and events at the same time in storage order.
 *   - Token: Go+, Go-, Goto (CueDestination), On, Off, Toggle, Top, Pause, Kill, Flash / Temp with Status On (press) and Off
 *     (release, named "Flash(Release)"). An unknown token is silently ignored.
 *   - `Go Timecode N` plays from the cursor, `Off` stops (by default keeping the playbacks it started), `Top` rewinds;
 *     writing Cursor seeks. LoopMode Loop (the default) repeats, Off stops at the end. TCSlot -1 is internal, 0..15 slots 1-16.
 *   - Deleting a track's target removes the track's command subtrack with its events; the track stays, without a target.
 */
import { progressSteps } from "../progress.js";
import { z } from "zod";
import { BridgeError, type Gma3Bridge } from "../bridge.js";
import { existsMany } from "./common.js";
import { readOnly, operation, type RegisterTools, type ToolContext } from "./context.js";
import {
  asRead,
  buildResult,
  commandStep,
  notRequested,
  requestStep,
  runSteps,
  stepFromError,
  unavailable,
  validationFailure,
  type OperationResult,
  type StepResult,
  type Verification,
} from "../results.js";
import { ValidationError, Validator, finiteNumber } from "../validate.js";
import { ASSERT_WARNING, decideFlow, type FlowSlot } from "./cueflow.js";
import { editTimecode, editTimecodeSchema } from "./timecodeedit.js";
import { sleep } from "../util.js";

// ---------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------

export const RAW_PER_SECOND = 16777216;
export const FRAME_RATES = [24, 25, 30, 60] as const;
export type Fps = (typeof FRAME_RATES)[number];
/** 255h59m59 (the console's duration limit). */
export const MAX_SECONDS = 255 * 3600 + 59 * 60 + 59;

export const toRaw = (seconds: number) => Math.round(seconds * RAW_PER_SECOND);
export const fromRaw = (raw: number) => raw / RAW_PER_SECOND;

export function fpsOf(field: string, v: unknown): Fps | undefined {
  if (v === undefined || v === null) return undefined;
  if (!FRAME_RATES.includes(v as Fps)) throw new ValidationError(`${field} must be one of ${FRAME_RATES.join(", ")} frames per second (got ${JSON.stringify(v)})`, field);
  return v as Fps;
}

/**
 * A time as seconds: a number of seconds; "SS.sss", "M:SS.sss", "H:MM:SS.sss" (fractions of a second after a dot);
 * "H:MM:SS:FF" (frames, needs fps); or {frames, fps}. Rounded to the console's resolution (1/16777216 s).
 */
export function parseTime(field: string, v: unknown, fps?: Fps): { seconds: number; raw: number } {
  let seconds: number;
  if (typeof v === "number") seconds = finiteNumber(field, v, { min: 0 })!;
  else if (v && typeof v === "object" && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    const f = fpsOf(`${field}.fps`, o.fps);
    if (!f) throw new ValidationError(`${field}.fps is required with frames`, field);
    const frames = finiteNumber(`${field}.frames`, o.frames, { min: 0, integer: true })!;
    seconds = frames / f;
  } else if (typeof v === "string") {
    const s = v.trim();
    const frames = s.match(/^(\d+):(\d{1,2}):(\d{1,2}):(\d{1,2})$/);
    const clock = s.match(/^(?:(?:(\d+):)?(\d{1,2}):)?(\d+(?:\.\d+)?)$/);
    if (frames) {
      if (!fps) throw new ValidationError(`${field} ${JSON.stringify(v)} has frames: give fps (${FRAME_RATES.join(", ")})`, field);
      const [h, m, sec, ff] = frames.slice(1).map(Number);
      if (m > 59 || sec > 59) throw new ValidationError(`${field} ${JSON.stringify(v)} has minutes or seconds above 59`, field);
      if (ff >= fps) throw new ValidationError(`${field} ${JSON.stringify(v)}: frame ${ff} does not exist at ${fps} fps`, field);
      seconds = h * 3600 + m * 60 + sec + ff / fps;
    } else if (clock) {
      const h = Number(clock[1] ?? 0);
      const m = Number(clock[2] ?? 0);
      const sec = Number(clock[3]);
      if ((clock[2] !== undefined && sec >= 60) || (clock[1] !== undefined && m > 59)) throw new ValidationError(`${field} ${JSON.stringify(v)} has minutes or seconds above 59`, field);
      seconds = h * 3600 + m * 60 + sec;
    } else throw new ValidationError(`${field} must be seconds, "H:MM:SS.sss", "H:MM:SS:FF" (with fps) or {frames, fps} (got ${JSON.stringify(v)})`, field);
  } else throw new ValidationError(`${field} is required`, field);
  if (seconds > MAX_SECONDS) throw new ValidationError(`${field} is beyond 255h59m59s`, field);
  return { seconds, raw: toRaw(seconds) };
}

/** "H:MM:SS:FF" at fps (frames rounded), or "H:MM:SS.sss". */
export function formatTime(raw: number, fps?: Fps): string {
  const total = fromRaw(raw);
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  if (fps) {
    const frames = Math.round(total * fps);
    const ff = frames % fps;
    const s = Math.floor(frames / fps);
    return `${Math.floor(s / 3600)}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}:${pad(ff)}`;
  }
  const ms = Math.round(total * 1000);
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 3600)}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}.${pad(ms % 1000, 3)}`;
}

/** The console's time text ("1.60", "1m30.00", "1h00m00.00") as seconds; null when it is not one. */
export function displaySeconds(s: unknown): number | null {
  const t = String(s ?? "").trim();
  const m = t.match(/^(-)?(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(\d+(?:\.\d+)?)?s?$/);
  if (!t || !m || (m[5] === undefined && !m[2] && !m[3] && !m[4])) return null;
  const v = Number(m[2] ?? 0) * 86400 + Number(m[3] ?? 0) * 3600 + Number(m[4] ?? 0) * 60 + Number(m[5] ?? 0);
  return m[1] ? -v : v;
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/** Event actions -> console token and status. */
export const ACTIONS = {
  /** With a cue: Go+ to that cue; without: the next one. */
  go: { token: "Go+", cue: "optional" },
  go_back: { token: "Go-" },
  goto: { token: "Goto", cue: "needed" },
  on: { token: "On" },
  off: { token: "Off" },
  toggle: { token: "Toggle" },
  top: { token: "Top" },
  pause: { token: "Pause" },
  kill: { token: "Kill" },
  flash_press: { token: "Flash", status: "On" },
  flash_release: { token: "Flash", status: "Off" },
  temp_press: { token: "Temp", status: "On" },
  temp_release: { token: "Temp", status: "Off" },
} as const satisfies Record<string, { token: string; status?: "On" | "Off"; cue?: "needed" | "optional" }>;
export type Action = keyof typeof ACTIONS;
/** What a caller can ask for: auto (also the default for an event with a cue) is Go or Goto, see cueflow.ts. */
export const ASKED_ACTIONS = ["auto", ...(Object.keys(ACTIONS) as Action[])] as const;
export type AskedAction = (typeof ASKED_ACTIONS)[number];

/** The action as asked for, with its cue checked. */
export function askedAction(field: string, action: unknown, cue: unknown): AskedAction {
  const has = cue !== undefined && cue !== null;
  const a = action === undefined && has ? "auto" : ASKED_ACTIONS.find((x) => x === action);
  if (!a) throw new ValidationError(`${field}.action must be one of ${ASKED_ACTIONS.join(", ")}`, `${field}.action`);
  const rule = a === "auto" ? "needed" : (ACTIONS[a] as { cue?: string }).cue;
  if (rule === "needed" && !has) throw new ValidationError(`${field}: ${a} needs a cue`, field);
  if (!rule && has) throw new ValidationError(`${field}: ${a} takes no cue`, field);
  return a;
}

/** The action of a read event (token name and status). */
export function actionOf(token: unknown, status: unknown): Action | null {
  const t = String(token ?? "").trim();
  const st = String(status ?? "").trim();
  const hit = (Object.entries(ACTIONS) as Array<[Action, { token: string; status?: string }]>).find(([, a]) => a.token.toLowerCase() === t.toLowerCase() && (a.status === undefined || a.status.toLowerCase() === st.toLowerCase()));
  return hit ? hit[0] : null;
}

export interface EventSpec {
  action: Action;
  /** Go or Goto is still to be chosen (action is goto until then). */
  auto?: boolean;
  raw: number;
  seconds: number;
  /** "Sequence S Cue C". */
  cue?: string;
  cueNo?: number;
  /** The end of an event given with `for`: when that event starts. */
  since?: number;
  /** Position in the request, which orders events at the same time. */
  order: number;
}

export interface TrackSpec {
  sequence: number;
  /** false: the track is switched off (its events do nothing until it is switched on). */
  play?: boolean;
  events: EventSpec[];
}

function cueNumber(field: string, v: unknown): number {
  const n = typeof v === "string" && /^\d+(\.\d{1,3})?$/.test(v.trim()) ? Number(v) : v;
  return finiteNumber(field, n, { min: 0.001, max: 9999.999 })!;
}

/** What a press or a cue with `for` ends with. */
const HELD = { flash: "flash", flash_press: "flash", temp: "temp", temp_press: "temp" } as const;

/**
 * Events in their short form: "<time> <cue or action>[ go|goto][ for <seconds>]", one per line or separated by ";". The
 * same as {at, cue, action, for}.
 */
function readEvent(field: string, text: string): Record<string, unknown> {
  const m = text.trim().match(/^(\S+)\s+(?:cue\s+)?(\S+?)(?:\s+(auto|go|goto))?(?:\s+for\s+(\S+))?$/i);
  if (!m) throw new ValidationError(`${field} ${JSON.stringify(text)} must read "<time> <cue or action>", with go or goto after a cue and "for <seconds>" at the end if wanted`, field);
  const at = /^\d+(\.\d+)?$/.test(m[1]) ? Number(m[1]) : m[1];
  const isCue = /^\d+(\.\d+)?$/.test(m[2]);
  if (!isCue && (m[3] || /\scue\s/i.test(text))) throw new ValidationError(`${field} ${JSON.stringify(text)}: ${JSON.stringify(m[2])} is not a cue number`, field);
  const held = m[4] === undefined ? {} : { for: /^\d+(\.\d+)?$/.test(m[4]) ? Number(m[4]) : m[4] };
  return { at, ...(isCue ? { cue: m[2], ...(m[3] ? { action: m[3].toLowerCase() } : {}) } : { action: m[2].toLowerCase() }), ...held };
}

export function parseTrack(field: string, raw: unknown, fps: Fps | undefined): TrackSpec {
  if (!raw || typeof raw !== "object") throw new ValidationError(`${field} must be {sequence, events, play?}`, field);
  const r = raw as Record<string, unknown>;
  for (const k of Object.keys(r)) if (!["sequence", "events", "play"].includes(k)) throw new ValidationError(`${field}.${k} is not a track field (sequence tracks only in this release)`, `${field}.${k}`);
  const sequence = finiteNumber(`${field}.sequence`, r.sequence, { integer: true, min: 1, max: 99999 })!;
  if (r.play !== undefined && typeof r.play !== "boolean") throw new ValidationError(`${field}.play must be true or false`, `${field}.play`);
  const lines = (x: string) => x.split(/[;\n]/).filter((y) => y.trim());
  const list = typeof r.events === "string" ? lines(r.events) : Array.isArray(r.events) ? r.events.flatMap((e): unknown[] => (typeof e === "string" ? lines(e) : [e])) : [];
  if (!list.length) throw new ValidationError(`${field}.events must be a non-empty list`, field);
  const events = list.flatMap((e, i): EventSpec[] => {
    const f = `${field}.events[${i}]`;
    if (!e || (typeof e !== "object" && typeof e !== "string")) throw new ValidationError(`${f} must be {at, action, cue?, for?}`, f);
    const o = typeof e === "string" ? readEvent(f, e) : { ...(e as Record<string, unknown>) };
    for (const k of Object.keys(o)) if (!["at", "action", "cue", "for"].includes(k)) throw new ValidationError(`${f}.${k} is not an event field`, `${f}.${k}`);
    const held = Object.hasOwn(HELD, String(o.action)) ? HELD[o.action as keyof typeof HELD] : undefined;
    if (o.for === undefined && (o.action === "flash" || o.action === "temp")) throw new ValidationError(`${f}: ${o.action} needs for (how long it is held); ${o.action}_press and ${o.action}_release are single events`, f);
    if (o.for !== undefined && held) o.action = `${held}_press`;
    const asked = askedAction(f, o.action, o.cue);
    const action: Action = asked === "auto" ? "goto" : asked;
    if (o.for !== undefined && !held && !["go", "goto", "on"].includes(action)) throw new ValidationError(`${f}: for goes with a cue, go, on, flash or temp, not with ${action}`, f);
    const t = parseTime(`${f}.at`, o.at, fps);
    const length = o.for === undefined ? undefined : parseTime(`${f}.for`, o.for, fps);
    if (length && length.raw === 0) throw new ValidationError(`${f}.for must be longer than 0`, `${f}.for`);
    const cueNo = o.cue !== undefined && o.cue !== null ? cueNumber(`${f}.cue`, o.cue) : undefined;
    const first: EventSpec = { action, ...(asked === "auto" ? { auto: true } : {}), raw: t.raw, seconds: t.seconds, ...(cueNo !== undefined ? { cue: `Sequence ${sequence} Cue ${cueNo}`, cueNo } : {}), order: i };
    // The end comes before anything else at its time: the next press or cue can start right there.
    return length ? [first, { action: held ? `${held}_release` : "off", raw: toRaw(t.seconds + length.seconds), seconds: t.seconds + length.seconds, since: t.raw, order: i - list.length }] : [first];
  });
  // An end meant for the time of the next event (0.6 for 0.3, then 0.9) can come out a unit beside it, and so after it.
  for (const e of events) if (e.since !== undefined) e.raw = events.find((x) => x.since === undefined && x.raw !== e.raw && Math.abs(x.raw - e.raw) <= 2)?.raw ?? e.raw;
  return { sequence, events, ...(r.play !== undefined ? { play: r.play as boolean } : {}) };
}

/** Time order; events at the same time keep the order they were given in (the console runs them in storage order). */
export const orderEvents = (events: EventSpec[]) => [...events].sort((a, b) => a.raw - b.raw || a.order - b.order);

/** Press/release pairs per kind: a release needs an open press, and every press is released. */
export function pairProblems(events: EventSpec[]): string[] {
  const out: string[] = [];
  for (const kind of ["flash", "temp"] as const) {
    let open: EventSpec | null = null;
    for (const e of orderEvents(events)) {
      if (e.action === `${kind}_press`) {
        if (open) out.push(`${kind}_press at ${formatTime(e.raw)} while the press at ${formatTime(open.raw)} is not released`);
        open = e;
      } else if (e.action === `${kind}_release`) {
        if (!open) out.push(`${kind}_release at ${formatTime(e.raw)} without a press before it`);
        open = null;
      }
    }
    if (open) out.push(`${kind}_press at ${formatTime(open.raw)} is never released`);
  }
  return out;
}

/** Events that the off of an earlier `for` ends as well: the off is the sequence's, not the cue's. */
export function cutShort(events: EventSpec[]): string[] {
  return events.flatMap((end) => {
    if (end.since === undefined || end.action !== "off") return [];
    const inside = orderEvents(events).filter((e) => e.raw > end.since! && e.raw < end.raw && ["go", "goto", "on"].includes(e.action));
    return inside.length ? [`the off at ${formatTime(end.raw)} (for of the event at ${formatTime(end.since!)}) also ends what starts at ${inside.map((e) => formatTime(e.raw)).slice(0, 4).join(", ")}`] : [];
  });
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

export interface RawEvent {
  group: number;
  track: number;
  range: number;
  subtrack: number;
  index: number;
  raw: number | null;
  time?: string;
  name?: string;
  token?: string;
  /** The token as the console stores it. */
  tokenCode?: number;
  status?: string;
  cue?: { addr?: string; name?: string; no?: number; sequence?: number; invalid?: boolean } | null;
  executeCommand?: string;
  fadeOverride?: string;
  note?: string;
}

export interface TimecodeRead {
  no: number;
  addr?: string;
  settings: Record<string, unknown>;
  playing?: boolean;
  groups: Array<{ group: number; name?: string; markers?: number }>;
  /** Targets, cues or child lists that could not be read (bridge 0.61.0). */
  readErrors?: number;
  tracks: Array<{ group: number; track: number; name?: string; target?: { class?: string; addr?: string; name?: string; no?: number; invalid?: boolean } | null; play?: string; rec?: string }>;
  ranges: Array<{ group: number; track: number; range: number; rawStart?: number | null; duration?: string; offset?: string; speedFactor?: string; play?: string }>;
  subtracks: Array<{ group: number; track: number; range: number; subtrack: number; class?: string; count?: number }>;
  events: RawEvent[];
  eventCount: number;
  truncated: boolean;
  /** Bridge 0.64.0, when asked for: the events as one text (plugin: tcPacker); unpackEvents puts them into `events`. */
  only?: boolean;
  packed?: { tokens?: Record<string, string>; cues?: Array<NonNullable<RawEvent["cue"]>>; text?: string; noExecute?: string[] };
}

/** The packed events as events. A line that does not read as one is a failed read, never a missing event. */
export function unpackEvents(r: TimecodeRead): TimecodeRead {
  if (!r.packed) return r;
  const { packed, ...rest } = r;
  const events: RawEvent[] = [];
  const off = new Set(packed.noExecute ?? []);
  for (const line of (packed.text ?? "").split("\n")) {
    if (!line) continue;
    const at = line.match(/^(\d+),(\d+),(\d+),(\d+):(.+)$/);
    if (!at) throw new Error("the bridge's packed events could not be read");
    const [group, track, range, subtrack] = at.slice(1, 5).map(Number);
    for (const one of at[5].split(";")) {
      const m = one.match(/^(\d+),(-?\d+),(-?\d+),([^,]*),(\d+)$/);
      const token = m ? packed.tokens?.[m[3]] : undefined;
      const cue = m && m[5] !== "0" ? packed.cues?.[Number(m[5]) - 1] : null;
      if (!m || token === undefined || cue === undefined) throw new Error("the bridge's packed events could not be read");
      events.push({ group, track, range, subtrack, index: Number(m[1]), raw: Number(m[2]), token, tokenCode: Number(m[3]), ...(m[4] !== "~" ? { status: m[4] } : {}), cue, ...(off.has(`${at.slice(1, 5).join(",")},${m[1]}`) ? { executeCommand: "No" } : {}) });
    }
  }
  const all = [...events, ...rest.events].sort((a, b) => a.group - b.group || a.track - b.track || a.range - b.range || a.subtrack - b.subtrack || a.index - b.index);
  if (!rest.truncated && !rest.only && all.length !== rest.eventCount) throw new Error(`the bridge listed ${all.length} of ${rest.eventCount} events`);
  return { ...rest, events: all };
}

const NEEDS_BRIDGE = "the console runs an older bridge plugin (bridge 0.25.0 reads and edits timecode shows); update the plugin";
const notFound = (err: unknown) => err instanceof BridgeError && /not-found|no objects? found/i.test(err.message);
const unknownOp = (err: unknown) => err instanceof BridgeError && /unknown op|not supported|no such op/i.test(err.message);

/** Bridges that answered a "list" read without noExecute: the next one asks for everything at once. */
const withoutExecute = new WeakSet<object>();

/**
 * One show through `timecode.read`; null when it does not exist. "structure": without the events, which are most of the
 * work. "events": each event's time, action and cue only (not its ExecuteCommand, FadeOverride and Note), in a fraction of
 * the time; an older bridge gives everything. A record: only these events (place "group.track.range.subtrack": positions),
 * with `only: true` in the result; an older bridge gives everything, without `only`. "list": as "events", and
 * executeCommand "No" where an event has it (bridge 0.65.0; 0.64.0 is asked again for everything).
 */
export async function readTimecode(bridge: Gma3Bridge, n: number, t: number, what: "all" | "list" | "events" | "structure" | Record<string, number[]> = "all"): Promise<TimecodeRead | null> {
  if (what === "list" && withoutExecute.has(bridge)) what = "all";
  try {
    const r = (await bridge.request("timecode.read", { timecode: n, ...(what === "structure" ? { maxEvents: 0 } : what === "events" ? { packed: true } : what === "list" ? { packed: true, execute: true } : what === "all" ? {} : { packed: true, only: what }) }, t)) as TimecodeRead;
    if (what !== "list" || !r.packed || r.packed.noExecute) return unpackEvents(r);
    withoutExecute.add(bridge);
    return await readTimecode(bridge, n, t);
  } catch (err) {
    if (unknownOp(err)) throw new Error(NEEDS_BRIDGE);
    if (notFound(err)) return null;
    throw err;
  }
}

export function tcSlotOf(v: unknown): { source: "internal" | "selected" | "slot"; slot?: number } | null {
  const n = Number(String(v ?? "").trim());
  if (!Number.isInteger(n)) return null;
  if (n === -1) return { source: "internal" };
  if (n === -2) return { source: "selected" };
  if (n >= 0 && n <= 15) return { source: "slot", slot: n + 1 };
  return null;
}

/** The events of the sequence tracks for cueflow.ts. A Go or Goto to a cue that is gone or unreadable leads nobody knows where. */
export function flowSlots(r: TimecodeRead): FlowSlot[] {
  const target = new Map<string, number>(r.tracks.flatMap((x) => (x.target?.class === "Sequence" && !x.target.invalid && typeof x.target.no === "number" ? [[`${x.group}.${x.track}`, x.target.no] as const] : [])));
  return r.events.flatMap((e): FlowSlot[] => {
    const lane = `${e.group}.${e.track}`;
    const sequence = target.get(lane);
    if (sequence === undefined || e.raw === null) return [];
    const action = actionOf(e.token ?? e.name, e.status);
    const lost = !!e.cue && (!!e.cue.invalid || typeof e.cue.no !== "number" || (e.cue.sequence !== undefined && e.cue.sequence !== sequence));
    return [{ raw: e.raw, lane, sequence, action: lost ? null : action, cue: e.cue && !lost ? e.cue.no! / 1000 : null, own: false, changed: false, was: e }];
  });
}
/** Tracks whose stored event times do not say when the events run. */
export const shiftedTracks = (r: TimecodeRead): Set<string> =>
  new Set(r.tracks.map((x): string => `${x.group}.${x.track}`).filter((lane) => {
    const mine = r.ranges.filter((x) => `${x.group}.${x.track}` === lane);
    return mine.length !== 1 || mine.some((x) => x.rawStart !== 0 || displaySeconds(x.offset) !== 0 || Number(x.speedFactor) !== 1);
  }));
export const sequenceAddresses = (r: TimecodeRead): Map<number, string> => new Map(r.tracks.flatMap((x) => (x.target?.class === "Sequence" && typeof x.target.no === "number" && x.target.addr ? [[x.target.no, x.target.addr] as const] : [])));

/** Play reads "No" on what is switched off, and "" otherwise. */
const isOff = (play: unknown) => typeof play === "string" && /^no$/i.test(play.trim());
/** Whether a track is switched off, itself or through a time range; null when its Play could not be read. */
export function trackOff(r: TimecodeRead, tr: TimecodeRead["tracks"][number]): boolean | null {
  if (isOff(tr.play) || r.ranges.some((x) => x.group === tr.group && x.track === tr.track && isOff(x.play))) return true;
  return typeof tr.play === "string" ? false : null;
}
/** The lanes ("group.track") that are switched off: their events do not run. */
export const offLanes = (r: TimecodeRead): Set<string> => new Set(r.tracks.filter((x) => trackOff(r, x) === true).map((x) => `${x.group}.${x.track}`));

/** The show as a tool presents it: times in seconds and as timecode, actions by name, problems named. */
export function presentShow(r: TimecodeRead, fps?: Fps) {
  const problems: string[] = [];
  if (r.readErrors) problems.push(`${r.readErrors} target(s), cue(s) or child list(s) could not be read: a track shown without a target may have one, and events may be missing`);
  const tracks = r.tracks.map((tr) => {
    const evs = r.events.filter((e) => e.group === tr.group && e.track === tr.track);
    if (!tr.target) problems.push(`group ${tr.group} track ${tr.track} has no target (none assigned, or it was deleted)${evs.length ? `; its ${evs.length} event(s) do nothing` : ""}`);
    else if (tr.target.invalid) problems.push(`group ${tr.group} track ${tr.track}: its target no longer exists`);
    else if (tr.target.class !== "Sequence" && tr.target.class !== "Sound") problems.push(`group ${tr.group} track ${tr.track}: target ${tr.target.name} is a ${tr.target.class}, which this release does not model`);
    const off = trackOff(r, tr);
    if (off === null) problems.push(`group ${tr.group} track ${tr.track}: whether it is switched off could not be read`);
    const events = evs
      .map((e) => {
        const action = actionOf(e.token ?? e.name, e.status);
        if (!action) problems.push(`group ${tr.group} track ${tr.track} event ${e.index}: token ${JSON.stringify(e.token ?? e.name)} is not modelled`);
        if (action === "go" && e.cue?.invalid) problems.push(`group ${tr.group} track ${tr.track} event ${e.index}: Go to a cue that no longer exists`);
        if (action === "goto" && (!e.cue || e.cue.invalid)) problems.push(`group ${tr.group} track ${tr.track} event ${e.index}: Goto without a ${e.cue?.invalid ? "valid " : ""}cue`);
        return {
          range: e.range,
          subtrack: e.subtrack,
          index: e.index,
          seconds: e.raw === null ? null : fromRaw(e.raw),
          time: e.raw === null ? null : formatTime(e.raw, fps),
          raw: e.raw,
          action,
          token: e.token ?? e.name,
          ...(e.status ? { status: e.status } : {}),
          ...(e.cue ? { cue: e.cue.invalid ? { invalid: true } : { sequence: e.cue.sequence, cue: typeof e.cue.no === "number" ? e.cue.no / 1000 : null, name: e.cue.name } } : {}),
          ...(e.executeCommand && /^no$/i.test(e.executeCommand) ? { executeCommand: false } : {}),
        };
      })
      .sort((a, b) => (a.raw ?? 0) - (b.raw ?? 0) || a.subtrack - b.subtrack || a.index - b.index);
    return { group: tr.group, track: tr.track, name: tr.name, target: tr.target ?? null, sequence: tr.target?.class === "Sequence" ? tr.target.no ?? null : null, ...(off === null ? { play: null } : off ? { play: false } : {}), ranges: r.ranges.filter((x) => x.group === tr.group && x.track === tr.track).length, events };
  });
  if (r.truncated) problems.push(`only ${r.events.length} of ${r.eventCount} events were read`);
  const s = r.settings;
  return {
    timecode: r.no,
    name: s.Name ?? null,
    playing: r.playing ?? null,
    cursorSeconds: displaySeconds(s.Cursor),
    durationSeconds: typeof s.RawDuration === "number" ? fromRaw(s.RawDuration) : displaySeconds(s.Duration),
    source: { tcSlot: tcSlotOf(s.TCSlot), offsetTcSlot: s.OffsetTCSlot ?? null, autoStart: s.AutoStart ?? null, autoStop: s.AutoStop ?? null },
    playback: { loopMode: s.LoopMode ?? null, loopCount: s.LoopCount ?? null, switchOff: s.SwitchOff ?? null, assertPreviousEvents: s.AssertPrevEvents ?? null, restartOption: s.RestartOption ?? null },
    recording: { playbackAndRecord: s.PlaybackAndRecord ?? null, armed: "unavailable: the recording state is a console method the bridge does not call; these tools never record" },
    frameReadout: s.FrameReadout ?? null,
    locked: s.Lock === undefined ? null : String(s.Lock ?? "").trim() !== "" && !/^no$/i.test(String(s.Lock)),
    groups: r.groups,
    tracks,
    eventCount: r.eventCount,
    problems,
  };
}

interface Listing {
  total?: number;
  offset?: number;
  items?: Array<{ name?: string; index?: number; childCount?: number; fields?: Record<string, unknown> }>;
}

/**
 * A show in short: per track its target, the number of events per action and the first and last time, instead of every
 * event (a show of a few hundred events is over 100 KB). The problems are kept, cut to `maxProblems`.
 */
export function summarizeShow(show: ReturnType<typeof presentShow>, maxProblems = 20) {
  const { tracks, problems, groups: _groups, recording: _recording, ...head } = show;
  return {
    ...head,
    tracks: tracks.map(({ events, ...tr }) => {
      const actions: Record<string, number> = {};
      for (const e of events) {
        const key = e.action ?? (String(e.token ?? "").trim() ? `token ${e.token}` : "no token");
        actions[key] = (actions[key] ?? 0) + 1;
      }
      const timed = events.filter((e) => e.raw !== null);
      const at = (e: (typeof events)[number] | undefined) => (e ? { seconds: e.seconds, time: e.time } : null);
      return { ...tr, target: tr.target ? { name: tr.target.name, class: tr.target.class, ...(tr.target.invalid ? { invalid: true } : {}) } : null, events: events.length, actions, first: at(timed[0]), last: at(timed[timed.length - 1]) };
    }),
    problems: problems.slice(0, maxProblems),
    ...(problems.length > maxProblems ? { problemCount: problems.length } : {}),
    summaryNote: "without summary, every event is listed",
  };
}

export async function readTimecodes(ctx: ToolContext, raw: { timecode?: unknown; fps?: unknown; slots?: boolean; summary?: boolean; cues?: unknown; from?: unknown; until?: unknown }): Promise<unknown> {
  const bridge = ctx.bridge;
  const t = ctx.requestTimeoutMs;
  const fps = fpsOf("fps", raw.fps);
  const out: Record<string, unknown> = {};
  if (raw.summary && (raw.timecode === undefined || raw.timecode === null)) throw new ValidationError("summary needs timecode: the pool listing is already short", "summary");
  if (raw.timecode === undefined || raw.timecode === null) {
    const r = (await bridge.request("children", { ref: "DataPool.Timecodes", fields: ["Name"], limit: 1000 }, t)) as Listing;
    out.timecodes = (r.items ?? []).map((i) => ({ timecode: i.index, name: String(i.fields?.Name ?? i.name ?? ""), groups: i.childCount ?? null }));
  } else {
    const n = finiteNumber("timecode", raw.timecode, { integer: true, min: 1, max: 99999 })!;
    // Every event's own settings are shown only where every event is.
    const r = await readTimecode(bridge, n, t, raw.summary ? "events" : "list");
    if (!r) return { timecode: n, exists: false };
    const show = presentShow(r, fps);
    const v = new Validator();
    const cues = raw.cues === undefined ? undefined : new Set((raw.cues as unknown[]).map((c, i) => Number(v.check(() => cueNumber(`cues[${i}]`, c)))));
    const from = raw.from === undefined ? undefined : parseTime("from", raw.from, fps).raw;
    const until = raw.until === undefined ? undefined : parseTime("until", raw.until, fps).raw;
    if (!v.ok) throw new ValidationError(v.errors.join("; "), "cues");
    if (raw.summary && (cues || from !== undefined || until !== undefined)) throw new ValidationError("summary lists no events: leave out cues, from and until", "summary");
    if (cues || from !== undefined || until !== undefined) {
      for (const tr of show.tracks) tr.events = tr.events.filter((e) => (!cues || (e.cue !== undefined && "cue" in e.cue && typeof e.cue.cue === "number" && cues.has(e.cue.cue))) && (from === undefined || (e.raw !== null && e.raw >= from)) && (until === undefined || (e.raw !== null && e.raw <= until)));
      const found = new Set(show.tracks.flatMap((tr) => tr.events.map((e) => (e.cue && "cue" in e.cue ? e.cue.cue : null))));
      const missing = [...(cues ?? [])].filter((c) => !found.has(c));
      Object.assign(out, { listed: show.tracks.reduce((n, tr) => n + tr.events.length, 0), ...(missing.length ? { cuesWithoutEvent: missing } : {}) });
    }
    Object.assign(out, fps ? { fps } : {}, raw.summary ? summarizeShow(show) : show);
  }
  if (raw.slots) {
    const s = (await bridge.request("children", { ref: "Root.TimecodeSlots", fields: ["Name", "TimeString"], limit: 32 }, t)) as Listing;
    out.slots = (s.items ?? []).map((i) => ({ slot: i.index, name: String(i.fields?.Name ?? i.name ?? ""), time: i.fields?.TimeString ?? null }));
    out.slotsNote = "a slot shows its current time only; whether external timecode (SMPTE, MIDI, Art-Net) is being received is not readable on 2.5.1";
  }
  return out;
}

// ---------------------------------------------------------------------------
// gma3_build_timecode
// ---------------------------------------------------------------------------

const LOOP_MODES = { loop: "Loop", pause: "Pause", off: "Off" } as const;
const SWITCH_OFF = { keep: "Keep Playbacks", off: "Playbacks Off" } as const;

interface Settings {
  LoopMode?: string;
  LoopCount?: string;
  TCSlot?: string;
  SwitchOff?: string;
  AssertPrevEvents?: string;
}

export function parseSettings(raw: unknown): Settings {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object") throw new ValidationError("settings must be an object", "settings");
  const r = raw as Record<string, unknown>;
  const out: Settings = {};
  for (const k of Object.keys(r)) if (!["loop_mode", "loop_count", "tc_slot", "switch_off", "assert_previous_events"].includes(k)) throw new ValidationError(`settings.${k} is not a setting`, `settings.${k}`);
  if (r.loop_mode !== undefined) {
    if (!(String(r.loop_mode) in LOOP_MODES)) throw new ValidationError("settings.loop_mode must be loop, pause or off", "settings.loop_mode");
    out.LoopMode = LOOP_MODES[r.loop_mode as keyof typeof LOOP_MODES];
  }
  if (r.loop_count !== undefined) out.LoopCount = String(finiteNumber("settings.loop_count", r.loop_count, { integer: true, min: 0, max: 1000 }));
  if (r.tc_slot !== undefined) {
    if (r.tc_slot === "internal") out.TCSlot = "-1";
    else out.TCSlot = String(finiteNumber("settings.tc_slot", r.tc_slot, { integer: true, min: 1, max: 16 })! - 1);
  }
  if (r.switch_off !== undefined) {
    if (!(String(r.switch_off) in SWITCH_OFF)) throw new ValidationError("settings.switch_off must be keep or off", "settings.switch_off");
    out.SwitchOff = SWITCH_OFF[r.switch_off as keyof typeof SWITCH_OFF];
  }
  if (r.assert_previous_events !== undefined) {
    if (typeof r.assert_previous_events !== "boolean") throw new ValidationError("settings.assert_previous_events must be true or false", "settings.assert_previous_events");
    out.AssertPrevEvents = r.assert_previous_events ? "Yes" : "No";
  }
  return out;
}


/** Events per timecode.edit add_events request: a longer track is sent in several requests, in time order (#145). */
export const TC_EVENTS_PER_REQUEST = 100;

/** Why an existing show is not changed: only one read completely, as unlocked and as stopped is; unknown is never taken as safe. */
export function changeRefusal(b: TimecodeRead, ref: string): string | undefined {
  if (b.truncated) return `${ref} was not read completely; nothing is changed`;
  const lock = b.settings.Lock;
  if (typeof lock !== "string") return `the Lock of ${ref} could not be read; nothing is changed on a show that may be locked`;
  if (!/^(no)?$/i.test(lock.trim())) return `${ref} is locked`;
  if (typeof b.playing !== "boolean") return `whether ${ref} is playing could not be read; nothing is changed on a show that may be playing`;
  if (b.playing) return `${ref} is playing; stop it first (gma3_timecode_transport stop)`;
  return undefined;
}

/** Runs `timecode.edit`, retrying a not-ready step (the console builds children on the next frame). */
export async function edit(bridge: Gma3Bridge, args: Record<string, unknown>, t: number, name: string): Promise<StepResult> {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await bridge.request("timecode.edit", args, t);
      return { name, status: "succeeded", op: "timecode.edit", detail: res };
    } catch (err) {
      if (err instanceof BridgeError && /not-ready|does not exist \(there are/.test(err.message) && attempt < 6) {
        await sleep(80 * (attempt + 1));
        continue;
      }
      if (unknownOp(err)) return { name, status: "failed", op: "timecode.edit", error: NEEDS_BRIDGE };
      return stepFromError(name, err, { op: "timecode.edit" });
    }
  }
}

/** The console moves the end of a show to its last event a frame later (probe SB-08): how long to wait for that. */
export const LENGTH_SETTLES_MS = 60;
/** A length that does not read as wanted yet is read once more, later: a busy console takes longer than LENGTH_SETTLES_MS. */
export async function settledLength(bridge: Gma3Bridge, n: number, t: number, r: TimecodeRead, want: number): Promise<void> {
  const off = (x: unknown) => typeof x !== "number" || Math.abs(fromRaw(x) - fromRaw(want)) > 0.01;
  if (!off(r.settings.RawDuration)) return;
  await sleep(200);
  const later = await readTimecode(bridge, n, t, "structure");
  if (later) r.settings.RawDuration = later.settings.RawDuration;
}

/** Waits until the read, without events, shows `ok` (children appear a frame later). */
async function waitFor(bridge: Gma3Bridge, n: number, t: number, ok: (r: TimecodeRead) => boolean): Promise<TimecodeRead | null> {
  let r: TimecodeRead | null = null;
  for (let i = 0; i < 8; i++) {
    r = await readTimecode(bridge, n, t, "structure");
    if (r && ok(r)) return r;
    await sleep(60 * (i + 1));
  }
  return r;
}

/** A sound track of the built group: the sound, and (kept from a replaced show) how its time range read before. */
export interface SoundTrack {
  sound: number;
  kept?: { offset?: string; speedFactor?: string; name?: string; duration?: string; play?: string; rec?: string };
}

/** Seconds as the Duration property takes them: "17m23.2", "1h02m03.5". */
export function durationText(seconds: number): string {
  const total = Math.round(seconds * 1000) / 1000;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(Number((total % 60).toFixed(3)));
  return h ? `${h}h${String(m).padStart(2, "0")}m${s}` : m ? `${m}m${s}` : s;
}

/**
 * The sound tracks of a show that is about to be replaced, and why they could not be put back as they are. A sound
 * that starts later than the show, has an offset or another speed, or is cut into several time ranges is not rebuilt by
 * this tool; a field that could not be read counts as one that is set.
 */
export function soundTracksOf(r: TimecodeRead): { tracks: SoundTrack[]; problems: string[] } {
  const tracks: SoundTrack[] = [];
  const problems: string[] = [];
  for (const tr of r.tracks) {
    if (tr.target?.class !== "Sound") continue;
    const at = `the sound track ${tr.track} of track group ${tr.group}`;
    const ranges = r.ranges.filter((x) => x.group === tr.group && x.track === tr.track);
    const no = tr.target.no;
    if (typeof no !== "number" || !Number.isInteger(no) || no < 1) problems.push(`the number of the sound on ${at} could not be read`);
    else if (ranges.length !== 1) problems.push(`${at} has ${ranges.length} time ranges`);
    else {
      const { rawStart, offset, speedFactor, duration } = ranges[0];
      // The time range of a sound has no speed factor: the console does not list the property there and ignores a write
      // to it (docs/tools/timecode.md), so a missing one is normal speed, not a failed read.
      const hasSpeed = speedFactor !== undefined && speedFactor !== null;
      const unread = [typeof rawStart !== "number" ? "start" : "", displaySeconds(offset) === null || displaySeconds(offset) === undefined ? "offset" : "", hasSpeed && !/^\s*\d+(\.\d+)?\s*$/.test(String(speedFactor)) ? "speed factor" : ""].filter(Boolean);
      if (unread.length) problems.push(`the ${unread.join(", ")} of ${at} could not be read`);
      else if (rawStart !== 0) problems.push(`${at} starts at ${formatTime(rawStart!)}`);
      else if (displaySeconds(offset) !== 0) problems.push(`${at} has an offset of ${offset}`);
      else if (hasSpeed && Number(speedFactor) !== 1) problems.push(`${at} plays at speed factor ${speedFactor}`);
      else tracks.push({ sound: no, kept: { offset, speedFactor, name: tr.name, duration, play: tr.play, rec: tr.rec } });
    }
  }
  return { tracks, problems };
}

/** What the groups that go hold and the build does not bring back. */
function notRebuilt(gone: TimecodeRead): string[] {
  const out: string[] = [];
  const at = (x: { group: number; track: number }) => `track ${x.track} of group ${x.group}`;
  for (const g of gone.groups) if (g.markers) out.push(`${g.markers} marker(s) of track group ${g.group}`);
  const shifted = shiftedTracks(gone);
  for (const tr of gone.tracks) {
    if (tr.target && tr.target.class !== "Sequence" && tr.target.class !== "Sound") out.push(`${at(tr)}, which controls ${tr.target.class} ${tr.target.name ?? ""}`.trim());
    else if (tr.target?.class === "Sequence" && shifted.has(`${tr.group}.${tr.track}`)) out.push(`the time ranges (start, offset, speed) of ${at(tr)}`);
  }
  return out.length ? [`not built again: ${out.join("; ")}`] : [];
}

interface BuildArgs {
  timecode: unknown;
  sound?: unknown;
  duration?: unknown;
  mode: unknown;
  group?: unknown;
  group_name?: unknown;
  name?: unknown;
  fps?: unknown;
  settings?: unknown;
  tracks: unknown;
  allow_unpaired?: boolean;
  preview?: boolean;
  verify?: boolean;
}

export async function buildTimecode(ctx: ToolContext, raw: BuildArgs): Promise<OperationResult> {
  const op = "build_timecode";
  const v = new Validator();
  const n = v.check(() => finiteNumber("timecode", raw.timecode, { integer: true, min: 1, max: 99999 }));
  const mode = (["create", "replace", "append", "replace_group"] as const).find((m) => m === raw.mode);
  if (!mode) v.fail("mode must be create (refuses an existing show), replace (removes its track groups first), append (adds a track group) or replace_group (builds one track group again)");
  const givenGroup = raw.group === undefined ? undefined : v.check(() => finiteNumber("group", raw.group, { integer: true, min: 1, max: 999 }));
  if (raw.group !== undefined && mode !== "replace_group") v.fail("group goes with mode replace_group");
  // Without it, the same call sent again after a failed one would take the group before for the last one.
  if (raw.group === undefined && mode === "replace_group") v.fail("replace_group needs group, the number of the track group to build again (gma3_timecodes lists them)");
  const fps = v.check(() => fpsOf("fps", raw.fps));
  const settings = v.check(() => parseSettings(raw.settings)) ?? {};
  const oneLine = (x: unknown): x is string => typeof x === "string" && !!x.trim() && !/["\r\n]/.test(x);
  const name = raw.name === undefined ? undefined : oneLine(raw.name) ? raw.name : (v.fail("name must be a one-line string without quotes"), undefined);
  let groupName = raw.group_name === undefined ? undefined : oneLine(raw.group_name) ? raw.group_name : (v.fail("group_name must be a one-line string without quotes"), undefined);
  const tracks = Array.isArray(raw.tracks) && raw.tracks.length ? raw.tracks.map((tr, i) => v.check(() => parseTrack(`tracks[${i}]`, tr, fps))).filter((x): x is TrackSpec => !!x) : (v.fail("tracks must be a non-empty list"), []);
  if (Array.isArray(raw.tracks) && raw.tracks.length > 32) v.fail("at most 32 tracks per call");
  // sound: a number attaches that sound, false leaves sound out, absent keeps the replaced show's sound tracks.
  const sound = raw.sound === undefined || raw.sound === false ? raw.sound : v.check(() => finiteNumber("sound (a sound's number, or false for none)", raw.sound, { integer: true, min: 1, max: 99999 }));
  const duration = raw.duration === undefined ? undefined : v.check(() => parseTime("duration", raw.duration, fps));
  if (duration && duration.raw === 0) v.fail("duration must be longer than 0");
  const unpaired = tracks.flatMap((tr, i) => pairProblems(tr.events).map((p) => `tracks[${i}]: ${p}`));
  if (unpaired.length && raw.allow_unpaired !== true) v.fail(`${unpaired.join("; ")} (pass allow_unpaired: true to store it anyway)`);
  const target: Record<string, unknown> = { timecode: raw.timecode, mode: raw.mode };
  if (!v.ok || n === undefined || !mode) return validationFailure(op, target, v.errors);
  const ref = `Timecode ${n}`;
  target.ref = ref;
  const bridge = ctx.bridge;
  const t = ctx.requestTimeoutMs;
  const preview = raw.preview === true;
  const ordered = tracks.map((tr) => ({ ...tr, events: orderEvents(tr.events) }));
  // The track groups that go, and what is left of the show after that.
  const goes = (b: TimecodeRead, g: number) => mode === "replace" || (mode === "replace_group" && g === givenGroup);
  const only = (b: TimecodeRead, keep: (g: number) => boolean): TimecodeRead => ({ ...b, groups: b.groups.filter((x) => keep(x.group)), tracks: b.tracks.filter((x) => keep(x.group)), ranges: b.ranges.filter((x) => keep(x.group)), subtracks: b.subtracks.filter((x) => keep(x.group)), events: b.events.filter((x) => keep(x.group)) });

  // The sequences that come off because they are off in the show now.
  const carried: number[] = [];
  /**
   * What is switched off stays off unless the call says play: true: such a track may hold effects that must not fire. A
   * sequence that is new where every track was off comes off too. Returns why it cannot be known.
   */
  const carryPlay = (b: TimecodeRead): string | undefined => {
    const silent = ordered.filter((tr) => tr.play === undefined);
    if (!silent.length) return undefined;
    const had = b.tracks.filter((x) => mode === "append" || goes(b, x.group));
    if (mode !== "append") {
      // What a build that failed halfway leaves behind reads as switched on.
      const undone = had.filter((x) => !x.target || (x.target.class === "Sequence" && !b.events.some((e) => e.group === x.group && e.track === x.track)));
      if (undone.length) return `track ${undone.map((x) => `${x.track} of group ${x.group}`).join(", ")} of ${ref} has no target or no events, as after a build that failed halfway, so which tracks were switched off is not known. Give play (true or false) on every track`;
    }
    const lit = had.filter((x) => x.target?.class === "Sequence").map((x) => ({ no: x.target!.no, off: trackOff(b, x) }));
    const allOff = mode !== "append" && lit.length > 0 && lit.every((x) => x.off === true);
    for (const tr of silent) {
      const was = lit.filter((x) => x.no === tr.sequence);
      if (was.some((x) => x.off === true) || (!was.length && allOff)) { tr.play = false; carried.push(tr.sequence); }
      else if ((was.length ? was : mode === "append" ? [] : lit).some((x) => x.off === null)) return `whether the track of Sequence ${tr.sequence} is switched off could not be read; nothing was sent. Give play (true or false) on it`;
    }
    return undefined;
  };

  const body = async (): Promise<OperationResult> => {
    let before: TimecodeRead | null = null;
    const warnings: string[] = tracks.flatMap((tr, i) => cutShort(tr.events).map((x) => `tracks[${i}]: ${x}`));
    const missing: string[] = [];
    const sounds: SoundTrack[] = typeof sound === "number" ? [{ sound }] : [];
    const inspect = await runSteps([
      {
        name: "read_timecode",
        run: async () => {
          try {
            before = await readTimecode(bridge, n, t, "events");
          } catch (err) {
            return asRead(err instanceof Error && err.message === NEEDS_BRIDGE ? { name: "read_timecode", status: "failed", error: NEEDS_BRIDGE } : stepFromError("read_timecode", err, { op: "timecode.read" }));
          }
          const b = before as TimecodeRead | null;
          if (mode === "create" && b) return asRead({ name: "read_timecode", status: "failed", error: `${ref} already exists (${b.groups.length} track group(s), ${b.eventCount} event(s)); use mode replace or append (or replace_group for its last track group)` });
          if (mode !== "create" && !b) return asRead({ name: "read_timecode", status: "failed", error: `${ref} does not exist; use mode create` });
          if (b) {
            const refusal = changeRefusal(b, ref);
            if (refusal) return asRead({ name: "read_timecode", status: "failed", error: refusal });
            // Groups are addressed by their position: only the last one can go without moving another.
            if (mode === "replace_group" && !b.groups.length) return asRead({ name: "read_timecode", status: "failed", error: `${ref} has no track group; use mode append` });
            if (mode === "replace_group" && givenGroup !== b.groups.length) return asRead({ name: "read_timecode", status: "failed", error: givenGroup! > b.groups.length ? `${ref} has no track group ${givenGroup} (it has ${b.groups.length}); mode append builds a new one` : `only the last track group of ${ref} (${b.groups.length}) can be replaced, not group ${givenGroup}; use gma3_edit_timecode for events in it` });
            if (mode === "replace_group") {
              if (b.readErrors) return asRead({ name: "read_timecode", status: "failed", error: `${b.readErrors} target(s), cue(s) or child list(s) of ${ref} could not be read, so what the group holds is not known` });
              // What the old group had stays unless the call says otherwise: its name, and which sequences are switched off.
              const old = b.groups[b.groups.length - 1].name;
              if (groupName === undefined && oneLine(old)) groupName = old;
            }
            const refusedPlay = carryPlay(b);
            if (refusedPlay) return asRead({ name: "read_timecode", status: "failed", error: refusedPlay });
            if (mode !== "append") warnings.push(...notRebuilt(only(b, (g) => goes(b, g))));
            if ((mode === "replace" || mode === "replace_group") && sound === undefined) {
              // Unreadable targets could be sounds: they would be deleted with their group and not come back.
              if (b.readErrors) return asRead({ name: "read_timecode", status: "failed", error: `${b.readErrors} target(s) or child list(s) of ${ref} could not be read, so a sound track cannot be ruled out; replace would remove it. Give sound (its number, or false for none)` });
              const kept = soundTracksOf(only(b, (g) => goes(b, g)));
              if (kept.problems.length) return asRead({ name: "read_timecode", status: "failed", error: `${kept.problems.join("; ")}: replace cannot put it back as it is; nothing was sent. Give sound (its number: attached from the start of the show; or false to leave it out)` });
              if (kept.tracks.length && !duration && typeof b.settings.RawDuration !== "number") return asRead({ name: "read_timecode", status: "failed", error: `the length of ${ref} could not be read, so replace could not keep it; nothing was sent. Give duration (the length of the song)` });
              sounds.push(...kept.tracks);
            }
          }
          return asRead({ name: "read_timecode", status: "succeeded", op: "timecode.read", detail: b ? { groups: b.groups.length, events: b.eventCount } : { exists: false } });
        },
      },
      {
        name: "check_targets",
        run: async () => {
          const refs = new Set<string>();
          for (const tr of ordered) {
            refs.add(`Sequence ${tr.sequence}`);
            for (const e of tr.events) if (e.cue) refs.add(e.cue);
          }
          for (const x of sounds) refs.add(`Sound ${x.sound}`);
          for (const { ref: r, found } of await existsMany(bridge, [...refs], t)) {
            if (found.exists === "unknown") return asRead({ name: "check_targets", status: "failed", error: `${r} could not be checked: ${found.error}` });
            if (!found.exists) missing.push(r);
          }
          return asRead(missing.length ? { name: "check_targets", status: "failed", error: `not in the show: ${missing.join(", ")}` } : { name: "check_targets", status: "succeeded", detail: [...refs] });
        },
      },
    ]);
    // Go or Goto per cue event; where it cannot be decided Goto (as parsed), which always gives the whole look.
    if (inspect.outcome === "succeeded") {
      const show = before as TimecodeRead | null;
      const old = show && only(show, (g) => !goes(show, g));
      const stays = old ? flowSlots(old) : [];
      const first = (old?.groups.length ?? 0) + 1;
      const made = ordered.flatMap((tr, i) => tr.events.map((e): FlowSlot => ({ raw: e.raw, lane: `${first}.${i + 1}`, sequence: tr.sequence, action: e.auto ? "auto" : e.action, cue: e.cueNo ?? null, own: true, changed: true, ...(e.auto ? { put: (a: "go" | "goto") => void (e.action = a) } : {}) })));
      // Switched off tracks do not run: the others are judged without them, and they themselves as if switched on.
      const off = new Set([...(old ? offLanes(old) : []), ...ordered.flatMap((tr, i) => (tr.play === false ? [`${first}.${i + 1}`] : []))]);
      const judge = async (slots: FlowSlot[], was: FlowSlot[], about?: ReadonlySet<string>) => {
        const flow = await decideFlow(bridge, { slots, before: was, about, shifted: old ? shiftedTracks(old) : new Set(), addresses: old ? sequenceAddresses(old) : new Map() }, t);
        warnings.push(...[...flow.warnings, ...flow.undecided.map((x) => `${x}: auto became goto`)].filter((x) => !warnings.includes(x)));
      };
      const runs = (x: FlowSlot) => !off.has(x.lane);
      if (made.some(runs)) await judge([...stays, ...made].filter(runs), stays.filter(runs));
      if (!made.every(runs)) {
        const actions = new Map(ordered.flatMap((tr, i) => tr.events.map((e, k) => [`${i}.${k}`, e] as const)));
        let at = 0;
        const now = ordered.flatMap((tr, i) => tr.events.map((_, k) => { const x = made[at++]; return runs(x) ? { ...x, action: actions.get(`${i}.${k}`)!.action, own: false, changed: false, put: undefined } : x; }));
        await judge([...stays, ...now], stays, made.some(runs) ? off : undefined);
      }
    }
    const plan = ordered.map((tr, i) => ({ track: i + 1, sequence: tr.sequence, ...(tr.play === false ? { play: false } : {}), events: tr.events.map((e) => ({ at: formatTime(e.raw, fps), seconds: fromRaw(e.raw), action: e.action, ...(e.cueNo !== undefined ? { cue: e.cueNo } : {}) })) }));
    const shared = sameTimeAcrossTracks(ordered);
    if (shared.length) warnings.push(`events of different tracks share a time (${shared.slice(0, 4).join("; ")}): the console's order across tracks is not defined by this tool`);
    if (unpaired.length) warnings.push(`unpaired press/release accepted: ${unpaired.join("; ")}`);
    const asserts = settings.AssertPrevEvents ?? (before as TimecodeRead | null)?.settings.AssertPrevEvents;
    if (asserts === "No" && ordered.some((tr) => tr.events.some((e) => e.action === "go" && e.cueNo !== undefined))) warnings.push(ASSERT_WARNING);
    const staying = ((x: TimecodeRead | null) => (x ? only(x, (g) => !goes(x, g)).events : []))(before as TimecodeRead | null);
    const lastRaw = Math.max(0, ...ordered.flatMap((tr) => tr.events.map((e) => e.raw)), ...(mode === "replace_group" ? staying.map((e) => e.raw ?? 0) : []));
    const extra: Record<string, unknown> = { plan, ...(sounds.length ? { sounds: sounds.map((x, i) => ({ track: ordered.length + i + 1, sound: x.sound, ...(x.kept ? { kept: true } : {}) })) } : {}), rounding: "times are rounded to the console's resolution, 1/16777216 s; events at the same time keep the order given" };
    if (inspect.outcome !== "succeeded") return buildResult({ operation: op, target, steps: inspect.steps, warnings, summary: `${op} was not performed; nothing was sent: ${inspect.steps.find((s) => s.status !== "succeeded")?.error}`, extra });
    const b = before as TimecodeRead | null;
    const replaces = mode === "replace" || mode === "replace_group";
    const base = mode === "append" ? b!.groups.length : mode === "replace_group" ? b!.groups.length - 1 : 0;
    const group = base + 1;
    // Without a duration a show ends at its last event. A replaced show keeps a length of its own (longer than its last
    // event) unless its sound is taken out; a length that only followed the old events follows the new ones.
    const oldRaw = typeof b?.settings.RawDuration === "number" ? b.settings.RawDuration : 0;
    const oldLast = Math.max(0, ...(b?.events ?? []).map((e) => e.raw ?? 0));
    const ownLength = replaces && fromRaw(oldRaw) - fromRaw(oldLast) > 0.01;
    const hadSound = !!b?.tracks.some((tr) => goes(b, tr.group) && tr.target?.class === "Sound");
    const muted = sound === false && (mode === "replace" || hadSound);
    const keepLength = !duration && ownLength && !muted && oldRaw > lastRaw;
    const wantDuration = duration?.raw ?? (keepLength ? oldRaw : undefined);
    if (wantDuration !== undefined) extra.duration = { seconds: fromRaw(wantDuration), time: formatTime(wantDuration, fps), ...(keepLength ? { kept: true } : {}) };
    if (!duration && ownLength && muted) warnings.push(`the show was ${formatTime(oldRaw, fps)} long; the console keeps a length that was set, so it stays that long without its sound: give duration for another length`);
    if (replaces && !duration && typeof b?.settings.RawDuration !== "number") warnings.push(`the length of ${ref} could not be read; a length that was set stays, otherwise the show ends at its last event`);
    if (duration && duration.raw < lastRaw) warnings.push(`the duration ${formatTime(duration.raw, fps)} is before the last event at ${formatTime(lastRaw, fps)}`);
    if (typeof sound === "number" && wantDuration === undefined) warnings.push("no duration given: the show may end at its last event, before the sound does; give duration (the length of the song)");
    if (replaces && sound === false && hadSound) warnings.push("the sound track the show had is removed (sound: false)");
    if (carried.length) extra.keptOff = carried;
    const keptOff = `Sequence ${carried.join(", ")}: switched off, as in the show before (play: true builds a track switched on)`;
    if (preview && carried.length) warnings.push(keptOff);
    if (preview) return buildResult({ operation: op, target, steps: inspect.steps, warnings, summary: `Preview only; nothing was sent. ${mode} ${ref}: track group ${group} with ${ordered.length} track(s)${sounds.length ? ` and ${sounds.length} sound track(s)` : ""}; the show is never played or recorded.`, extra: { ...extra, preview: true } });

    const steps: StepResult[] = [...inspect.steps];
    const push = (s: StepResult) => (steps.push(s), s.status === "succeeded");
    let ok = true;
    if (mode === "create") ok = push(await commandStep(bridge, "create", `Store ${ref} /NoConfirmation`, t));
    if (ok && replaces) for (let g = b!.groups.length; g > base && ok; g--) ok = push(await commandStep(bridge, `remove_group_${g}`, `Delete ${ref}.${g} /NoConfirmation`, t));
    if (ok && replaces) {
      const cleared = await waitFor(bridge, n, t, (r) => r.groups.length === base);
      ok = push(cleared && cleared.groups.length === base ? asRead({ name: "check_cleared", status: "succeeded" }) : asRead({ name: "check_cleared", status: "failed", error: `${ref} still has ${cleared?.groups.length ?? "?"} track group(s) after removing them` }));
    }
    if (ok && name !== undefined) ok = push(await setStep(ctx, "name", ref, "Name", name));
    for (const [prop, value] of Object.entries(settings)) if (ok) ok = push(await setStep(ctx, `setting_${prop}`, ref, prop, value));
    if (ok) ok = push(await edit(bridge, { timecode: n, action: "add_group" }, t, "add_group"));
    if (ok) {
      const r = await waitFor(bridge, n, t, (x) => x.tracks.filter((tr) => tr.group === group).length >= 1);
      ok = push(r && r.tracks.some((tr) => tr.group === group) ? asRead({ name: "wait_group", status: "succeeded" }) : asRead({ name: "wait_group", status: "failed", error: `track group ${group} did not appear with its first track` }));
    }
    if (ok && groupName !== undefined) ok = push(await setStep(ctx, "group_name", `${ref}.${group}`, "Name", groupName));
    for (let i = 2; i <= ordered.length + sounds.length && ok; i++) {
      ok = push(await edit(bridge, { timecode: n, action: "add_track", group }, t, `add_track_${i}`));
      if (ok) {
        const r = await waitFor(bridge, n, t, (x) => x.ranges.some((rg) => rg.group === group && rg.track === i));
        ok = push(r && r.ranges.some((rg) => rg.group === group && rg.track === i) ? asRead({ name: `wait_track_${i}`, status: "succeeded" }) : asRead({ name: `wait_track_${i}`, status: "failed", error: `track ${i} did not appear with its time range` }));
      }
    }
    // Off before the events: a track that is to stay off never holds events while it is on.
    for (const [i, tr] of ordered.entries()) {
      if (ok) ok = push(await edit(bridge, { timecode: n, action: "set_target", group, track: i + 1, target: `Sequence ${tr.sequence}` }, t, `target_${i + 1}`));
      if (ok && tr.play === false) ok = push(await setStep(ctx, `play_off_${i + 1}`, `${ref}.${group}.${i + 1}`, "Play", "No"));
    }
    // The bridge's set_target takes sequences only; Assign does it for a sound (tracks count from 1, the marker track aside).
    for (const [i, x] of sounds.entries()) if (ok) ok = push(await commandStep(bridge, `sound_${ordered.length + i + 1}`, `Assign Sound ${x.sound} At ${ref}.${group}.${ordered.length + i + 1}`, t));
    const progress = progressSteps(ordered.length);
    try {
      for (const [i, tr] of ordered.entries()) {
        if (!ok) break;
        const events = tr.events.map((e) => ({ raw: e.raw, token: ACTIONS[e.action].token, ...("status" in ACTIONS[e.action] ? { status: (ACTIONS[e.action] as { status: string }).status } : {}), ...(e.cue ? { cue: e.cue } : {}) }));
        // At most TC_EVENTS_PER_REQUEST events per request (#145): each chunk appends to the track's command subtrack in
        // time order, so a long track never holds the bridge (and the client) in one request.
        const chunks = Math.ceil(events.length / TC_EVENTS_PER_REQUEST);
        for (let k = 0; k < chunks && ok; k++) {
          const part = events.slice(k * TC_EVENTS_PER_REQUEST, (k + 1) * TC_EVENTS_PER_REQUEST);
          ok = push(await edit(bridge, { timecode: n, action: "add_events", group, track: i + 1, range: 1, events: part }, t, chunks === 1 ? `events_${i + 1}` : `events_${i + 1}.${k + 1}`));
        }
        progress.step(`build_timecode: track ${i + 1} of ${ordered.length} (Sequence ${tr.sequence}, ${events.length} event(s))`);
      }
    } finally {
      progress.end();
    }

    // After the events: they move the end of the show.
    if (ok && wantDuration !== undefined) {
      // The console moves the end to the last event a frame later (probe SB-08): set after that, and read after it could move again.
      await sleep(LENGTH_SETTLES_MS);
      ok = push(await commandStep(bridge, "duration", `Set ${ref} Property "Duration" "${durationText(fromRaw(wantDuration))}"`, t));
      if (ok && raw.verify !== false) await sleep(LENGTH_SETTLES_MS);
    }
    // Only a removal that happened, or may have, can have taken something away.
    const removals = steps.filter((s) => s.name.startsWith("remove_group_") && (s.status === "succeeded" || s.status === "unknown"));
    const may = removals.length > 0 && removals.every((s) => s.status === "unknown") ? "may be gone" : "are NOT back";
    const lost = removals.length ? sounds.filter((x, i) => x.kept && !steps.some((s) => s.name === `sound_${ordered.length + i + 1}` && s.status === "succeeded")) : [];
    if (ok && carried.length) warnings.push(keptOff);
    if (!ok && (removals.length || steps.some((s) => s.name === "add_group" && s.status !== "failed"))) {
      const off = ordered.filter((tr) => tr.play === false).map((tr) => tr.sequence);
      const part = steps.some((s) => s.name === "add_group" && s.status !== "failed");
      if (removals.length) warnings.push(`${removals.length === 1 ? "track group" : "the track groups"} ${removals.map((s) => s.name.replace("remove_group_", "")).reverse().join(", ")} of before ${removals.every((s) => s.status === "unknown") ? "may be" : removals.length === 1 ? "is" : "are"} deleted`);
      warnings.push(`${part ? `track group ${group} is only partly built` : `track group ${group} is not built`}: read the show (gma3_timecodes) before the next build${removals.length ? "; where the group is missing, use mode append" : ""}${off.length ? `. Give play: false for Sequence ${off.join(", ")} then: it was to be switched off, and the show may no longer say so` : ""}`);
    }
    if (lost.length) {
      warnings.push(`the sound track(s) the show had ${may}: ${lost.map((x) => `Sound ${x.sound}`).join(", ")} (length ${formatTime(oldRaw, fps)}); build again with sound and duration`);
      extra.sounds = (extra.sounds as Array<Record<string, unknown>>).map((x, i) => (lost.includes(sounds[i]) ? { track: x.track, sound: x.sound, lost: true } : x));
    }
    if (wantDuration !== undefined && !steps.some((s) => s.name === "duration" && s.status === "succeeded")) {
      extra.duration = { seconds: fromRaw(wantDuration), time: formatTime(wantDuration, fps), set: false };
      if (removals.length && !lost.length) warnings.push(`the length ${formatTime(wantDuration, fps)} was NOT set${keepLength ? " again (the show had it before)" : ""}: the show may end at its last event; build again with duration`);
    }

    let verification: Verification = notRequested();
    let after: TimecodeRead | null = null;
    if (raw.verify !== false && ok) {
      try {
        // Beside earlier groups only the new one is read, one position further than asked for, and the others are counted.
        const mine = Object.fromEntries(ordered.map((tr, i) => [`${group}.${i + 1}.1.1`, Array.from({ length: tr.events.length + 1 }, (_, k) => k + 1)]));
        after = await readTimecode(bridge, n, t, base && b ? mine : "events");
        const counted = after?.only === true;
        if (after && wantDuration !== undefined) await settledLength(bridge, n, t, after, wantDuration);
        steps.push(asRead({ name: "read_back", status: "succeeded", op: "timecode.read" }));
        const problems = after ? compareShow(after, b, mode, group, ordered, sounds) : [`${ref} does not exist after the build`];
        // For the summary of the show: what was there before and still has the same number of events.
        if (after?.only && b) after = { ...after, events: [...b.events.filter((e) => e.group < group), ...after.events] };
        if (after) warnings.push(...keptDifferences(after, group, ordered.length, sounds));
        if (name !== undefined && after && after.settings.Name !== name) problems.push(`the show is named ${JSON.stringify(after.settings.Name)}`);
        const named = after?.groups.find((x) => x.group === group)?.name;
        if (groupName !== undefined && after && named !== groupName) problems.push(`track group ${group} is named ${JSON.stringify(named ?? null)}, not ${JSON.stringify(groupName)}`);
        if (wantDuration !== undefined && after) {
          const got = after.settings.RawDuration;
          if (typeof got !== "number" || Math.abs(fromRaw(got) - fromRaw(wantDuration)) > 0.01) problems.push(`the duration reads ${typeof got === "number" ? formatTime(got, fps) : "nothing"}, not ${formatTime(wantDuration, fps)}`);
        }
        const checked = `track group ${group} of ${ref}: every track's target${ordered.some((x) => x.play === false) ? " (and that it is switched off where asked)" : ""} and every event's time (exact), action, press/release state and cue, in time order${sounds.length ? ", the sound track(s)" : ""}${wantDuration !== undefined ? ", the duration" : ""}${base ? counted ? ", and that the earlier groups have the tracks, targets and number of events they had" : ", and the earlier groups unchanged" : ""}`;
        verification = problems.length ? { status: "mismatched", checked, detail: problems.slice(0, 12).join("; ") } : { status: "matched", checked };
      } catch (err) {
        steps.push(asRead(stepFromError("read_back", err, { op: "timecode.read" })));
        verification = unavailable("the show could not be read back");
      }
    }
    return buildResult({ operation: op, target, steps, verification, warnings, extra: { ...extra, played: false, recorded: false, group, ...(after ? { show: presentShow(after, fps) } : {}) } });
  };
  return preview ? body() : ctx.mutations.run(body);
}

function sameTimeAcrossTracks(tracks: TrackSpec[]): string[] {
  const at = new Map<number, Set<number>>();
  tracks.forEach((tr, i) => tr.events.forEach((e) => at.set(e.raw, (at.get(e.raw) ?? new Set()).add(i))));
  return [...at].filter(([, s]) => s.size > 1).map(([raw, s]) => `${formatTime(raw)} on tracks ${[...s].map((i) => i + 1).join(", ")}`);
}

/** What a kept sound track read before and reads otherwise now, apart from what compareShow checks: said, not restored. */
function keptDifferences(after: TimecodeRead, group: number, before: number, sounds: SoundTrack[]): string[] {
  return sounds.flatMap((x, i) => {
    const n = before + i + 1;
    const tr = after.tracks.find((y) => y.group === group && y.track === n);
    const range = after.ranges.find((y) => y.group === group && y.track === n);
    const now: Record<string, string | undefined> = { name: tr?.name, play: tr?.play, rec: tr?.rec, duration: range?.duration };
    const diff = (["name", "play", "rec", "duration"] as const).filter((k) => x.kept?.[k] !== undefined && x.kept[k] !== now[k]);
    return diff.length ? [`sound track ${n} was built new and differs from before: ${diff.map((k) => `${k === "duration" ? "length of its time range" : k} ${JSON.stringify(now[k] ?? null)}, was ${JSON.stringify(x.kept![k])}`).join("; ")}`] : [];
  });
}

/** The built group against the request; earlier groups against the read before (append). */
export function compareShow(after: TimecodeRead, before: TimecodeRead | null, mode: string, group: number, tracks: TrackSpec[], sounds: SoundTrack[] = []): string[] {
  const out: string[] = [];
  if (after.truncated) out.push(`only ${after.events.length} of ${after.eventCount} events were read back`);
  if (after.only) {
    // What is stored elsewhere in the new group than where the events were read.
    for (const x of after.subtracks) if (x.group === group && (x.range !== 1 || x.subtrack !== 1) && Number(x.count ?? 0) > 0) out.push(`track ${x.track} has ${x.count} event(s) in a place of their own`);
  }
  if (after.groups.length !== group) out.push(`${after.groups.length} track group(s), ${group} expected`);
  const built = after.tracks.filter((tr) => tr.group === group);
  const expected = tracks.length + sounds.length;
  if (built.length !== expected) out.push(`track group ${group} has ${built.length} track(s), ${expected} expected`);
  sounds.forEach((want, i) => {
    const n = tracks.length + i + 1;
    const tr = built.find((x) => x.track === n);
    if (!tr) return;
    if (tr.target?.class !== "Sound" || tr.target.no !== want.sound) out.push(`track ${n} targets ${tr.target ? `${tr.target.class} ${tr.target.no}` : "nothing"}, not Sound ${want.sound}`);
    // A kept track is rebuilt, not copied: what its time range had set must read the same.
    const range = after.ranges.find((x) => x.group === group && x.track === n);
    for (const k of ["offset", "speedFactor"] as const) if (want.kept?.[k] !== undefined && range?.[k] !== want.kept[k]) out.push(`the ${k} of sound track ${n} reads ${JSON.stringify(range?.[k] ?? null)}, it was ${JSON.stringify(want.kept[k])}`);
  });
  tracks.forEach((want, i) => {
    const tr = built.find((x) => x.track === i + 1);
    if (!tr) return;
    if (tr.target?.class !== "Sequence" || tr.target.no !== want.sequence) out.push(`track ${i + 1} targets ${tr.target ? `${tr.target.class} ${tr.target.no}` : "nothing"}, not Sequence ${want.sequence}`);
    const off = trackOff(after, tr);
    if (want.play === false && off !== true) out.push(`track ${i + 1} (Sequence ${want.sequence}) ${off === null ? "should be switched off, which could not be read" : "is switched ON, it should be off"}`);
    if (want.play === true && off !== false) out.push(`track ${i + 1} (Sequence ${want.sequence}) ${off === null ? "should be switched on, which could not be read" : "is switched off, it should be on"}`);
    const got = after.events.filter((e) => e.group === group && e.track === i + 1).sort((a, b) => a.subtrack - b.subtrack || a.index - b.index);
    if (got.length !== want.events.length) out.push(`track ${i + 1} has ${got.length} event(s), ${want.events.length} expected`);
    want.events.forEach((w, k) => {
      const g = got[k];
      if (!g) return;
      const a = actionOf(g.token ?? g.name, g.status);
      const L = `track ${i + 1} event ${k + 1}`;
      if (g.raw !== w.raw) out.push(`${L} is at ${g.raw === null ? "?" : formatTime(g.raw)}, not ${formatTime(w.raw)}`);
      if (a !== w.action) out.push(`${L} is ${a ?? JSON.stringify(g.token ?? g.name)}, not ${w.action}`);
      if (w.cueNo !== undefined && (!g.cue || g.cue.invalid || g.cue.sequence !== want.sequence || g.cue.no !== Math.round(w.cueNo * 1000))) out.push(`${L} goes to ${g.cue?.no !== undefined ? `cue ${g.cue.no / 1000} of sequence ${g.cue.sequence}` : "no cue"}, not cue ${w.cueNo}`);
    });
  });
  if ((mode === "append" || mode === "replace_group") && before) {
    const counts = (r: TimecodeRead, g: number) => r.subtracks.filter((x) => x.group === g).map((x) => [x.track, x.range, x.subtrack, x.count ?? null]);
    const sig = (r: TimecodeRead, g: number) => JSON.stringify(after.only ? { t: r.tracks.filter((x) => x.group === g).map((x) => [x.track, x.target?.addr ?? null, trackOff(r, x)]), n: r.groups.find((x) => x.group === g)?.name ?? null, c: counts(r, g) } : { t: r.tracks.filter((x) => x.group === g).map((x) => [x.track, x.target?.addr ?? null, trackOff(r, x)]), n: r.groups.find((x) => x.group === g)?.name ?? null, e: r.events.filter((x) => x.group === g).map((x) => [x.track, x.range, x.subtrack, x.index, x.raw, x.token, x.status ?? null, x.cue?.addr ?? null]) });
    for (const g of before.groups) if (g.group < group && sig(after, g.group) !== sig(before, g.group)) out.push(`track group ${g.group}, which existed before, changed`);
  }
  return out;
}

async function setStep(ctx: ToolContext, name: string, ref: string, property: string, value: string): Promise<StepResult> {
  return requestStep(ctx.bridge, name, "set", { ref, property, value }, (res) => {
    const got = String((res as { value?: unknown } | null)?.value ?? "").trim();
    // Times read back as text with two decimals ("2.20"): compared as seconds.
    const same = property === "Cursor" ? Math.abs((displaySeconds(got) ?? NaN) - Number(value)) <= 0.006 : got.toLowerCase() === value.toLowerCase();
    return same
      ? { name, status: "succeeded", op: "set", detail: { ref, property, value: got } }
      : { name, status: "failed", op: "set", detail: { ref, property, sent: value, readBack: got }, error: `the console did not apply ${property}=${JSON.stringify(value)} on ${ref}: it reads ${JSON.stringify(got)}` };
  }, ctx.requestTimeoutMs);
}

// ---------------------------------------------------------------------------
// gma3_timecode_transport
// ---------------------------------------------------------------------------

interface SeqState {
  cue: number | null;
  active: boolean | null;
}

interface Sample {
  ms: number;
  /** How long the sample's reads took: the cursor is read first, so a change can carry a cursor up to this much early. */
  durMs?: number;
  cursor: number | null;
  playing: boolean | null;
  sequences: Record<number, SeqState>;
}

/** The predicted effect of an event on its sequence, where it is predictable. */
function predict(action: Action | null, cue: number | null, state: SeqState, cues: number[]): SeqState | null {
  if (action === "goto" && cue !== null) return { cue, active: true };
  if (action === "off") return { cue: state.cue, active: false };
  if (action === "go" && cue !== null) return { cue, active: true };
  if (action === "go") {
    if (!state.active) return { cue: cues[0] ?? null, active: true };
    const i = state.cue === null ? -1 : cues.indexOf(state.cue);
    return i >= 0 && i + 1 < cues.length ? { cue: cues[i + 1], active: true } : null; // the end of a sequence depends on Wrap Around
  }
  if (action === "flash_press" || action === "temp_press") return { cue: state.active ? state.cue : cues[0] ?? null, active: true };
  if (action === "flash_release" || action === "temp_release") return null; // depends on whether it ran before the press
  return null;
}

interface TransportArgs {
  timecode: unknown;
  action: unknown;
  to?: unknown;
  fps?: unknown;
  observe_seconds?: unknown;
  interval_ms?: unknown;
}

export async function timecodeTransport(ctx: ToolContext, raw: TransportArgs): Promise<OperationResult> {
  const op = "timecode_transport";
  const v = new Validator();
  const n = v.check(() => finiteNumber("timecode", raw.timecode, { integer: true, min: 1, max: 99999 }));
  const action = (["play", "stop", "rewind", "seek"] as const).find((a) => a === raw.action);
  if (!action) v.fail("action must be play (Go), stop (Off), rewind (Top) or seek (to a time); recording is not offered");
  const fps = v.check(() => fpsOf("fps", raw.fps));
  const to = action === "seek" ? v.check(() => parseTime("to", raw.to, fps)) : undefined;
  if (action !== "seek" && raw.to !== undefined) v.fail("to is for seek only");
  const seconds = v.check(() => finiteNumber("observe_seconds", raw.observe_seconds, { min: 0, max: 60, optional: true })) ?? (action === "play" ? 5 : 0.5);
  const intervalMs = v.check(() => finiteNumber("interval_ms", raw.interval_ms, { min: 20, max: 1000, optional: true })) ?? 40;
  const target: Record<string, unknown> = { timecode: raw.timecode, action: raw.action };
  if (!v.ok || n === undefined || !action) return validationFailure(op, target, v.errors);
  const ref = `Timecode ${n}`;
  target.ref = ref;
  const bridge = ctx.bridge;
  const t = ctx.requestTimeoutMs;

  return ctx.mutations.run(async () => {
    let show: TimecodeRead | null = null;
    const inspect = await runSteps([
      {
        name: "read_timecode",
        run: async () => {
          try {
            show = await readTimecode(bridge, n, t, "events");
          } catch (err) {
            return asRead(err instanceof Error && err.message === NEEDS_BRIDGE ? { name: "read_timecode", status: "failed", error: NEEDS_BRIDGE } : stepFromError("read_timecode", err, { op: "timecode.read" }));
          }
          return asRead(show ? { name: "read_timecode", status: "succeeded", op: "timecode.read", detail: { playing: (show as TimecodeRead).playing, events: (show as TimecodeRead).eventCount } } : { name: "read_timecode", status: "failed", error: `${ref} does not exist` });
        },
      },
    ]);
    if (inspect.outcome !== "succeeded" || !show) return buildResult({ operation: op, target, steps: inspect.steps, summary: `${op} was not performed; nothing was sent: ${inspect.steps[0].error}` });
    const sh = show as TimecodeRead;
    const presented = presentShow(sh, fps);
    const warnings = [...presented.problems];
    const seqs = [...new Set(presented.tracks.map((tr) => tr.sequence).filter((x): x is number => typeof x === "number"))];
    // Each target's cue list maps the CurrentCue handle to its number.
    const cueLists = new Map<number, Array<{ addr?: string; no: number }>>();
    for (const s of seqs) {
      const k = (await bridge.request("children", { ref: `Sequence ${s}`, fields: ["No"], asText: false, limit: 10000 }, t).catch(() => null)) as { items?: Array<{ addr?: string; fields?: Record<string, unknown> }> } | null;
      cueLists.set(s, (k?.items ?? []).map((c) => ({ addr: c.addr, no: typeof c.fields?.No === "number" ? (c.fields.No as number) / 1000 : NaN })).filter((c) => c.no > 0));
    }
    const sample = async (t0: number): Promise<Sample> => {
      // Timed from before the cursor request: the skew is everything between reading the cursor and the last sequence.
      const start = Date.now();
      const o = (await bridge.request("objects", { ref, fields: ["Cursor"], limit: 1 }, t).catch(() => null)) as Listing | null;
      const p = (await bridge.request("object", { ref, properties: false }, t).catch(() => null)) as { hasActivePlayback?: boolean } | null;
      const out: Sample = { ms: start - t0, cursor: displaySeconds(o?.items?.[0]?.fields?.Cursor), playing: typeof p?.hasActivePlayback === "boolean" ? p.hasActivePlayback : null, sequences: {} };
      for (const s of seqs) {
        const r = (await bridge.request("objects", { ref: `Sequence ${s}`, fields: ["CurrentCue"], asText: false, limit: 1 }, t).catch(() => null)) as Listing | null;
        const q = (await bridge.request("object", { ref: `Sequence ${s}`, properties: false }, t).catch(() => null)) as { hasActivePlayback?: boolean } | null;
        const item = r?.items?.[0];
        const cur = item?.fields && !Array.isArray(item.fields) ? (item.fields.CurrentCue as { addr?: string } | undefined) : undefined;
        out.sequences[s] = { cue: !item ? null : cur?.addr ? cueLists.get(s)?.find((c) => c.addr === cur.addr)?.no ?? null : null, active: typeof q?.hasActivePlayback === "boolean" ? q.hasActivePlayback : null };
      }
      out.durMs = Date.now() - start;
      return out;
    };
    const t0 = Date.now();
    const first = await sample(t0);
    const command = action === "play" ? `Go ${ref}` : action === "stop" ? `Off ${ref}` : action === "rewind" ? `Top ${ref}` : undefined;
    const s = command ? await commandStep(bridge, action, command, t) : await setStep(ctx, "seek", ref, "Cursor", String(Math.round(to!.seconds * 1000) / 1000));
    const steps = [...inspect.steps, s];
    const samples: Sample[] = [first];
    let unread = 0;
    if (s.status === "succeeded" && seconds > 0) {
      while (Date.now() - t0 < seconds * 1000) {
        const x = await sample(t0);
        if (x.cursor === null) unread++;
        samples.push(x);
        if (action === "play" && x.playing === false && samples.length > 3) break; // the show stopped (LoopMode Off)
        await sleep(intervalMs);
      }
    }
    // The cue changes seen, per sequence.
    const changes: Change[] = [];
    for (const sq of seqs) {
      let prev = first.sequences[sq];
      for (const x of samples.slice(1)) {
        const st = x.sequences[sq];
        if (st && (st.cue !== prev?.cue || st.active !== prev?.active)) changes.push({ ms: x.ms, cursor: x.cursor, sequence: sq, ...st });
        if (st) prev = st;
      }
    }
    changes.sort((a, b) => a.ms - b.ms);
    // The events the cursor crossed, in time order, with what each should have done.
    const startCursor = samples.find((x) => x.cursor !== null)?.cursor ?? null;
    const endCursor = [...samples].reverse().find((x) => x.cursor !== null)?.cursor ?? null;
    let crossed: CrossedEvent[] = [];
    let verification: Verification = notRequested();
    if (action === "play" && startCursor !== null && endCursor !== null && endCursor >= startCursor) {
      const evs = presented.tracks
        .flatMap((tr) => tr.events.map((e) => ({ seconds: e.seconds!, time: e.time!, sequence: tr.sequence, action: e.action, cue: (e.cue as { cue?: number } | undefined)?.cue ?? null })))
        .filter((e) => e.seconds !== null && e.seconds > startCursor - 1e-6 && e.seconds <= endCursor + 1e-6);
      // The read skew: the slowest sample, plus a frame and the cursor's two-decimal text.
      const skew = Math.max(0, ...samples.map((x) => x.durMs ?? 0)) / 1000 + 0.05;
      const m = matchEvents({ events: evs, changes, initial: new Map(seqs.map((sq) => [sq, first.sequences[sq]])), cues: new Map([...cueLists].map(([k, v]) => [k, v.map((c) => c.no)])), skew });
      crossed = m.events;
      const checked = `the ${evs.length} event(s) between cursor ${startCursor.toFixed(2)} s and ${endCursor.toFixed(2)} s against each target sequence's observed changes in that event's window (its time - ${skew.toFixed(2)} s read skew, up to the sequence's next event), in order per sequence`;
      verification = m.verification(checked);
    } else if (action === "stop" || action === "rewind" || action === "seek") {
      const last = samples.at(-1)!;
      if (action === "stop") verification = last.playing === false ? { status: "matched", checked: `${ref} is not playing` } : last.playing === null ? unavailable(`the playback state of ${ref} could not be read`) : { status: "mismatched", checked: `${ref} is not playing`, detail: "it is still playing" };
      else {
        const goal = action === "rewind" ? 0 : to!.seconds;
        const cur = last.cursor;
        verification = cur === null ? unavailable(`the cursor of ${ref} could not be read`) : Math.abs(cur - goal) <= 0.02 || (last.playing && cur >= goal && cur - goal < seconds + 0.5) ? { status: "matched", checked: `the cursor of ${ref} is at ${goal} s`, actual: cur } : { status: "mismatched", checked: `the cursor of ${ref} is at ${goal} s`, actual: cur };
      }
    }
    if (unread) warnings.push(`${unread} sample(s) of the cursor could not be read`);
    if (action === "play" && sh.settings.LoopMode === "Loop") warnings.push(`${ref} loops (LoopMode Loop): it keeps running until stopped`);
    if (action === "stop" && sh.settings.SwitchOff !== "Playbacks Off") warnings.push(`SwitchOff is ${sh.settings.SwitchOff ?? "unknown"}: the playbacks the show started keep running after it stops`);
    const execution = { dispatched: s.status === "succeeded", command: command ?? `set Cursor ${to?.seconds}`, observed: { samples: samples.length, unreadSamples: unread, startCursor, endCursor, playing: samples.at(-1)?.playing ?? null, changes } };
    return buildResult({ operation: op, target, steps, verification, warnings, extra: { execution, ...(crossed.length ? { events: crossed } : {}), recorded: false } });
  });
}

const sameState = (a: SeqState, b: SeqState) => a.cue === b.cue && a.active === b.active;

export interface Change {
  ms: number;
  cursor: number | null;
  sequence: number;
  cue: number | null;
  active: boolean | null;
}

export interface CrossedEvent {
  seconds: number;
  time: string;
  sequence: number | null;
  action: Action | null;
  cue?: number | null;
  expected: SeqState | null;
  /**
   * matched: the expected change was seen in the event's window; unchanged: the sequence was already in that state (not
   * observable); unpredictable: no predicted effect; superseded: the next event on the sequence followed within the read
   * skew, so its effect may hide this one's; missed: no matching change in the window.
   */
  result: "matched" | "unchanged" | "unpredictable" | "superseded" | "missed";
  observed: { ms: number; cursor: number | null } | null;
}

/**
 * Checks crossed events against the observed changes, per sequence: an event's expected state must appear in a change of
 * its own sequence whose cursor lies in [event time - skew, next event of that sequence + skew). Across sequences only
 * the order the samples can resolve is checked: two events seen in the same sample, or less than the skew apart, are
 * listed as unresolved, never as wrong.
 */
export function matchEvents(input: { events: Array<{ seconds: number; time: string; sequence: number | null; action: Action | null; cue?: number | null }>; changes: Change[]; initial: Map<number, SeqState>; cues: Map<number, number[]>; skew: number }) {
  const { changes, skew } = input;
  const out: CrossedEvent[] = [];
  const bySeq = new Map<number | null, typeof input.events>();
  for (const e of [...input.events].sort((a, b) => a.seconds - b.seconds)) bySeq.set(e.sequence, [...(bySeq.get(e.sequence) ?? []), e]);
  for (const [seq, evs] of bySeq) {
    let state: SeqState = seq !== null ? { ...(input.initial.get(seq) ?? { cue: null, active: null }) } : { cue: null, active: null };
    const own = changes.filter((c) => c.sequence === seq);
    let idx = 0;
    evs.forEach((e, i) => {
      const next = evs[i + 1]?.seconds ?? Infinity;
      const inWindow = (c: Change) => c.cursor !== null && c.cursor >= e.seconds - skew && c.cursor < next + skew;
      const expected = seq === null ? null : predict(e.action, e.cue ?? null, state, input.cues.get(seq) ?? []);
      const base = { seconds: e.seconds, time: e.time, sequence: seq, action: e.action, ...(e.cue !== undefined && e.cue !== null ? { cue: e.cue } : {}), expected };
      if (!expected) {
        const seen = own.findIndex((c, k) => k >= idx && inWindow(c));
        if (seen >= 0) { state = { cue: own[seen].cue, active: own[seen].active }; idx = seen + 1; }
        out.push({ ...base, result: "unpredictable", observed: seen >= 0 ? { ms: own[seen].ms, cursor: own[seen].cursor } : null });
        return;
      }
      if (sameState(state, expected)) {
        out.push({ ...base, result: "unchanged", observed: null });
        return;
      }
      // Changes before the window cannot be this event's: skip them.
      while (idx < own.length && own[idx].cursor !== null && own[idx].cursor! < e.seconds - skew) idx++;
      const k = own.findIndex((c, j) => j >= idx && inWindow(c) && c.cue === expected.cue && c.active === expected.active);
      if (k >= 0) {
        idx = k + 1;
        state = expected;
        out.push({ ...base, result: "matched", observed: { ms: own[k].ms, cursor: own[k].cursor } });
      } else {
        out.push({ ...base, result: next - e.seconds <= skew ? "superseded" : "missed", observed: null });
        state = expected;
      }
    });
  }
  out.sort((a, b) => a.seconds - b.seconds || (a.sequence ?? 0) - (b.sequence ?? 0));
  // Order across sequences: only where the samples resolve it.
  const matched = out.filter((e) => e.result === "matched");
  const inversions: string[] = [];
  const unresolved: string[] = [];
  for (let i = 0; i < matched.length; i++)
    for (let j = i + 1; j < matched.length; j++) {
      const a = matched[i];
      const b = matched[j];
      if (a.sequence === b.sequence) continue;
      const label = `${a.time} (sequence ${a.sequence}) / ${b.time} (sequence ${b.sequence})`;
      if (a.observed!.ms === b.observed!.ms || b.seconds - a.seconds < skew) unresolved.push(label);
      else if (a.observed!.ms > b.observed!.ms) inversions.push(label);
    }
  const count = (r: CrossedEvent["result"]) => out.filter((e) => e.result === r).length;
  const verification = (checked: string): Verification => {
    const notes = [
      count("unchanged") ? `${count("unchanged")} event(s) left their sequence in the state it was in (not observable)` : "",
      count("unpredictable") ? `${count("unpredictable")} event(s) have no predictable effect` : "",
      count("superseded") ? `${count("superseded")} event(s) were followed within the read skew by the next event on their sequence` : "",
      unresolved.length ? `the order of ${unresolved.length} pair(s) of events on different sequences is not resolved by the sampling (${unresolved.slice(0, 3).join("; ")})` : "",
    ].filter(Boolean);
    if (!out.length) return unavailable("no event was crossed while observing", checked);
    if (count("missed") || inversions.length) return { status: "mismatched", checked, detail: [count("missed") ? `${count("missed")} event(s) had no matching change in their window` : "", inversions.length ? `observed out of order: ${inversions.slice(0, 3).join("; ")}` : "", ...notes].filter(Boolean).join("; ") };
    if (!matched.length) return unavailable(notes.join("; ") || "no crossed event had an observable effect", checked);
    return { status: "matched", checked, ...(notes.length ? { detail: notes.join("; ") } : {}) };
  };
  return { events: out, inversions, unresolved, verification };
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

export const timeSchema = z.union([z.number(), z.string(), z.object({ frames: z.number(), fps: z.number() })]);

export const registerTimecodeTools: RegisterTools = (server, ctx) => {
  server.registerTool(
    "gma3_timecodes",
    {
      title: "Read the timecode pool or one timecode show",
      description:
        "Read-only. Without timecode: the timecode pool. With timecode: name, playing, cursor and duration (seconds), the source (tc_slot internal / slot N, offset, auto start/stop), playback settings (loop mode and count, switch off, assert previous events), recording settings (the armed state is not readable; these tools never record), and every track group, track (its target) and event: time in seconds and as H:MM:SS.sss (or H:MM:SS:FF with fps 24/25/30/60), exact raw time, action (go, goto, off, flash_press, ...), cue. problems names tracks without a target, Goto events without a cue and unmodelled tokens. slots: true lists the 16 timecode slots (their time only: external reception is not readable). Needs bridge 0.25.0.",
      inputSchema: {
        timecode: z.number().optional(),
        fps: z.number().optional(),
        slots: z.boolean().optional(),
        cues: z.array(z.union([z.number(), z.string()])).optional().describe("Only the events of these cues."),
        from: timeSchema.optional().describe("Only events from this time on."),
        until: timeSchema.optional(),
        summary: z.boolean().optional().describe("With timecode: per track its target, the number of events per action and the first and last time, without the events. Start with this: a long show's full listing is large."),
      },
    },
    async (args) => readOnly(() => readTimecodes(ctx, args)),
  );

  server.registerTool(
    "gma3_build_timecode",
    {
      title: "Build a timecode show from timed cue events (never plays or records)",
      description:
        "mode (required): create (refuses an existing show), replace (removes its track groups, keeps the show), append (adds a track group) or replace_group (builds the last track group again, group: its number as a check; the other groups, the group's name, its sound and which of its sequences are switched off stay). tracks: [{sequence, events, play?}]; play: false switches the track off before it gets events (effects that must not fire until somebody switches them on). events: a list of {at, action, cue?, for?} or, shorter, text with one event per line or separated by \";\": \"<time> <cue or action>\", as in \"12.5 3; 20 off; 31 flash for 0.3; 40 4 for 5\". for: seconds makes the end too: flash or temp press and release, a cue and its off. at is seconds, \"H:MM:SS.sss\", \"H:MM:SS:FF\" (with fps 24, 25, 30 or 60) or {frames, fps}, rounded to the console's 1/16777216 s; a cue event needs only at and cue: action auto (the default with a cue) makes it go or goto. go with a cue (Go+ to that cue) lets effects that run since earlier cues run on; goto also sends all values that track into the cue again, so such an effect starts over and jumps, but it gives the whole look after an off, a jump or skipped cues. auto takes go where the cue directly before was called last, goto elsewhere. Other actions: go without a cue (the next cue, wherever the sequence is), go_back, on, off, toggle, top, pause, kill, flash_press / flash_release, temp_press / temp_release (pairs are checked: allow_unpaired to override). " +
        "sound: N adds a track with Sound N of the show (from the start of the show); with replace and without sound, the sound tracks the show has are put back and its duration is kept (a sound track that starts later or is cut into ranges is refused); sound: false leaves it out. duration sets the show's length (the song's). " +
        "Events are stored in time order; events at the same time keep the order given (the console runs them in storage order). settings: loop_mode (loop, pause, off), loop_count, tc_slot (\"internal\" or 1-16: configures the source only), switch_off (keep, off), assert_previous_events. Sequences and cues are checked before anything is sent; a playing or locked show is refused. Every event is read back and compared exactly. Never sends Go, Record or anything that plays. Needs bridge 0.25.0.",
      inputSchema: {
        timecode: z.number(),
        mode: z.enum(["create", "replace", "append", "replace_group"]),
        group: z.number().optional().describe("With replace_group: the track group's number; required, and must be the last one."),
        name: z.string().optional(),
        group_name: z.string().optional().describe("Name of the built track group."),
        fps: z.number().optional(),
        settings: z.object({ loop_mode: z.enum(["loop", "pause", "off"]).optional(), loop_count: z.number().optional(), tc_slot: z.union([z.literal("internal"), z.number()]).optional(), switch_off: z.enum(["keep", "off"]).optional(), assert_previous_events: z.boolean().optional() }).optional(),
        tracks: z.array(z.object({
          sequence: z.number(),
          play: z.boolean().optional().describe("false: the track is switched off."),
          events: z.union([z.string(), z.array(z.union([z.string(), z.object({ at: timeSchema, action: z.enum([...ASKED_ACTIONS, "flash", "temp"]).optional(), cue: z.union([z.number(), z.string()]).optional(), for: timeSchema.optional() })]))]).describe('Text "<time> <cue or action>[ go|goto][ for <seconds>]" per line or ";", or objects.'),
        })),
        sound: z.union([z.number(), z.literal(false)]).optional().describe("Number of the sound to add as a track; false: no sound. Default with replace: keep the show's sound tracks."),
        duration: timeSchema.optional().describe("Length of the show (the song), as a time like at. Default: the last event; with a kept sound track the length the show had."),
        allow_unpaired: z.boolean().optional(),
        preview: z.boolean().optional(),
        verify: z.boolean().optional(),
      },
    },
    async (args) => operation(() => buildTimecode(ctx, args)),
  );

  server.registerTool(
    "gma3_edit_timecode",
    {
      title: "Move, add, remove or re-cue single events of a timecode show",
      description:
        "Changes only the named events of an existing timecode show; every other event, track, sound and setting stays, and so does a show length beyond the last event, as with a song (use this instead of gma3_build_timecode replace for a few changed times). edits: [{op, ...}]: " +
        "move {which, to: time | by: seconds, negative = earlier}, remove {which}, change {which, new_cue and / or new_action: go, goto or auto} (events that name a cue; in a time range the others stay), add {at, cue, action?} or {at, action}. Without an action a cue event becomes go or goto, whichever fits (see gma3_build_timecode); a moved event keeps its action. When an effect jumps at a cue, its event is a goto: change it, or a whole range at once with new_action auto. which = cue (of a go or goto event), at (its time now, within 5 ms, or half a frame with fps) and / or action, and must match exactly one event (nth picks one of several); from / until instead mean every event in that time range, both ends included (move the rest of a song: {op: \"move\", from: 90, by: 0.25}). All edits refer to the show as it is before the call; one event can be moved and changed in one call. " +
        "sequence (or group and track) says which track, for all edits or per edit; not needed when the show has one sequence track. Times as in gma3_build_timecode. Changes when an event fires; a cue's fade, delay and content are in the sequence (gma3_edit_cues). " +
        "Refused before anything is sent: no or several matching events, missing cues, a playing or locked show, one not read completely, presses and releases that no longer pair up (allow_unpaired), a show that changed since it was read. The whole show is read back and compared with the plan, untouched events included. preview: true sends nothing. No undo; the old time, cue and settings of removed and changed events are in the result. Never plays or records. move, remove and change need bridge 0.62.0.",
      inputSchema: editTimecodeSchema(),
    },
    async (args) => operation(() => editTimecode(ctx, args)),
  );

  server.registerTool(
    "gma3_timecode_transport",
    {
      title: "Play, stop, rewind or seek a timecode show and observe it",
      description:
        "PLAYS when asked and OBSERVES OVER TIME on the server side (no Lua loop needed): play sends Go Timecode N (from the cursor, internal time; with a timecode slot the time comes from the slot), stop sends Off (playbacks it started keep running unless switch_off is off), rewind sends Top, seek writes the cursor (to: a time as in gma3_build_timecode). Recording is not offered. " +
        "Then samples the cursor and the target sequences for observe_seconds (play: default 5) and, for play, checks every event the cursor crossed against the sequences' observed cue changes in order (goto and go with a cue -> that cue, go -> the next cue, off -> off, presses -> running; others are listed as not predictable). The result separates dispatched from observed.",
      inputSchema: { timecode: z.number(), action: z.enum(["play", "stop", "rewind", "seek"]), to: timeSchema.optional(), fps: z.number().optional(), observe_seconds: z.number().optional(), interval_ms: z.number().optional() },
    },
    async (args) => operation(() => timecodeTransport(ctx, args)),
  );
};
