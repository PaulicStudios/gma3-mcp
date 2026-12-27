/**
 * Short answers: the reading tools' results without the repetition, so they use less of the client's context.
 *
 * Applied in one place (src/index.ts wraps every registered tool), after the tool has built its full result. The tools
 * themselves and their result model are unchanged. The short form is still JSON:
 *   - a list of objects becomes a table {all?, cols, rows}: `all` holds the fields that are the same in every row;
 *   - rows that differ only in their fixture are one row, with `fixtures` as ranges ("101-112");
 *   - numbers have 3 decimals (a value that would round to 0 keeps its first digits, so 0 is always a real zero);
 *   - internal native addresses, fixed notes and echoes of the request are left out.
 *
 * Never shortened: an error (outcome other than succeeded, a mismatched read-back), text that is not a JSON object, and
 * any call with detail: true. A null is never dropped; in a table a cell is null also where a row has no such field.
 * If shortening fails for any reason the full answer is returned. GMA3_FULL_ANSWERS=1 turns it off for every call.
 */
import type { ToolResult } from "./results.js";
import { compressRanges } from "./tools/poolusage.js";

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown) => JSON.stringify(v);

/** The description of the `detail` argument the shortened tools get. */
export const DETAIL_ARG = "true: the full, unshortened answer. Default: lists as {all (same in every row), cols, rows}, equal fixtures grouped, 3 decimals.";

// ---------------------------------------------------------------------------
// Building blocks
// ---------------------------------------------------------------------------

/** 3 decimals (or `decimals`); a small value keeps 3 significant digits instead of turning into 0. */
export function roundNumber(n: number, decimals = 3): number {
  if (!Number.isFinite(n) || Number.isInteger(n)) return n;
  const f = 10 ** decimals;
  const r = Math.round(n * f) / f;
  return r === 0 ? Number(n.toPrecision(3)) : r;
}

/** Fixture ids as ranges: whole numbers "101-112, 301", anything else (cells such as 501.3) listed after them. */
export function fixtureRanges(ids: readonly unknown[]): string {
  const whole: number[] = [];
  const other: string[] = [];
  for (const id of ids) {
    const s = String(id);
    if (/^\d+$/.test(s)) whole.push(Number(s));
    else if (!other.includes(s)) other.push(s);
  }
  return [compressRanges(whole), ...other].filter((x) => x !== "").join(", ");
}

/** Rows that are equal apart from `fixture` become one row with `fixtures`; the first occurrence keeps its place. */
export function groupFixtures(rows: readonly unknown[]): unknown[] | null {
  if (rows.length < 2 || !rows.every((r) => isObject(r) && (typeof r.fixture === "string" || typeof r.fixture === "number") && !("fixtures" in r))) return null;
  const groups = new Map<string, { rest: Json; ids: unknown[] }>();
  for (const r of rows as Json[]) {
    const { fixture, ...rest } = r;
    const key = text(rest);
    const g = groups.get(key);
    if (g) g.ids.push(fixture);
    else groups.set(key, { rest, ids: [fixture] });
  }
  // The same fixture twice with equal content is not a set of fixtures: leave such a list alone.
  if ([...groups.values()].some((g) => new Set(g.ids.map(String)).size !== g.ids.length)) return null;
  if (groups.size === rows.length) return null;
  return [...groups.values()].map((g) => ({ fixtures: fixtureRanges(g.ids), ...g.rest }));
}

/** A list of objects as {all, cols, rows}. A field some rows lack is null there only if no row has a real null in it. */
export function toTable(list: readonly Json[]): unknown {
  if (list.length < 3) return list;
  // A list of lists (one listing per sequence) reads better with its field names; the inner lists are tables already.
  if (list.some((o) => Object.values(o).some((v) => isObject(v) && Array.isArray(v.rows) && Array.isArray(v.cols)))) return list;
  const cols: string[] = [];
  for (const o of list) for (const k of Object.keys(o)) if (!cols.includes(k)) cols.push(k);
  const first = list[0];
  const all: Json = {};
  const rest: string[] = [];
  for (const k of cols) {
    const inAll = list.every((o) => k in o);
    if (inAll && list.every((o) => text(o[k]) === text(first[k]))) all[k] = first[k];
    // Absent and null would look alike in a cell; such a list stays as it is.
    else if (!inAll && list.some((o) => k in o && o[k] === null)) return list;
    else rest.push(k);
  }
  const table = { ...(Object.keys(all).length ? { all } : {}), cols: rest, rows: list.map((o) => rest.map((k) => (k in o ? o[k] : null))) };
  return text(table).length < text(list).length ? table : list;
}

/** Numbers rounded, equal fixtures grouped, lists as tables; at every depth. */
export function condense(value: unknown, opts: { group: boolean; decimals?: number } = { group: true }): unknown {
  if (typeof value === "number") return roundNumber(value, opts.decimals);
  if (Array.isArray(value)) {
    const items = value.map((v) => (isObject(v) ? mapValues(v, (x) => (Array.isArray(x) || isObject(x) ? x : condense(x, opts))) : v));
    const grouped = (opts.group && groupFixtures(items)) || items;
    const inner = grouped.map((v) => condense(v, opts));
    return inner.length > 0 && inner.every(isObject) ? toTable(inner as Json[]) : inner;
  }
  if (isObject(value)) return mapValues(value, (v) => condense(v, opts));
  return value;
}

function mapValues(o: Json, f: (v: unknown, k: string) => unknown): Json {
  const out: Json = {};
  for (const [k, v] of Object.entries(o)) out[k] = f(v, k);
  return out;
}

const without = (o: Json, ...keys: string[]): Json => {
  const out = { ...o };
  for (const k of keys) delete out[k];
  return out;
};

/**
 * The preset number of a preset's numeric address in the first data pool: "14.14.1.5.4.12" -> "4.12". Another address
 * (another data pool, not a preset) gives null and is then kept as it is.
 */
export function presetNumber(addr: unknown): string | null {
  const m = typeof addr === "string" ? addr.match(/^14\.14\.1\.5\.(\d+)\.(\d+)$/) : null;
  return m ? `${m[1]}.${m[2]}` : null;
}

/** {addr, name, class?, addrNative?, preset?} of a preset as {preset, name}; anything else only loses addrNative. */
function presetRef(ref: unknown): unknown {
  if (!isObject(ref)) return ref;
  const no = typeof ref.preset === "string" ? ref.preset : presetNumber(ref.addr);
  if (no === null) return without(ref, "addrNative");
  return { preset: no, ...without(ref, "addr", "addrNative", "class", "preset") };
}

// ---------------------------------------------------------------------------
// Listings (gma3_objects, gma3_list_children, gma3_cues, gma3_sequences, gma3_pool, gma3_executors)
// ---------------------------------------------------------------------------

/** One listed object: fields as columns of their own, no native address, a Name field equal to the name left out. */
function listItem(it: unknown): unknown {
  if (!isObject(it)) return it;
  const { fields, addrNative: _n, ...rest } = it;
  if (!isObject(fields)) return rest;
  // A field that shares its key with the listing's own data stays nested, so neither hides the other.
  if (Object.keys(fields).some((k) => k in rest)) return { ...rest, fields };
  return { ...rest, ...fields };
}

/** Name and No repeat name and (for a pool) index; dropped only when they do so in every row. */
function dropEchoes(items: unknown[]): unknown[] {
  if (!items.every(isObject)) return items;
  let rows = items as Json[];
  if (rows.length && rows.every((r) => "Name" in r && r.Name === r.name)) rows = rows.map((r) => without(r, "Name"));
  if (rows.length && rows.every((r) => "No" in r && String(r.No) === String(r.index))) rows = rows.map((r) => without(r, "No"));
  return rows;
}

