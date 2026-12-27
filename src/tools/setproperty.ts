/**
 * gma3_set_property's check: the value read back after Set() is compared with the one requested, for plain values.
 *
 * The console keeps the previous value without an error when it does not take a Set() (live 2026-10-22: HazeEnabled
 * on the Show Start's locked RenderQuality "Gobo Animated" read back "No", and only the command line said "Object
 * locked"). So the property and the object's Lock and SystemLocked are read before the write.
 *
 * verification:
 * - "verified": a plain value reads back as requested. A boolean or enum compares case aside (Yes/No spellings only
 *   on a property that reads Yes or No), a number by its raw value when the console gives one, text exactly, spaces
 *   included.
 * - "failed": the read-back is still the old value (an error that names the lock, or says the lock state is unknown),
 *   another plain value, or missing.
 * - "unverified": values the console reformats are not judged here: object references (Appearance, ...), a macro
 *   line's Command and Wait, Tags, durations and other display-converted values. The read-back is returned with the
 *   typed tool that checks it.
 */
import type { Gma3Bridge } from "../bridge.js";
import { stepFromError } from "../results.js";
import { answeredBy, sendMany, type Reply, type SmallRequest } from "../requestmany.js";
import { isNotFoundError, readFields } from "./common.js";
import { fixtureRuns } from "./groups.js";

const LOCK_FIELDS = ["Lock", "SystemLocked"];

/**
 * Properties holding free text, compared exactly: a name "Off" is not the value No, and a case-only rename is a change.
 * The object's property list cannot say which are text (PropertyType is nil on a handle,
 * docs/probes/kb-10-cmdtext-write-macos-2.5.1.md), so they are listed.
 */
const TEXTUAL = /^(name|note|label|text|description|comment|title|cmdtext|path|filename|filepath|prefix|destinationip)$/i;

/** Properties the console reformats, with the typed tool that checks them. */
const REFORMATTED: Array<[RegExp, string]> = [
  [/^(command|wait)$/i, "gma3_macros reads a macro line's Command and Wait, and gma3_edit_macro_line writes and checks them in the console's form"],
  [/^tags$/i, "gma3_tags reads an object's tags, and gma3_assign_tag assigns and checks them"],
];
const REFERENCE_HINT = "gma3_get_object on the object and the referenced one compares them";

const text = (v: unknown): string | undefined => {
  if (v === null || v === undefined) return undefined;
  if (typeof v === "object") {
    const name = (v as { name?: unknown }).name;
    return typeof name === "string" ? name : JSON.stringify(v);
  }
  return String(v);
};

const isLocked = (v: unknown): boolean => typeof v === "string" ? v.trim() !== "" && !/^(no|off|false|0)$/i.test(v.trim()) : v === true;
const isHandle = (v: unknown) => typeof v === "object" && v !== null && typeof (v as { addr?: unknown }).addr === "string";

/**
 * A plain read-back against the request: "match", "differs", or "reformatted" (a number shown in another form: a
 * duration, a unit). A different plain number differs. raw is the asText false value, which decides a number when it is one (SpeedFromX 60
 * reads "1.000000" in the edit role, docs/probes/sb-02-groups-macos-2.5.1.md).
 */
