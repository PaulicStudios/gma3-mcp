import { cueFlow } from "../src/tools/cueflow.js";
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { startHarness, type Harness } from "./helpers/tool-harness.ts";
import { registerTimecodeTools, unpackEvents, compareShow, parseTime, formatTime, toRaw, displaySeconds, orderEvents, pairProblems, parseTrack, tcSlotOf, matchEvents, durationText, RAW_PER_SECOND, TC_EVENTS_PER_REQUEST } from "../src/tools/timecode.ts";
import { ValidationError } from "../src/validate.ts";

// ---------------------------------------------------------------------------
// Time and event model
// ---------------------------------------------------------------------------

test("times: seconds, clock text, frames at a rate; rounding to 1/16777216 s", () => {
  assert.deepEqual(parseTime("t", 2.5), { seconds: 2.5, raw: 2.5 * RAW_PER_SECOND });
  assert.equal(parseTime("t", "1:02.5").seconds, 62.5);
  assert.equal(parseTime("t", "1:00:00.250").seconds, 3600.25);
  assert.equal(parseTime("t", "0:00:02:12", 25).seconds, 2.48);
  assert.equal(parseTime("t", { frames: 90, fps: 30 }).seconds, 3);
  assert.equal(parseTime("t", 1 / 3).raw, Math.round(RAW_PER_SECOND / 3), "rounded to the nearest console unit");
  for (const [v, re] of [["0:00:02:12", /give fps/], ["0:00:01:25", /frame 25 does not exist/], ["1:75", /above 59/], ["soon", /must be seconds/], [-1, />= 0/], [{ frames: 1, fps: 29.97 }, /fps must be one of/]] as const) {
    assert.throws(() => parseTime("t", v, String(v) === "0:00:01:25" ? 25 : undefined), (e: unknown) => e instanceof ValidationError && re.test(e.message), JSON.stringify(v));
  }
  assert.equal(formatTime(toRaw(62.5)), "0:01:02.500");
  assert.equal(formatTime(toRaw(2.48), 25), "0:00:02:12");
  assert.equal(displaySeconds("1.60"), 1.6);
  assert.equal(displaySeconds("1h00m00.00"), 3600);
  assert.equal(displaySeconds("x"), null);
  assert.deepEqual(tcSlotOf("-1"), { source: "internal" });
  assert.deepEqual(tcSlotOf("0"), { source: "slot", slot: 1 });
});

test("events: actions, cues, time order with the given order at the same time, press/release pairs", () => {
  const tr = parseTrack("t", { sequence: 9, events: [{ at: 2, action: "go" }, { at: 1, action: "goto", cue: 3 }, { at: 2, action: "off" }, { at: 1, action: "flash_press" }, { at: 1.5, action: "flash_release" }] }, undefined);
  assert.deepEqual(orderEvents(tr.events).map((e) => e.action), ["goto", "flash_press", "flash_release", "go", "off"]);
  assert.equal(tr.events[1].cue, "Sequence 9 Cue 3");
  assert.deepEqual(pairProblems(tr.events), []);
  assert.match(pairProblems(parseTrack("t", { sequence: 9, events: [{ at: 1, action: "temp_press" }] }, undefined).events).join(), /never released/);
  assert.match(pairProblems(parseTrack("t", { sequence: 9, events: [{ at: 1, action: "flash_release" }] }, undefined).events).join(), /without a press/);
  assert.throws(() => parseTrack("t", { sequence: 9, events: [{ at: 1, action: "goto" }] }, undefined), /needs a cue/);
  assert.throws(() => parseTrack("t", { sequence: 9, events: [{ at: 1, action: "off", cue: 2 }] }, undefined), /takes no cue/);
  assert.throws(() => parseTrack("t", { sequence: 9, events: [{ at: 1, action: "auto" }] }, undefined), /needs a cue/);
  assert.throws(() => parseTrack("t", { sequence: 9, events: [{ at: 1 }] }, undefined), /action must be one of/);
  assert.equal(parseTrack("t", { sequence: 9, events: [{ at: 1, action: "go", cue: 2 }] }, undefined).events[0].cueNo, 2);
  assert.throws(() => parseTrack("t", { sequence: 9, events: [{ at: 1, action: "record" }] }, undefined), /action must be one of/);
  assert.throws(() => parseTrack("t", { preset: 4, events: [] }, undefined), /not a track field/);
});

// ---------------------------------------------------------------------------
// Fake console
// ---------------------------------------------------------------------------

interface FEvent { raw: number; token: string; status?: string; cue?: { seq: number; no: number }; note?: string }
interface FTrack { target: number | null; events: FEvent[]; sound?: number; play?: string; rawStart?: number | null; offset?: string | null; speed?: string; rangeDuration?: string }
interface FShow { name: string; groups: FTrack[][]; groupNames?: Record<number, string>; settings: Record<string, string>; cursor: number; playing?: { since: number; from: number }; applied: number; duration?: number }
interface FSeq { cues: number[]; cue: number | null; active: boolean }

/** As the plugin's tcPacker. */
function packEvents(full: any): any {
  const tokens: Record<string, string> = {};
  const cues: any[] = [];
  const lines = new Map<string, string[]>();
  for (const e of full.events) {
    tokens[e.tokenCode] = e.token;
    let c = 0;
    if (e.cue) { c = cues.findIndex((x) => x.addr === e.cue.addr) + 1; if (!c) c = cues.push(e.cue); }
    const at = `${e.group},${e.track},${e.range},${e.subtrack}:`;
    lines.set(at, [...(lines.get(at) ?? []), `${e.index},${e.raw},${e.tokenCode},${e.status ?? "~"},${c}`]);
  }
  return { ...full, events: [], packed: { tokens, cues, text: [...lines].map(([at, xs]) => at + xs.join(";")).join("\n") } };
}

class Console {
  shows = new Map<number, FShow>();
  seqs = new Map<number, FSeq>();
  commands: string[] = [];
  edits: string[] = [];
  /** A read that loses its events, and a set_target the console drops. */
  dropEvents = false;
  dropTarget = false;
  failAddGroup = false;
  failDelete = false;
  /** edit_events: a bridge without it, a removal or a move the console does not take, a length that follows the events. */
  oldBridge = false;
  failRemove = false;
  ignoreMove = false;
  lengthFollows = false;
  /** What somebody else does between the check and the write. */
  afterCheck?: () => void;
  failFrom = Infinity;
  /** The sounds of the show; a Duration the console does not take. */
  sounds = new Set([2, 3]);
  ignoreDuration = false;
  /** An event address that is another event; a Token the console does not take; a cue list that cannot be read. */
  addressOff = 0;
  seqAddr?: string;
  triggers: Record<number, string> = {};
  offCueTrigger = "";
  ignoreToken = false;
  failCueList = false;
  /** A Play the console does not take; tracks ("group.track") whose Play cannot be read; time ranges that are off; markers. */
  ignorePlay = false;
  darkPlay = new Set<string>();
  rangeOff = new Set<string>();
  markers = 0;
  /** Fields the read leaves out. */
  omit = new Set<string>();
  /** Bridge 0.64.0: `packed` events. false: an older bridge, which sends every event as a table. */
  packs = true;
  /** Bridge 0.65.0: the packed read names the events with ExecuteCommand No. */
  listsExecute = true;
  /** A delay on the show's playback-status read (ms). */
  statusDelayMs = 0;

  seq(n: number, cues = [1, 2, 3]) {
    this.seqs.set(n, { cues, cue: null, active: false });
  }
  show(n: number): FShow {
    const s: FShow = { name: `Timecode ${n}`, groups: [], settings: { LoopMode: "Loop", TCSlot: "-1", SwitchOff: "Keep Playbacks", AssertPrevEvents: "Yes", Lock: "" }, cursor: 0, applied: 0 };
    this.shows.set(n, s);
    return s;
  }
  duration(s: FShow) {
    return s.duration ?? Math.max(0, ...s.groups.flat().flatMap((t) => t.events.map((e) => e.raw / RAW_PER_SECOND)));
  }
  /** Advance a playing show: apply the events the cursor passed, in time order (storage order at the same time). */
  tick(s: FShow) {
    if (!s.playing) return;
    let cur = s.playing.from + (Date.now() - s.playing.since) / 1000;
    const end = this.duration(s);
    if (s.settings.LoopMode === "Off" && cur >= end) { cur = end; }
    const all = s.groups.flat().flatMap((t) => t.events.map((e, i) => ({ e, i, t }))).sort((a, b) => a.e.raw - b.e.raw || a.i - b.i);
    for (const { e, t } of all) {
      const at = e.raw / RAW_PER_SECOND;
      if (at <= s.cursor - 1e-9 || at > cur + 1e-9 || t.target === null) continue;
      const q = this.seqs.get(t.target);
      if (!q) continue;
      if (e.token === "Go+" && e.cue) { q.cue = e.cue.no; q.active = true; }
      else if (e.token === "Go+") { const i = q.cue === null || !q.active ? -1 : q.cues.indexOf(q.cue); q.cue = q.cues[Math.min(i + 1, q.cues.length - 1)]; q.active = true; }
      if (e.token === "Goto" && e.cue) { q.cue = e.cue.no; q.active = true; }
      if (e.token === "Off") q.active = false;
      if (e.token === "Flash") { if (e.status === "On") { q.active = true; q.cue ??= q.cues[0]; } else q.active = false; }
    }
    s.cursor = cur;
    s.playing = { since: Date.now(), from: cur };
    if (s.settings.LoopMode === "Off" && cur >= end) s.playing = undefined;
  }
  read(n: number) {
    const s = this.shows.get(n)!;
    this.tick(s);
    const tracks: unknown[] = [];
    const ranges: unknown[] = [];
    const subtracks: unknown[] = [];
    const events: unknown[] = [];
    s.groups.forEach((g, gi) => g.forEach((t, ti) => {
      tracks.push({ group: gi + 1, track: ti + 1, name: t.target ? `<Sequence ${t.target}>` : `Track ${ti + 1}`, target: t.sound ? { class: "Sound", no: t.sound, addr: `snd.${t.sound}`, name: `Song ${t.sound}` } : t.target && this.seqs.has(t.target) ? { class: "Sequence", no: t.target, addr: `seq.${t.target}`, name: `Sequence ${t.target}` } : null, ...(this.darkPlay.has(`${gi + 1}.${ti + 1}`) ? {} : { play: t.play ?? "" }) });
      ranges.push({ group: gi + 1, track: ti + 1, range: 1, play: this.rangeOff.has(`${gi + 1}.${ti + 1}`) ? "No" : "", rawStart: t.rawStart === undefined ? 0 : t.rawStart ?? undefined, offset: t.offset === undefined ? "0.00" : t.offset ?? undefined, ...(t.sound && t.speed === undefined ? {} : { speedFactor: t.speed ?? "1.0000000000" }), ...(t.rangeDuration ? { duration: t.rangeDuration } : {}) });
      if (t.events.length) subtracks.push({ group: gi + 1, track: ti + 1, range: 1, subtrack: 1, class: "CmdSubTrack", count: t.events.length });
      if (!this.dropEvents) t.events.forEach((e, ei) => events.push({ group: gi + 1, track: ti + 1, range: 1, subtrack: 1, index: ei + 1, raw: e.raw, token: e.token, tokenCode: code(e.token), name: e.status === "Off" ? `${e.token}(Release)` : e.token, ...(e.status ? { status: e.status } : {}), cue: e.cue ? { sequence: e.cue.seq, no: e.cue.no * 1000, addr: `cue.${e.cue.seq}.${e.cue.no}` } : null, ...(e.note ? { note: e.note } : {}), ...(e.noExecute ? { executeCommand: "No" } : {}) }));
    }));
    const settings: Record<string, unknown> = { Name: s.name, Cursor: s.cursor.toFixed(2), RawDuration: Math.round(this.duration(s) * RAW_PER_SECOND), ...s.settings };
    if (this.omit.has("RawDuration")) delete settings.RawDuration;
    for (const k of this.omit) delete settings[k];
    return { no: n, settings, ...(this.omit.has("playing") ? {} : { playing: !!s.playing }), groups: s.groups.map((_, i) => ({ group: i + 1, name: s.groupNames?.[i + 1] ?? `TrackGroup ${i + 1}`, markers: this.markers })), tracks, ranges, subtracks, events, eventCount: events.length, truncated: false };
  }

