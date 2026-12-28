/**
 * gma3_clone_fixtures: copy what presets store for some fixtures to other fixtures.
 *
 * A new lamp takes over an old one's job by getting its preset values. By hand that is a line per preset
 * ("Clone Fixture 301 At Fixture 101 If Preset 5.2 /NoConfirmation /Merge"), and the console answers OK whether or not
 * anything was copied. So: read the presets first, one Clone per preset, and read back.
 *
 * Console facts (onPC 2.5.1.1, 2026-12-25; 17 clones on a show copy):
 *   - Clone <source> At <destination> If Preset <p> /NoConfirmation /Merge runs without a dialog and copies the values
 *     as they are (percent), also between fixture types. Several sources and destinations pair up in order.
 *   - /Merge keeps a value the destination already has for the attribute (a low priority merge) and answers OK;
 *     /MergeHighPriority replaces it and leaves the destination's other attributes alone.
 *   - "If Preset 5.2 + 5.3 + 5.5" answered OK and copied nothing to 5.3 and 5.5: one preset per command.
 *   - Between types the console can shift a value: Gobo2Pos 0 % of a Robin iEsprite arrived as 0.39 % (DMX 1) on a Robin
 *     GigaPointe, with every merge option. That is reported as a mismatch with both values.
 *   - A global value is held once per fixture type, on its lowest FID: cloning it sets it for the whole type.
 *   - "When cloning presets and cue data, all presets referenced by the destination objects are automatically cloned in
 *     addition" (2.5 manual, Clone): such presets are named in a warning and not checked.
 *
 * Only presets: a clone without If reaches the whole show, and cues are normally recipes or references to presets.
 */
import { z } from "zod";
import { aheadTimeout, mapAhead } from "../ahead.js";
import { asRead, buildResult, commandStep, notRequested, stepFromError, validationFailure, type OperationResult, type StepResult, type Verification } from "../results.js";
import { Validator } from "../validate.js";
import { operation, type RegisterTools, type ToolContext } from "./context.js";
import { dataPoolShape, inDataPool } from "./datapool.js";
import { fidNumber, listFids, type FixtureRow } from "./patch.js";
import { presentRows, presetId, readPreset, type PresetRead, type PresetRow } from "./presets.js";
import { errText } from "../util.js";

const MAX_FIXTURES = 256;
const MAX_PRESETS = 100;

interface CloneArgs {
  from?: unknown;
  to?: unknown;
  presets?: unknown;
  replace?: boolean;
  preview?: boolean;
  verify?: boolean;
  data_pool?: number;
}

const splitFid = (fixture: string): { fid: number; cell: string } => {
  const m = String(fixture).match(/^(\d+)(.*)$/);
  return { fid: m ? Number(m[1]) : NaN, cell: m ? m[2] : "" };
};

/** The same number read twice can differ in its last digits. */
const rounded = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === "number" ? Math.round(x * 1000) / 1000 : x));
const percent = (x: number) => Math.round(x * 100) / 100;
/** What a row stores, without whose it is. */
const content = (r: PresetRow): string => {
  const { fixture: _f, mode: _m, fixtureType: _t, ...rest } = presentRows([r])[0] as Record<string, unknown>;
  return rounded(rest);
};

/** "Robin GigaPointe" for a patch list's type, with or without its number in front. */
const sameType = (patchType: string | undefined, rowType: string | undefined): boolean => !!patchType && !!rowType && (patchType === rowType || patchType.replace(/^\d+ /, "") === rowType);

/** What a preset gives one fixture: its own rows, and its type's global rows where it has none of its own. */
export function rowsFor(rows: PresetRow[], fid: number, type: string | undefined): Map<string, PresetRow> {
  const out = new Map<string, PresetRow>();
  for (const r of rows) if (r.mode === "global" && sameType(type, r.fixtureType)) out.set(`${splitFid(r.fixture).cell}|${r.attribute}`, r);
  for (const r of rows) if (r.mode !== "global" && r.mode !== "universal" && splitFid(r.fixture).fid === fid) out.set(`${splitFid(r.fixture).cell}|${r.attribute}`, r);
  return out;
}