/** The common start of the addresses once; when what is left is just the index it is left out too. */
function commonAddress(items: unknown[]): { prefix?: string; items: unknown[] } {
  if (items.length < 2 || !items.every((r) => isObject(r) && typeof r.addr === "string")) return { items };
  const rows = items as Array<Json & { addr: string }>;
  const parts = rows.map((r) => r.addr.split("."));
  let n = 0;
  while (parts.every((p) => p.length > n + 1 && p[n] === parts[0][n])) n++;
  if (n === 0) return { items };
  const prefix = `${parts[0].slice(0, n).join(".")}.`;
  const tails = parts.map((p) => p.slice(n).join("."));
  if (rows.every((r, i) => String(r.index) === tails[i])) return { prefix: `${prefix}<index>`, items: rows.map((r) => without(r, "addr")) };
  return { prefix, items: rows.map((r, i) => ({ ...r, addr: tails[i] })) };
}

function listing(r: Json): Json {
  // gma3_cues with several sequences: one listing each.
  if (Array.isArray(r.sequences)) return { ...r, sequences: r.sequences.map((x) => (isObject(x) ? listing(x) : x)) };
  if (!Array.isArray(r.items)) return r;
  const { prefix, items } = commonAddress(dropEchoes(r.items.map(listItem)));
  const { items: _i, ...head } = r;
  if (head.offset === 0) delete head.offset;
  if (head.total === head.count) delete head.total;
  return { ...head, ...(prefix ? { addrPrefix: prefix } : {}), items };
}

function executors(r: Json): Json {
  if (!Array.isArray(r.executors)) return r;
  const rows = r.executors.map((e) => {
    if (!isObject(e)) return e;
    const { assigned, addr: _a, ...rest } = e;
    // The fader's percent is said twice.
    if (typeof rest.faderMaster === "number" && typeof rest.faderText === "string" && Math.abs(Number.parseFloat(rest.faderText) - rest.faderMaster) < 1.01) delete rest.faderMaster;
    if (!isObject(assigned)) return { ...rest, assigned };
    const { class: cls, index, name, currentCue, lastCue, hasActivePlayback, ...more } = without(assigned, "addr", "addrNative", "childCount");
    if (typeof cls !== "string" || typeof index !== "number" || Object.keys(more).length) return { ...rest, assigned: without(assigned, "addr", "addrNative", "childCount") };
    if (rest.name === name) delete rest.name;
    const cue = (c: unknown): unknown => (isObject(c) ? (c.no === null || c.no === undefined ? c.name : `${String(c.no)} ${String(c.name ?? "")}`.trim()) : c);
    // An idle object says nothing about playback; lastCue is the cue it stopped in.
    return { ...rest, assigned: `${cls} ${index}${name ? ` ${JSON.stringify(name)}` : ""}`, ...(hasActivePlayback === false ? {} : { active: hasActivePlayback ?? null, currentCue: cue(currentCue ?? null) }), ...(lastCue !== undefined && lastCue !== null ? { lastCue: cue(lastCue) } : {}) };
  });
  return { ...r, ...(isObject(r.page) ? { page: without(r.page, "addr", "addrNative", "childCount") } : {}), executors: rows };
}

// ---------------------------------------------------------------------------
// Presets, cues, recipes
// ---------------------------------------------------------------------------

function preset(r: Json): Json {
  if (Array.isArray(r.presets)) return { ...without(r, "note"), presets: r.presets.map((p) => (isObject(p) ? preset(p) : p)) };
  let out = without(r, "note");
  if (Array.isArray(r.rows)) {
    // The fixture type belongs to the fixture, not to each of its values: listed once per type.
    const types = new Map<string, unknown[]>();
    for (const row of r.rows) if (isObject(row) && typeof row.fixtureType === "string") types.set(row.fixtureType, [...(types.get(row.fixtureType) ?? []), row.fixture]);
    out = {
      ...out,
      ...(types.size ? { fixtureTypes: Object.fromEntries([...types].map(([k, ids]) => [k, fixtureRanges(ids)])) } : {}),
      rows: r.rows.map((row) => (isObject(row) ? without(row, "fixtureType") : row)),
    };
  }
  const content = out.content;
  if (isObject(content) && Array.isArray(content.fixtures) && !content.fixtures.some((x) => /more$/.test(String(x)))) out.content = { ...content, fixtures: fixtureRanges(content.fixtures) };
  const d = out.dependencyInspection;
  // The inspection is only news when it found or missed something.
  if (isObject(d) && d.complete === true && Array.isArray(d.invalid) && d.invalid.length === 0 && Array.isArray(d.unreadable) && d.unreadable.length === 0) {
    delete out.dependencyInspection;
    out.dependenciesComplete = true;
  }
  return out;
}

const TIMING_DEFAULTS = new Set<unknown>(["0.00", "CueTiming"]);

function cueContents(r: Json): Json {
  if (!Array.isArray(r.parts)) return r;
  let defaults = false;
  const parts = r.parts.map((p) => {
    if (!isObject(p)) return p;
    const out = { ...p };
    if (isObject(p.timing)) {
      const kept = Object.fromEntries(Object.entries(p.timing).filter(([, v]) => !TIMING_DEFAULTS.has(v)));
      if (Object.keys(kept).length < Object.keys(p.timing).length) defaults = true;
      out.timing = kept;
    }
    if (Array.isArray(p.recipes)) {
      out.recipes = p.recipes.map((x) => {
        if (!isObject(x) || !isObject(x.presetRef)) return x;
        const ref = x.presetRef;
        const no = presetNumber(ref.addr);
        const { presetRef: _p, ...line } = x;
        if (no === null) return { ...line, presetRef: without(ref, "addrNative") };
        // The preset's text and the values text repeat the name the reference resolves to.
        const { preset: label, values, ...others } = line;
        return { ...others, preset: no, presetName: ref.name, ...(label !== ref.name ? { presetText: label } : {}), ...(values !== label ? { values } : {}) };
      });
    }
    return out;
  });
  return { ...without(r, "tool", "supportedMode", "source"), ...(defaults ? { timingNote: "timing: fields left out read 0.00 or CueTiming" } : {}), parts };
}

function recipeLine(l: unknown): unknown {
  if (!isObject(l)) return l;
  const out: Json = { ...l };
  if ("values" in l) out.values = presetRef(l.values);
  if (Array.isArray(l.members)) out.members = fixtureRanges(l.members);
  const s = l.status;
  if (isObject(s) && s.failedCookedPart === "None" && s.emptyLastCooking === false && Object.keys(s).length === 2) out.status = "cooked";
  return out;
}

function recipes(r: Json): Json {
  return Array.isArray(r.lines) ? { ...r, lines: r.lines.map(recipeLine) } : r;
}