  install(h: Harness): void {
    h.fake.on("timecode.read", (args) => {
      const n = Number(args.timecode);
      if (!this.shows.has(n)) throw new Error(`[not-found] Timecode ${n} does not exist`);
      const full = this.read(n);
      if (args.maxEvents === 0) return this.packs ? { ...full, events: [], truncated: full.eventCount > 0 } : full;
      if (!this.packs || args.packed !== true) return full;
      const only = args.only as Record<string, number[]> | undefined;
      const some = only ? full.events.filter((e: any) => (only[`${e.group}.${e.track}.${e.range}.${e.subtrack}`] ?? []).includes(e.index)) : full.events;
      const packed = packEvents({ ...full, events: some });
      if (args.execute === true && this.listsExecute) packed.packed.noExecute = full.events.filter((e: any) => e.executeCommand === "No").map((e: any) => `${e.group},${e.track},${e.range},${e.subtrack},${e.index}`);
      return { ...packed, ...(only ? { only: true } : {}) };
    });
    h.fake.on("timecode.edit", (args) => {
      const s = this.shows.get(Number(args.timecode))!;
      this.edits.push(String(args.action));
      const g = s.groups[Number(args.group) - 1];
      if (args.action === "add_group") { if (this.failAddGroup) throw new Error("no group today"); s.groups.push([{ target: null, events: [] }]); return { groups: s.groups.length }; }
      if (args.action === "add_track") { g.push({ target: null, events: [] }); return { tracks: g.length }; }
      const t = g[Number(args.track) - 1];
      if (args.action === "set_target") { const m = String(args.target).match(/^Sequence (\d+)$/)!; if (!this.dropTarget) t.target = Number(m[1]); return { target: { class: "Sequence", no: Number(m[1]) } }; }
      if (args.action === "add_events") {
        for (const e of args.events as Array<{ raw: number; token: string; status?: string; cue?: string }>) {
          const m = e.cue?.match(/^Sequence (\d+) Cue ([\d.]+)$/);
          t.events.push({ raw: e.raw, token: e.token, ...(e.status ? { status: e.status } : {}), ...(m ? { cue: { seq: Number(m[1]), no: Number(m[2]) } } : {}) });
        }
        return { added: (args.events as unknown[]).length };
      }
      if (args.action === "edit_events") {
        if (this.oldBridge) { this.edits.pop(); throw new Error("[bad-args] action must be add_group, add_track, set_target or add_events"); }
        const a = args as { count: number; check?: boolean; changes?: any[]; removes?: any[] };
        if (a.count !== t.events.length) throw new Error(`[changed] the subtrack has ${t.events.length} events, ${a.count} expected`);
        for (const x of [...(a.changes ?? []), ...(a.removes ?? [])]) {
          const e = t.events[x.index - 1];
          if (!e || e.raw !== x.was.raw || e.token !== x.was.token || e.status !== x.was.status || x.was.cue !== (e.cue ? `cue.${e.cue.seq}.${e.cue.no}` : "")) throw new Error(`[changed] event ${x.index} is not what was read before`);
        }
        const extras = [...(a.changes ?? []), ...(a.removes ?? [])].map((x: any) => ({ index: x.index, executeCommand: "Yes", ...(t.events[x.index - 1].note ? { note: t.events[x.index - 1].note } : {}) }));
        if (a.check) { this.afterCheck?.(); this.edits.pop(); return { checked: true, ...(this.packs ? { extras } : {}) }; }
        if (this.failRemove && a.removes) throw new Error("[partial] event was not removed");
        if (this.edits.length >= this.failFrom) throw new Error("[busy] input is active");
        for (const x of a.changes ?? []) {
          const e = t.events[x.index - 1];
          if (x.raw !== undefined && !this.ignoreMove) e.raw = x.raw;
          const m = x.cue?.match(/^Sequence (\d+) Cue ([\d.]+)$/);
          if (m) e.cue = { seq: Number(m[1]), no: Number(m[2]) };
        }
        for (const x of [...(a.removes ?? [])].sort((p, q) => q.index - p.index)) t.events.splice(x.index - 1, 1);
        if (this.lengthFollows) s.duration = undefined;
        return { changed: a.changes?.length ?? 0, removed: a.removes?.length ?? 0 };
      }
      throw new Error("[bad-args] action");
    });
    h.fake.on("objects", (args) => {
      const ref = String(args.ref);
      let m: RegExpMatchArray | null;
      if ((m = ref.match(/^Timecode (\d+)$/))) {
        const s = this.shows.get(Number(m[1]));
        if (!s) return { items: [] };
        this.tick(s);
        return { items: [{ name: s.name, fields: { Cursor: s.cursor.toFixed(2) } }] };
      }
      if ((m = ref.match(/^Sequence (\d+)$/))) {
        const q = this.seqs.get(Number(m[1]));
        if (!q) return { items: [] };
        for (const s of this.shows.values()) this.tick(s);
        return { items: [{ name: ref, ...(this.seqAddr ? { addr: this.seqAddr } : {}), fields: { CurrentCue: q.cue !== null ? { addr: `cue.${m[1]}.${q.cue}` } : undefined } }] };
      }
      if ((m = ref.match(/^Timecode (\d+)\.(\d+)\.(\d+)\.1\.1\.(\d+)$/))) {
        const e = this.shows.get(Number(m[1]))!.groups[Number(m[2]) - 1][Number(m[3]) - 1].events[Number(m[4]) - 1];
        return { items: e ? [{ class: "CmdEvent", fields: { RawTime: e.raw + this.addressOff, Token: code(e.token) } }] : [] };
      }
      if ((m = ref.match(/^Sound (\d+)$/))) return { items: this.sounds.has(Number(m[1])) ? [{ name: ref }] : [] };
      if ((m = ref.match(/^Sequence (\d+) Cue ([\d.]+)$/))) return { items: this.seqs.get(Number(m[1]))?.cues.includes(Number(m[2])) ? [{ name: ref }] : [] };
      return { items: [] };
    });
    h.fake.on("object", async (args) => {
      const ref = String(args.ref);
      let m: RegExpMatchArray | null;
      if ((m = ref.match(/^Timecode (\d+)$/))) {
        if (this.statusDelayMs) await new Promise((r) => setTimeout(r, this.statusDelayMs));
        const s = this.shows.get(Number(m[1]))!;
        this.tick(s);
        return { hasActivePlayback: !!s.playing };
      }
      if ((m = ref.match(/^Sequence (\d+)$/))) return { hasActivePlayback: this.seqs.get(Number(m[1]))?.active ?? false };
      return {};
    });
    h.fake.on("children", (args) => {
      const m = String(args.ref).match(/^Sequence (\d+)$/);
      if (m && this.failCueList) throw new Error("busy");
      if (m) return { items: [{ name: "OffCue", fields: { TrigType: this.offCueTrigger } }, { name: "CueZero", fields: { No: 0 } }, ...this.seqs.get(Number(m[1]))!.cues.map((c) => ({ addr: `cue.${m[1]}.${c}`, fields: args.asText === false ? { No: c * 1000 } : { No: String(c), TrigType: this.triggers[c] ?? "Go" } }))] };
      if (args.ref === "DataPool.Timecodes") return { items: [...this.shows].map(([n, s]) => ({ index: n, name: s.name, childCount: s.groups.length, fields: { Name: s.name } })) };
      return { items: [] };
    });
    h.fake.on("set", (args) => {
      const ev = String(args.ref).match(/^Timecode (\d+)\.(\d+)\.(\d+)\.1\.1\.(\d+)$/);
      if (ev) {
        const e = this.shows.get(Number(ev[1]))!.groups[Number(ev[2]) - 1][Number(ev[3]) - 1].events[Number(ev[4]) - 1];
        this.edits.push(`${args.property} ${ev[4]}=${args.value}`);
        if (!this.ignoreToken) e.token = String(args.value);
        return { value: e.token };
      }
      const part = String(args.ref).match(/^Timecode (\d+)\.(\d+)(?:\.(\d+))?$/);
      if (part) {
        const show = this.shows.get(Number(part[1]))!;
        if (part[3]) {
          this.edits.push(`${args.property} of track ${part[3]}=${args.value}`);
          const tr = show.groups[Number(part[2]) - 1][Number(part[3]) - 1];
          if (!this.ignorePlay) tr.play = String(args.value);
          return { value: this.ignorePlay ? "" : tr.play };
        }
        (show.groupNames ??= {})[Number(part[2])] = String(args.value);
        return { value: String(args.value) };
      }
      const s = this.shows.get(Number(String(args.ref).replace("Timecode ", "")))!;
      const p = String(args.property);
      if (p === "Name") s.name = String(args.value);
      else if (p === "Cursor") { s.cursor = Number(args.value); if (s.playing) s.playing = { since: Date.now(), from: s.cursor }; }
      else s.settings[p] = String(args.value);
      return { value: p === "Name" ? s.name : p === "Cursor" ? s.cursor.toFixed(2) : s.settings[p] };
    });
    h.fake.on("cmd", (args) => {
      const c = String(args.command);
      this.commands.push(c);
      let m: RegExpMatchArray | null;
      if ((m = c.match(/^Store Timecode (\d+) \/NoConfirmation$/))) { this.show(Number(m[1])); return { feedback: "OK" }; }
      if ((m = c.match(/^Delete Timecode (\d+)\.(\d+) \/NoConfirmation$/))) { if (this.failDelete) return { feedback: "Illegal object" }; this.shows.get(Number(m[1]))!.groups.splice(Number(m[2]) - 1, 1); return { feedback: "OK" }; }
      if ((m = c.match(/^Assign Sound (\d+) At Timecode (\d+)\.(\d+)\.(\d+)$/))) { this.shows.get(Number(m[2]))!.groups[Number(m[3]) - 1][Number(m[4]) - 1].sound = Number(m[1]); return { feedback: "OK" }; }
      if ((m = c.match(/^Set Timecode (\d+) Property "Duration" "([^"]+)"$/))) { if (!this.ignoreDuration) this.shows.get(Number(m[1]))!.duration = displaySeconds(m[2])!; return { feedback: "OK" }; }
      if ((m = c.match(/^Go Timecode (\d+)$/))) { const s = this.shows.get(Number(m[1]))!; s.playing = { since: Date.now(), from: s.cursor }; return { feedback: "OK" }; }
      if ((m = c.match(/^Off Timecode (\d+)$/))) { const s = this.shows.get(Number(m[1]))!; this.tick(s); s.playing = undefined; return { feedback: "OK" }; }
      if ((m = c.match(/^Top Timecode (\d+)$/))) { const s = this.shows.get(Number(m[1]))!; s.cursor = 0; if (s.playing) s.playing = { since: Date.now(), from: 0 }; return { feedback: "OK" }; }
      throw new Error(`unexpected command ${c}`);
    });
  }
}

const code = (token: string) => ["Go+", "Goto", "Off"].indexOf(token) + 1;

let h: Harness;
let con: Console;
before(async () => {
  h = await startHarness(registerTimecodeTools, { requestTimeoutMs: 2000 });
});
after(async () => {
  await h.close();
});
beforeEach(() => {
  h.fake.reset();
  con = new Console();
  con.install(h);
  con.seq(908);
  con.seq(909, [1]);
});
const stepError = (r: any, name: string) => r.steps?.find((s: { name: string }) => s.name === name)?.error ?? "";
const playing = () => con.commands.filter((c) => /^(Go|Record|Top|Off) Timecode/.test(c));
const SHOW = [
  { sequence: 908, events: [{ at: 0.3, action: "go" }, { at: 0.6, action: "go" }, { at: 0.8, action: "goto", cue: 1 }, { at: 1.0, action: "off" }] },
  { sequence: 909, events: [{ at: 0.2, action: "flash_press" }, { at: 0.7, action: "flash_release" }] },
];

// ---------------------------------------------------------------------------
// gma3_build_timecode
// ---------------------------------------------------------------------------

test("create builds the group, the tracks, targets and events in time order, verifies them and never plays", async () => {
  const { result, isError } = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "create", name: "Opening", fps: 25, settings: { loop_mode: "off", tc_slot: "internal", switch_off: "off" }, tracks: SHOW });
  assert.equal(isError, false, JSON.stringify(result.steps.filter((s: any) => s.status !== "succeeded")));
  assert.equal(result.verification.status, "matched", JSON.stringify(result.verification));
  assert.deepEqual(playing(), [], "editing never plays or records");
  assert.equal(result.played, false);
  assert.deepEqual(con.edits, ["add_group", "add_track", "set_target", "set_target", "add_events", "add_events"]);
  const s = con.shows.get(901)!;
  assert.deepEqual(s.groups[0][0].events.map((e) => [e.raw, e.token]), [[toRaw(0.3), "Go+"], [toRaw(0.6), "Go+"], [toRaw(0.8), "Goto"], [toRaw(1), "Off"]]);
  assert.deepEqual(s.groups[0][1].events.map((e) => [e.token, e.status]), [["Flash", "On"], ["Flash", "Off"]]);
  assert.deepEqual([s.name, s.settings.LoopMode, s.settings.TCSlot, s.settings.SwitchOff], ["Opening", "Off", "-1", "Playbacks Off"]);
  assert.deepEqual(result.show.tracks[0].events.map((e: any) => e.time), ["0:00:00:08", "0:00:00:15", "0:00:00:20", "0:00:01:00"]);
});