export function comparePlain(got: unknown, want: string | number | boolean, property = "", raw?: unknown): "match" | "differs" | "reformatted" {
  const a = text(got);
  if (a === undefined) return "differs";
  // Text as the bridge sets it (Lua tostring: 2.5 is "2.5", false is "false"), whatever the request's type.
  if (TEXTUAL.test(property)) return a === String(want) ? "match" : "differs";
  const w = String(want).trim();
  if (typeof want === "number" || /^-?\d+(\.\d+)?$/.test(w)) {
    const n = Number(w);
    // A time reads "2.000000" and is stored as 2 x 2^24 (a timecode range's Offset).
    if (typeof raw === "number") return Math.abs(raw - n) < 1e-6 || (raw === Math.round(n * 16777216) && Number(a) === n) ? "match" : "differs";
    // "2.500" for 2.5, "60.00 BPM" for 60.
    const m = a.trim().match(/^(-?\d+(?:\.\d+)?)\s*([a-z%°]*)$/i);
    if (!m) return "reformatted";
    if (Math.abs(Number(m[1]) - n) < 1e-6) return "match";
    return m[2] ? "reformatted" : "differs";
  }
  const x = a.trim().toLowerCase().replace(/\s+/g, " ");
  const y = w.toLowerCase().replace(/\s+/g, " ");
  if (x === y) return "match";
  // Yes/No spellings only for a property that reads Yes or No: an On/Off/Auto enum ignores "Yes" (the DMX Request,
  // docs/probes/su-09-dmx-output-macos-2.5.1.md).
  if ((x === "yes" && /^(yes|on|true|enabled)$/.test(y)) || (x === "no" && /^(no|off|false|disabled)$/.test(y))) return "match";
  return "differs";
}

export interface SetPropertyArgs {
  ref: string;
  property: string;
  value: string | number | boolean;
}