/** A clean edit: the lines that differ, before and after, and how many are the same; plus how the coverage changed. */
function editRecipe(r: Json): Json {
  const before = r.linesBefore;
  const after = r.linesAfter;
  const verified = isObject(r.verification) && r.verification.status === "matched";
  if (r.outcome !== "succeeded" || !verified || !Array.isArray(before) || !Array.isArray(after)) return r;
  const inBefore = new Set(before.map(text));
  const inAfter = new Set(after.map(text));
  const changedAfter = after.filter((l) => !inBefore.has(text(l)));
  const out: Json = {
    ...without(r, "steps"),
    linesBefore: before.filter((l) => !inAfter.has(text(l))).map(recipeLine),
    linesAfter: changedAfter.map(recipeLine),
    unchangedLines: after.length - changedAfter.length,
  };
  const c = r.coverage;
  if (isObject(c) && isObject(c.before) && isObject(c.after)) out.coverage = text(c.before) === text(c.after) ? "the same fixtures and attributes as before" : c;
  if (isObject(r.target)) out.target = r.target.ref ?? r.target;
  if (typeof out.summary === "string" && /^\w+ succeeded\. read-back matched\.$/.test(out.summary)) delete out.summary;
  if (isObject(r.intended)) out.intended = without(r.intended, "commands", "line");
  return out;
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

/** Whether any counter of an input or control block is not zero (a held key, an unresolved release, ...). */
function active(block: unknown): boolean {
  if (!isObject(block)) return false;
  return Object.entries(block).some(([k, v]) => (typeof v === "number" ? v !== 0 : isObject(v) ? active(v) : k === "enabled" || k === "moduleInputEnabled" || k === "busy" ? v === true : false));
}

function status(r: Json): Json {
  const b = r.bridge;
  const build = isObject(r.server) ? r.server.build : undefined;
  if (!isObject(b) || b.connected !== true) return r;
  const lua = isObject(b.lua) ? b.lua : undefined;
  const console = isObject(b.build) ? b.build : undefined;
  const current = isObject(build) && build.state === "current";
  // Fields the short form has no place for are named, so a new one is noticed and can be asked for.
  return {
    server: current ? { build: { state: "current", ...(isObject(build.stamp) ? { commit: String(build.stamp.commit ?? "").slice(0, 7) } : {}) } } : r.server,
    bridge: {
      connected: true,
      ...(b.bridgeVersion !== undefined ? { bridgeVersion: b.bridgeVersion } : {}),
      ...(console ? { console: [console.version, console.hostType].filter(Boolean).join(" ") } : {}),
      ...(b.showfile !== undefined ? { showfile: b.showfile } : {}),
      ...(b.show !== undefined ? { show: b.show } : {}),
      ...(b.user !== undefined ? { user: b.user } : {}),
      ...(b.instance !== undefined ? { instance: b.instance } : {}),
      ...(b.busy !== undefined ? { busy: b.busy } : {}),
      ...(b.error !== undefined ? { error: b.error } : {}),
      ...(lua ? { lua: { enabled: lua.enabled, bounded: lua.bounded } } : {}),
      ...(isObject(b.input) ? { input: active(b.input) ? b.input : "off, nothing held" } : {}),
      ...(isObject(b.control) ? { control: active(b.control) ? b.control : "off" } : {}),
    },
    more: "detail: true for addresses, module versions, counters and the manual's folder",
  };
}

// ---------------------------------------------------------------------------
// Fixture types and output
// ---------------------------------------------------------------------------

/**
 * What selects a wheel's slots: the fields all of the wheel's selectors share once (`selectedByAll`), each slot's
 * selectors as rows of the others (`selectedByCols`). A wheel whose selectors have different fields is left as it is.
 */
function wheel(w: unknown): unknown {
  if (!isObject(w) || !Array.isArray(w.slots) || !w.slots.every((s) => isObject(s) && Array.isArray(s.selectedBy) && s.selectedBy.every(isObject))) return w;
  const slots = w.slots as Array<Json & { selectedBy: Json[] }>;
  const every = slots.flatMap((s) => s.selectedBy);
  if (every.length < 3) return w;
  const keys = Object.keys(every[0]);
  if (!every.every((e) => Object.keys(e).length === keys.length && keys.every((k) => k in e))) return w;
  const shared = keys.filter((k) => every.every((e) => text(e[k]) === text(every[0][k])));
  const cols = keys.filter((k) => !shared.includes(k));
  if (!shared.length) return w;
  return {
    ...w,
    selectedByAll: Object.fromEntries(shared.map((k) => [k, every[0][k]])),
    selectedByCols: cols,
    slots: slots.map((s) => ({ ...s, selectedBy: s.selectedBy.map((e) => cols.map((k) => e[k])) })),
  };
}

const typeStructure = (r: Json): Json => (Array.isArray(r.wheels) ? { ...r, wheels: r.wheels.map(wheel) } : r);

// ---------------------------------------------------------------------------
// Writes: a result in which everything succeeded and was read back
// ---------------------------------------------------------------------------

const allSucceeded = (v: unknown): boolean => v === undefined || (Array.isArray(v) && v.every((s) => isObject(s) && s.status === "succeeded" && s.error === undefined));

/** Whether nothing in a write's result needs a closer look: succeeded, read back equal, every step and item too. */
function cleanWrite(r: Json): boolean {
  if (r.outcome !== "succeeded" || !isObject(r.verification) || r.verification.status !== "matched") return false;
  if (!allSucceeded(r.steps) || !allSucceeded(r.build)) return false;
  return r.items === undefined || (Array.isArray(r.items) && r.items.every((i) => isObject(i) && i.outcome === "succeeded" && i.verification === "matched"));
}

/** "item 3: text" of several items with the same text (apart from the item's own target) as one line. */
function mergeWarnings(warnings: unknown[], items: unknown): unknown[] {
  const target = (n: number): string | undefined => {
    const t = Array.isArray(items) && isObject(items[n - 1]) ? (items[n - 1] as Json).target : undefined;
    return typeof t === "string" ? t.replace(/^(?:copy|move|delete|rename) /, "") : undefined;
  };
  const groups = new Map<string, { first: string; items: number[]; plain: boolean }>();
  for (const w of warnings) {
    if (typeof w !== "string") return warnings;
    const m = w.match(/^item (\d+): ([\s\S]*)$/);
    const no = m ? Number(m[1]) : undefined;
    const own = no === undefined ? undefined : target(no);
    const key = m ? `i${own ? m[2].replaceAll(own, "<target>") : m[2]}` : `p${w}`;
    const g = groups.get(key);
    if (!g) groups.set(key, { first: w, items: no === undefined ? [] : [no], plain: !m });
    else if (no !== undefined) g.items.push(no);
  }
  return [...groups].map(([key, g]) => (g.plain || g.items.length < 2 ? g.first : `items ${compressRanges(g.items)}: ${key.slice(1)}`));
}

function write(r: Json): Json {
  if (!cleanWrite(r)) return r;
  const out = without(r, "steps", "build", "detailHint");
  if (Array.isArray(r.warnings)) out.warnings = mergeWarnings(r.warnings, r.items);
  if (Array.isArray(r.items)) {
    out.items = r.items.map((i, n) => {
      const item = { ...(i as Json) };
      if (item.item === n + 1) delete item.item;
      if (typeof item.summary === "string" && /^\w+ succeeded\. read-back matched\.$/.test(item.summary)) delete item.summary;
      return item;
    });
  }
  return out;
}

/** Said by every programmer tool on every call, and in its description. */
const SERIALISED = "Commands are serialised against other mutations from this MCP server only;";
/** A step that says something of its own: a lost reply that was settled, something not verified, why it was skipped. */
const SPEAKS = /"(?:note|reason|replyLost|unclearFeedback|confirmedBy\w*|setErrors|sendErrors)":(?!0\b|""|\[\]|null|false)|unverified/;

/**
 * Any other write. The fixed warning goes, and when everything succeeded and was read back: the steps that only say so,
 * what was expected (the read-back matched it), and the read-back where the result has it under another name.
 */
function operation(...drop: string[]): (r: Json) => Json {
  return (r) => {
    const out: Json = { ...r };
    if (Array.isArray(r.warnings)) {
      const kept = r.warnings.filter((w) => !(typeof w === "string" && w.startsWith(SERIALISED)));
      if (kept.length) out.warnings = kept;
      else delete out.warnings;
    }
    if (!cleanWrite(r)) return out;
    const speaking = Array.isArray(r.steps) ? r.steps.filter((s) => SPEAKS.test(text(s))) : [];
    const short = without(write(out), ...drop);
    if (speaking.length) short.steps = speaking;
    const { expected, actual, ...check } = r.verification as Json;
    const elsewhere = [r.resulting, r.after, r.fixtures].some((x) => x !== undefined && text(x) === text(actual));
    short.verification = { ...check, ...(actual !== undefined && !elsewhere ? { actual } : actual === undefined && expected !== undefined ? { expected } : {}) };
    return short;
  };
}

/** `verification` without the read-back values, for results that list them per fixture. */
const noActual = (r: Json): Json => (isObject(r.verification) ? { ...r, verification: without(r.verification, "actual", "expected") } : r);

/** Clean cues built from looks: what was checked per cue is said once. */
function storeCues(r: Json): Json {
  const out = operation("valueCheck")(r);
  const cues = r.cues;
  if (!cleanWrite(r) || !Array.isArray(cues) || !cues.every((c) => isObject(c) && c.status === "stored" && c.error === undefined && isObject(c.verification) && c.verification.status === "matched")) return out;
  out.cues = (cues as Json[]).map((c) => without(c, "status", "verification"));
  const checked = [...new Set((cues as Json[]).map((c) => String((c.verification as Json).checked ?? "").replaceAll(/\b([Cc]ue) [\d.]+(?=[: ;,]|$)/g, "$1 <n>")))].filter(Boolean);
  if (checked.length) out.verification = { ...(out.verification as Json), perCue: checked.join(" | ") };
  return out;
}

/** Placed fixtures: the pose each has now; `restore` keeps the one it had. */
function placeFixtures(r: Json): Json {
  const out = without(operation()(r), "axes");
  const rows = r.fixtures;
  if (!cleanWrite(r) || !Array.isArray(rows) || !rows.every((f) => isObject(f) && isObject(f.after))) return out;
  out.fixtures = (rows as Json[]).map((f) => ({ fid: f.fid, name: f.name, ...without(f.after as Json, "fid", "name", "quaternion") }));
  if (isObject(r.target)) out.target = without(r.target, "fids");
  return noActual(out);
}

/** Moved fixtures: where each is in the world now (checked against the state before the move). */
function patchMove(r: Json): Json {
  const out = operation()(r);
  if (!cleanWrite(r) || !Array.isArray(r.fixtures) || !r.fixtures.every((f) => isObject(f) && isObject(f.world))) return out;
  out.fixtures = (r.fixtures as Json[]).map((f) => ({ ...without(f, "before", "after", "world"), ...without(f.world as Json, "quaternion") }));
  if (isObject(r.target) && Array.isArray(r.target.fids)) out.target = { ...r.target, fids: fixtureRanges(r.target.fids) };
  return out;
}

function patchSet(r: Json): Json {
  const out = operation()(r);
  if (!cleanWrite(r) || !Array.isArray(r.before) || !Array.isArray(r.after)) return out;
  return noActual(isObject(r.target) ? { ...out, target: without(r.target, "edits") } : out);
}

function patchAdd(r: Json): Json {
  return cleanWrite(r) && Array.isArray(r.fixtures) ? noActual(operation("check")(r)) : operation()(r);
}

/**
 * A confirmed cook of recipe lines without problems, with no values stored by hand before or after: the counts say it
 * all. Anything else (a problem, a value that stays or was deleted, a field not known here) keeps the full lists.
 */
function plainCook(r: Json): Json[] | null {
  if (!cleanWrite(r) || !Array.isArray(r.affected) || !r.affected.length || !Array.isArray(r.results) || r.results.length !== r.affected.length) return null;
  const only = (o: Json, ...keys: string[]) => Object.keys(o).every((k) => o[k] === undefined || keys.includes(k));
  const rows: Json[] = [];
  for (const [i, a] of (r.affected as unknown[]).entries()) {
    const after = r.results[i];
    if (!isObject(a) || !isObject(after) || a.target !== after.target || !only(a, "target", "lines", "coverageBefore", "expectedCooked") || !only(after, "target", "coverage")) return null;
    const { coverageBefore: b } = a;
    const c = after.coverage;
    if (b !== null && !(isObject(b) && b.uncookedCount === 0)) return null;
    if (!isObject(c) || c.uncookedCount !== 0 || typeof c.cookedCount !== "number") return null;
    if (!Array.isArray(a.lines) || !a.lines.every((l) => isObject(l) && l.enabled === true && Array.isArray(l.problems) && !l.problems.length && l.notPredicted === undefined)) return null;
    rows.push({ target: a.target, lines: a.lines.length, cooked: c.cookedCount });
  }
  return rows;
}

/** Cooked targets with the same counts share a row: "Sequence 9 Cue 1-6, 8". */
function cookRecipes(r: Json): Json {
  const out = operation()(r);
  if (!Array.isArray(r.affected)) return out;
  const plain = plainCook(r);
  if (plain) Object.assign(out, { results: undefined });
  const rows = plain ?? r.affected.map((a) => (isObject(a) && Array.isArray(a.lines) ? { ...a, lines: a.lines.map(recipeLine) } : a));
  out.affected = rows;
  const groups = new Map<string, { head: string; ids: string[]; rest: Json }>();
  for (const a of rows) {
    const m = isObject(a) && typeof a.target === "string" ? a.target.match(/^(Sequence \d+ Cue) ([\d.]+) Part 0$/) : null;
    if (!m) return out;
    const rest = without(a as Json, "target");
    const key = `${m[1]}|${text(rest)}`;
    const g = groups.get(key);
    if (g) g.ids.push(m[2]);
    else groups.set(key, { head: m[1], ids: [m[2]], rest });
  }
  if (groups.size < rows.length) out.affected = [...groups.values()].map((g) => ({ target: `${g.head} ${fixtureRanges(g.ids)}`, ...g.rest }));
  return out;
}

/** Functions with the same choices share one list; the fixed explanations of the locks are in the description. */
function executorSettings(r: Json): Json {
  // The functions a key can have are in gma3_configure_executor's parameters (and in its refusal).
  const out = without(r, "allowedFunctions");
  if (isObject(r.protection)) out.protection = mapValues(r.protection, (p) => (isObject(p) ? without(p, "protects", "note", "property") : p));
  return out;
}

const speedMasters = (r: Json): Json => ({ ...without(r, "note"), ...(Array.isArray(r.masters) ? { masters: r.masters.map((m) => (isObject(m) ? without(m, "capabilities", "addr", "kind") : m)) } : {}) });

/** The note stays when a tag's protection could not be read, which it explains. */
const tags = (r: Json): Json => (text(r).includes("protectUnreadable\":") ? r : without(r, "note"));

/** The summary holds the file's name, size and time; the read-back repeats them. */
function saveShow(r: Json): Json {
  if (!cleanWrite(r)) return r;
  const out = without(write(r), "target", "file", "previous", "path");
  out.verification = { status: "matched" };
  delete out.operation;
  // The summary names the show and the backup.
  if (typeof r.summary === "string" && typeof r.current === "string" && r.summary.includes(r.current)) delete out.current;
  if (isObject(r.backup) && typeof r.backup.path === "string" && String(r.summary).includes(r.backup.path)) delete out.backup;
  if (typeof r.dialog === "string" && r.dialog.startsWith("none")) delete out.dialog;
  return out;
}

/** Checked references in one line when every one exists; lines the check could not read are named. */
function storeMacro(r: Json): Json {
  if (!cleanWrite(r)) return r;
  const out = write(r);
  const refs = r.references;
  const fine = (l: unknown): boolean => isObject(l) && Array.isArray(l.refs) && l.refs.every((x) => isObject(x) && x.status === "exists") && Array.isArray(l.skipped) && l.skipped.length === 0;
  if (Array.isArray(refs) && refs.length && refs.every(isObject)) {
    const raw = (refs as Json[]).filter((l) => fine(l) && l.raw === true).map((l) => Number(l.line));
    // A line with a reference that is missing or was left out of the check stays as it is.
    const open = refs.filter((l) => !fine(l));
    out.references = { checked: open.length ? "all exist, apart from the lines listed" : "all exist", ...(raw.length ? { rawLines: compressRanges(raw) } : {}), ...(open.length ? { lines: open } : {}) };
  }
  return out;
}

/** "cook: <cue part> line 1: text" for many cue parts as one line per text. */
function mergeCookWarnings(warnings: unknown[]): unknown[] {
  const groups = new Map<string, string[]>();
  for (const w of warnings) {
    const m = typeof w === "string" ? w.match(/^cook: Sequence \d+ Cue ([\d.]+)(?: Part (\d+))?(?: line (\d+))?: ([\s\S]*)$/) : null;
    const key = m ? `c${m[4]}` : `p${text(w)}`;
    groups.set(key, [...(groups.get(key) ?? []), m ? `${m[1]}${m[2] && m[2] !== "0" ? ` part ${m[2]}` : ""}${m[3] ? ` line ${m[3]}` : ""}` : ""]);
  }
  return [...groups].map(([key, where]) => (key[0] === "p" ? JSON.parse(key.slice(1)) : `cook: ${key.slice(1)} (cue ${where.join(", ")})`));
}

/** Clean recipe cues: one short line per cue part, the cook in one line. */
function storeRecipeCues(r: Json): Json {
  const cook = r.cook;
  const cooked = cook === undefined || (Array.isArray(cook) && cook.every((c) => isObject(c) && c.outcome === "succeeded" && c.verification === "matched"));
  if (!cleanWrite(r) || !cooked) return r;
  const out = write(r);
  if (Array.isArray(r.items)) {
    out.items = r.items.map((i) => {
      const item = i as Json;
      const m = typeof item.summary === "string" ? item.summary.match(/: (\d+) line\(s\) (written in place of|appended after) (\d+); \d+ line\(s\) read back, matched\.$/) : null;
      return m ? `${String(item.target).replace(/^Sequence \d+ /, "").replace(/ Part 0$/, "")}: ${m[1]} line(s) ${m[2]} ${m[3]}` : item;
    });
  }
  if (isObject(out.target)) out.target = without(out.target, "cues");
  if (Array.isArray(cook)) out.cook = `${cook.length} cue part(s), all succeeded and matched`;
  if (Array.isArray(out.warnings)) out.warnings = mergeCookWarnings(out.warnings);
  return out;
}

/** Clean cue edits: the cues and their names; what was written is what was asked for. */
function editCues(r: Json): Json {
  const cues = r.cues;
  const fine = (c: unknown): boolean => isObject(c) && c.status === "stored" && c.error === undefined && isObject(c.verification) && c.verification.status === "matched";
  if (!cleanWrite(r) || !Array.isArray(cues) || !cues.every(fine)) return r;
  const out = write(r);
  out.cues = (cues as Json[]).map((c) => without(c, "status", "verification"));
  if (isObject(r.target)) out.target = without(r.target, "cues");
  const checked = [...new Set((cues as Json[]).map((c) => String((c.verification as Json).checked ?? "").replace(/^cue [\d.]+: /, "")))];
  out.verification = { status: "matched", checked: `per cue: ${checked.join(" | ")}` };
  return out;
}

/** A clean build: per track the number of events and the first and last; every event was read back as asked. */
function buildTimecode(r: Json): Json {
  if (!cleanWrite(r) || !Array.isArray(r.plan) || !isObject(r.show)) return r;
  const show = r.show;
  const out = without(write(r), "rounding", "show");
  out.plan = r.plan.map((tr) => {
    if (!isObject(tr) || !Array.isArray(tr.events) || tr.events.length < 3) return tr;
    return { ...tr, events: tr.events.length, first: tr.events[0], last: tr.events[tr.events.length - 1] };
  });
  out.show = {
    name: show.name,
    durationSeconds: show.durationSeconds,
    eventCount: show.eventCount,
    ...(Array.isArray(show.problems) && show.problems.length ? { problems: show.problems } : {}),
  };
  return out;
}

/** The scanned fixtures as ranges when the scan was complete; an incomplete one is kept whole. */
/** A preset reference's address, whose last part is its name, said once. */
function presetText(v: unknown): unknown {
  if (!isObject(v) || typeof v.name !== "string" || typeof v.addrNative !== "string" || Object.keys(v).some((k) => k !== "name" && k !== "addrNative")) return v;
  const m = v.addrNative.match(/^ShowData\.DataPools\.([^.]+)\.PresetPools\.(.+)$/);
  if (!m || !m[2].endsWith(`.${v.name}`)) return v;
  return `${m[1] === "Default" ? "" : `DataPool ${m[1]} `}${m[2].slice(0, -v.name.length - 1)} ${JSON.stringify(v.name)}`;
}

/** Types without what says nothing: one break whose channels are the footprint, no cells, a short name equal to the name. */
function patchTypes(r: Json): Json {
  if (!Array.isArray(r.types)) return r;
  return {
    ...r,
    types: r.types.map((t) => {
      if (!isObject(t)) return t;
      const out = without(t, "guid", ...(t.shortName === t.name ? ["shortName"] : []));
      if (Array.isArray(t.modes)) out.modes = t.modes.map((m) => (isObject(m) ? without(m, ...(m.breaks === 1 ? ["breaks", "breakChannels"] : []), ...(m.cells === 0 ? ["cells"] : [])) : m));
      return out;
    }),
  };
}

function programmer(r: Json): Json {
  const out = without(r, "tool", "note", "notes");
  if (Array.isArray(r.rows)) out.rows = r.rows.map((x) => (isObject(x) ? { ...x, ...("absPreset" in x ? { absPreset: presetText(x.absPreset) } : {}), ...("relPreset" in x ? { relPreset: presetText(x.relPreset) } : {}) } : x));
  const c = r.coverage;
  const scanned = r.scannedFixtures;
  if (!isObject(c) || c.complete !== true || r.fixturesTruncated === true || !Array.isArray(scanned) || !scanned.every(isObject)) return out;
  const ids = (scanned as Json[]).map((f) => f.fid).filter((x) => /^\d/.test(String(x ?? "")));
  if (scanned.length && !ids.length) return out;
  out.scannedFixtures = `${fixtureRanges(ids)}${ids.length < scanned.length ? ` and ${scanned.length - ids.length} without a fixture ID` : ""}`;
  return out;
}

/** A layout's elements as flat rows, so that what they share is listed once. */
function layouts(r: Json): Json {
  if (!Array.isArray(r.elements)) return r;
  const rows = r.elements.map((e) => {
    if (!isObject(e)) return e;
    const { object, props, ...rest } = e;
    if (!isObject(props) || Object.keys(props).some((k) => k in rest || /^object(Class|Addr)?$/.test(k))) return e;
    if (object !== undefined && !(isObject(object) && Object.keys(object).every((k) => k === "class" || k === "name" || k === "addr"))) return e;
    return { ...rest, ...(isObject(object) ? { object: object.name ?? null, objectClass: object.class ?? null, objectAddr: object.addr ?? null } : {}), ...props };
  });
  const { prefix, items } = commonAddress(rows);
  return { ...without(r, "elements"), ...(prefix ? { addrPrefix: prefix } : {}), elements: items };
}

/**
 * A refused call says its reasons twice (summary and validationErrors), and the same reason once per list entry.
 * Kept once, equal reasons merged: "names[4], names[5]: contains ...". Nothing is dropped.
 */
function refusal(r: Json): Json {
  const errors = r.validationErrors;
  if (!Array.isArray(errors) || !errors.length || !errors.every((e) => typeof e === "string") || typeof r.summary !== "string") return r;
  const joined = (errors as string[]).join("; ");
  if (!r.summary.endsWith(joined)) return r;
  const groups = new Map<string, string[]>();
  for (const e of errors as string[]) {
    const m = e.match(/^(\w+(?:\[\d+\][\w.]*)+):? ([\s\S]*)$/);
    const key = m ? `f${m[2]}` : `p${e}`;
    groups.set(key, [...(groups.get(key) ?? []), m ? m[1] : ""]);
  }
  const merged = [...groups].map(([key, at]) => (key[0] === "p" ? key.slice(1) : `${at.join(", ")}: ${key.slice(1)}`));
  return { ...without(r, "validationErrors"), summary: `${r.summary.slice(0, r.summary.length - joined.length)}${merged.join("; ")}` };
}

// ---------------------------------------------------------------------------
// Cue sheet, stored values, timecode, attributes, snapshot
// ---------------------------------------------------------------------------

/** Consecutive recipe lines of one group, then consecutive groups with the same presets, as one entry each: "31+32 < 4.2, 6.1". Their order (a later line wins) is kept. */
export function shortLines(lines: readonly string[]): string {
  const runs: Array<{ groups: string[]; values: string[] }> = [];
  for (const l of lines) {
    const m = l.match(/^Group (\d+) < Preset ([\d.]+)(?: (.*))?$/);
    if (!m) { runs.push({ groups: [], values: [l] }); continue; }
    const value = `${m[2]}${m[3] ? ` (${m[3]})` : ""}`;
    const last = runs[runs.length - 1];
    if (last?.groups[0] === m[1]) last.values.push(value);
    else runs.push({ groups: [m[1]], values: [value] });
  }
  const out: typeof runs = [];
  for (const r of runs) {
    const last = out[out.length - 1];
    if (r.groups.length && last?.groups.length && text(last.values) === text(r.values)) last.groups.push(...r.groups);
    else out.push({ groups: [...r.groups], values: r.values });
  }
  return out.map((r) => (r.groups.length ? `${r.groups.join("+")} < ${r.values.join(", ")}` : r.values.join(", "))).join("; ");
}

/** The three colour channels under one name; presets as P4.2. */
const shortState = (s: string): string => s.replace(/\bColorRGB_([RGB]),ColorRGB_([RGB]),ColorRGB_([RGB])(?=[, ])/g, (m, a, b, c) => (new Set([a, b, c]).size === 3 ? "RGB" : m)).replace(/\bPreset (?=\d)/g, "P");

/** What each fixture does, with the fixtures that do the same together: "101-106: Dimmer P21.1*; 301: ...". */
function shortStates(state: Json): string | Json {
  const { unsure, ...by } = state;
  if (!Object.values(by).every((x) => typeof x === "string")) return state;
  const groups = new Map<string, string[]>();
  for (const [f, x] of Object.entries(by)) { const k = shortState(String(x)); groups.set(k, [...(groups.get(k) ?? []), f]); }
  return [...[...groups].map(([k, ids]) => `${fixtureRanges(ids)}: ${k}`), ...(unsure !== undefined ? [String(unsure)] : [])].join(" | ");
}

const LINES_LEGEND = "lines: group < presets in line order, (own settings of a line)";
export function cueSheetForm(r: Json): Json {
  if (!Array.isArray(r.cues)) return r;
  const cell = (c: Json): Json => {
    const out = { ...c };
    if (Array.isArray(c.lines) && c.lines.every((l) => typeof l === "string")) out.lines = shortLines(c.lines as string[]);
    if (isObject(c.state)) out.state = shortStates(c.state);
    for (const [k, v] of Object.entries(c)) if (/^part \d+$/.test(k) && isObject(v)) out[k] = cell(v);
    return out;
  };
  const cues = r.cues.map((c) => (isObject(c) ? cell(c) : c));
  const legend = [...(cues.some((c) => isObject(c) && "lines" in c) ? [LINES_LEGEND] : []), ...(typeof r.stateLegend === "string" ? [`state: P = preset; ${r.stateLegend}`] : [])].join(". ");
  return { ...without(r, "stateLegend"), cues, ...(legend ? { legend } : {}) };
}

const num = (x: unknown): string => (typeof x === "number" ? String(roundNumber(x)) : "-");
const perStep = (xs: unknown[]): string => (xs.every((x) => text(x) === text(xs[0])) ? num(xs[0]) : xs.map(num).join("/"));
/** The phase is marked, so that rows that differ only in it can be joined. */
const PHASE = "\u0001";
/** A phaser in one text: "0/100, speed 0.271, phase 120, measure 200, relative 5/-5 = P21.3". Width and transition are named when not 100, accel and decel when not 0. */
function effectText(v: Json): unknown {
  if (typeof v.steps !== "number" || !Array.isArray(v.stepValues)) return v;
  const { steps, stepValues, stepRelative, stepWidth, stepTransition, stepAccel, stepDecel, stepPresets, speed, phase, measure, speedMaster, preset, relPreset, ...more } = v;
  const list = (x: unknown): unknown[] | undefined => (Array.isArray(x) ? x : undefined);
  const out: string[] = [];
  const values = stepValues as unknown[];
  if (values.some((x) => x !== null)) out.push(values.map(num).join("/"));
  if (list(stepRelative)) out.push(`relative ${list(stepRelative)!.map(num).join("/")}`);
  if (!out.length) out.push(`${steps} steps`);
  if (list(stepPresets)) out.push(`step presets ${list(stepPresets)!.map((x) => x ?? "-").join(" / ")}`);
  const layer = (name: string, xs: unknown, plain: number) => { const l = list(xs); if (l && !l.every((x) => x === plain)) out.push(`${name} ${perStep(l)}`); };
  layer("width", stepWidth, 100);
  layer("transition", stepTransition, 100);
  if (list(stepAccel) && text(stepAccel) === text(stepDecel)) layer("accel+decel", stepAccel, 0);
  else { layer("accel", stepAccel, 0); layer("decel", stepDecel, 0); }
  if (speed !== undefined) out.push(`speed ${num(speed)}`);
  if (speedMaster !== undefined) out.push(`speedMaster ${num(speedMaster)}`);
  if (phase !== undefined) out.push(`phase ${PHASE}${num(phase)}${PHASE}`);
  if (measure !== undefined && measure !== 100) out.push(`measure ${num(measure)}`);
  if (preset !== undefined) out.push(`= ${String(preset)}`);
  if (relPreset !== undefined) out.push(`relative = ${String(relPreset)}`);
  for (const [k, x] of Object.entries(more)) out.push(`${k} ${typeof x === "number" ? num(x) : typeof x === "string" ? x : text(x)}`);
  return out.join(", ");
}

/** Stored values: effects as one text, a preset's name once at the end, fixtures that differ only in the phase in one row. */
export function storedValuesForm(r: Json): Json {
  if (!Array.isArray(r.values)) return r;
  // A number with two names (two data pools) keeps them where they are.
  const names = new Map<string, Set<string>>();
  for (const m of text(r.values).matchAll(/Preset (\d+\.\d+) \\"((?:[^"\\]|\\\\.)*?)\\"/g)) names.set(m[1], (names.get(m[1]) ?? new Set()).add(m[2]));
  const used: Json = {};
  const plain = (s: string): string => s.replace(/\bPreset (\d+\.\d+) "([^"]*)"/g, (m, no: string, name: string) => { if (names.get(no)?.size !== 1) return m; used[no] = name; return `P${no}`; });
  const cell = (v: unknown): unknown => {
    const x = isObject(v) ? effectText(v) : v;
    return typeof x === "string" ? plain(x) : Array.isArray(x) ? x.map(cell) : isObject(x) ? mapValues(x, cell) : x;
  };
  let joined = false;
  const values = r.values.map((s) => {
    if (!isObject(s) || !Array.isArray(s.rows) || !s.rows.every(isObject)) return s;
    const rows = (s.rows as Json[]).map((row) => mapValues(row, (v, k) => (k === "fixtures" || k === "mode" || k === "fixtureType" ? v : cell(v))));
    const groups = new Map<string, Json[]>();
    const marked = new RegExp(`${PHASE}[^${PHASE}]*${PHASE}`, "g");
    for (const row of rows) { const k = text(without(row, "fixtures")).replaceAll("\\u0001", PHASE).replace(marked, PHASE); groups.set(k, [...(groups.get(k) ?? []), row]); }
    const strip = (v: unknown): unknown => (typeof v === "string" ? v.replaceAll(PHASE, "") : Array.isArray(v) ? v.map(strip) : isObject(v) ? mapValues(v, strip) : v);
    const phases = (v: unknown): string[] => [...text(v).replaceAll("\\u0001", PHASE).matchAll(new RegExp(`${PHASE}([^${PHASE}]*)${PHASE}`, "g"))].map((m) => m[1]);
    return {
      ...s,
      rows: [...groups.values()].flatMap((g) => {
        // One list of phases per row: every effect of a fixture must have the same phase.
        if (g.length < 2 || !g.every((row) => new Set(phases(without(row, "fixtures"))).size === 1)) return g.map((row) => strip(row) as Json);
        joined = true;
        const all = g.map((row) => phases(without(row, "fixtures"))[0]).join("; ");
        const put = (v: unknown): unknown => (typeof v === "string" ? v.replace(marked, all) : Array.isArray(v) ? v.map(put) : v);
        return [{ ...mapValues(without(g[0], "fixtures"), put), fixtures: g.map((row) => row.fixtures).join("; ") }];
      }),
    };
  });
  return {
    ...r,
    values,
    ...(Object.keys(used).length ? { presets: used } : {}),
    ...(joined ? { phases: 'fixtures "a; b" with phase "0; 120": a has 0, b has 120' } : {}),
  };
}