test("a long track is sent in requests of at most TC_EVENTS_PER_REQUEST events, in time order (#145)", async () => {
  const events = Array.from({ length: 2 * TC_EVENTS_PER_REQUEST + 5 }, (_, i) => ({ at: 0.1 * (i + 1), action: "go" }));
  const { result, isError } = await h.callJson("gma3_build_timecode", { timecode: 902, mode: "create", fps: 25, tracks: [{ sequence: 908, events }] });
  assert.equal(isError, false, JSON.stringify(result.steps.filter((s: any) => s.status !== "succeeded")));
  assert.equal(result.verification.status, "matched", JSON.stringify(result.verification));
  const sizes = h.fake.requests.filter((r) => r.op === "timecode.edit" && r.args.action === "add_events").map((r) => (r.args.events as unknown[]).length);
  assert.deepEqual(sizes, [TC_EVENTS_PER_REQUEST, TC_EVENTS_PER_REQUEST, 5]);
  assert.deepEqual(result.steps.filter((s: any) => s.name.startsWith("events_")).map((s: any) => s.name), ["events_1.1", "events_1.2", "events_1.3"]);
  const raws = con.shows.get(902)!.groups[0][0].events.map((e) => e.raw);
  assert.deepEqual(raws, [...raws].sort((a, b) => a - b));
  assert.equal(raws.length, events.length);
});

test("targets and cues are checked first; modes, playing shows and unpaired presses are refused", async () => {
  const missing = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "create", tracks: [{ sequence: 950, events: [{ at: 1, action: "go" }] }, { sequence: 908, events: [{ at: 1, action: "goto", cue: 7 }] }] });
  assert.match(stepError(missing.result, "check_targets"), /not in the show: Sequence 950, Sequence 908 Cue 7/);
  assert.equal(con.commands.length, 0);
  con.show(901);
  const exists = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "create", tracks: SHOW });
  assert.match(stepError(exists.result, "read_timecode"), /already exists.*use mode replace or append/);
  const noShow = await h.callJson("gma3_build_timecode", { timecode: 902, mode: "append", tracks: SHOW });
  assert.match(stepError(noShow.result, "read_timecode"), /does not exist; use mode create/);
  con.shows.get(901)!.playing = { since: Date.now(), from: 0 };
  const busy = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "replace", tracks: SHOW });
  assert.match(stepError(busy.result, "read_timecode"), /is playing; stop it first/);
  const unpaired = await h.callJson("gma3_build_timecode", { timecode: 903, mode: "create", tracks: [{ sequence: 909, events: [{ at: 1, action: "flash_press" }] }] });
  assert.match(unpaired.result.validationErrors.join(), /never released.*allow_unpaired/);
  assert.equal(con.commands.length, 0);
});

test("replace removes the groups and keeps the show; append keeps the earlier groups", async () => {
  await h.callJson("gma3_build_timecode", { timecode: 901, mode: "create", tracks: [SHOW[0]] });
  con.commands = [];
  const rep = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "replace", tracks: [SHOW[1]] });
  assert.equal(rep.result.verification.status, "matched", JSON.stringify(rep.result.verification));
  assert.deepEqual(con.commands, ["Delete Timecode 901.1 /NoConfirmation"]);
  const app = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "append", tracks: [SHOW[0]] });
  assert.equal(app.result.verification.status, "matched", JSON.stringify(app.result.verification));
  assert.equal(app.result.group, 2);
  assert.equal(con.shows.get(901)!.groups.length, 2);
});

test("events as text: a time and a cue or action, held for some seconds; the same events as objects", () => {
  const text = parseTrack("t", { sequence: 9, events: "1 3; 2.5 off\n0:00:04.5 cue 2 go;  6 flash for 0.5 ; 6.5 flash for 0.5;8 4 for 2;10 1;" }, undefined);
  const objects = parseTrack("t", { sequence: 9, events: [{ at: 1, cue: 3 }, { at: 2.5, action: "off" }, { at: 4.5, cue: 2, action: "go" }, { at: 6, action: "flash", for: 0.5 }, { at: 6.5, action: "flash_press", for: 0.5 }, { at: 8, cue: 4, for: 2 }, "10 1"] }, undefined);
  assert.deepEqual(text, objects);
  assert.deepEqual(orderEvents(text.events).map((e) => [e.seconds, e.action, e.cueNo ?? null, !!e.auto]), [
    [1, "goto", 3, true], [2.5, "off", null, false], [4.5, "go", 2, false],
    // An end comes before what starts at the same time.
    [6, "flash_press", null, false], [6.5, "flash_release", null, false], [6.5, "flash_press", null, false], [7, "flash_release", null, false],
    [8, "goto", 4, true], [10, "off", null, false], [10, "goto", 1, true],
  ]);
  assert.deepEqual(pairProblems(text.events), []);
  for (const [events, re] of [["1", /must read/], ["1 flash", /needs for/], ["1 off for 2", /not with off/], ["1 3 off", /must read/], ["1 cue off", /not a cue number/], ["1 flash for 0", /longer than 0/], ["1 off go", /not a cue number/], ["1 bang", /action must be one of/], ["x 3", /must be seconds/], ["1 flash_release for 1", /not with flash_release/], [" ; ", /non-empty list/], ["", /non-empty list/]] as const) {
    assert.throws(() => parseTrack("t", { sequence: 9, events }, undefined), (e: unknown) => e instanceof ValidationError && re.test(e.message), events);
  }
  assert.throws(() => parseTrack("t", { sequence: 9, events: [{ at: 1, cue: 1, until: 3 }] }, undefined), /until is not an event field/);
  assert.throws(() => parseTrack("t", { sequence: 9, play: "no", events: "1 1" }, undefined), /play must be true or false/);
});

test("play: false switches a track off before it gets events; a track that stays on is a mismatch", async () => {
  const tracks = [{ sequence: 908, events: "0.3 1; 1 off" }, { sequence: 909, play: false, events: "0.2 flash for 0.5" }];
  const { result } = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "create", group_name: "Effects", tracks });
  assert.equal(result.verification.status, "matched", JSON.stringify(result.verification));
  assert.match(result.verification.checked, /switched off where asked/);
  assert.deepEqual(con.edits, ["add_group", "add_track", "set_target", "set_target", "Play of track 2=No", "add_events", "add_events"]);
  assert.deepEqual([con.shows.get(901)!.groupNames, con.shows.get(901)!.groups[0].map((t) => t.play)], [{ 1: "Effects" }, [undefined, "No"]]);
  assert.deepEqual(result.show.tracks.map((t: any) => t.play), [undefined, false], "a track that is on says nothing");
  const read = await h.callJson("gma3_timecodes", { timecode: 901, summary: true });
  assert.deepEqual(read.result.tracks.map((t: any) => t.play), [undefined, false]);

  con.edits = [];
  con.ignorePlay = true;
  const bad = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "append", tracks });
  assert.equal(bad.isError, true);
  assert.match(stepError(bad.result, "play_off_2"), /did not apply Play="No"/);
  assert.ok(!con.edits.includes("add_events"), "no events on a track that should be off and is not");
});

test("replace_group builds the last group again: its name, switched off tracks and sound stay, the other groups too", async () => {
  await h.callJson("gma3_build_timecode", { timecode: 901, mode: "create", tracks: [SHOW[0]], sound: 2, duration: 30 });
  await h.callJson("gma3_build_timecode", { timecode: 901, mode: "append", group_name: "FX", tracks: [{ sequence: 909, play: false, events: "0.2 flash for 0.5" }] });
  const main = structuredClone(con.shows.get(901)!.groups[0]);
  con.commands = [];
  const { result } = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "replace_group", group: 2, tracks: [{ sequence: 909, events: "5 flash for 1; 7 1 for 1" }, { sequence: 908, events: "20 2 for 1" }] });
  assert.equal(result.verification.status, "matched", JSON.stringify(result.verification));
  const s = con.shows.get(901)!;
  assert.deepEqual(con.commands.filter((c) => /^Delete/.test(c)), ["Delete Timecode 901.2 /NoConfirmation"]);
  assert.deepEqual(s.groups[0], main, "the first group, with the song, is untouched");
  assert.equal(s.groups.length, 2);
  assert.equal(s.groupNames![2], "FX");
  assert.deepEqual(s.groups[1].map((t) => t.play), ["No", "No"], "a sequence new in a group that was all off is off too");
  assert.match(result.warnings.join(), /Sequence 909, 908: switched off, as in the show before/);
  assert.equal(con.duration(s), 30, "the length of the song stays");
  const armed = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "replace_group", group: 2, group_name: "FX armed", tracks: [{ sequence: 909, play: true, events: "5 flash for 1" }] });
  assert.equal(armed.result.verification.status, "matched", JSON.stringify(armed.result.verification));
  assert.deepEqual([s.groups[1].map((t) => t.play), s.groupNames![2]], [[undefined], "FX armed"]);

  con.commands = [];
  con.edits = [];
  for (const [args, re] of [[{ group: 1 }, /only the last track group/], [{ group: 3 }, /has no track group 3/]] as const) {
    const r = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "replace_group", ...args, tracks: [SHOW[0]] });
    assert.match(stepError(r.result, "read_timecode"), re);
  }
  con.show(902);
  assert.match(stepError((await h.callJson("gma3_build_timecode", { timecode: 902, mode: "replace_group", group: 1, tracks: [SHOW[0]] })).result, "read_timecode"), /no track group; use mode append/);
  assert.match((await h.callJson("gma3_build_timecode", { timecode: 901, mode: "append", group: 2, tracks: [SHOW[0]] })).result.validationErrors.join(), /group goes with mode replace_group/);
  assert.deepEqual([con.commands, con.edits], [[], []]);
});

const FX = { sequence: 909, events: "5 flash for 1" };
const effects = async () => {
  await h.callJson("gma3_build_timecode", { timecode: 901, mode: "create", tracks: [SHOW[0]] });
  const r = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "append", tracks: [{ ...FX, play: false }] });
  assert.equal(r.result.verification.status, "matched");
  con.commands = [];
  con.edits = [];
  return con.shows.get(901)!;
};
const build = (args: Record<string, unknown>) => h.callJson("gma3_build_timecode", { timecode: 901, tracks: [FX], ...args });

