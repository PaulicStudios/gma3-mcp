/**
 * Go or Goto for a timecode event that names its cue.
 *
 *   Goto Cue n   also asserts every value that tracks into the cue: an effect that runs since an earlier cue starts over
 *                and jumps (seen on the console 2026-12-27; manual "Play Back Cues", "Timecode Settings")
 *   Go+ Cue n    triggers the cue without asserting: running effects go on, but values of cues that were skipped, or
 *                that a jump back should take away, are missing
 *
 * So Go is right only when the cue directly before it in the sequence was called last; everywhere else it is Goto. A
 * missing value is worse than a jump: whatever is not known counts as "not the cue before".
 */
import type { Gma3Bridge } from "../bridge.js";
import { cuesIn } from "./analysis.js";
import { readAllChildren } from "./poolusage.js";

export interface FlowCue {
  no: number;
  /** Runs without a Go (trigger Follow, Time, ...): after the cue before it, the sequence moves on by itself. */
  self?: boolean;
}

export interface FlowEvent {
  /** Action name, or "auto": Go or Goto is chosen here. Null: not known (a token or a cue these tools cannot read). */
  action: string | null;
  /** The cue the event names (Go and Goto). */
  cue: number | null;
  /** Time and track: the order of two tracks' events at the same time is not defined. */
  raw?: number;
  lane?: string;
}

const callsCue = (e: FlowEvent) => e.cue !== null && (e.action === "go" || e.action === "goto" || e.action === "auto");

/** `events` of one sequence in the order they run. Per event Go or Goto, null for one that names no cue. */
export function cueFlow(events: FlowEvent[], cues: FlowCue[]): Array<"go" | "goto" | null> {
  /** The cue the sequence is in after the events so far; null when it is off or that is not known. */
  let at: number | null = null;
  const after = (c: number | null): FlowCue | undefined => {
    const i = c === null ? -1 : cues.findIndex((x) => x.no === c);
    return i < 0 ? undefined : cues[i + 1];
  };
  /** In cue c, unless the next one starts by itself. */
  const settle = (c: number | null | undefined): number | null => (c === null || c === undefined || after(c)?.self ? null : c);
  const crowded = new Set(events.flatMap((e, i) => (e.raw !== undefined && events.some((x, k) => k !== i && x.raw === e.raw && x.lane !== e.lane) ? [e.raw] : [])));
  return events.map((e) => {
    const { action, cue } = e;
    const unclear = e.raw !== undefined && crowded.has(e.raw);
    let best: "go" | "goto" | null = null;
    if (callsCue(e)) {
      best = !unclear && after(at)?.no === cue ? "go" : "goto";
      at = settle(cue);
    } else if (action === "go") at = settle(after(at)?.no);
    else if (action === "top") at = settle(cues[0]?.no);
    // A pause keeps the cue; after anything else (off, kill, a flash, a toggle) the cue is taken as unknown.
    else if (action !== "pause") at = null;
    if (unclear) at = null;
    return best;
  });
}

/** An event of a show as it will be. */
export interface FlowSlot extends FlowEvent {
  raw: number;
  /** "group.track". */
  lane: string;
  /** The sequence of its track. */
  sequence: number;
  /** This call sets its action (new event, or a new action). */
  own: boolean;
  /** This call adds or changes it. */
  changed: boolean;
  /** The event it was before the call; undefined for a new one. */
  was?: unknown;
  /** Takes the choice for action auto. */
  put?: (a: "go" | "goto") => void;
}

export interface FlowInput {
  /** Every event on a sequence track of the show, after the call and before it. */
  slots: FlowSlot[];
  before: FlowSlot[];
  /** Tracks whose time range has its own start, offset or speed, or that have several: stored times do not give the order. */
  shifted: ReadonlySet<string>;
  /** Address of each sequence the tracks point at, where it was read. */
  addresses: ReadonlyMap<number, string>;
  /** Cues ("Sequence S Cue C") the caller creates for, or deletes after, this call. */
  coming?: ReadonlySet<string>;
  /** Warn only about events on these tracks. */
  about?: ReadonlySet<string>;
  leaving?: ReadonlySet<string>;
}

const some = (xs: number[]) => `${xs.slice(0, 8).join(", ")}${xs.length > 8 ? ` and ${xs.length - 8} more` : ""}`;
const inOrder = (xs: FlowSlot[]) => [...xs].sort((x, y) => x.raw - y.raw);
/** What moves sequence s: the events of all its tracks, and a kill on another sequence, which switches it off. */
const timeline = (xs: FlowSlot[], s: number) => inOrder(xs.filter((x) => x.sequence === s || x.action === "kill")).map((x) => (x.sequence === s ? x : { ...x, cue: null }));

