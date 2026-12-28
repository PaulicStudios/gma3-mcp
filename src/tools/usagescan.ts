/**
 * Where a pool object is used, searched object by object: the fallback for gma3_pool_objects' delete check.
 *
 * The console's References property answers this for some classes only: onPC 2.5.1.1 does not return it for a sequence
 * (2026-12-25), and then a delete could only be refused, or forced blind. This reads the places that can name an object:
 *
 *   by object     executors (findReferencesWhere, in the caller), timecode tracks and their Goto events, layout elements,
 *                 recipe lines of cues and presets (groups and MAtricks)
 *   by text       cue part commands and macro lines that name it by number, range or quoted name
 *
 * Everything that could not be read is `incomplete`: the caller must treat it as a possible use. What is never searched
 * is NOT_SEARCHED, and the caller says so. Agenda entries are counted only: with any, the search is incomplete.
 */
import type { Gma3Bridge } from "../bridge.js";
import { READ_AHEAD, aheadTimeout, readAhead } from "../ahead.js";
import { listCues, listSequences, unconfirmedListings } from "./analysis.js";
import { readAgendas } from "./agenda.js";
import { dataPoolOf } from "./datapool.js";
import { readAllChildren } from "./poolusage.js";
import { readLines } from "./recipes.js";
import { readTimecode } from "./timecode.js";

export const NOT_SEARCHED = "remotes (DMX, MIDI, analogue inputs), views, quickeys, plugin code, other data pools and commands sent from outside the console";

/** Wall-clock budget of one search; what is left after it makes the search incomplete. */
const SCAN_MS = 90_000;

export interface ScanTarget {
  /** "Sequence", "Group", ... */
  keyword: string;
  pool?: number;
  no: number;
  name?: string;
  addr?: string;
}

interface UsageEntry {
  /** The object that holds the use ("Sequence 3"): its own uses go with it. */
  owner: string;
  where: string;
  text?: string;
  /** Named by object: "Sequence 5", "Group 3", or an address. */
  ref?: string;
  addr?: string;
}

export interface UsageIndex {
  entries: UsageEntry[];
  incomplete: string[];
  searched: Record<string, number>;
  recipeLines: boolean;
}

// ---------------------------------------------------------------------------
// Command text
// ---------------------------------------------------------------------------

/** Shortest abbreviation taken for each keyword; shorter or ambiguous ones would match other keywords ("Ma"). */
const KEYWORD_MIN: Record<string, number> = { Sequence: 2, Group: 2, Macro: 3, MAtricks: 3, Timecode: 4, Layout: 3, Preset: 2 };

const isKeyword = (word: string, keyword: string): boolean => {
  const w = word.toLowerCase();
  const k = keyword.toLowerCase();
  return w === `${k}s` || (w.length >= (KEYWORD_MIN[keyword] ?? k.length) && k.startsWith(w));
};

/** Words after which a variable is a value or another kind of object: "At $level", "Fixture $f". */
const OTHER_OBJECT = /^(at|fixture|channel|cue|part|page|executor|exec|fader|fade|delay|group|sequence|seq|macro|matricks|timecode|layout|preset)$/i;