interface Pair {
  from: number;
  to: number;
}

interface Plan {
  preset: string;
  before: PresetRead;
  /** Destination FID -> attributes that already hold another value. */
  replaced: Array<{ fid: number; attributes: string[] }>;
  /** Pairs whose source the preset holds something for. */
  pairs: Pair[];
  empty: number[];
  same: boolean;
}

const attributeOf = (key: string) => key.replace(/^\|/, "").replace("|", " ");

export async function cloneFixtures(ctx0: ToolContext, raw: CloneArgs): Promise<OperationResult> {
  const op = "clone_fixtures";
  const v = new Validator();
  const fids = (field: "from" | "to"): number[] => {
    const list = raw[field];
    if (!Array.isArray(list) || list.length === 0 || list.length > MAX_FIXTURES) {
      v.fail(`${field} must list 1-${MAX_FIXTURES} fixture IDs`);
      return [];
    }
    const out = list.map((f, i) => v.check(() => fidNumber(`${field}[${i}]`, f))).filter((f): f is number => f !== undefined);
    if (new Set(out).size !== out.length) v.fail(`${field} lists a fixture twice`);
    return out;
  };
  const from = fids("from");
  const to = fids("to");
  if (from.length && to.length && to.length % from.length !== 0) v.fail(`to lists ${to.length} fixtures and from ${from.length}: to needs as many as from, or a multiple (from is then repeated)`);
  const both = to.filter((f) => from.includes(f));
  if (both.length) v.fail(`FID ${both.join(", ")} is in from and in to`);
  const presets: string[] = [];
  if (!Array.isArray(raw.presets) || raw.presets.length === 0 || raw.presets.length > MAX_PRESETS) v.fail(`presets must list 1-${MAX_PRESETS} presets ("4.12")`);
  else
    raw.presets.forEach((p, i) => {
      const id = v.check(() => presetId(`presets[${i}]`, p));
      const key = id ? `${id.pool}.${id.number}` : undefined;
      if (key && presets.includes(key)) v.fail(`Preset ${key} appears twice`);
      else if (key) presets.push(key);
    });
  const target: Record<string, unknown> = { from: raw.from, to: raw.to, presets: raw.presets };
  const ctx = v.check(() => inDataPool(ctx0, raw));
  if (!v.ok || !ctx) return validationFailure(op, target, v.errors);
  const { bridge } = ctx;
  const t = ctx.requestTimeoutMs;
  const preview = raw.preview === true;
  const verify = raw.verify !== false;
  const pairs: Pair[] = to.map((f, i) => ({ from: from[i % from.length], to: f }));

  const body = async (): Promise<OperationResult> => {
    const steps: StepResult[] = [];
    const warnings: string[] = [];
    const extra: Record<string, unknown> = {};
    const done = (verification?: Verification, summary?: string) => buildResult({ operation: op, target, steps, warnings, verification, summary, extra });
    const stop = (name: string, error: string) => {
      steps.push(asRead({ name, status: "failed", error }));
      return done(undefined, `${op} was not performed; nothing was sent: ${error}`);
    };

    let types: Map<number, FixtureRow>;
    try {
      types = await listFids(bridge, [...from, ...to], t);
    } catch (err) {
      steps.push(asRead(stepFromError("read_fixtures", err, { op: "patch.list" })));
      return done();
    }
    const missing = [...from, ...to].filter((f) => !types.has(f));
    if (missing.length) return stop("read_fixtures", `not in the patch: FID ${missing.join(", ")}`);
    steps.push(asRead({ name: "read_fixtures", status: "succeeded", op: "patch.list", detail: { fixtures: types.size } }));
    const typeOf = (fid: number) => types.get(fid)?.type;

    const plans: Plan[] = [];
    const skipped: Array<{ preset: string; reason: string }> = [];
    try {
      const reads = await mapAhead(presets, (p) => readPreset(bridge, `Preset ${p}`, aheadTimeout(t)));
      for (const [i, read] of reads.entries()) {
        const preset = presets[i];
        if (!read) return stop("read_presets", `Preset ${preset} does not exist`);
        if (read.truncated) return stop("read_presets", `Preset ${preset} was not read completely, so the copy could not be checked`);
        const lock = String(read.lock ?? "").trim();
        if (lock && !/^no$/i.test(lock)) return stop("read_presets", `Preset ${preset} is locked`);
        const plan: Plan = { preset, before: read, replaced: [], pairs: [], empty: [], same: true };
        for (const p of pairs) {
          const src = rowsFor(read.rows, p.from, typeOf(p.from));
          if (!src.size) {
            if (!plan.empty.includes(p.from)) plan.empty.push(p.from);
            continue;
          }
          plan.pairs.push(p);
          const dst = rowsFor(read.rows, p.to, typeOf(p.to));
          const other = [...src].filter(([k, r]) => dst.has(k) && content(dst.get(k)!) !== content(r)).map(([k]) => attributeOf(k));
          if (other.length) plan.replaced.push({ fid: p.to, attributes: other });
          if (other.length || [...src.keys()].some((k) => !dst.has(k))) plan.same = false;
        }
        if (!plan.pairs.length) {
          const universal = read.rows.some((r) => r.mode === "universal");
          skipped.push({ preset, reason: `holds nothing for FID ${plan.empty.join(", ")}${universal ? " (its universal values already reach every fixture)" : ""}` });
        } else if (plan.same) skipped.push({ preset, reason: "the destination already has the same values" });
        else plans.push(plan);
      }
    } catch (err) {
      steps.push(asRead(stepFromError("read_presets", err, { op: "preset.read" })));
      return done();
    }
    steps.push(asRead({ name: "read_presets", status: "succeeded", op: "preset.read", detail: { presets: presets.length, toCopy: plans.length } }));
    if (skipped.length) extra.skipped = skipped;

    // From every source block to its destinations: one command per block and preset, in the order given.
    const list = (xs: number[]) => {
      const run = xs.length > 1 && xs.every((x, i) => i === 0 || x === xs[i - 1] + 1);
      return run ? `Fixture ${xs[0]} Thru ${xs[xs.length - 1]}` : `Fixture ${xs.join(" + ")}`;
    };
    const commands = plans.flatMap((plan) => {
      const out: string[] = [];
      const merge = plan.replaced.length ? "/MergeHighPriority" : "/Merge";
      for (let i = 0; i < to.length; i += from.length) out.push(`Clone ${list(from)} At ${list(to.slice(i, i + from.length))} If Preset ${plan.preset} /NoConfirmation ${merge}`);
      return out.map((command) => ({ preset: plan.preset, command }));
    });
    extra.plan = plans.map((p) => ({ preset: p.preset, name: p.before.name ?? null, ...(p.replaced.length ? { replaces: p.replaced } : {}), ...(p.empty.length ? { nothingStoredFor: p.empty } : {}) }));
    for (const p of plans) {
      const wide = new Set(p.pairs.flatMap((x) => [...rowsFor(p.before.rows, x.from, typeOf(x.from)).values()].some((r) => r.mode === "global") ? [String(typeOf(x.to))] : []));
      if (wide.size) warnings.push(`Preset ${p.preset} stores global values: they are set for every fixture of type ${[...wide].join(", ")}`);
      if (p.before.dependencies.length) warnings.push(`Preset ${p.preset} refers to ${p.before.dependencies.length} other preset(s): the console clones those too, and they are not checked here`);
    }
    if (!plans.length) return done({ status: "matched", checked: "what the presets store for these fixtures, before anything was sent" }, `Nothing to copy; nothing was sent: ${skipped.map((s) => `Preset ${s.preset} ${s.reason}`).join("; ")}.`);
    const replacing = plans.filter((p) => p.replaced.length);
    if (replacing.length && raw.replace !== true && !preview) return stop("check_replaced", `the destination already has other values in ${replacing.map((p) => `Preset ${p.preset} (FID ${p.replaced.map((r) => r.fid).join(", ")})`).join(", ")}; pass replace: true to replace them (preview: true lists them)`);
    if (preview) {
      extra.preview = true;
      extra.commands = commands.map((c) => bridge.sentCommand?.(c.command) ?? c.command);
      return done(undefined, `Preview only; nothing was sent (${commands.length} command(s) for ${plans.length} preset(s)${replacing.length ? `; ${replacing.length} would replace values, which needs replace: true` : ""}).`);
    }

    const sent = new Set<string>();
    for (const c of commands) {
      const s = await commandStep(bridge, `clone_${c.preset}`, c.command, t);
      steps.push(s);
      sent.add(c.preset);
      if (s.status !== "succeeded") break;
    }
    if (!verify) return done(notRequested());

    // Read back every preset a command was sent for, also after a failure: the answer does not say what was copied.
    const problems: string[] = [];
    const items: Array<Record<string, unknown>> = [];
    const checked = "what each preset stores for each destination against its source, and that nothing else in it changed";
    /** Whether a fixture (or cell) has the attribute, by its own attribute list; null when that cannot be read. */
    const lists = new Map<string, Set<string> | null>();
    const has = async (fixture: string, attribute: string): Promise<boolean | null> => {
      if (!lists.has(fixture)) {
        const fa = (await bridge.request("fixtureAttributes", { ref: `Fixture ${fixture}`, limit: 500 }, t).catch(() => null)) as { total?: number; attributes?: Array<{ attribute?: string }> } | null;
        // A row without a name is a channel whose attribute did not resolve: the list then proves nothing.
        const names = fa?.attributes?.every((a) => typeof a.attribute === "string" && a.attribute !== "") ? fa.attributes.map((a) => a.attribute as string) : undefined;
        lists.set(fixture, names?.length && (fa?.total ?? 0) <= names.length ? new Set(names) : null);
      }
      return lists.get(fixture)?.has(attribute) ?? null;
    };
    try {
      const touched = plans.filter((p) => sent.has(p.preset));
      const afters = await mapAhead(touched, (p) => readPreset(bridge, `Preset ${p.preset}`, aheadTimeout(t)));
      for (const [i, plan] of touched.entries()) {
        const after = afters[i];
        const say = (what: string) => problems.push(`Preset ${plan.preset}: ${what}`);
        if (!after || after.truncated) {
          say(after ? "was not read completely" : "no longer exists");
          continue;
        }
        const notCopied = new Set<string>();
        /** What a clone may change: these attributes of the destinations, or of their fixture types (global values). */
        const own = new Set<string>();
        const wide = new Set<string>();
        let copied = 0;
        for (const p of plan.pairs) {
          const want = rowsFor(plan.before.rows, p.from, typeOf(p.from));
          const had = rowsFor(plan.before.rows, p.to, typeOf(p.to));
          const got = rowsFor(after.rows, p.to, typeOf(p.to));
          let there = 0;
          const wrong: string[] = [];
          const lost: string[] = [];
          for (const [k, r] of want) {
            own.add(`${p.to}${k}`);
            if (r.mode === "global") wide.add(`${typeOf(p.to)}|${k}`);
            const g = got.get(k);
            if (g && content(g) === content(r)) {
              there++;
              const h = had.get(k);
              if (!h || content(h) !== content(r)) copied++;
            } else if (g) wrong.push(typeof g.value === "number" && typeof r.value === "number" ? `${attributeOf(k)} (${percent(g.value)} instead of ${percent(r.value)} %)` : attributeOf(k));
            else {
              // The console says OK either way: only a type without the attribute explains a value that did not arrive.
              const [cell, attribute] = k.split("|");
              if ((await has(`${p.to}${cell}`, attribute)) === false) notCopied.add(attributeOf(k));
              else lost.push(attributeOf(k));
            }
          }
          if (wrong.length) say(`FID ${p.to} does not have FID ${p.from}'s value for ${wrong.join(", ")}${typeOf(p.from) !== typeOf(p.to) ? "; it is another fixture type, where the console may store the nearest value the channel has" : ""}`);
          if (!there && !wrong.length) say(`nothing was copied from FID ${p.from} to FID ${p.to}`);
          else if (lost.length) say(`FID ${p.to} got nothing for ${lost.join(", ")}`);
        }
        const mayChange = (r: PresetRow) => {
          const { fid, cell } = splitFid(r.fixture);
          return own.has(`${fid}${cell}|${r.attribute}`) || (r.mode === "global" && [...wide].some((w) => w.endsWith(`|${cell}|${r.attribute}`) && sameType(w.slice(0, -`|${cell}|${r.attribute}`.length), r.fixtureType)));
        };
        const others = (rows: PresetRow[]) => new Map(rows.filter((r) => !mayChange(r)).map((r) => [`${r.fixture} ${r.attribute}`, `${r.mode}|${content(r)}`]));
        const was = others(plan.before.rows);
        const is = others(after.rows);
        const changed = [...new Set([...was.keys(), ...is.keys()])].filter((k) => was.get(k) !== is.get(k));
        if (changed.length) say(`other values changed: ${changed.slice(0, 8).join(", ")}${changed.length > 8 ? ` and ${changed.length - 8} more` : ""}`);
        if (notCopied.size) warnings.push(`Preset ${plan.preset}: ${[...notCopied].join(", ")} is not an attribute of every destination, so it was not copied there`);
        items.push({ preset: plan.preset, name: plan.before.name ?? null, copied, ...(notCopied.size ? { notCopied: [...notCopied] } : {}), ...(plan.replaced.length ? { replaced: plan.replaced } : {}) });
      }
      steps.push(asRead({ name: "read_back", status: "succeeded", op: "preset.read", detail: { presets: touched.length } }));
    } catch (err) {
      steps.push(asRead(stepFromError("read_back", err, { op: "preset.read" })));
      return done({ status: "unavailable", checked, detail: errText(err) });
    }
    delete extra.plan;
    extra.presets = items;
    return done(problems.length ? { status: "mismatched", checked, detail: problems.slice(0, 12).join("; ") } : { status: "matched", checked });
  };
  return preview ? body() : ctx.mutations.run(body);
}