/** Events as time, cue and action; the settings only with detail: true. */
function timecodes(r: Json): Json {
  if (!Array.isArray(r.tracks)) return r;
  const out = without(r, "source", "playback", "recording", "frameReadout", "groups", "summaryNote");
  if (isObject(r.source) || isObject(r.playback)) out.settings = "source and playback settings: detail: true";
  // With fps the frame time was asked for.
  const frames = r.fps !== undefined && r.fps !== null;
  const seq = (tr: Json) => tr.sequence;
  out.tracks = r.tracks.map((tr) => {
    if (!isObject(tr)) return tr;
    const t = without(tr, "target", "ranges");
    if (isObject(tr.target) && (tr.target.class !== "Sequence" || tr.target.invalid)) t.target = tr.target;
    else if (!tr.target) t.target = null;
    if (Array.isArray(tr.events)) t.events = tr.events.map((e) => {
      if (!isObject(e)) return e;
      const { seconds, action, token, cue, status, executeCommand, index } = e;
      const c = isObject(cue) ? (cue.invalid ? "invalid" : cue.sequence === seq(tr) ? cue.cue : `Sequence ${String(cue.sequence)} Cue ${String(cue.cue)}`) : undefined;
      return { seconds, ...(frames && e.time !== undefined ? { time: e.time } : {}), ...(c !== undefined ? { cue: c } : {}), ...(action ? { action } : { token, index }), ...(status && !action ? { status } : {}), ...(executeCommand === false ? { executeCommand } : {}) };
    });
    return t;
  });
  if (Array.isArray(out.problems) && !out.problems.length) delete out.problems;
  if (out.locked === false) delete out.locked;
  return out;
}