test("replace_group: the same call again after a failed one cannot hit another group", async () => {
  const s = await effects();
  assert.match((await build({ mode: "replace_group" })).result.validationErrors.join(), /needs group/);
  con.failAddGroup = true;
  const failed = await build({ mode: "replace_group", group: 2 });
  assert.equal(failed.isError, true);
  assert.match(failed.result.warnings.join(), /track group 2 of before is deleted.*not built.*play: false for Sequence 909/);
  assert.doesNotMatch(failed.result.warnings.join(), /as in the show before/, "nothing was switched off");
  con.failAddGroup = false;
  const main = structuredClone(s.groups[0]);
  const again = await build({ mode: "replace_group", group: 2 });
  assert.match(stepError(again.result, "read_timecode"), /has no track group 2/);
  assert.deepEqual(s.groups, [main]);
});

test("a build that failed halfway is not taken for a group that was switched on", async () => {
  const s = await effects();
  con.ignorePlay = true;
  const failed = await build({ mode: "replace_group", group: 2 });
  assert.match(failed.result.warnings.join(), /only partly built.*play: false for Sequence 909/);
  con.ignorePlay = false;
  for (const mode of ["replace_group", "replace"]) {
    const again = await build({ mode, ...(mode === "replace" ? {} : { group: 2 }) });
    assert.match(stepError(again.result, "read_timecode"), /no target or no events.*Give play/, mode);
  }
  const told = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "replace_group", group: 2, tracks: [{ ...FX, play: false }] });
  assert.equal(told.result.verification.status, "matched", JSON.stringify(told.result.verification));
  assert.deepEqual(s.groups[1].map((t) => t.play), ["No"]);
});

test("switched off stays off with replace and append too, also through a time range; an unread state refuses", async () => {
  let s = await effects();
  for (const [args, group] of [[{ mode: "append" }, 3], [{ mode: "replace" }, 1]] as const) {
    const r = await build(args);
    assert.equal(r.result.verification.status, "matched", JSON.stringify(r.result.verification));
    assert.match(r.result.warnings.join(), /Sequence 909: switched off, as in the show before/);
    assert.deepEqual(s.groups[group - 1].map((t) => t.play), ["No"]);
  }
  con.shows.clear();
  s = await effects();
  s.groups[1][0].play = undefined;
  con.rangeOff.add("2.1");
  const read = await h.callJson("gma3_timecodes", { timecode: 901, summary: true });
  assert.equal(read.result.tracks[1].play, false);
  const preview = await build({ mode: "replace_group", group: 2, preview: true });
  assert.deepEqual(preview.result.keptOff, [909]);
  con.rangeOff.clear();
  con.darkPlay.add("2.1");
  const dark = await h.callJson("gma3_timecodes", { timecode: 901, summary: true });
  assert.equal(dark.result.tracks[1].play, null);
  assert.match(dark.result.problems.join(), /whether it is switched off could not be read/);
  for (const args of [{ mode: "replace_group", group: 2 }, { mode: "replace" }, { mode: "append" }]) {
    assert.match(stepError((await build(args)).result, "read_timecode"), /Sequence 909 is switched off could not be read/);
  }
  const blind = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "replace_group", group: 2, tracks: [{ ...FX, play: false }] });
  assert.equal(blind.result.verification.status, "mismatched", "off cannot be confirmed");
});

test("replace names what it does not build again; an earlier group whose Play changes is a mismatch", async () => {
  const s = await effects();
  con.markers = 3;
  s.groups[1][0].offset = "2.00";
  const r = await build({ mode: "replace_group", group: 2, preview: true });
  assert.match(r.result.warnings.join(), /not built again: 3 marker\(s\) of track group 2; the time ranges .* of track 1 of group 2/);
  const before = con.read(901) as any;
  const after = structuredClone(before);
  after.tracks[0].play = "No";
  assert.match(compareShow(after, before, "append", 2, [], []).join(), /track group 1, which existed before, changed/);
});

test("for: an end meets the next event exactly; an off that ends a later cue is a warning; off tracks do not count for go", async () => {
  const at = (events: string) => orderEvents(parseTrack("t", { sequence: 909, events }, undefined).events).map((e) => [e.action, e.raw]);
  for (let a = 1; a < 60; a++) for (let l = 1; l < 20; l++) {
    const [x, y] = [a / 10, l / 10];
    const e = at(`${x} flash for ${y}; ${Number((x + y).toFixed(1))} flash for 0.1`);
    assert.deepEqual([e.map((q) => q[0]).join(), e[1][1]], ["flash_press,flash_release,flash_press,flash_release", e[2][1]], `${x} for ${y}`);
  }
  const cut = await h.callJson("gma3_build_timecode", { timecode: 903, mode: "create", preview: true, tracks: [{ sequence: 908, events: "12.5 1 for 5; 14 2" }] });
  assert.match(cut.result.warnings.join(), /off at 0:00:17.500 .* also ends what starts at 0:00:14.000/);

  const go = await h.callJson("gma3_build_timecode", { timecode: 903, mode: "create", preview: true, detail: true, tracks: [{ sequence: 908, play: false, events: "1 1" }, { sequence: 908, events: "2 2" }] });
  assert.equal(go.result.plan[1].events[0].action, "goto", "cue 1 is on a track that does not run");
  const both = await h.callJson("gma3_build_timecode", { timecode: 903, mode: "create", preview: true, detail: true, tracks: [{ sequence: 908, events: "1 1" }, { sequence: 908, events: "2 2" }] });
  assert.equal(both.result.plan[1].events[0].action, "go");
});

test("while a build waits for the console the events are not read", async () => {
  await h.callJson("gma3_build_timecode", { timecode: 901, mode: "create", tracks: SHOW });
  const reads = h.fake.requests.filter((r) => r.op === "timecode.read").map((r) => r.args.maxEvents ?? "all");
  assert.deepEqual(reads, ["all", 0, 0, "all"], "before, the group, the second track, the read-back");
});

test("a read-back that lost the target or the events is a mismatch", async () => {
  con.dropTarget = true;
  const t = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "create", tracks: [SHOW[0]] });
  assert.equal(t.result.verification.status, "mismatched");
  assert.match(t.result.verification.detail, /track 1 targets nothing, not Sequence 908/);
  con.dropTarget = false;
  con.shows.clear();
  con.dropEvents = true;
  const e = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "create", tracks: [SHOW[0]] });
  assert.match(e.result.verification.detail, /track 1 has 0 event\(s\), 4 expected/);
});

test("sound: a sound track after the sequence tracks, with the length of the song, read back", async () => {
  assert.deepEqual([12.5, 1043.2, 3723.5, 60].map(durationText), ["12.5", "17m23.2", "1h02m3.5", "1m0"]);
  for (const x of [12.5, 1043.2, 3723.5, 60]) assert.equal(displaySeconds(durationText(x)), x);
  const r = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "create", tracks: SHOW, sound: 2, duration: "17:23.2" });
  assert.equal(r.isError, false, JSON.stringify(r.result));
  assert.equal(r.result.verification.status, "matched", JSON.stringify(r.result.verification));
  assert.deepEqual(con.commands, ["Store Timecode 901 /NoConfirmation", "Assign Sound 2 At Timecode 901.1.3", 'Set Timecode 901 Property "Duration" "17m23.2"']);
  assert.deepEqual(con.shows.get(901)!.groups[0].map((t) => [t.target, t.sound ?? null]), [[908, null], [909, null], [null, 2]]);
  assert.deepEqual(r.result.sounds, [{ track: 3, sound: 2 }]);
  assert.deepEqual(r.result.show.problems, [], "a sound target is not a problem");
  const missing = await h.callJson("gma3_build_timecode", { timecode: 902, mode: "create", tracks: SHOW, sound: 9 });
  assert.match(stepError(missing.result, "check_targets"), /not in the show: Sound 9/);
  assert.equal(con.shows.has(902), false);
  const noLength = await h.callJson("gma3_build_timecode", { timecode: 902, mode: "create", tracks: SHOW, sound: 2 });
  assert.match(noLength.result.warnings.join(), /no duration given/);
});

test("replace keeps the sound track and the length of the show; sound: false or another number changes it", async () => {
  await h.callJson("gma3_build_timecode", { timecode: 901, mode: "create", tracks: [SHOW[0]], sound: 2, duration: 100 });
  con.commands = [];
  const kept = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "replace", tracks: SHOW });
  assert.equal(kept.result.verification.status, "matched", JSON.stringify(kept.result.verification));
  assert.deepEqual(con.commands, ["Delete Timecode 901.1 /NoConfirmation", "Assign Sound 2 At Timecode 901.1.3", 'Set Timecode 901 Property "Duration" "1m40"']);
  assert.deepEqual(kept.result.sounds, [{ track: 3, sound: 2, kept: true }]);
  const other = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "replace", tracks: [SHOW[0]], sound: 3, duration: 50 });
  assert.equal(other.result.verification.status, "matched", JSON.stringify(other.result.verification));
  assert.deepEqual(con.shows.get(901)!.groups[0].map((t) => t.sound ?? null), [null, 3]);
  const none = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "replace", tracks: [SHOW[0]], sound: false });
  assert.match(none.result.warnings.join(), /sound track the show had is removed/);
  assert.equal(con.shows.get(901)!.groups[0].length, 1);
});

test("replace refuses a sound with another speed, or with a start, offset or length that could not be read; nothing is deleted", async () => {
  await h.callJson("gma3_build_timecode", { timecode: 901, mode: "create", tracks: [SHOW[0]], sound: 2, duration: 100 });
  const track = con.shows.get(901)!.groups[0][1];
  con.commands.length = 0;
  const replace = async (re: RegExp) => {
    const r = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "replace", tracks: [SHOW[0]] });
    assert.match(stepError(r.result, "read_timecode"), re);
    assert.deepEqual(con.commands, []);
  };
  track.speed = "2.00";
  await replace(/speed factor 2\.00/);
  track.speed = "?";
  await replace(/the speed factor of the sound track 2 .* could not be read/);
  delete track.speed;
  track.rawStart = null;
  await replace(/the start of the sound track 2 .* could not be read/);
  delete track.rawStart;
  track.offset = null;
  await replace(/the offset of/);
  delete track.offset;
  con.omit.add("RawDuration");
  await replace(/the length of Timecode 901 could not be read/);
});

test("replace keeps a length of its own without a sound and with another one; a kept track that differs is named", async () => {
  await h.callJson("gma3_build_timecode", { timecode: 901, mode: "create", tracks: [SHOW[0]], duration: 100 });
  const plain = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "replace", tracks: [SHOW[0]], preview: true });
  assert.deepEqual(plain.result.duration, { seconds: 100, time: "0:01:40.000", kept: true });
  const other = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "replace", tracks: [SHOW[0]], sound: 3 });
  assert.equal(other.result.show.durationSeconds, 100);
  assert.equal(other.result.warnings, undefined);
  con.shows.get(901)!.groups[0][1].rangeDuration = "10.00";
  const kept = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "replace", tracks: [SHOW[0]] });
  assert.match(kept.result.warnings.join(), /differs from before: length of its time range null, was "10\.00"/);
});

test("a build that fails after the old groups were deleted says that the sound is not back", async () => {
  await h.callJson("gma3_build_timecode", { timecode: 901, mode: "create", tracks: [SHOW[0]], sound: 2, duration: 100 });
  con.failAddGroup = true;
  const r = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "replace", tracks: [SHOW[0]] });
  assert.equal(r.result.outcome, "partial", JSON.stringify(r.result.steps));
  assert.deepEqual(r.result.sounds, [{ track: 2, sound: 2, lost: true }]);
  assert.match(r.result.warnings.join(), /NOT back: Sound 2 \(length 0:01:40\.000\)/);
});