/** Set, read back, compare. failed: the read-back is not the requested value (kept, another value, or unknown); uncertain: there was no read-back. */
export async function setPropertyChecked(bridge: Gma3Bridge, args: SetPropertyArgs): Promise<{ result: Record<string, unknown>; failed: boolean; uncertain?: true }> {
  const { ref, property, value } = args;
  // Setting a lock itself: that field is not what blocks the write, and Lock reads "" when unlocked.
  const lockField = LOCK_FIELDS.find((f) => f.toLowerCase() === property.toLowerCase());
  const before = await readFields(bridge, ref, lockField ? LOCK_FIELDS : [property, ...LOCK_FIELDS]).catch(() => null);
  const res = (await bridge.request("set", { ref, property, value })) as Record<string, unknown>;
  // A lock reads "" when unlocked and "UL" when locked (onPC 2.5.1, docs/probes/sb-01-playback-macos-2.5.1.md).
  const lockState = (v: unknown) => (v === undefined || v === null ? undefined : isLocked(v) ? "Yes" : "No");
  const old = lockField ? (before ? lockState(before[lockField]) : undefined) : before?.[property];
  const got = lockField ? lockState(res.value) : res.value;
  // A text property compares with the text as stored: value is trimmed, exact (0.44.0) is not.
  const asStored = TEXTUAL.test(property) && typeof res.exact === "string" ? res.exact : got;
  const unchanged = old !== undefined && old !== null && got !== undefined && got !== null && text(got) === text(old);

  const locks = LOCK_FIELDS.filter((f) => f !== lockField && isLocked(before?.[f]));
  // Unlocked only when every lock field was read: the bridge leaves out a field whose read raised.
  const lockRead = before !== null && LOCK_FIELDS.every((f) => f === lockField || (before[f] !== undefined && before[f] !== null));
  const lock = {
    state: locks.length ? "locked" : lockRead ? "unlocked" : "unknown",
    ...Object.fromEntries(LOCK_FIELDS.filter((f) => f !== lockField && before?.[f] !== undefined).map((f) => [f, before?.[f]])),
  };
  const lockText = locks.map((f) => `${f} = ${JSON.stringify(before?.[f])}`).join(", ");
  const base = { ...res, requested: value, before: old ?? null, lock };
  const unverified = (why: string, hint?: string) => ({
    result: { ...base, verification: "unverified", verified: false, unchanged, note: why, ...(hint ? { hint } : {}) },
    failed: false,
  });

  if (got === undefined || got === null) {
    // No value with readOk: the property is empty (a cleared reference reads nil). Without readOk the read failed.
    if (res.readOk === true) return unverified(`${property} of ${ref} reads nothing after the write (an empty property, such as a cleared reference); this tool does not judge it`, REFERENCE_HINT);
    return { result: { ...base, verification: "failed", verified: false, error: `${property} of ${ref} could not be read back after the write${typeof res.readError === "string" ? ` (${res.readError})` : ""}; whether the console applied ${JSON.stringify(value)} is unknown` }, failed: true, uncertain: true };
  }
  const reformatted = REFORMATTED.find(([re]) => re.test(property));
  if (reformatted) return unverified(`the console stores ${property} in its own form, which this tool does not judge: it reads ${JSON.stringify(got)}`, reformatted[1]);

  let outcome: "match" | "differs" | "reformatted";
  if (lockField) outcome = got === lockState(value === true ? "Yes" : value === false ? "No" : value) ? "match" : "differs";
  else {
    let raw: unknown;
    if (!TEXTUAL.test(property)) {
      // The raw value tells a reference (a handle) from a plain value. The bridge leaves out a field whose read
      // raised, so no raw value is unknown, never a plain match (a kept appearance can be named "Yes").
      try {
        raw = isHandle(got) ? got : (await readFields(bridge, ref, [property], { asText: false }))?.[property];
      } catch {
        raw = undefined;
      }
      if (raw === undefined || raw === null) return unverified(`the raw value of ${property} could not be read, so whether it is a plain value or a reference is unknown: it reads ${JSON.stringify(got)}`);
      if (isHandle(raw)) return unverified(`${property} holds an object reference, which this tool does not judge: it reads ${JSON.stringify(text(got))}`, REFERENCE_HINT);
    }
    outcome = comparePlain(asStored, value, property, raw);
  }

  if (outcome === "match") {
    // Already the requested value: the end state is right, but on a locked object the write itself was refused.
    const note = unchanged && locks.length ? { note: `${property} already read ${JSON.stringify(old)}; ${ref} is locked (${lockText}), so the console did not take the write itself` } : {};
    return { result: { ...base, verification: "verified", verified: true, ...note }, failed: false };
  }
  if (!unchanged && outcome === "reformatted") return unverified(`${property} reads ${JSON.stringify(got)}, a form of the value this tool does not judge (a duration, a unit, a display conversion)`);
  const unlock = locks.includes("Lock") ? `Unlock it first (Unlock ${ref}), set the property, and lock it again` : "SystemLocked is the console's own read-only lock, which Unlock does not remove";
  const error = unchanged
    ? locks.length
      ? `${ref} is locked (${lockText}): the console kept ${property} = ${JSON.stringify(got)} and did not apply ${JSON.stringify(value)}. ${unlock}`
      : lock.state === "unknown"
        ? `the console did not apply ${property} = ${JSON.stringify(value)} on ${ref}: it still reads ${JSON.stringify(got)}, and whether ${ref} is locked is unknown (its Lock could not be read)`
        : `the console did not apply ${property} = ${JSON.stringify(value)} on ${ref}: it still reads ${JSON.stringify(got)} (the console silently keeps the previous value when it does not accept one)`
    : old !== undefined && old !== null
      ? `${property} of ${ref} reads ${JSON.stringify(got)} after the write (it was ${JSON.stringify(old)}), not ${JSON.stringify(value)}: the console put its own value in place of one it does not accept`
      : `${property} of ${ref} reads ${JSON.stringify(got)} after the write, not ${JSON.stringify(value)}; the value before could not be read, so whether the console applied it is unknown`;
  return { result: { ...base, verification: "failed", verified: false, error }, failed: true };
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const MAX_WRITES = 300;

/** "Fixture 101 Thru 104" as its objects; anything else is one object. The range is only read where the last word is a number. */
export function expandRefs(refs: unknown): string[] {
  if (!Array.isArray(refs) || !refs.length) throw new Error('refs must be a non-empty list ("Fixture 101 Thru 106", "Page 1.113")');
  const out: string[] = [];
  for (const r of refs) {
    if (typeof r !== "string" || !r.trim() || /[+;\u0000-\u001f]/.test(r)) throw new Error(`refs: ${JSON.stringify(r)} is not one object or "<object> a Thru b"`);
    const s = r.trim();
    const m = s.match(/^((?:.*\s)?[A-Za-z]+\s+(?:\d+\.)?)(\d+)\s+thru\s+(\d+)$/i);
    if (!m) {
      if (/\bthru\b/i.test(s)) throw new Error(`refs: ${JSON.stringify(r)}: a range needs whole numbers ("Fixture 101 Thru 106")`);
      out.push(s);
      continue;
    }
    if (/\bcue\s+\d+\.$/i.test(m[1])) throw new Error(`refs: ${JSON.stringify(r)}: name the cues one by one; a cue number's decimals are no count`);
    const [a, b] = [Number(m[2]), Number(m[3])];
    if (b < a || b - a >= MAX_WRITES) throw new Error(`refs: ${JSON.stringify(r)} is not a range of 1 to ${MAX_WRITES} objects`);
    for (let n = a; n <= b; n++) out.push(`${m[1]}${n}`);
  }
  return [...new Set(out)];
}

/** The reverse of expandRefs: "Fixture 107 Thru 112 + 301". */
function compactRefs(refs: string[]): string {
  const by = new Map<string, string[]>();
  for (const r of refs) { const m = r.match(/^(.*\D)(\d+)$/); by.set(m ? m[1] : r, [...(by.get(m ? m[1] : r) ?? []), ...(m ? [m[2]] : [])]); }
  return [...by].map(([p, ns]) => (ns.length ? `${p}${fixtureRuns(ns)}` : p)).join("; ");
}

/**
 * The same properties on many objects: every object is read first (a missing one refuses the call), then each write runs
 * and is checked as in the single form. Independent writes go on after a refused one; an unknown outcome stops the rest.
 */
export async function setPropertyMany(bridge: Gma3Bridge, raw: { refs?: unknown; property?: string; value?: string | number | boolean; properties?: Record<string, string | number | boolean>; detail?: boolean }): Promise<{ result: Record<string, unknown>; failed: boolean }> {
  const refs = expandRefs(raw.refs);
  if (raw.properties !== undefined && (raw.property !== undefined || raw.value !== undefined)) throw new Error("give property and value, or properties, not both");
  const props = raw.properties ? Object.entries(raw.properties) : raw.property !== undefined && raw.value !== undefined ? [[raw.property, raw.value] as [string, string | number | boolean]] : [];
  if (!props.length) throw new Error("give property and value, or properties {name: value}");
  if (refs.length * props.length > MAX_WRITES) throw new Error(`${refs.length * props.length} writes; at most ${MAX_WRITES} per call`);
  const missing: string[] = [];
  let unreadable: unknown;
  await sendMany(bridge, refs.map((ref) => ({ op: "objects" as const, args: { ref, fields: ["Name"], limit: 1 } })), (i, r) => {
    if (!r.ok && !isNotFoundError(r.error)) { unreadable = r.error; return false; }
    const item = r.ok ? (r.result as { items?: Array<{ invalid?: boolean }> } | null)?.items?.[0] : undefined;
    if (!item || item.invalid) missing.push(refs[i]);
    return true;
  }, { stopOnError: false });
  if (unreadable) throw unreadable;
  if (missing.length) return { result: { verification: "failed", error: `not in the show: ${missing.join(", ")}; nothing was written` }, failed: true };
  const problems: Array<Record<string, unknown>> = [];
  let verified = 0;
  let already = 0;
  let unverified = 0;
  let sent = 0;
  const all: Array<Record<string, unknown>> = [];
  let stopped: string | undefined;
  const was = new Map<string, string[]>();
  /** Already judged after its write, so the raw read that follows says nothing more. */
  let judgedEarly: SetPropertyArgs | undefined;
  let lastError: string | undefined;
  const writes = props.flatMap(([property, value]) => refs.map((ref) => ({ ref, property, value })));
  // As setPropertyChecked sends them for one write: the values before, the write, and the raw value.
  const requests = writes.flatMap(({ ref, property, value }): SmallRequest[] => {
    const lock = LOCK_FIELDS.some((f) => f.toLowerCase() === property.toLowerCase());
    return [
      { op: "objects", args: { ref, fields: lock ? LOCK_FIELDS : [property, ...LOCK_FIELDS], limit: 1 } },
      { op: "set", args: { ref, property, value }, expect: String(value) },
      { op: "objects", args: { ref, fields: [property], limit: 1, asText: false } },
    ];
  });
  let replies: Reply[] = [];
  const judge = async ({ ref, property, value }: SetPropertyArgs): Promise<boolean> => {
    sent++;
    try {
      const { result: r, failed, uncertain } = await setPropertyChecked(answeredBy(bridge, ...replies), { ref, property, value });
      if (raw.detail === true) all.push({ ref, property, before: r.before ?? null, reads: r.value ?? null, verification: r.verification });
      if (failed) problems.push({ ref, property, reads: r.value ?? null, error: r.error });
      if (uncertain) { stopped = `${ref} ${property} could not be read back, so whether it was applied is unknown; the writes after it were not sent`; return false; }
      if (failed) return true;
      if (r.verified === true) {
        verified++;
        const b = String(r.before ?? "");
        if (text(r.before) === text(r.value)) already++;
        else was.set(`${property}: ${JSON.stringify(b)}`, [...(was.get(`${property}: ${JSON.stringify(b)}`) ?? []), ref]);
      } else {
        unverified++;
        problems.push({ ref, property, reads: r.value ?? null, unverified: r.note, ...(r.hint ? { hint: r.hint } : {}) });
      }
      return true;
    } catch (err) {
      const step = stepFromError("set", err, { op: "set" });
      problems.push({ ref, property, error: step.error, outcome: step.status });
      if (step.status !== "unknown") return true;
      stopped = `${ref} ${property}: no answer, so whether it was applied is unknown; the writes after it were not sent`;
      return false;
    }
  };
  // The bridge ends a batch after a write that does not read back as asked, so nothing follows one that is judged unknown.
  const done = await sendMany(bridge, requests, async (i, r) => {
    replies.push(r);
    // A write that raised, or without a value read back, is judged at once.
    const w = writes[Math.floor(i / 3)];
    const blind = i % 3 === 1 && (!r.ok || (r.result as { value?: unknown } | null)?.value === undefined || (r.result as { value?: unknown }).value === null);
    if (!r.ok) lastError = errorText(r.error);
    if (i % 3 !== 2 && !blind) return true;
    if (i % 3 === 2 && judgedEarly === w) { replies = []; return true; }
    const go = await judge(w);
    replies = [];
    if (i % 3 === 1) judgedEarly = w;
    return go;
  });
  if (done.lost) {
    // The writes among the lost requests: each is the second of its three.
    const from = Math.ceil((done.lost.from - 2) / 3);
    const end = Math.floor((done.lost.to - 2) / 3);
    if (end >= from) {
      const first = writes[from];
      sent = end + 1;
      stopped = `no answer (${lastError}): whether the writes from ${first.ref} ${first.property} to ${writes[end].ref} ${writes[end].property}, sent together, were applied is unknown; nothing was sent after them`;
    }
  }
  if (sent < writes.length && !stopped) stopped = `${lastError ?? "the bridge stopped answering"}; the writes after it were not sent`;
  const total = refs.length * props.length;
  const bad = problems.length - unverified;
  return {
    result: {
      verification: bad || stopped ? "failed" : unverified ? "unverified" : "verified",
      summary: `${verified} of ${total} write(s) read back as requested${already ? ` (${already} had the value before)` : ""}${unverified ? `, ${unverified} not judged` : ""}${bad ? `, ${bad} failed` : ""}${sent < total ? `, ${total - sent} not sent` : ""}.`,
      // What was there before, so that a change can be taken back.
      ...(was.size ? { before: Object.fromEntries([...was].map(([k, r]) => [k, compactRefs(r)])) } : {}),
      ...(problems.length ? { problems: problems.slice(0, 40) } : {}),
      ...(problems.length > 40 ? { notShown: problems.length - 40 } : {}),
      ...(stopped ? { stopped } : {}),
      ...(all.length ? { writes: all } : {}),
    },
    failed: bad > 0 || stopped !== undefined,
  };
}