/** The channel list repeats what each attribute's row says about its DMX; kept where it says more. */
function fixtureAttributes(r: Json): Json {
  const out = without(r, "tool");
  const rows = Array.isArray(r.attributes) ? r.attributes.filter(isObject) : [];
  const covered = new Set(rows.map((a) => (isObject(a.dmx) ? a.dmx.rtIndex : undefined)));
  if (Array.isArray(r.channels)) {
    const more = r.channels.filter((c) => !(isObject(c) && covered.has(c.rtIndex)));
    // A page or a selection of attributes: the other channels were not asked for.
    if (r.filtered === true || !more.length || rows.length < Number(r.total ?? r.rtChannelCount ?? 0)) delete out.channels;
    else out.channels = more;
  }
  if (rows.length) out.attributes = rows.map((a) => {
    const x = without(a, "color", "attributeIndex", ...(a.dmxChannel === null ? ["dmxChannel"] : []), ...(a.featureGroup === a.feature ? ["featureGroup"] : []), ...(a.pretty === a.attribute ? ["pretty"] : []));
    if (Array.isArray(a.channelFunctions) && a.channelFunctions.length === 1 && a.channelFunctions[0] === a.channelFunction) delete x.channelFunctions;
    if (isObject(a.dmx)) x.dmx = [a.dmx.coarse, a.dmx.fine, a.dmx.ultra].filter(Boolean).join(" + ");
    return x;
  });
  return out;
}