test("a replace that fails says what became of the length, and nothing is called lost when nothing was deleted", async () => {
  await h.callJson("gma3_build_timecode", { timecode: 901, mode: "create", tracks: [SHOW[0]], duration: 100 });
  con.failAddGroup = true;
  const r = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "replace", tracks: [SHOW[0]] });
  assert.equal(r.result.duration.set, false);
  assert.match(r.result.warnings.join(), /length 0:01:40\.000 was NOT set again/);
  con.failAddGroup = false;
  await h.callJson("gma3_build_timecode", { timecode: 902, mode: "create", tracks: [SHOW[0]], sound: 2, duration: 100 });
  con.failDelete = true;
  const kept = await h.callJson("gma3_build_timecode", { timecode: 902, mode: "replace", tracks: [SHOW[0]] });
  assert.equal(kept.result.outcome, "failed", JSON.stringify(kept.result.steps));
  assert.deepEqual(kept.result.sounds, [{ track: 2, sound: 2, kept: true }]);
  assert.doesNotMatch(JSON.stringify(kept.result.warnings ?? []), /NOT/);
});

test("replace refuses a sound track it cannot put back, and a length the console does not take is a mismatch", async () => {
  await h.callJson("gma3_build_timecode", { timecode: 901, mode: "create", tracks: [SHOW[0]], sound: 2, duration: 100 });
  const track = con.shows.get(901)!.groups[0][1];
  for (const [over, re] of [[{ rawStart: toRaw(5) }, /starts at 0:00:05/], [{ offset: "2.00" }, /has an offset of 2\.00/]] as const) {
    Object.assign(track, { rawStart: undefined, offset: undefined }, over);
    con.commands = [];
    const r = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "replace", tracks: [SHOW[0]] });
    assert.match(stepError(r.result, "read_timecode"), re);
    assert.deepEqual(con.commands, [], "nothing is deleted");
  }
  Object.assign(track, { rawStart: undefined, offset: undefined });
  con.ignoreDuration = true;
  const bad = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "replace", tracks: [SHOW[0]], duration: 80 });
  assert.match(bad.result.verification.detail, /the duration reads 0:01:40\.000, not 0:01:20\.000/);
});

// ---------------------------------------------------------------------------
// gma3_timecodes and gma3_timecode_transport
// ---------------------------------------------------------------------------

test("read lists the pool and one show; a deleted target is a problem", async () => {
  await h.callJson("gma3_build_timecode", { timecode: 901, mode: "create", name: "Opening", tracks: SHOW });
  const pool = await h.callJson("gma3_timecodes", {});
  assert.deepEqual(pool.result.timecodes, [{ timecode: 901, name: "Opening", groups: 1 }]);
  con.seqs.delete(909);
  const one = await h.callJson("gma3_timecodes", { timecode: 901, fps: 30 });
  assert.equal(one.result.tracks[0].events[2].action, "goto");
  assert.deepEqual(one.result.tracks[0].events[2].cue, { sequence: 908, cue: 1 });
  assert.equal(one.result.tracks[0].events[1].time, "0:00:00:18");
  assert.match(one.result.problems.join(), /group 1 track 2 has no target .*its 2 event\(s\) do nothing/);
  assert.deepEqual(one.result.source.tcSlot, { source: "internal" });
  assert.match(one.result.recording.armed, /never record/);
  // summary: the tracks with counts and times, no events.
  const short = await h.callJson("gma3_timecodes", { timecode: 901, summary: true });
  assert.equal(short.result.name, "Opening");
  assert.equal(short.result.eventCount, one.result.eventCount);
  for (const [i, tr] of short.result.tracks.entries()) {
    const full = one.result.tracks[i].events;
    assert.equal(tr.events, full.length);
    assert.equal((Object.values(tr.actions) as number[]).reduce((a, b) => a + b, 0), full.length);
    assert.equal(tr.first.seconds, full[0].seconds);
    assert.equal(tr.last.seconds, full.at(-1).seconds);
  }
  assert.equal(short.result.tracks[0].actions.goto, 1);
  assert.match(short.result.problems.join(), /has no target/);
  assert.equal((await h.callJson("gma3_timecodes", { summary: true })).isError, true);
  // Only some events.
  const some = await h.callJson("gma3_timecodes", { timecode: 901, cues: [1, 77] });
  assert.deepEqual(some.result.tracks.flatMap((t: any) => t.events.map((e: any) => e.cue.cue)), [1]);
  assert.deepEqual(some.result.cuesWithoutEvent, [77]);
  const at = one.result.tracks[0].events[1].seconds;
  const part = await h.callJson("gma3_timecodes", { timecode: 901, from: at, until: at });
  assert.ok(part.result.listed >= 1 && part.result.tracks.every((t: any) => t.events.every((e: any) => e.seconds === at)), part.text);
  assert.equal((await h.callJson("gma3_timecodes", { timecode: 901, cues: [1], summary: true })).isError, true);
});

test("the event list comes from the compact read, with the events that do not run their command", async () => {
  await h.callJson("gma3_build_timecode", { timecode: 901, mode: "create", tracks: SHOW });
  con.shows.get(901)!.groups[0][0].events[1].noExecute = true;
  const reads = () => h.fake.requests.filter((r) => r.op === "timecode.read").map((r) => r.args);
  h.fake.requests.length = 0;
  const now = (await h.callJson("gma3_timecodes", { timecode: 901 })).result;
  assert.deepEqual(reads(), [{ timecode: 901, packed: true, execute: true }]);
  assert.deepEqual(now.tracks.flatMap((t: any) => t.events.filter((e: any) => e.executeCommand === false).map((e: any) => e.index)), [2]);
  // Bridge 0.64.0 does not name them: everything is read once more, from then on straight away.
  con.listsExecute = false;
  h.fake.requests.length = 0;
  assert.deepEqual((await h.callJson("gma3_timecodes", { timecode: 901 })).result, now);
  assert.deepEqual((await h.callJson("gma3_timecodes", { timecode: 901 })).result, now);
  assert.deepEqual(reads(), [{ timecode: 901, packed: true, execute: true }, { timecode: 901 }, { timecode: 901 }]);
  con.packs = false;
  assert.deepEqual((await h.callJson("gma3_timecodes", { timecode: 901 })).result, now);
});

test("play checks the crossed events against the observed cue changes in order; stop, rewind and seek are verified", async () => {
  await h.callJson("gma3_build_timecode", { timecode: 901, mode: "create", settings: { loop_mode: "off" }, tracks: SHOW });
  const play = await h.callJson("gma3_timecode_transport", { timecode: 901, action: "play", observe_seconds: 1.6, interval_ms: 20 });
  assert.equal(play.isError, false, JSON.stringify(play.result));
  assert.equal(play.result.verification.status, "matched", JSON.stringify(play.result.verification));
  assert.deepEqual(play.result.events.filter((e: any) => e.sequence === 908).map((e: any) => [e.action, e.expected?.cue, e.expected?.active, !!e.observed]), [["go", 1, true, true], ["go", 2, true, true], ["goto", 1, true, true], ["off", 1, false, true]]);
  assert.equal(play.result.execution.dispatched, true);
  assert.equal(play.result.execution.observed.playing, false, "LoopMode off stops at the end");
  // Repeated playback: rewind and play again.
  const top = await h.callJson("gma3_timecode_transport", { timecode: 901, action: "rewind" });
  assert.equal(top.result.verification.status, "matched", JSON.stringify(top.result.verification));
  con.seqs.get(908)!.active = false;
  const again = await h.callJson("gma3_timecode_transport", { timecode: 901, action: "play", observe_seconds: 1.6, interval_ms: 20 });
  assert.equal(again.result.verification.status, "matched");
  // Seek past the Go events, play: only the later events are crossed.
  const seek = await h.callJson("gma3_timecode_transport", { timecode: 901, action: "seek", to: 0.75 });
  assert.equal(seek.result.verification.status, "matched", JSON.stringify(seek.result.verification));
  const late = await h.callJson("gma3_timecode_transport", { timecode: 901, action: "play", observe_seconds: 1, interval_ms: 20 });
  assert.deepEqual(late.result.events.map((e: any) => e.action), ["goto", "off"]);
  const stop = await h.callJson("gma3_timecode_transport", { timecode: 901, action: "stop" });
  assert.equal(stop.result.verification.status, "matched");
  assert.ok(!con.commands.some((c) => c.startsWith("Record")), "recording is never sent");
});

test("a play whose events do not show up is a mismatch", async () => {
  await h.callJson("gma3_build_timecode", { timecode: 901, mode: "create", settings: { loop_mode: "off" }, tracks: [SHOW[0]] });
  con.seqs.get(908)!.cues = [1, 2, 3];
  // The sequence does not react: break the fake's playback for it.
  const q = con.seqs.get(908)!;
  Object.defineProperty(q, "cue", { get: () => null, set: () => {} });
  Object.defineProperty(q, "active", { get: () => false, set: () => {} });
  const play = await h.callJson("gma3_timecode_transport", { timecode: 901, action: "play", observe_seconds: 1.4, interval_ms: 20 });
  assert.equal(play.isError, true);
  assert.equal(play.result.verification.status, "mismatched");
});

// ---------------------------------------------------------------------------
// Review 1 regressions
// ---------------------------------------------------------------------------

test("an unknown lock or playback state refuses changing an existing show", async () => {
  await h.callJson("gma3_build_timecode", { timecode: 901, mode: "create", tracks: [SHOW[0]] });
  con.commands = [];
  con.shows.get(901)!.playing = { since: Date.now(), from: 0 };
  con.omit.add("playing");
  const p = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "replace", tracks: [SHOW[1]] });
  assert.match(stepError(p.result, "read_timecode"), /whether Timecode 901 is playing could not be read/);
  con.omit = new Set(["Lock"]);
  con.shows.get(901)!.playing = undefined;
  const l = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "append", tracks: [SHOW[1]] });
  assert.match(stepError(l.result, "read_timecode"), /the Lock of Timecode 901 could not be read/);
  assert.deepEqual(con.commands, [], "no group was deleted or added");
  assert.equal(con.shows.get(901)!.groups.length, 1);
});

const ev = (seconds: number, sequence: number, action: any, cue?: number) => ({ seconds, time: `${seconds}`, sequence, action, ...(cue !== undefined ? { cue } : {}) });
const initial = () => new Map([[1, { cue: null, active: false }], [2, { cue: null, active: false }]]);
const cues = new Map([[1, [1, 2, 3]], [2, [1, 2, 3]]]);

test("events on two sequences seen in the same sample both match; their order is reported as unresolved", () => {
  const m = matchEvents({
    events: [ev(0.02, 1, "goto", 2), ev(0.04, 2, "goto", 3)],
    // One sample saw both: sequence 2's read came after sequence 1's in that sample.
    changes: [{ ms: 100, cursor: 0.05, sequence: 1, cue: 2, active: true }, { ms: 100, cursor: 0.05, sequence: 2, cue: 3, active: true }],
    initial: initial(),
    cues,
    skew: 0.06,
  });
  assert.deepEqual(m.events.map((e) => e.result), ["matched", "matched"]);
  assert.equal(m.unresolved.length, 1);
  const v = m.verification("x");
  assert.equal(v.status, "matched", JSON.stringify(v));
  assert.match(v.detail!, /order of 1 pair.* not resolved by the sampling/);
  // Seen in the opposite order by a later sample of sequence 2: still resolved per sequence, not a cross-sequence inversion.
  const m2 = matchEvents({ events: [ev(0.02, 1, "goto", 2), ev(0.04, 2, "goto", 3)], changes: [{ ms: 90, cursor: 0.04, sequence: 2, cue: 3, active: true }, { ms: 110, cursor: 0.06, sequence: 1, cue: 2, active: true }], initial: initial(), cues, skew: 0.06 });
  assert.equal(m2.verification("x").status, "matched");
});

