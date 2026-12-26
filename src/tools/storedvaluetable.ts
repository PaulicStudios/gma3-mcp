/**
 * gma3_stored_values: the values stored per fixture, for several presets or several cues of a sequence in one call.
 *
 * gma3_preset lists several presets in short but gives values only for one at a time, and gma3_cue_contents reads one
 * cue with everything else it holds; answering "which lamp does what in cues 1 to 20" took one call per cue, or Lua.
 *
 * Read-only, on existing bridge ops: `preset.read` on a preset, and for cues what the show-analysis tools read
 * (analysis.ts readCue: cueContents, then preset.read per part with data). It returns what is STORED, not what tracks in.
 * Anything that was not read makes the answer `complete: false` with the reason per source.
 */
import { z } from "zod";
import type { Gma3Bridge } from "../bridge.js";
import { aheadTimeout, mapAhead } from "../ahead.js";
import type { ToolResult } from "../results.js";
import { fixtureRanges } from "../shorten.js";
import { ValidationError, Validator, attributeName, cueNumber, finiteNumber, objectNumber } from "../validate.js";
import { cueText, cueUnread, listCues, readCue } from "./analysis.js";
import { json, type RegisterTools, type ToolContext } from "./context.js";
import { dataPoolShape, scopedBridge } from "./datapool.js";
import { fixtureRange } from "./inspection.js";
import { presetId, readPreset, type PresetRow } from "./presets.js";
import { fixtureMatcher, valueOf } from "./storedvalues.js";

type Row = Record<string, unknown>;

/** Presets or cues per call. */
export const MAX_VALUE_SOURCES = 60;
const DEFAULT_ROWS = 400;

/**
 * One stored value as short as it can be said: a number (percent) for a plain value, `50 = Preset 4.1 "Red"` for one
 * that comes from a preset, `50 = Preset 2.1 "Left", relative 0 = Preset 21.3 "Circle"` with a relative layer, otherwise the fields that are there (phaser steps, relative, fade, delay, ...).
 */
export function valueCell(r: PresetRow): unknown {
  const { cooked: _cooked, ...v } = valueOf(r);
  const keys = Object.keys(v);
  if (keys.length === 1 && keys[0] === "value") return v.value;
  if (keys.length === 2 && typeof v.value === "number" && typeof v.preset === "string") return `${v.value} = ${v.preset}`;
  // An absolute and a relative layer, each with or without its preset.
  if (keys.every((k) => ["value", "relative", "preset", "relPreset"].includes(k)) && typeof v.value === "number" && typeof v.relative === "number") {
    return `${v.value}${v.preset ? ` = ${String(v.preset)}` : ""}, relative ${v.relative}${v.relPreset ? ` = ${String(v.relPreset)}` : ""}`;
  }
  return v;
}

const sortKey = (fixture: string) => fixture.split(".").map((p) => (/^\d+$/.test(p) ? p.padStart(8, "0") : p)).join(".");

/** "global" or "universal": the value holds for a whole fixture type or for all fixtures, not only for its holder. */
const wideMode = (r: PresetRow): string | undefined => (typeof r.mode === "string" && /^(global|universal)$/i.test(r.mode) ? r.mode.toLowerCase() : undefined);

/**
 * One row per set of fixtures that store exactly the same values: {fixtures: "101-110", Dimmer: 50, ...}. Global and
 * universal values are rows of their own with `mode`; their fixture is only the holder.
 */