/** Whether a name, possibly with `*` in it, is the object's: "yes", "maybe" for a pattern that matches, or false. */
function nameMatch(text: string, name: string | undefined): "yes" | "maybe" | false {
  const x = text.trim().toLowerCase();
  if (x.includes("*")) {
    if (name === undefined) return "maybe";
    const re = new RegExp(`^${x.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "s");
    return re.test(name) ? "maybe" : false;
  }
  return name !== undefined && name !== "" && x === name ? "yes" : false;
}

/**
 * Whether a command text names the object: "yes" for its number (alone, in a + list or in a Thru range) after its
 * keyword, or its name; "maybe" when the text could mean it in a way this does not resolve: a variable, a wildcard, or
 * its keyword followed by anything else than a number or a quoted name ("Sequences[n]", "Sequence Selected").
 * Errs towards a use: an excluded number ("- 5") still counts. "variable": nothing names the object, but the text has a
 * variable that could hold any object ("Go+ $target"); that says nothing about this one, so it is only reported.
 */
export function namesObject(text: string, target: ScanTarget): "yes" | "maybe" | "variable" | false {
  const tokens = [...text.matchAll(/"[^"]*"?|'[^']*'?|\$[A-Za-z_]\w*|\d+(?:\.\d+)?|[A-Za-z]+|[^\s\w"']/g)].map((m) => ({ t: m[0], at: m.index }));
  const name = target.name?.trim().toLowerCase();
  let maybe = target.addr !== undefined && text.includes(target.addr);
  let variable = false;
  const inPool = (n: string): number | null => {
    if (target.keyword !== "Preset") return Math.trunc(Number(n));
    const [pool, no] = n.split(".");
    return no !== undefined && Number(pool) === target.pool ? Number(no) : null;
  };
  /** Quoted text: a name, or a command or Lua inside the command. */
  const quotedText = (token: string): "yes" | "maybe" | "variable" | false => {
    const inner = token.replace(/^["']/, "").replace(/["']$/, "");
    const byName = nameMatch(inner, name);
    if (byName) return byName;
    // Lua can index the pool by its name: DataPool()["Sequences"][28].
    if (isKeyword(inner, target.keyword)) return "maybe";
    return /[\s.:[($]/.test(inner) ? namesObject(inner, target) : false;
  };
  for (let i = 0; i < tokens.length; i++) {
    const { t: token } = tokens[i];
    if (/^["']/.test(token)) {
      const hit = quotedText(token);
      if (hit === "yes") return "yes";
      if (hit === "maybe") maybe = true;
      if (hit === "variable") variable = true;
      continue;
    }
    if (token.startsWith("$")) {
      // "Go+ $target": the whole object can be in the variable.
      if (i === 0 || !OTHER_OBJECT.test(tokens[i - 1].t)) variable = true;
      continue;
    }
    if (!/^[A-Za-z]+$/.test(token) || !isKeyword(token, target.keyword)) continue;
    // The number list after the keyword: 5, 5 + 7, 1 Thru 9, Thru 9, 1 Thru, Thru.
    let from: number | undefined;
    let open = false;
    /** A list element is expected here: at the start, and after "+", "-" and Thru. */
    let element = true;
    /** The element before was a name: where a range from it starts is not known. */
    let named = false;
    let j = i + 1;
    for (; j < tokens.length; j++) {
      const t = tokens[j].t;
      if (element && /^["']/.test(t)) {
        const hit = quotedText(t);
        if (hit === "yes") return "yes";
        if (hit || open) maybe = true;
        from = undefined;
        open = element = false;
        named = true;
        continue;
      }
      if (/^\d/.test(t)) {
        const n = inPool(t) ?? (target.keyword === "Preset" && open && !t.includes(".") ? Number(t) : null);
        if (n === target.no) return "yes";
        if (open && n !== null && Math.min(from ?? 0, n) <= target.no && target.no <= Math.max(from ?? 0, n)) return "yes";
        if (open && n === null) maybe = true;
        // "Preset 4": the whole pool, or its first half in a form this does not split ("4.*").
        if (target.keyword === "Preset" && !open && !t.includes(".") && Number(t) === target.pool) maybe = true;
        from = n ?? undefined;
        open = element = named = false;
      } else if (/^thru$/i.test(t)) {
        open = element = true;
        if (named) maybe = true;
      }
      else if (t === "+" || t === "-") {
        if (open && (from ?? 0) <= target.no) return "yes";
        open = named = false;
        element = true;
        from = undefined;
      } else if (t === "*" || t.startsWith("$") || t === "@") maybe = true;
      else break;
    }
    if (open && (from ?? 0) <= target.no) return "yes";
    if (j === i + 1) {
      // Neither a number nor a quoted name follows: an unquoted name, or something this does not understand.
      const next = tokens[j];
      const hit = next && /^[A-Za-z]/.test(next.t) ? nameMatch(text.slice(next.at).match(/^[^\s;,"']+/)![0], name) : false;
      if (hit === "yes") return "yes";
      maybe = true;
    }
    i = j - 1;
  }
  return maybe ? "maybe" : variable ? "variable" : false;
}

// ---------------------------------------------------------------------------
// The search
// ---------------------------------------------------------------------------

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
type Row = Record<string, unknown>;

/** Read everything that can name an object, once; usesOf then answers per object. */
export async function buildUsageIndex(bridge: Gma3Bridge, requestTimeoutMs: number, opts: { recipeLines: boolean }): Promise<UsageIndex> {
  const index: UsageIndex = { entries: [], incomplete: [], searched: {}, recipeLines: opts.recipeLines };
  const { entries, incomplete, searched } = index;
  const t = aheadTimeout(requestTimeoutMs);
  const started = Date.now();
  const late = () => Date.now() - started > SCAN_MS;
  const count = (what: string, n = 1) => (searched[what] = (searched[what] ?? 0) + n);
  const unconfirmed = await unconfirmedListings(bridge, t);
  if (unconfirmed) incomplete.push(unconfirmed);

  /** The numbers of a pool's objects, those without children left out when nothing could be in them. */
  const poolNumbers = async (ref: string, what: string, withChildren: boolean): Promise<number[]> => {
    const read = await readAllChildren(bridge, ref, {}, t);
    if (!read.complete) incomplete.push(`the ${what} could not all be listed (${read.reason ?? "unknown reason"})`);
    const out: number[] = [];
    for (const it of read.items as Array<{ index?: number; childCount?: number; invalid?: boolean }>) {
      if (it.invalid || typeof it.index !== "number") incomplete.push(`one of the ${what} has no readable number`);
      else if (!withChildren || it.childCount !== 0) out.push(it.index);
    }
    return out;
  };
  /** Run a read per number, a few at a time; a failed one makes the search incomplete, and so does running out of time. */
  const each = async <T,>(items: Iterable<T>, label: (x: T) => string, read: (x: T) => Promise<void>) => {
    let skipped = 0;
    function* inTime() {
      for (const x of items) {
        if (late()) skipped++;
        else yield x;
      }
    }
    const run = async (x: T) => {
      try {
        await read(x);
      } catch (err) {
        incomplete.push(`${label(x)} could not be read (${errText(err)})`);
      }
    };
    for await (const _ of readAhead(inTime(), run, READ_AHEAD));
    if (skipped) incomplete.push(`${skipped} object(s) were not read within ${SCAN_MS / 1000} s`);
  };
  const recipeUses = (owner: string, where: string, lines: Awaited<ReturnType<typeof readLines>>) => {
    for (const l of lines ?? []) {
      const at = `recipe line ${l.line} of ${where}`;
      if (l.unread?.some((f) => f === "Selection" || f === "MAtricks")) incomplete.push(`${at} could not be read completely`);
      if (l.selection) entries.push({ owner, where: at, ref: `Group ${l.selection.group}` });
      if (l.matricks?.no !== undefined) entries.push({ owner, where: at, ref: `MAtricks ${l.matricks.no}` });
    }
  };

  // Cue part commands, and the recipe lines of cue parts.
  const seqs = await listSequences(bridge, t);
  if (!seqs.complete) incomplete.push(`the sequences could not all be listed (${seqs.reason ?? "unknown reason"})`);
  const cues: Array<{ seq: number; cue: string }> = [];
  await each(seqs.sequences.map((s) => s.no), (s) => `Sequence ${s}`, async (seq) => {
    const list = await listCues(bridge, seq, t);
    if (!list.complete) incomplete.push(`the cues of Sequence ${seq} could not all be listed (${list.reason ?? "unknown reason"})`);
    for (const c of list.cues) cues.push({ seq, cue: c.cue });
    // OffCue and CueZero have commands and recipe lines too; the listing only counts them.
    if (list.special) cues.push({ seq, cue: "OffCue" }, { seq, cue: "CueZero" });
    if (list.special > 2) incomplete.push(`Sequence ${seq} has ${list.special} cues without a cue number, of which only OffCue and CueZero can be read`);
  });
  await each(cues, (c) => `Sequence ${c.seq} Cue ${c.cue}`, async ({ seq, cue }) => {
    const owner = `Sequence ${seq}`;
    const cc = (await bridge.request("cueContents", { ref: `${owner} Cue ${cue}` }, t)) as { parts?: Array<{ part?: unknown; name?: unknown; command?: { text?: unknown }; recipes?: unknown[]; otherChildren?: unknown[] }> };
    count("cues");
    for (const p of cc.parts ?? []) {
      // A part of OffCue and CueZero has no part number of its own, but is named by it ("Part 0").
      const part = typeof p.part === "number" ? p.part : Number(String(p.name ?? "").match(/^Part (\d+)$/)?.[1] ?? NaN);
      const where = `${owner} Cue ${cue}${part ? ` Part ${part}` : ""}`;
      const text = p.command?.text;
      if (typeof text === "string" && text.trim()) entries.push({ owner, where: `the command of ${where}`, text });
      // otherChildren: phaser recipe lines name a group too.
      if (opts.recipeLines && (p.recipes?.length || p.otherChildren?.length)) {
        if (!Number.isInteger(part)) incomplete.push(`a part of ${where} has no readable number, so its recipe lines were not read`);
        else {
          const lines = await readLines(bridge, { kind: "part", sequence: seq, cue, part }, t);
          if (!lines) incomplete.push(`the recipe lines of ${where} could not be read`);
          recipeUses(owner, where, lines);
        }
      }
    }
  });

  // Macro lines.
  await each(await poolNumbers("DataPool.Macros", "macros", true), (n) => `Macro ${n}`, async (n) => {
    const read = await readAllChildren(bridge, `Macro ${n}`, { fields: ["Command"], asText: false }, t);
    if (!read.complete) throw new Error(read.reason ?? "incomplete listing");
    count("macros");
    (read.items as Array<{ index?: number; fields?: Row; fieldErrors?: Row }>).forEach((it, i) => {
      if (it.fieldErrors?.Command !== undefined && it.fieldErrors.Command !== null) incomplete.push(`line ${i + 1} of Macro ${n} could not be read`);
      const text = it.fields?.Command;
      if (typeof text === "string" && text.trim()) entries.push({ owner: `Macro ${n}`, where: `line ${it.index ?? i + 1} of Macro ${n}`, text });
    });
  });

  // Timecode tracks and Goto events. timecode.read takes a number of the current data pool only.
  if (dataPoolOf(bridge) !== undefined) incomplete.push("timecode shows can only be read in the current data pool");
  else
    await each(await poolNumbers("DataPool.Timecodes", "timecode shows", true), (n) => `Timecode ${n}`, async (n) => {
      const r = await readTimecode(bridge, n, t, "events");
      if (!r) return;
      count("timecodes");
      if (r.truncated) incomplete.push(`only ${r.events.length} of ${r.eventCount} events of Timecode ${n} were read`);
      if (r.readErrors) incomplete.push(`${r.readErrors} target(s), cue(s) or child list(s) of Timecode ${n} could not be read`);
      const owner = `Timecode ${n}`;
      for (const tr of r.tracks) {
        // Deleting a target removes its events, so events without a target mean that it was not read.
        if (!tr.target && r.events.some((e) => e.group === tr.group && e.track === tr.track)) incomplete.push(`the target of track ${tr.track} (group ${tr.group}) of Timecode ${n} could not be read`);
        if (!tr.target || tr.target.invalid) continue;
        entries.push({ owner, where: `track ${tr.track} (group ${tr.group}) of Timecode ${n}`, ...(tr.target.addr ? { addr: tr.target.addr } : {}), ...(tr.target.class && tr.target.no !== undefined ? { ref: `${tr.target.class} ${tr.target.no}` } : {}) });
      }
      const goto = new Set(r.events.map((e) => (e.cue && !e.cue.invalid ? e.cue.sequence : undefined)).filter((x): x is number => typeof x === "number"));
      for (const s of goto) entries.push({ owner, where: `Goto events of Timecode ${n}`, ref: `Sequence ${s}` });
    });

  // Layout elements.
  await each(await poolNumbers("DataPool.Layouts", "layouts", true), (n) => `Layout ${n}`, async (n) => {
    const read = await readAllChildren(bridge, `Layout ${n}`, { fields: ["Object"], asText: false }, t);
    if (!read.complete) throw new Error(read.reason ?? "incomplete listing");
    count("layouts");
    (read.items as Array<{ index?: number; fields?: Row; fieldErrors?: Row }>).forEach((it, i) => {
      if (it.fieldErrors?.Object !== undefined && it.fieldErrors.Object !== null) incomplete.push(`element ${i + 1} of Layout ${n} could not be read`);
      const o = it.fields?.Object as { addr?: unknown } | undefined;
      if (o && typeof o === "object" && typeof o.addr === "string") entries.push({ owner: `Layout ${n}`, where: `element ${it.index ?? i + 1} of Layout ${n}`, addr: o.addr });
    });
  });

  // Recipe lines of presets.
  if (opts.recipeLines) {
    const presets: Array<{ pool: number; number: number }> = [];
    await each(await poolNumbers("DataPool.PresetPools", "preset pools", true), (p) => `preset pool ${p}`, async (pool) => {
      for (const number of await poolNumbers(`Preset ${pool}`, `presets of pool ${pool}`, true)) presets.push({ pool, number });
    });
    await each(presets, (p) => `Preset ${p.pool}.${p.number}`, async (p) => {
      count("presets with recipes");
      const ref = `Preset ${p.pool}.${p.number}`;
      recipeUses(ref, ref, await readLines(bridge, { kind: "preset", ...p }, t));
    });
  }

  // The agenda: its entries are not read, so any entry leaves a possible use.
  try {
    const a = await readAgendas(bridge, t);
    if (!a.complete) incomplete.push(`the agenda could not be read completely (${a.error ?? "unknown reason"})`);
    else if (a.slots.length) incomplete.push(`the agenda has ${a.slots.length} entr${a.slots.length === 1 ? "y" : "ies"}, which this search does not look into (gma3_agenda lists them)`);
  } catch (err) {
    incomplete.push(`the agenda could not be read (${errText(err)})`);
  }
  return index;
}

/** The uses of one object in the index, its own uses of itself left out. `possible`: it may be meant. `variables`: a variable could hold any object. */
export function usesOf(index: UsageIndex, target: ScanTarget): { uses: string[]; possible: string[]; variables: string[] } {
  const ref = target.pool !== undefined ? `${target.keyword} ${target.pool}.${target.no}` : `${target.keyword} ${target.no}`;
  const uses: string[] = [];
  const possible: string[] = [];
  const variables: string[] = [];
  for (const e of index.entries) {
    if (e.owner === ref) continue;
    if (e.ref === ref || (target.addr !== undefined && e.addr === target.addr)) uses.push(e.where);
    else if (e.text !== undefined) {
      const hit = namesObject(e.text, target);
      if (hit === "yes") uses.push(`${e.where} (${JSON.stringify(e.text.length > 80 ? `${e.text.slice(0, 80)}...` : e.text)})`);
      else if (hit) (hit === "maybe" ? possible : variables).push(`${e.where} (${JSON.stringify(e.text.length > 80 ? `${e.text.slice(0, 80)}...` : e.text)})`);
    }
  }
  return { uses: [...new Set(uses)], possible: [...new Set(possible)], variables: [...new Set(variables)] };
}