test("an earlier unrelated change cannot verify a later event", () => {
  const m = matchEvents({ events: [ev(0.3, 1, "goto", 2)], changes: [{ ms: 20, cursor: 0.02, sequence: 1, cue: 2, active: true }], initial: initial(), cues, skew: 0.06 });
  assert.equal(m.events[0].result, "missed");
  assert.equal(m.verification("x").status, "mismatched");
  const later = matchEvents({ events: [ev(0.3, 1, "goto", 2)], changes: [{ ms: 20, cursor: 0.02, sequence: 1, cue: 1, active: true }, { ms: 310, cursor: 0.31, sequence: 1, cue: 2, active: true }], initial: initial(), cues, skew: 0.06 });
  assert.equal(later.events[0].result, "matched");
  assert.equal(later.events[0].observed!.cursor, 0.31);
  // Within the read skew before the event (the cursor is read before the sequence): accepted.
  const skewed = matchEvents({ events: [ev(0.5, 1, "goto", 2)], changes: [{ ms: 500, cursor: 0.46, sequence: 1, cue: 2, active: true }], initial: initial(), cues, skew: 0.06 });
  assert.equal(skewed.events[0].result, "matched");
});

test("a change after the next event's window is not taken; resolvable cross-sequence inversions are mismatches", () => {
  // Sequence 1: goto 2 at 0.2, goto 3 at 1.0; only cue 2 is seen, at 1.5 (after the next event): goto 2 is missed.
  const m = matchEvents({ events: [ev(0.2, 1, "goto", 2), ev(1.0, 1, "goto", 3)], changes: [{ ms: 1500, cursor: 1.5, sequence: 1, cue: 2, active: true }], initial: initial(), cues, skew: 0.06 });
  assert.deepEqual(m.events.map((e) => e.result), ["missed", "missed"]);
  // Two sequences 1 s apart, observed the wrong way round (both inside their own windows): an inversion.
  const inv = matchEvents({ events: [ev(0.1, 1, "goto", 2), ev(1.1, 2, "goto", 3)], changes: [{ ms: 1200, cursor: 0.1, sequence: 1, cue: 2, active: true }, { ms: 1150, cursor: 1.1, sequence: 2, cue: 3, active: true }], initial: initial(), cues, skew: 0.06 });
  assert.equal(inv.inversions.length, 1);
  assert.equal(inv.verification("x").status, "mismatched");
  // An event whose sequence is already in the expected state is not observable, and alone is unavailable.
  const same = matchEvents({ events: [ev(0.2, 1, "off")], changes: [], initial: initial(), cues, skew: 0.06 });
  assert.equal(same.events[0].result, "unchanged");
  assert.equal(same.verification("x").status, "unavailable");
});

// ---------------------------------------------------------------------------
// Review 2 regression
// ---------------------------------------------------------------------------

test("the read skew covers the whole sample: a slow playback-status read does not push a correct event out of its window", async () => {
  await h.callJson("gma3_build_timecode", { timecode: 901, mode: "create", settings: { loop_mode: "off" }, tracks: [{ sequence: 908, events: [{ at: 0.09, action: "goto", cue: 2 }, { at: 0.9, action: "off" }] }] });
  con.statusDelayMs = 160;
  const play = await h.callJson("gma3_timecode_transport", { timecode: 901, action: "play", observe_seconds: 1.5, interval_ms: 20 });
  const go = play.result.events.find((e: any) => e.action === "goto");
  assert.equal(go.result, "matched", JSON.stringify(play.result.events));
  assert.ok(go.observed.cursor < 0.09 - 0.05, `the change carried a cursor read ~160 ms earlier (${go.observed.cursor})`);
  assert.equal(play.result.verification.status, "matched", JSON.stringify(play.result.verification));
  assert.match(play.result.verification.checked, /- 0\.(1[6-9]|[2-9]\d) s read skew/, "the skew includes the slow read");
});

// ---------------------------------------------------------------------------
// gma3_edit_timecode
// ---------------------------------------------------------------------------

const eventsOf = (track = 0) => con.shows.get(901)!.groups[0][track].events.map((e) => `${e.token}${e.cue ? ` ${e.cue.no}` : ""}@${Math.round((e.raw / RAW_PER_SECOND) * 1000) / 1000}`);
const SONG = [{ sequence: 908, events: [{ at: 1, action: "goto", cue: 1 }, { at: 2, action: "goto", cue: 2 }, { at: 3, action: "goto", cue: 3 }, { at: 4, action: "goto", cue: 1 }, { at: 5, action: "off" }] }];
async function song(extra: Record<string, unknown> = {}) {
  const r = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "create", tracks: SONG, sound: 2, duration: 100, ...extra });
  assert.equal(r.result.verification.status, "matched", r.text);
  con.commands = [];
  con.edits = [];
}

test("edit: one cue moved by its number; the other events, the sound and the length stay, nothing is rebuilt", async () => {
  await song();
  con.lengthFollows = true;
  const { result } = await h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "move", cue: 2, to: "0:02.250" }] });
  assert.equal(result.outcome, "succeeded", JSON.stringify(result));
  assert.equal(result.verification.status, "matched", JSON.stringify(result.verification));
  assert.deepEqual(eventsOf(), ["Goto 1@1", "Goto 2@2.25", "Goto 3@3", "Goto 1@4", "Off@5"]);
  assert.equal(con.shows.get(901)!.groups[0][1].sound, 2);
  assert.deepEqual(con.edits, ["edit_events"], "one edit, no group, track or target touched");
  assert.deepEqual(con.commands, ['Set Timecode 901 Property "Duration" "1m40"'], "only the length is put back where the console let it follow the events");
  assert.deepEqual(result.counts, { moved: 1, changed: 0, removed: 0, added: 0, untouched: 4 });
  assert.equal(result.show.durationSeconds, 100);
});

test("edit: move, change, remove and add in one call, each on the show as it was before", async () => {
  await song();
  const { result } = await h.callJson("gma3_edit_timecode", { timecode: 901, sequence: 908, edits: [
    { op: "move", cue: 3, by: -0.5 }, { op: "change", cue: 3, new_cue: 2 }, { op: "remove", at: 4 }, { op: "remove", action: "off" }, { op: "add", at: 6, action: "goto", cue: 3 },
  ] });
  assert.equal(result.verification?.status, "matched", JSON.stringify(result));
  assert.deepEqual(eventsOf(), ["Goto 1@1", "Goto 2@2", "Goto 2@2.5", "Goto 3@6"]);
  assert.deepEqual(result.edits[2], { edit: 2, op: "remove", sequence: 908, action: "goto", cue: 1, at: "0:00:04.000", raw: 4 * RAW_PER_SECOND });
  assert.deepEqual(con.commands, [], "the length stayed, so it is not written");
});

test("edit: a time range moves together, in requests of at most TC_EVENTS_PER_REQUEST events; removals too", async () => {
  const events = Array.from({ length: 250 }, (_, i) => ({ at: i + 1, action: "goto", cue: 1 + (i % 3) }));
  await song({ tracks: [{ sequence: 908, events }], duration: 400 });
  const moved = await h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "move", from: 21, by: 0.25 }] });
  assert.equal(moved.result.verification.status, "matched", moved.text);
  assert.equal(moved.result.counts.moved, 230);
  assert.deepEqual(con.edits, ["edit_events", "edit_events", "edit_events"]);
  assert.deepEqual(eventsOf().slice(19, 22), ["Goto 2@20", "Goto 3@21.25", "Goto 1@22.25"]);
  const removed = await h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "remove", from: 2, until: 220.25 }, { op: "add", at: 300, action: "off" }] });
  assert.equal(removed.result.verification.status, "matched", removed.text);
  assert.equal(eventsOf().length, 250 - 219 + 1);
  assert.equal(removed.result.edits[0].removed.length ?? removed.result.edits[0].removed.rows.length, 219);
});

test("edit: refused with nothing sent: no match, several matches, a missing cue, two edits of one event, an unpaired press, playing, an old bridge", async () => {
  await song();
  const start = eventsOf();
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ edits: [{ op: "move", at: 2.3, to: 3 }] }, /no event of Sequence 908 matches; the nearest: goto cue 2 at 0:00:02\.000/],
    [{ edits: [{ op: "move", cue: 1, to: 3 }] }, /2 events match \(goto cue 1 at 0:00:01\.000, goto cue 1 at 0:00:04\.000\)/],
    [{ edits: [{ op: "change", cue: 2, new_cue: 9 }] }, /not in the show: Sequence 908 Cue 9/],
    [{ edits: [{ op: "change", action: "off", new_cue: 1 }] }, /names no cue/],
    [{ edits: [{ op: "move", cue: 2, to: 3 }, { op: "remove", at: 2 }] }, /already named by another edit/],
    [{ edits: [{ op: "move", cue: 2, by: -3 }] }, /before the start/],
    [{ edits: [{ op: "add", at: 2, action: "flash_press" }] }, /never released/],
    [{ sequence: 909, edits: [{ op: "remove", at: 2 }] }, /no such sequence track \(the show has group 1 track 1 = Sequence 908\)/],
    [{ edits: [{ op: "remove" }] }, /say which event/],
    [{ edits: [{ op: "move", cue: 2 }] }, /needs either to .* or by/],
    [{ edits: [{ op: "move", from: 1, to: 5 }] }, /moved with by, not to/],
    [{ edits: [{ op: "remove", cue: 2, to: 5 }] }, /to does not go with op remove/],
  ];
  for (const [args, why] of cases) {
    const r = await h.callJson("gma3_edit_timecode", { timecode: 901, ...args });
    assert.equal(r.isError, true, r.text);
    assert.match(r.result.summary, why);
  }
  con.oldBridge = true;
  const old = await h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "add", at: 7, action: "go" }, { op: "remove", cue: 2 }] });
  assert.match(old.result.summary, /needs bridge 0\.62\.0/);
  con.oldBridge = false;
  con.shows.get(901)!.playing = { since: Date.now(), from: 0 };
  const playingShow = await h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "move", cue: 2, to: 3.5 }] });
  assert.match(playingShow.result.summary, /is playing; stop it first/);
  assert.deepEqual(eventsOf(), start);
  assert.deepEqual([con.edits, con.commands], [[], []]);
});

test("edit: preview sends nothing; a move the console drops is a mismatch; a failed removal says that part may be stored; nothing to do is said", async () => {
  await song();
  const start = eventsOf();
  const p = await h.callJson("gma3_edit_timecode", { timecode: 901, preview: true, edits: [{ op: "move", cue: 2, to: 3 }] });
  assert.equal(p.result.preview, true);
  assert.deepEqual(p.result.edits, [{ edit: 0, op: "move", sequence: 908, action: "goto", cue: 2, at: "0:00:02.000", raw: 2 * RAW_PER_SECOND, to: "0:00:03.000" }]);
  assert.match(p.result.warnings.join(), /several events of one track at 0:00:03\.000/);
  assert.deepEqual([eventsOf(), con.edits], [start, []]);
  const same = await h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "move", cue: 2, to: 2 }] });
  assert.match(same.result.summary, /already is as asked/);
  assert.deepEqual(con.edits, []);
  con.ignoreMove = true;
  const kept = await h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "move", cue: 2, to: 2.5 }] });
  assert.equal(kept.result.verification.status, "mismatched");
  assert.match(kept.result.verification.detail, /event 2 on track 1 of group 1 reads goto cue 2 at 0:00:02\.000, not goto cue 2 at 0:00:02\.500/);
  con.ignoreMove = false;
  con.failRemove = true;
  const half = await h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "move", cue: 2, to: 2.5 }, { op: "remove", cue: 3 }] });
  assert.equal(half.result.outcome, "partial", half.text);
  assert.match(half.result.warnings.join(), /some of the edits may be stored/);
  assert.match(half.result.verification.detail, /has 5 event\(s\), 4 expected/);
});