export function valueRows(rows: readonly PresetRow[]): Row[] {
  const byFixture = new Map<string, Row>();
  // Presets with one label in two data pools are different values: their addresses are compared too.
  const identity = new Map<string, unknown[]>();
  for (const r of rows) {
    const mode = wideMode(r);
    const f = JSON.stringify([r.fixture, mode ?? null, mode ? (r.fixtureType ?? null) : null]);
    const at = byFixture.get(f) ?? {};
    const id = valueOf(r, { identity: true });
    identity.set(f, [...(identity.get(f) ?? []), [r.attribute, id.presetAddr, id.relPresetAddr, id.stepPresetAddrs]]);
    // The same attribute twice for one fixture (two parts): both are kept.
    const cell = valueCell(r);
    at[r.attribute] = r.attribute in at ? [...(Array.isArray(at[r.attribute]) ? (at[r.attribute] as unknown[]) : [at[r.attribute]]), cell] : cell;
    byFixture.set(f, at);
  }
  const groups = new Map<string, { ids: string[]; wide: Row; values: Row }>();
  for (const f of [...byFixture.keys()].sort((a, b) => (sortKey(String(JSON.parse(a)[0])) < sortKey(String(JSON.parse(b)[0])) ? -1 : 1))) {
    const values = Object.fromEntries(Object.entries(byFixture.get(f)!).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    const [fixture, mode, type] = JSON.parse(f) as [string, string | null, string | null];
    const key = JSON.stringify([values, mode, type, identity.get(f)!.map((x) => JSON.stringify(x)).sort()]);
    const g = groups.get(key);
    if (g) g.ids.push(fixture);
    else groups.set(key, { ids: [fixture], wide: mode ? { mode, ...(type ? { fixtureType: type } : {}) } : {}, values });
  }
  return [...groups.values()].map((g) => ({ fixtures: fixtureRanges(g.ids), ...g.wide, ...g.values }));
}

interface Source {
  /** "Preset 4.1", "Cue 5", "Cue 5 Part 1". */
  ref: string;
  name: string | null;
  rows: PresetRow[];
  problem?: string;
}

interface StoredValuesArgs {
  presets?: unknown;
  sequence?: unknown;
  cues?: unknown;
  from?: unknown;
  to?: unknown;
  fixtures?: unknown;
  attributes?: unknown;
  max_rows?: unknown;
  data_pool?: number;
}

async function presetSource(bridge: Gma3Bridge, ref: string, t: number): Promise<Source[]> {
  try {
    const p = await readPreset(bridge, ref, t);
    if (!p) return [{ ref, name: null, rows: [], problem: "does not exist" }];
    if ((p as { byFixtures?: boolean }).byFixtures === false) return [{ ref, name: p.name ?? null, rows: [], problem: "the console returned no values per fixture for it" }];
    return [{ ref, name: p.name ?? null, rows: p.rows ?? [], ...(p.truncated ? { problem: `more than ${p.rows.length} values; only the first ${p.rows.length} were read` } : {}) }];
  } catch (err) {
    return [{ ref, name: null, rows: [], problem: err instanceof Error ? err.message : String(err) }];
  }
}

async function cueSource(bridge: Gma3Bridge, sequence: number, cue: string, t: number): Promise<Source[]> {
  const c = await readCue(bridge, sequence, cue, t);
  if (c.error || !c.parts.length) return [{ ref: `Cue ${cue}`, name: c.name, rows: [], problem: c.error ?? "no part of the cue was read" }];
  // Parts without data say nothing about a lamp; an unread one is always listed.
  const parts = c.parts.filter((p) => p.rows.length || p.unread);
  if (!parts.length) return [{ ref: `Cue ${cue}`, name: c.name, rows: [], ...(cueUnread(c) ? { problem: cueUnread(c) } : {}) }];
  return parts.map((p) => ({ ref: `Cue ${cue}${p.part ? ` Part ${p.part}` : ""}`, name: c.name, rows: p.rows, ...(p.unread ? { problem: p.unread } : {}) }));
}

export async function storedValues(ctx: ToolContext, raw: StoredValuesArgs): Promise<Row> {
  const v = new Validator();
  const wantsCues = raw.sequence !== undefined;
  if (wantsCues === (raw.presets !== undefined)) v.fail('give either presets (["4.1", "4.2"]) or sequence with cues (a list) or from/to');
  const presets: string[] = [];
  if (raw.presets !== undefined) {
    if (!Array.isArray(raw.presets) || !raw.presets.length || raw.presets.length > MAX_VALUE_SOURCES) v.fail(`presets must list 1-${MAX_VALUE_SOURCES} presets ("4.12")`);
    else
      raw.presets.forEach((p, i) => {
        const id = v.check(() => presetId(`presets[${i}]`, p));
        if (id && !presets.includes(`Preset ${id.pool}.${id.number}`)) presets.push(`Preset ${id.pool}.${id.number}`);
      });
  }
  const sequence = wantsCues ? v.check(() => objectNumber("sequence", raw.sequence)) : undefined;
  let cues: string[] | undefined;
  if (raw.cues !== undefined) {
    if (!wantsCues) v.fail("cues goes with sequence");
    if (!Array.isArray(raw.cues) || !raw.cues.length || raw.cues.length > MAX_VALUE_SOURCES) v.fail(`cues must list 1-${MAX_VALUE_SOURCES} cue numbers`);
    else cues = [...new Set(raw.cues.map((c, i) => v.check(() => cueNumber(`cues[${i}]`, c)) ?? ""))];
  }
  const from = v.check(() => cueNumber("from", raw.from, { optional: true }));
  const to = v.check(() => cueNumber("to", raw.to, { optional: true }));
  if (from !== undefined && to !== undefined && Number(from) > Number(to)) v.fail(`from ${from} is after to ${to}`);
  const range = raw.from !== undefined || raw.to !== undefined;
  if (range && !wantsCues) v.fail("from and to go with sequence");
  if (wantsCues && (cues !== undefined || raw.cues !== undefined) === range) v.fail("with sequence, give either cues (a list) or from and/or to");
  const fixtures = raw.fixtures === undefined ? undefined : v.check(() => fixtureRange("fixtures", typeof raw.fixtures === "number" ? String(raw.fixtures) : raw.fixtures));
  const matches = fixtures === undefined ? undefined : fixtureMatcher(fixtures);
  if (fixtures !== undefined && !matches) v.fail("fixtures could not be read as fixture numbers with Thru, + and -");
  let attributes: Set<string> | undefined;
  if (raw.attributes !== undefined) {
    if (!Array.isArray(raw.attributes) || !raw.attributes.length) v.fail('attributes must be a list such as ["Dimmer", "Tilt"]');
    else attributes = new Set(raw.attributes.map((a, i) => (v.check(() => attributeName(`attributes[${i}]`, a)) ?? "").toLowerCase()));
  }
  const maxRows = v.check(() => finiteNumber("max_rows", raw.max_rows, { integer: true, min: 1, max: 5000, optional: true })) ?? DEFAULT_ROWS;
  if (!v.ok) throw new ValidationError(v.errors.join("; "));

  const bridge = scopedBridge(ctx.bridge, raw.data_pool);
  const t = ctx.requestTimeoutMs;
  const problems: string[] = [];
  let next: Row | undefined;
  let sources: Source[];
  const tAhead = aheadTimeout(t);
  if (sequence !== undefined) {
    if (!cues) {
      const list = await listCues(bridge, sequence, t);
      if (!list.answered) throw new Error(`the cues of Sequence ${sequence} could not be read: ${list.reason ?? "no answer"}`);
      if (!list.complete) problems.push(`cue list: ${list.reason ?? "not complete"}`);
      const inRange = list.cues.filter((c) => c.no >= Number(from ?? 0) && c.no <= Number(to ?? Infinity));
      if (inRange.length > MAX_VALUE_SOURCES) next = { from: cueText(inRange[MAX_VALUE_SOURCES].no), ...(to !== undefined ? { to } : {}) };
      cues = inRange.slice(0, MAX_VALUE_SOURCES).map((c) => c.cue);
    }
    sources = (await mapAhead(cues, (c) => cueSource(bridge, sequence, c, tAhead))).flat();
  } else sources = (await mapAhead(presets, (p) => presetSource(bridge, p, tAhead))).flat();

  let room = maxRows;
  let cut = 0;
  const seen = new Set<string>();
  const values = sources.map((s) => {
    const kept = s.rows.filter((r) => (!matches || wideMode(r) !== undefined || matches(String(r.fixture))) && (!attributes || attributes.has(String(r.attribute).toLowerCase())));
    for (const r of kept) seen.add(String(r.attribute).toLowerCase());
    const rows = valueRows(kept);
    const shown = rows.slice(0, Math.max(0, room));
    room -= shown.length;
    cut += rows.length - shown.length;
    const odd = matches ? s.rows.filter((r) => wideMode(r) === undefined && !/^\d+(\.\d+)*$/.test(String(r.fixture))).length : 0;
    if (odd) problems.push(`${s.ref}: ${odd} value(s) of fixtures without a readable ID were left out by the fixtures filter`);
    if (s.problem) problems.push(`${s.ref}: ${s.problem}`);
    const cooked = kept.filter((r) => r.cooked).length;
    return { ref: s.ref, ...(s.name !== null ? { name: s.name } : {}), ...(cooked ? { fromRecipes: cooked, ...(cooked < kept.length ? { notFromRecipes: kept.length - cooked } : {}) } : {}), rows: shown, ...(rows.length > shown.length ? { rowsLeftOut: rows.length - shown.length } : {}) };
  });
  if (cut) problems.push(`${cut} row(s) over max_rows ${maxRows} left out: narrow with fixtures or attributes`);
  if (next) problems.push(`more than ${MAX_VALUE_SOURCES} cues in the range: go on with next`);
  const unseen = attributes ? [...attributes].filter((a) => !seen.has(a)) : [];
  return {
    ...(sequence !== undefined ? { sequence, note: "stored in each cue; values that track in from earlier cues are not listed" } : {}),
    complete: problems.length === 0,
    ...(problems.length ? { problems } : {}),
    ...(unseen.length ? { attributesNotFound: unseen } : {}),
    ...(next ? { next } : {}),
    values,
  };
}

export const registerStoredValueTools: RegisterTools = (server, ctx) => {
  server.registerTool(
    "gma3_stored_values",
    {
      title: "Stored values per fixture, for several presets or cues",
      description:
        "Read-only: which fixture stores which value, for up to 60 presets (presets: [\"4.1\", \"4.2\"]) or cues of one sequence (sequence with cues: [1, 2.5] or from/to) in one call. fixtures (\"101 Thru 110\", no groups) and attributes ([\"Dimmer\", \"Tilt\"]) narrow it. " +
        "Per preset or cue part, one row per set of fixtures with exactly the same values: fixtures, then each attribute with its value in percent; `50 = Preset 4.1 \"Red\"` is a value that comes from a preset; phasers, relative values, fades and delays are listed by field. A row with mode global (every fixture of fixtureType) or universal (every fixture) is held by one fixture but applies to all of them; the fixtures filter never removes it. An empty rows list means nothing (matching) is stored. fromRecipes counts values cooked from recipes. " +
        "Cues: only what the cue itself stores, a recipe's cooked output included; values tracking in from earlier cues are not. complete: false with problems when something could not be read or was left out (max_rows, default 400); next continues a long range. Needs bridge 0.24.0.",
      inputSchema: {
        ...dataPoolShape,
        presets: z.array(z.string()).optional().describe('Presets as "pool.number".'),
        sequence: z.number().optional(),
        cues: z.array(z.union([z.number(), z.string()])).optional(),
        from: z.union([z.number(), z.string()]).optional().describe("With sequence, instead of cues: first cue of a range."),
        to: z.union([z.number(), z.string()]).optional().describe("Last cue of the range."),
        fixtures: z.union([z.string(), z.number()]).optional().describe('Only these fixtures, e.g. "101 Thru 110 + 201"; a fixture includes its cells.'),
        attributes: z.array(z.string()).optional().describe("Only these attributes (system names, as gma3_fixture_attributes lists them)."),
        max_rows: z.number().optional().describe("Most rows over all presets or cues (default 400)."),
      },
    },
    async (args): Promise<ToolResult> => {
      try {
        return json(await storedValues(ctx, args));
      } catch (err) {
        return { content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true };
      }
    },
  );
};