/** Cues and presets that changed in the same way in one row. */
function snapshotForm(r: Json): Json {
  if (!Array.isArray(r.changed) || r.changed.length < 4 || !r.changed.every((c) => isObject(c) && typeof c.ref === "string")) return r;
  const groups = new Map<string, { head: string; ids: string[]; rest: Json }>();
  for (const c of r.changed as Json[]) {
    const m = String(c.ref).match(/^(.*(?:Cue|Preset)) (\S+)$/);
    if (!m) return r;
    const rest = without(c, "ref", "name");
    const k = `${m[1]}|${text(rest)}`;
    const g = groups.get(k);
    if (g) g.ids.push(m[2]);
    else groups.set(k, { head: m[1], ids: [m[2]], rest });
  }
  return { ...r, changed: [...groups.values()].map((g) => ({ ref: `${g.head} ${g.ids.join(", ")}`, ...g.rest })) };
}

/** A cue listing: the console's address of a cue holds the number of the cue after it, so it is left out. */
function cues(r: Json): Json {
  if (Array.isArray(r.sequences)) return { ...r, sequences: r.sequences.map((x) => (isObject(x) ? cues(x) : x)) };
  if (!Array.isArray(r.items)) return r;
  const items = r.items.map((i) => {
    if (!isObject(i)) return i;
    const f = isObject(i.fields) ? i.fields : {};
    const { No, Name, ...others } = f;
    const { fields: _f, addr: _a, addrNative: _n, index: _i, class: cls, childCount, name, ...rest } = i;
    return { cue: No ?? null, name, ...(Name !== undefined && Name !== name ? { Name } : {}), ...(cls !== "Cue" && cls !== undefined ? { class: cls } : {}), ...(typeof childCount === "number" && childCount > 1 ? { parts: childCount } : {}), ...rest, ...Object.fromEntries(Object.entries(others).filter(([, v]) => v !== "")) };
  });
  const { items: _x, ...head } = r;
  if (head.offset === 0) delete head.offset;
  if (head.total === head.count) delete head.total;
  return { ...head, items };
}