export const registerCloneTool: RegisterTools = (server, ctx) => {
  server.registerTool(
    "gma3_clone_fixtures",
    {
      title: "Copy preset values from fixtures to other fixtures",
      description:
        "Copy what presets store for the fixtures in from to the fixtures in to, e.g. new lamps that take over the job of old ones: one Clone command per preset, merged (what a destination has for other attributes stays; with replace: true a preset with other values is sent with /MergeHighPriority, because /Merge keeps them). from[0] goes to to[0] and so on; with more destinations from is repeated (6 lamps to 12). " +
        "Only the presets listed are touched, plus the presets those refer to (the console clones them too; a warning says so). A preset's global values belong to a whole fixture type, so they are set for every fixture of the destination's type (warned). " +
        "Reads first: the fixtures and presets exist and no preset is locked; a preset that stores nothing for the sources, or already the same for the destinations, is skipped. Refused while a destination already has another value for the same attribute, unless replace: true. preview: true lists the plan and commands. " +
        "Read back: every destination has its source's values and nothing else in the preset changed (the console answers OK even when it copied nothing). Values are copied in percent: a position or gobo can look different on another lamp type. Cues that hold values of their own are not touched.",
      inputSchema: {
        from: z.array(z.number()).describe(`Source FIDs (1-${MAX_FIXTURES}).`),
        to: z.array(z.number()).describe("Destination FIDs: as many as from, or a multiple."),
        presets: z.array(z.string()).describe(`Presets to copy in, "4.12" (1-${MAX_PRESETS}).`),
        replace: z.boolean().optional().describe("Replace values a destination already has for the same attributes (default false: refuse)."),
        preview: z.boolean().optional().describe("Read and plan only; nothing is sent."),
        verify: z.boolean().optional().describe("Read back (default true)."),
        ...dataPoolShape,
      },
    },
    async (args) => operation(() => cloneFixtures(ctx, args as CloneArgs)),
  );
};