async function cuesOf(bridge: Gma3Bridge, sequence: number, address: string | undefined, t: number): Promise<{ cues: FlowCue[] } | { why: string }> {
  // A track can point at a sequence of another data pool; "Sequence n" is the one of the current pool.
  if (address !== undefined) {
    const r = (await bridge.request("objects", { ref: `Sequence ${sequence}`, limit: 1 }, t).catch(() => null)) as { items?: Array<{ addr?: string }> } | null;
    const here = r?.items?.[0]?.addr;
    if (here !== undefined && here !== address) return { why: `the track points at Sequence ${sequence} of another data pool` };
  }
  // Both from one listing: a sequence can have hundreds of cues. As text a cue's No is its number.
  const trig = await readAllChildren(bridge, `Sequence ${sequence}`, { fields: ["No", "TrigType"], slim: true }, t);
  const list = cuesIn(trig, sequence, (no) => { const n = typeof no === "number" || (typeof no === "string" && /^\s*\d+(\.\d+)?\s*$/.test(no)) ? Number(no) : NaN; return Number.isFinite(n) ? n : null; });
  if (!list.answered || !list.complete) return { why: `the cues of Sequence ${sequence} could not be listed completely (${list.reason ?? "no answer"})` };
  // Per numbered cue; OffCue and CueZero may have a trigger of their own, which does not matter here.
  const how = new Map(trig.items.map((x) => [Number(x?.fields?.No), x?.fieldErrors?.TrigType === undefined ? String(x?.fields?.TrigType ?? "").trim() : ""]));
  const dark = list.cues.filter((c) => !how.get(c.no));
  if (dark.length) return { why: `the trigger of cue ${some(dark.map((c) => c.no))} of Sequence ${sequence} could not be read` };
  const self = new Set(list.cues.filter((c) => !/^go$/i.test(how.get(c.no)!)).map((c) => c.no));
  return { cues: list.cues.map((c) => ({ no: c.no, ...(self.has(c.no) ? { self: true } : {}) })) };
}

/**
 * Decides every `auto` (through put) and says what does not fit: explicit actions of this call, and go events that the call
 * leaves without the cue before them. `undecided`: why an auto could not be decided; it was not put.
 */
export async function decideFlow(bridge: Gma3Bridge, input: FlowInput, t: number): Promise<{ warnings: string[]; undecided: string[] }> {
  const warnings: string[] = [];
  const undecided: string[] = [];
  const named = (set: ReadonlySet<string> | undefined, s: number) => new Set([...(set ?? [])].flatMap((r) => { const m = r.match(/^Sequence (\d+) Cue ([\d.]+)$/); return m && Number(m[1]) === s ? [Number(m[2])] : []; }));
  const sequences = [...new Set([...input.slots, ...input.before].map((x) => x.sequence))].sort((a, b) => a - b);
  const kept = new Set<unknown>(input.slots.map((x) => x.was).filter((x) => x !== undefined));
  for (const s of sequences) {
    const now = timeline(input.slots, s);
    const was = timeline(input.before, s);
    const mine = now.filter((x) => x.sequence === s);
    const open = mine.filter((x) => x.put);
    if (!now.some((x) => x.changed) && was.every((x) => kept.has(x.was))) continue;
    if (!open.length && !mine.some((x) => callsCue(x) && (x.action === "go" || x.own))) continue;
    const shifted = [...new Set(now.map((x) => x.lane))].filter((l) => input.shifted.has(l));
    const read = shifted.length ? { why: `track ${shifted.map((l) => `${l.split(".")[1]} of group ${l.split(".")[0]}`).join(", ")} has several time ranges or one with its own start, offset or speed, so the order of the events is not known` } : await cuesOf(bridge, s, input.addresses.get(s), t);
    if ("why" in read) {
      if (open.length) undecided.push(read.why);
      else warnings.push(`${read.why}: whether go or goto fits is not checked`);
      continue;
    }
    const coming = named(input.coming, s);
    const leaving = named(input.leaving, s);
    const missing = [...coming].filter((c) => !read.cues.some((x) => x.no === c)).map((no): FlowCue => ({ no }));
    const all = [...read.cues, ...missing].sort((x, y) => x.no - y.no);
    const flow = cueFlow(now, all.filter((c) => !leaving.has(c.no)));
    // What did not fit before the call is not its doing.
    const oldFlow = cueFlow(was, all.filter((c) => !coming.has(c.no)));
    const wasWrong = new Set<unknown>(was.flatMap((x, i) => (x.action === "go" && oldFlow[i] === "goto" ? [x.was] : [])));
    const told = (x: FlowSlot) => !input.about || input.about.has(x.lane);
    const go = now.flatMap((x, i) => (told(x) && x.action === "go" && flow[i] === "goto" && (x.own || x.was === undefined || !wasWrong.has(x.was)) ? [x.cue!] : []));
    const goto = now.flatMap((x, i) => (told(x) && x.action === "goto" && flow[i] === "go" && x.own ? [x.cue!] : []));
    if (go.length) warnings.push(`Sequence ${s}: go to cue ${some(go)}, but it is not certain that the cue directly before was called last: values of other cues can be missing there; use goto (or action auto)`);
    if (goto.length) warnings.push(`Sequence ${s}: goto cue ${some(goto)} right after the cue before it: effects that run on from earlier cues start over there and jump; go with the cue lets them run (action auto chooses it)`);
    now.forEach((x, i) => { if (x.put && flow[i]) x.put(flow[i]!); });
  }
  return { warnings, undecided: [...new Set(undecided)] };
}
export const ASSERT_WARNING = "Assert Previous Events is off: started in the middle, the show plays go events without the values of the cues before; set it to Yes";