// ---------------------------------------------------------------------------
// Which tool gets which form
// ---------------------------------------------------------------------------

interface Shape {
  /** Tool-specific step before the shared one. */
  first?: (r: Json) => Json;
  /** Merge rows that differ only in the fixture (default true; off where the order of the fixtures is the content). */
  group?: boolean;
  /** Decimals kept (default 3). */
  decimals?: number;
}

/** The fixed limitations of every usage scan (they are in the tool's description). */
const USAGE_LIMITS = /^(?:searched: the stored data of every cue part|deleting a preset turns the cue values|a recipe line whose preset was deleted reads|executors are those of every page)/;

export const SHORT_FORMS: Readonly<Record<string, Shape>> = {
  gma3_status: { first: status },
  gma3_objects: { first: listing },
  gma3_list_children: { first: listing },
  gma3_cues: { first: cues },
  gma3_sequences: { first: listing },
  gma3_pool: { first: listing },
  gma3_executors: { first: executors },
  gma3_preset: { first: preset },
  gma3_cue_contents: { first: cueContents },
  gma3_recipes: { first: recipes },
  gma3_edit_recipe: { first: editRecipe },
  gma3_selection_grid: { first: (r) => without(r, "note"), group: false },
  gma3_macros: { first: (r) => without(r, "about") },
  gma3_patch_list: {},
  gma3_patch_types: { first: patchTypes },
  gma3_patch_library: {},
  gma3_patch_type_structure: { first: typeStructure, decimals: 5 },
  gma3_fixture_output: { first: (r) => without(r, "tool", "note", "notes") },
  gma3_store_group: { first: write },
  gma3_store_preset: { first: write },
  gma3_pool_objects: { first: write },
  gma3_clone_fixtures: { first: write },
  gma3_save_show: { first: saveShow },
  gma3_fixture_attributes: { first: fixtureAttributes },
  // Metres: 5 decimals keep a pose exact enough to write it back (the console's own read-back check is 0.1 mm).
  gma3_fixture_positions: { first: (r) => without(r, "axes", ...(allSucceeded(r.steps) ? ["steps"] : [])), decimals: 5 },
  gma3_programmer: { first: programmer },
  gma3_store_macro: { first: storeMacro },
  gma3_store_recipe_cues: { first: storeRecipeCues },
  gma3_edit_cues: { first: editCues },
  gma3_group_switch: { first: operation() },
  gma3_aim: { first: (r) => without(operation()(r), "operation", "outcome", "verification") },
  gma3_cue_sheet: { first: cueSheetForm },
  gma3_snapshot: { first: snapshotForm },
  gma3_swap_preset: { first: (r) => without(operation()(r), "cues") },
  gma3_change_log: {},
  gma3_build_timecode: { first: buildTimecode },
  gma3_stored_values: { first: storedValuesForm, group: false },
  gma3_layouts: { first: layouts, decimals: 5 },
  // What a scan never searches is in the description; what this one did not read is in complete and coverage.
  gma3_preset_usage: { first: (r) => ({ ...without(r, "tool", "consoleReferenceNote"), ...(Array.isArray(r.limitations) ? { limitations: r.limitations.filter((l) => !USAGE_LIMITS.test(String(l))) } : {}) }) },
  // Other writes.
  ...Object.fromEntries(
    [
      "apply_preset", "assign_cell_layout", "assign_tag", "assign_to_executor", "build_bitmap", "build_phaser", "clear_programmer", "configure_executor", "configure_matricks", "configure_sequence",
      "configure_speed_master", "configure_tag", "configure_tempo_sync", "delete_cue", "delete_tag", "edit_macro_line", "edit_phaser_recipe", "goto_cue", "image_add", "label_executor", "patch_batch",
      "patch_import", "patch_library_add", "patch_remove", "patch_remove_type", "patch_retype", "patch_stages", "phaser_release", "release_attributes", "select", "set_appearance", "set_attribute",
      "set_attributes", "set_color", "set_cue_timing", "set_cue_trigger", "set_position", "speed_master_action", "store_agenda", "store_cue", "store_cue_part", "store_filter", "store_layout", "store_tag",
    ].map((n) => [`gma3_${n}`, { first: operation() }]),
  ),
  gma3_store_cues: { first: storeCues },
  gma3_build_chase: { first: storeCues },
  // A variable's value is data: not rounded.
  gma3_set_variable: { first: operation(), decimals: 12 },
  gma3_configure_dmx_output: { first: operation("plan") },
  gma3_layout_cells: { first: operation(), decimals: 5 },
  gma3_place_fixtures: { first: placeFixtures, decimals: 5 },
  gma3_patch_move: { first: patchMove, decimals: 5 },
  gma3_patch_set: { first: patchSet },
  gma3_patch_add: { first: patchAdd },
  gma3_cook_recipes: { first: cookRecipes },
  // Other reads: tables, and the fixed notes their descriptions hold.
  gma3_executor_settings: { first: executorSettings },
  gma3_speed_masters: { first: speedMasters },
  gma3_tags: { first: tags },
  gma3_feedback: { first: (r) => without(r, "note") },
  gma3_variables: { first: (r) => without(r, "note"), decimals: 12 },
  gma3_network_output: { first: (r) => without(r, "tool", "notes") },
  gma3_tracking_leaks: { first: (r) => without(r, "tool", "heuristic") },
  gma3_cue_diff: { first: (r) => without(r, "tool") },
  gma3_dmx: { first: (r) => without(r, "tool") },
  gma3_dmx_output: { first: (r) => without(r, "tool") },
  gma3_observe_values: { first: (r) => without(r, "tool") },
  gma3_observe_tempo: { first: (r) => without(r, "tool") },
  gma3_show_files: { first: (r) => without(r, "tool") },
  gma3_timecodes: { first: timecodes, decimals: 5 },
  gma3_timecode_transport: { first: operation(), decimals: 5 },
  gma3_edit_timecode: { first: operation(), decimals: 5 },
  gma3_agenda: { first: (r) => without(r, "tool") },
  gma3_pool_details: { first: operation() },
  gma3_fixtures: { first: listing },
};