test("edit: a time range with its own start leaves the length to the console; without one it is put back after a failed step too", async () => {
  await song({ sound: undefined, duration: 65 });
  con.shows.get(901)!.groups[0][0].rawStart = 60 * RAW_PER_SECOND;
  const moved = await h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "move", action: "off", to: 15 }] });
  assert.equal(moved.result.verification.status, "matched", moved.text);
  assert.deepEqual(con.commands, []);
  assert.match(moved.result.warnings.join(), /length of the show is left to the console/);

  con.shows.delete(901);
  const events = Array.from({ length: 150 }, (_, i) => ({ at: i + 1, action: "goto", cue: 1 }));
  await song({ tracks: [{ sequence: 908, events }], duration: 400 });
  con.lengthFollows = true;
  con.failFrom = 2;
  const half = await h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "move", from: 0, by: 0.25 }] });
  assert.equal(half.result.outcome, "partial", half.text);
  assert.deepEqual(con.commands, ['Set Timecode 901 Property "Duration" "6m40"']);
  assert.equal(half.result.show.durationSeconds, 400);
});

test("edit: a cue changed since the read is not removed; old cues are listed; a new stuck press is refused though another went", async () => {
  await song();
  con.afterCheck = () => { con.shows.get(901)!.groups[0][0].events[1].cue!.no = 3; };
  const raced = await h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "remove", cue: 2 }] });
  assert.equal(raced.isError, true);
  assert.equal(eventsOf().length, 5);
  con.afterCheck = undefined;
  const all = await h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "change", from: 1, until: 4, new_cue: 3 }] });
  assert.equal(all.result.verification.status, "matched", all.text);
  assert.deepEqual(all.result.edits[0].before.map((x: any) => x.cue), [1, 3, 3, 1]);
  assert.equal(all.result.counts.changed, 2);

  con.shows.delete(901);
  await song({ tracks: [{ sequence: 909, events: [{ at: 1, action: "flash_press" }, { at: 5, action: "flash_press" }, { at: 6, action: "flash_release" }] }], allow_unpaired: true });
  const stuck = await h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "remove", at: 1 }, { op: "remove", at: 6 }] });
  assert.match(stuck.result.summary, /flash_press at 0:00:05\.000 is never released/);
});

test("edit: nth picks one of two equal events; no event moves past the console's limit", async () => {
  await song({ tracks: [{ sequence: 908, events: [{ at: 1, action: "go" }, { at: 1, action: "go" }, { at: 2, action: "off" }] }] });
  const both = await h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "remove", at: 1 }] });
  assert.match(both.result.summary, /2 events match .*nth/);
  const one = await h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "remove", at: 1, nth: 2 }] });
  assert.equal(one.result.verification.status, "matched", one.text);
  assert.deepEqual(eventsOf(), ["Go+@1", "Off@2"]);
  const far = await h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "move", at: 1, by: 921599 }] });
  assert.match(far.result.summary, /beyond 255h59m59s/);
});

test("cue flow: go only when the cue directly before was called last", () => {
  const best = (xs: Array<[string, number?]>) => cueFlow(xs.map(([action, cue]) => ({ action, cue: cue ?? null })), [1, 2, 2.5, 3].map((no) => ({ no })));
  assert.deepEqual(best([["auto", 1], ["auto", 2], ["auto", 2.5], ["auto", 3]]), ["goto", "go", "go", "go"], "the first event gives the whole look");
  assert.deepEqual(best([["goto", 1], ["auto", 2.5], ["auto", 2], ["auto", 2]]), ["goto", "goto", "goto", "goto"], "skipped, back, again");
  assert.deepEqual(best([["goto", 1], ["off"], ["auto", 2]]), ["goto", null, "goto"]);
  assert.deepEqual(best([["goto", 1], ["pause"], ["auto", 2]]), ["goto", null, "go"]);
  assert.deepEqual(best([["goto", 1], ["go"], ["auto", 2.5]]), ["goto", null, "go"], "go without a cue is the next one");
  assert.deepEqual(best([["go"], ["auto", 2]]), [null, "goto"], "not known where a first go leads");
  assert.deepEqual(best([["goto", 9], ["auto", 1]]), ["goto", "goto"], "a cue that is not in the list");
});

test("cue flow: two tracks at one time, a cue that is gone, and a next cue that starts by itself make goto", () => {
  const cues = [1, 2, 3, 4].map((no) => ({ no }));
  const e = (raw: number, lane: string, action: string | null, cue: number | null) => ({ raw, lane, action, cue });
  assert.deepEqual(cueFlow([e(1, "1.1", "goto", 1), e(2, "1.1", "auto", 2), e(2, "1.2", "goto", 2), e(3, "1.1", "auto", 3), e(4, "1.1", "auto", 4)], cues), ["goto", "goto", "goto", "goto", "go"]);
  assert.deepEqual(cueFlow([e(1, "1.1", "goto", 1), e(2, "1.1", null, null), e(3, "1.1", "auto", 3)], cues), ["goto", null, "goto"]);
  assert.deepEqual(cueFlow([e(1, "a", "goto", 1), e(2, "a", "auto", 2), e(3, "a", "auto", 3)], [{ no: 1 }, { no: 2, self: true }, { no: 3 }]), ["goto", "goto", "go"], "cue 2 follows cue 1 by itself, so a call of it is a second one");
});

test("build and edit: every track of the sequence counts, and a kill on another one", async () => {
  const tracks = (kill: boolean) => [{ sequence: 908, events: [{ at: 1, cue: 1 }, { at: 5, cue: 2 }] }, kill ? { sequence: 909, events: [{ at: 3, action: "kill" }] } : { sequence: 908, events: [{ at: 3, cue: 3 }, { at: 4, action: "off" }] }];
  for (const [n, kill] of [[901, false], [902, true]] as const) {
    const r = await h.callJson("gma3_build_timecode", { timecode: n, mode: "create", tracks: tracks(kill) });
    assert.equal(r.result.verification.status, "matched", r.text);
    assert.deepEqual(con.shows.get(n)!.groups[0][0].events.map((e) => e.token), ["Goto", "Goto"]);
  }
  const e = await h.callJson("gma3_edit_timecode", { timecode: 901, group: 1, track: 1, edits: [{ op: "change", cue: 2, new_action: "auto" }] });
  assert.deepEqual(e.result.edits[0].newAction, "goto", e.text);
  // An appended off makes an existing go wrong: said, though this call did not write it.
  await h.callJson("gma3_build_timecode", { timecode: 903, mode: "create", tracks: [tracks(true)[0]] });
  assert.deepEqual(con.shows.get(903)!.groups[0][0].events.map((x) => x.token), ["Goto", "Go+"]);
  const a = await h.callJson("gma3_build_timecode", { timecode: 903, mode: "append", tracks: [{ sequence: 908, events: [{ at: 2, action: "off" }] }] });
  assert.match(a.result.warnings.join(), /go to cue 2, but it is not certain/);
});

test("go or goto is not guessed: shifted time ranges, another data pool; a Follow cue makes goto; an event without its cue", async () => {
  await song();
  const auto = (o = {}) => h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "change", cue: 2, new_action: "auto", ...o }] });
  con.shows.get(901)!.groups[0][0].rawStart = 5;
  assert.match((await auto()).text, /order of the events is not known, so go or goto cannot be chosen/);
  assert.match((await auto({ new_action: "go" })).result.warnings.join("\n"), /not checked/);
  con.shows.get(901)!.groups[0][0].rawStart = undefined;
  await auto({ new_action: "goto" });
  con.seqAddr = "other.908";
  assert.match((await auto()).text, /another data pool, so go or goto/);
  con.seqAddr = undefined;
  con.triggers = { 2: "Follow" };
  assert.equal((await auto()).result.edits[0].newAction, "goto");
  con.triggers = { 3: "" };
  assert.match((await auto({ new_action: "auto" })).text, /the trigger of cue 3 of Sequence 908 could not be read/);
  con.triggers = {};
  con.offCueTrigger = "Time";
  assert.equal((await auto()).result.edits[0].newAction, "go");
  // A goto without a cue: no action makes sense for it.
  con.shows.get(901)!.groups[0][0].events[1].cue = undefined;
  for (const new_action of ["auto", "go"]) assert.match((await h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "change", at: 2, new_action }] })).text, /names no cue/);
});

test("build: a cue event without an action becomes go or goto; explicit ones that do not fit are named", async () => {
  const r = await h.callJson("gma3_build_timecode", { timecode: 901, mode: "create", tracks: [{ sequence: 908, events: [{ at: 1, cue: 1 }, { at: 2, cue: 2 }, { at: 3, action: "auto", cue: 3 }, { at: 4, cue: 1 }, { at: 5, action: "off" }, { at: 6, cue: 2 }] }] });
  assert.equal(r.result.verification.status, "matched", r.text);
  assert.deepEqual(eventsOf(), ["Goto 1@1", "Go+ 2@2", "Go+ 3@3", "Goto 1@4", "Off@5", "Goto 2@6"]);
  assert.equal(r.result.warnings, undefined);
  const p = await h.callJson("gma3_build_timecode", { timecode: 902, mode: "create", preview: true, settings: { assert_previous_events: false }, tracks: [{ sequence: 908, events: [{ at: 1, action: "goto", cue: 1 }, { at: 2, action: "goto", cue: 2 }, { at: 3, action: "go", cue: 1 }] }] });
  assert.match(p.result.warnings.join("\n"), /go to cue 1, but it is not certain/);
  assert.match(p.result.warnings.join("\n"), /goto cue 2 right after the cue before it: effects .* start over/);
  assert.match(p.result.warnings.join("\n"), /Assert Previous Events is off/);
  con.failCueList = true;
  const u = await h.callJson("gma3_build_timecode", { timecode: 902, mode: "create", tracks: [{ sequence: 908, events: [{ at: 1, cue: 1 }, { at: 2, cue: 2 }] }] });
  assert.match(u.result.warnings.join(), /auto became goto/);
  assert.deepEqual(con.shows.get(902)!.groups[0][0].events.map((e) => e.token), ["Goto", "Goto"]);
});

test("edit: new_action auto over a range sets go where it fits, keeps time and cue, and leaves the rest", async () => {
  await song();
  const p = await h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "change", from: 0, until: 90, new_action: "auto" }], preview: true });
  assert.deepEqual([p.result.edits[0].go, p.result.edits[0].goto], [[2, 3], [1, 1]], p.text);
  assert.deepEqual(con.edits, []);
  const { result } = await h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "change", from: 0, until: 90, new_action: "auto" }] });
  assert.equal(result.verification.status, "matched", JSON.stringify(result));
  assert.deepEqual(eventsOf(), ["Goto 1@1", "Go+ 2@2", "Go+ 3@3", "Goto 1@4", "Off@5"]);
  assert.deepEqual(con.edits, ["Token 2=Go+", "Token 3=Go+"], "only what changes is written");
  assert.equal(result.counts.actions, 2);
  const again = await h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "change", from: 0, until: 90, new_action: "auto" }] });
  assert.match(again.result.summary, /already is as asked/);
  // By its cue, a go event is found like a goto; a moved one keeps its action; and back to goto with the restart named.
  await h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "move", cue: 2, to: 2.5 }] });
  assert.equal(eventsOf()[1], "Go+ 2@2.5");
  const back = await h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "change", cue: 2, new_action: "goto" }, { op: "move", cue: 2, to: 2 }] });
  assert.equal(back.result.verification.status, "matched", back.text);
  assert.equal(eventsOf()[1], "Goto 2@2");
  assert.match(back.result.warnings.join(), /goto cue 2 right after/);
});

test("edit: an added cue is go or goto; a go event whose cue before went away is named, once", async () => {
  await song({ tracks: [{ sequence: 908, events: [{ at: 1, cue: 1 }, { at: 3, cue: 3 }] }] });
  const a = await h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "add", at: 2, cue: 2 }, { op: "change", cue: 3, new_action: "auto" }] });
  assert.equal(a.result.verification.status, "matched", a.text);
  assert.equal(a.result.edits[0].action, "go");
  assert.deepEqual(eventsOf().sort(), ["Go+ 2@2", "Go+ 3@3", "Goto 1@1"]);
  const gone = await h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "remove", cue: 2 }] });
  assert.match(gone.result.warnings.join(), /go to cue 3, but it is not certain/);
  const later = await h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "move", cue: 1, to: 0.5 }] });
  assert.equal(later.result.warnings, undefined, "what was so before is not said again");
});

