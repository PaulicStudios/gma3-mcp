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
import { READ_AHEAD, readAhead } from "../ahead.js";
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
const KEYWORD_MIN: Record<string, number> = { Sequence: 2, Group: 2, Macro: 3, MAtricks: 3, Timecode: 5, Layout: 3, Preset: 2 };

const isKeyword = (word: string, keyword: string): boolean => {
  const w = word.toLowerCase();
  const k = keyword.toLowerCase();
  return w === `${k}s` || (w.length >= (KEYWORD_MIN[keyword] ?? k.length) && k.startsWith(w));
};

/**
 * Whether a command text names the object: "yes" for its number (alone, in a + list or in a Thru range) after its
 * keyword or for its name in quotes, "maybe" when the number comes from a variable, a wildcard or the selection.
 * Errs towards a use: an excluded number ("- 5") still counts.
 */
export function namesObject(text: string, target: ScanTarget): "yes" | "maybe" | false {
  const tokens = text.match(/"[^"]*"?|'[^']*'?|\$[A-Za-z_]\w*|\d+(?:\.\d+)?|[A-Za-z]+|[^\s\w"']/g) ?? [];
  const name = target.name?.trim().toLowerCase();
  let maybe = false;
  const inPool = (n: string): number | null => {
    if (target.keyword !== "Preset") return Math.trunc(Number(n));
    const [pool, no] = n.split(".");
    return no !== undefined && Number(pool) === target.pool ? Number(no) : null;
  };
  for (let i = 0; i < tokens.length; i++) {
    const quoted = tokens[i].match(/^["'](.*?)["']?$/s);
    if (quoted) {
      const inner = quoted[1].trim().toLowerCase();
      if (name && inner === name) return "yes";
      // A quoted command inside a command: Lua "Cmd('Go Sequence 5')", a macro's nested text.
      if (/\s/.test(inner)) {
        const nested = namesObject(quoted[1], target);
        if (nested === "yes") return "yes";
        if (nested) maybe = true;
      }
      continue;
    }
    if (!/^[A-Za-z]+$/.test(tokens[i]) || !isKeyword(tokens[i], target.keyword)) continue;
    // The number list after the keyword: 5, 5 + 7, 1 Thru 9, Thru 9, 1 Thru, Thru.
    let from: number | undefined;
    let open = false;
    let j = i + 1;
    for (; j < tokens.length; j++) {
      const t = tokens[j];
      if (/^\d/.test(t)) {
        const n = inPool(t) ?? (target.keyword === "Preset" && open && !t.includes(".") ? Number(t) : null);
        if (n === target.no) return "yes";
        if (open && n !== null && (from ?? 0) <= target.no && target.no <= n) return "yes";
        if (open && n === null) maybe = true;
        // "Preset 4": the whole pool, or its first half in a form this does not split ("4.*").
        if (target.keyword === "Preset" && !open && !t.includes(".") && Number(t) === target.pool) maybe = true;
        from = n ?? undefined;
        open = false;
      } else if (/^thru$/i.test(t)) open = true;
      else if (t === "+" || t === "-") {
        if (open && (from ?? 0) <= target.no) return "yes";
        open = false;
        from = undefined;
      } else if (t === "*" || t.startsWith("$") || t === "@") maybe = true;
      else {
        // A one-word name without quotes ("Go Sequence Main"); a preset pool by name ("Preset Color.12").
        if (j === i + 1 && /^[A-Za-z]+$/.test(t)) {
          if (name && t.toLowerCase() === name) return "yes";
          if (target.keyword === "Preset") maybe = true;
        }
        break;
      }
    }
    if (open && (from ?? 0) <= target.no) return "yes";
    i = j - 1;
  }
  return maybe ? "maybe" : false;
}

// ---------------------------------------------------------------------------
// The search
// ---------------------------------------------------------------------------

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));
type Row = Record<string, unknown>;

/** Read everything that can name an object, once; usesOf then answers per object. */
export async function buildUsageIndex(bridge: Gma3Bridge, t: number, opts: { recipeLines: boolean }): Promise<UsageIndex> {
  const index: UsageIndex = { entries: [], incomplete: [], searched: {}, recipeLines: opts.recipeLines };
  const { entries, incomplete, searched } = index;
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
  });
  await each(cues, (c) => `Sequence ${c.seq} Cue ${c.cue}`, async ({ seq, cue }) => {
    const owner = `Sequence ${seq}`;
    const cc = (await bridge.request("cueContents", { ref: `${owner} Cue ${cue}` }, t)) as { parts?: Array<{ part?: unknown; command?: { text?: unknown }; recipes?: unknown[] }> };
    count("cues");
    for (const p of cc.parts ?? []) {
      const where = `${owner} Cue ${cue}${p.part ? ` Part ${String(p.part)}` : ""}`;
      const text = p.command?.text;
      if (typeof text === "string" && text.trim()) entries.push({ owner, where: `the command of ${where}`, text });
      if (opts.recipeLines && Array.isArray(p.recipes) && p.recipes.length) {
        if (typeof p.part !== "number") incomplete.push(`a part of ${where} has no readable number, so its recipe lines were not read`);
        else recipeUses(owner, where, await readLines(bridge, { kind: "part", sequence: seq, cue, part: p.part }, t));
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
      const r = await readTimecode(bridge, n, t);
      if (!r) return;
      count("timecodes");
      if (r.truncated) incomplete.push(`only ${r.events.length} of ${r.eventCount} events of Timecode ${n} were read`);
      const owner = `Timecode ${n}`;
      for (const tr of r.tracks) {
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

/** The uses of one object in the index, its own uses of itself left out. `possible`: named by a variable or wildcard. */
export function usesOf(index: UsageIndex, target: ScanTarget): { uses: string[]; possible: string[] } {
  const ref = target.pool !== undefined ? `${target.keyword} ${target.pool}.${target.no}` : `${target.keyword} ${target.no}`;
  const uses: string[] = [];
  const possible: string[] = [];
  for (const e of index.entries) {
    if (e.owner === ref) continue;
    if (e.ref === ref || (target.addr !== undefined && e.addr === target.addr)) uses.push(e.where);
    else if (e.text !== undefined) {
      const hit = namesObject(e.text, target);
      if (hit === "yes") uses.push(`${e.where} (${JSON.stringify(e.text.length > 80 ? `${e.text.slice(0, 80)}...` : e.text)})`);
      else if (hit) possible.push(`${e.where} (${JSON.stringify(e.text.length > 80 ? `${e.text.slice(0, 80)}...` : e.text)})`);
    }
  }
  return { uses: [...new Set(uses)], possible: [...new Set(possible)] };
}