/** The short form of a tool's result object, or the object itself for a tool without one. */
export function shortForm(tool: string, result: Json): unknown {
  const shape = SHORT_FORMS[tool];
  if (!shape) return result;
  return condense(shape.first ? shape.first(result) : result, { group: shape.group !== false, decimals: shape.decimals });
}

/**
 * A tool result in its short form. Plain text and whatever does not get shorter are returned unchanged; an error keeps
 * everything it says (only a refused call's repeated reasons are merged).
 */
export function shortenResult(tool: string, result: ToolResult): ToolResult {
  if (!SHORT_FORMS[tool] || !Array.isArray(result?.content) || result.content.length !== 1) return result;
  const full = result.content[0]?.text;
  if (typeof full !== "string" || !full.startsWith("{")) return result;
  try {
    const parsed: unknown = JSON.parse(full);
    if (!isObject(parsed)) return result;
    const short = text(result.isError ? refusal(parsed) : shortForm(tool, parsed));
    return short.length < full.length ? { ...result, content: [{ type: "text", text: short }] } : result;
  } catch {
    return result;
  }
}

/** GMA3_FULL_ANSWERS=1: every answer and every description as the tools write them. */
export const fullAnswers = (env: Record<string, string | undefined> = process.env): boolean => /^(1|true|yes|on)$/i.test((env.GMA3_FULL_ANSWERS ?? "").trim());