test("edit: the action is not set on another event, a refused Token fails, an unread cue list refuses auto", async () => {
  await song();
  const go = () => h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "change", cue: 2, new_action: "go" }] });
  con.addressOff = 5;
  const moved = await go();
  assert.equal(moved.isError, true);
  assert.match(moved.text, /is not the event that was read before/);
  assert.equal(eventsOf()[1], "Goto 2@2");
  con.addressOff = 0;
  con.ignoreToken = true;
  assert.match((await go()).text, /did not take Go\+/);
  con.ignoreToken = false;
  con.failCueList = true;
  const auto = await h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "change", cue: 2, new_action: "auto" }] });
  assert.match(auto.text, /go or goto cannot be chosen; give the action/);
  const plain = await go();
  assert.equal(plain.result.verification.status, "matched", plain.text);
  assert.match(plain.result.warnings.join(), /is not checked/);
  const off = await h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "change", action: "off", new_action: "go" }] });
  assert.match(off.text, /names no cue/);
});

test("play: a go event with a cue is expected on that cue", async () => {
  await h.callJson("gma3_build_timecode", { timecode: 901, mode: "create", settings: { loop_mode: "off" }, tracks: [{ sequence: 908, events: [{ at: 0.1, action: "goto", cue: 1 }, { at: 0.4, action: "go", cue: 3 }, { at: 0.8, action: "off" }] }] });
  const { result } = await h.callJson("gma3_timecode_transport", { timecode: 901, action: "play", observe_seconds: 1.2 });
  assert.equal(result.verification.status, "matched", JSON.stringify(result.verification));
});

test("packed events read as the others do; a text that does not add up is a failed read", async () => {
  await song();
  const full = con.read(901) as any;
  const plain = (r: any) => r.events.map((e: any) => [e.group, e.track, e.range, e.subtrack, e.index, e.raw, e.token, e.tokenCode, e.status, e.cue?.addr]);
  assert.deepEqual(plain(unpackEvents(packEvents(full))), plain(full));
  const p = packEvents(full);
  assert.throws(() => unpackEvents({ ...p, eventCount: p.eventCount + 1 }), /listed \d+ of \d+ events/);
  assert.throws(() => unpackEvents({ ...p, packed: { ...p.packed, tokens: {} } }), /could not be read/);
  assert.throws(() => unpackEvents({ ...p, packed: { ...p.packed, cues: [] } }), /could not be read/);
  assert.throws(() => unpackEvents({ ...p, packed: { ...p.packed, text: "nonsense" } }), /could not be read/);
});

for (const packs of [true, false]) test(`edit: a removed event is named with its own note (${packs ? "packed read" : "older bridge"})`, async () => {
  con.packs = packs;
  await song();
  con.shows.get(901)!.groups[0][0].events[1].note = "Drop";
  const one = await h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "remove", cue: 2 }] });
  assert.equal(one.result.verification.status, "matched", one.text);
  assert.equal(one.result.edits[0].note, "Drop", one.text);
  con.shows.get(901)!.groups[0][0].events[0].note = "Start";
  const many = await h.callJson("gma3_edit_timecode", { timecode: 901, edits: [{ op: "remove", from: 0, until: 60 }], preview: true });
  assert.ok(many.text.includes("Start"), many.text);
});

test("edit: go or goto when one call changes switched on and switched off tracks", async () => {
  await h.callJson("gma3_build_timecode", { timecode: 901, mode: "create", tracks: [{ sequence: 908, events: [{ at: 1, action: "goto", cue: 1 }, { at: 3, action: "goto", cue: 2 }] }, { sequence: 908, play: false, events: [{ at: 2, action: "goto", cue: 3 }] }] });
  const s = con.shows.get(901)!;
  s.groups[0][1].play = "No";
  // The switched off track's cue 3 does not run between cue 1 and cue 2, so cue 2 follows cue 1: go.
  const r = await h.callJson("gma3_edit_timecode", { timecode: 901, preview: true, edits: [{ op: "change", group: 1, track: 1, cue: 2, new_action: "auto" }, { op: "change", group: 1, track: 2, cue: 3, new_action: "goto" }] });
  assert.equal(r.result.edits[0].newAction, "go", r.text);
  // The other way round the switched off one is judged as if it ran: cue 3 after cue 1 is a goto.
  const o = await h.callJson("gma3_edit_timecode", { timecode: 901, preview: true, edits: [{ op: "change", group: 1, track: 1, cue: 2, new_action: "auto" }, { op: "change", group: 1, track: 2, cue: 3, new_action: "auto" }] });
  assert.deepEqual([o.result.edits[0].newAction, o.result.edits[1].newAction], ["go", "goto"], o.text);
  for (const x of [r, o]) assert.doesNotMatch(String(x.result.warnings ?? ""), /go to cue 2/, "what was chosen right is not warned about");
  s.groups[0][0].events[1].note = "keep me";
  const range = await h.callJson("gma3_edit_timecode", { timecode: 901, preview: true, edits: [{ op: "change", group: 1, track: 1, from: 0, until: 9, new_action: "auto" }] });
  assert.ok(range.text.includes("keep me"), range.text);
});

/** What the reads since the last look asked for. */
const reads = () => { const r = h.fake.requests.filter((x) => x.op === "timecode.read").map((x) => (x.args.maxEvents === 0 ? "structure" : x.args.only ? "touched" : x.args.packed ? "events" : "all")); h.fake.requests.length = 0; return r; };
const edit1 = (edits: unknown[], o = {}) => h.callJson("gma3_edit_timecode", { timecode: 901, edits, ...o });

test("edits in a row: the second one starts from what the first one left, and reads back only what it touched", async () => {
  await song();
  reads();
  const a = await edit1([{ op: "move", cue: 2, to: 2.5 }]);
  assert.equal(a.result.verification.status, "matched", a.text);
  const first = reads();
  assert.equal(first[0], "events");
  assert.equal(first.at(-1), "touched");
  assert.match(a.result.verification.checked, /the number of events on every track/);
  const b = await edit1([{ op: "remove", at: 3 }, { op: "add", at: 3.5, action: "goto", cue: 3 }]);
  assert.equal(b.result.verification.status, "matched", b.text);
  assert.ok(!reads().includes("events"), "no full read");
  const c = await edit1([{ op: "move", at: 3.5, to: 3.25 }]);
  assert.equal(c.result.verification.status, "matched", c.text);
  assert.ok(!reads().includes("events"));
  assert.ok(eventsOf().includes("Goto 3@3.25"), eventsOf().join());
  // Any other change through the server: read again.
  await h.ctx.mutations.run(async () => {});
  await edit1([{ op: "move", at: 3.25, to: 3.5 }]);
  assert.equal(reads()[0], "events");
});

test("edits in a row: what somebody changed at the console in between is seen", async () => {
  await song();
  await edit1([{ op: "move", cue: 2, to: 2.5 }]);
  const evs = con.shows.get(901)!.groups[0][0].events;
  // The event itself was moved by hand: found at its new time, by a full read.
  evs[1].raw = toRaw(2.75);
  reads();
  const a = await edit1([{ op: "change", at: 2.75, new_cue: 1 }]);
  assert.equal(a.result.verification.status, "matched", a.text);
  assert.ok(reads().includes("events"));
  evs[1].cue = { seq: 908, no: 3 };
  const b = await edit1([{ op: "move", at: 2.75, to: 2.8 }]);
  assert.equal(b.result.verification.status, "matched", b.text);
  assert.equal(eventsOf()[1], "Goto 3@2.8", "its hand-made cue stays");
  // Already as asked by the kept read, but not at the console.
  evs[1].raw = toRaw(2.6);
  const c = await edit1([{ op: "move", at: 2.8, to: 2.8 }]);
  assert.match(c.text, /no event|not found|matches|match/);
  // One more event: the numbers differ.
  await edit1([{ op: "move", at: 2.6, to: 2.8 }]);
  evs.push({ raw: toRaw(6), token: "Off" });
  reads();
  await edit1([{ op: "move", at: 2.8, to: 2.9 }]);
  assert.ok(reads().includes("events"));
});

test("a removal that takes the wrong event, and a move the console ignores, are still found", async () => {
  await song();
  const s = con.shows.get(901)!;
  const real = h.fake.handlerFor("timecode.edit")!;
  h.fake.on("timecode.edit", (args, req) => {
    const r = real(args, req);
    if (args.removes && !args.check) { const evs = s.groups[0][0].events; evs[0] = { ...evs[0], raw: evs[0].raw + 1000 }; }
    return r;
  });
  const wrong = await edit1([{ op: "remove", cue: 2 }]);
  assert.equal(wrong.result.verification.status, "mismatched", wrong.text);
  h.fake.on("timecode.edit", real);
  con.ignoreMove = true;
  const still = await edit1([{ op: "move", cue: 3, to: 3.3 }]);
  assert.equal(still.result.verification.status, "mismatched", still.text);
});

test("append: the new group is read, the earlier ones are counted; an event lost there, a wrong or an extra new one is found", async () => {
  await song();
  reads();
  const add = (at: number) => h.callJson("gma3_build_timecode", { timecode: 901, mode: "append", tracks: [{ sequence: 909, events: [{ at, action: "goto", cue: 1 }, { at: at + 1, action: "off" }] }] });
  const a = await add(10);
  assert.equal(a.result.verification.status, "matched", a.text);
  assert.equal(reads().at(-1), "touched");
  assert.match(a.result.verification.checked, /number of events they had/);
  const s = con.shows.get(901)!;
  const real = h.fake.handlerFor("timecode.edit")!;
  const after = (what: () => void) => h.fake.on("timecode.edit", (args, req) => { const r = real(args, req); if (args.action === "add_events") what(); return r; });
  after(() => void s.groups[0][0].events.pop());
  assert.match((await add(20)).text, /track group 1, which existed before, changed/);
  after(() => void s.groups.at(-1)![0].events.push({ raw: toRaw(50), token: "Off" }));
  assert.match((await add(30)).text, /has 3 event\(s\), 2 expected/);
  after(() => { s.groups.at(-1)![0].events[1].raw += 5; });
  assert.equal((await add(40)).result.verification.status, "mismatched");
});

test("edits in a row: what is chosen by cue, range or auto is chosen on a full read, so a change by hand counts", async () => {
  await song();
  const evs = con.shows.get(901)!.groups[0][0].events;
  await edit1([{ op: "move", at: 2, to: 2.5 }]);
  evs[2].cue = { seq: 908, no: 2 };
  const two = await edit1([{ op: "move", cue: 2, to: 2.6 }]);
  assert.match(two.text, /2 events match/);
  await edit1([{ op: "move", at: 2.5, to: 2.6 }]);
  evs[2].raw = toRaw(2.7);
  const range = await edit1([{ op: "remove", from: 2.5, until: 2.8 }]);
  assert.equal(range.result.edits[0].events, 2, range.text);
  await edit1([{ op: "move", at: 1, to: 1.1 }]);
  reads();
  await edit1([{ op: "add", at: 2, cue: 2 }], { preview: true });
  assert.equal(reads()[0], "events", "go or goto is to be chosen");
});

test("a preview while another change runs reads everything", async () => {
  await song();
  await edit1([{ op: "move", at: 2, to: 2.5 }]);
  let free!: () => void;
  const running = h.ctx.mutations.run(() => new Promise<void>((r) => (free = r)), { counted: false });
  await new Promise((r) => setTimeout(r, 5));
  reads();
  await edit1([{ op: "move", at: 2.5, to: 2.6 }], { preview: true });
  assert.equal(reads()[0], "events");
  free();
  await running;
});
