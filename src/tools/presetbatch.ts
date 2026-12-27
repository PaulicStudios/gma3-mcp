/**
 * The batch form of gma3_store_preset (SU-12): several presets, each from explicit content, built in the console's
 * Preview environment.
 *
 * The single form stores whatever the programmer holds. The batch form builds each preset from its own content
 * (fixtures with presets, intensity and/or attribute values, or several looks), so the operator's Normal programmer
 * is never touched: every preset is built in the Preview programmer from empty, each look is checked there right after
 * its commands, then gma3_store_preset's own checks and read-back run on that programmer (environment Preview). A
 * preset that fails does not stop the others; an unknown step stops the build. Preview is left at the end and the
 * Normal programmer is checked to be unchanged.
 */
import { MAX_BATCH_ITEMS, duplicates, hasUncertainStep, summarizeBatch, type BatchEntry } from "../batch.js";
import { asRead, buildResult, validationFailure, type OperationResult, type StepFn, type StepResult, type Verification } from "../results.js";
import { Validator } from "../validate.js";
import type { ToolContext } from "./context.js";
import { buildInPreview, validateLooks, type LookSpec, type PreviewItem } from "./cuelists.js";
import { expandFixtures } from "./groups.js";
import { prepareStorePreset, type PoolNames, type StorePresetArgs } from "./presets.js";

const OP = "store_preset";

/** Fields of a preset item that describe its content rather than the store. */
const CONTENT_KEYS = ["fixtures", "presets", "intensity", "values", "looks", "table"] as const;
/** Looks of one preset: positions mostly differ from lamp to lamp. */
export const MAX_PRESET_LOOKS = 64;

/** {attributes, unit?, rows: [[fixture, value, ...]]} as looks: one per set of values, null leaves an attribute out. */
export function tableLooks(v: Validator, path: string, table: unknown): Array<Record<string, unknown>> {
  const t = (table && typeof table === "object" && !Array.isArray(table) ? table : {}) as { attributes?: unknown; unit?: unknown; rows?: unknown };
  const attributes = Array.isArray(t.attributes) ? t.attributes : [];
  const extra = Object.keys(t).filter((k) => !["attributes", "unit", "rows"].includes(k));
  if (extra.length) v.fail(`${path}: ${extra.join(", ")} not known (attributes, unit, rows)`);
  if (!attributes.length || !Array.isArray(t.rows) || !t.rows.length) return v.fail(`${path} must be {attributes: ["Pan", "Tilt"], unit?, rows: [[fixture, value, value], ...]}`), [];
  if (new Set(attributes.map((a) => String(a).toLowerCase())).size !== attributes.length) v.fail(`${path}.attributes: an attribute is listed twice`);
  const looks = new Map<string, { fixtures: unknown[]; values: Array<Record<string, unknown>> }>();
  const seen = new Set<string>();
  t.rows.forEach((r, i) => {
    const p = `${path}.rows[${i}]`;
    if (!Array.isArray(r) || r.length !== attributes.length + 1) return void v.fail(`${p} must be [fixture, ${attributes.join(", ")}]`);
    if (r.slice(1).some((x) => x !== null && typeof x !== "number")) return void v.fail(`${p}: values must be numbers (null leaves the attribute out)`);
    for (const id of v.check(() => expandFixtures(`${p}[0]`, r[0])) ?? []) seen.has(id) ? v.fail(`${p}: fixture ${id} is in the table twice`) : seen.add(id);
    const values = attributes.flatMap((attribute, j) => (r[j + 1] === null ? [] : [{ attribute, value: r[j + 1], ...(t.unit !== undefined ? { unit: t.unit } : {}) }]));
    if (!values.length) return void v.fail(`${p} has no value`);
    const key = JSON.stringify(r.slice(1));
    const same = looks.get(key);
    if (same) same.fixtures.push(r[0]);
    else looks.set(key, { fixtures: [r[0]], values });
  });
  return [...looks.values()];
}

interface PresetItem {
  preset: string;
  /** Every fixture id the looks target: the store's scope. */
  scope: string[];
  looks: LookSpec[];
  store: StorePresetArgs;
}

/** A list of fixture ids and "a Thru b" ranges as one selection command ("Fixture 401 Thru 404 + Fixture 501.1"). */
export function selectionOf(entries: unknown[]): string {
  return entries.map((e) => `Fixture ${String(e).trim()}`).join(" + ");
}

/** Fixture ids of a look's list (ranges expanded), or the reason it is not one. */
function idsOf(v: Validator, path: string, value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) {
    v.fail(`${path} must be a non-empty list of fixture ids or "a Thru b" ranges (the preset's scope)`);
    return undefined;
  }
  const out: string[] = [];
  value.forEach((f, i) => {
    const ids = v.check(() => expandFixtures(`${path}[${i}]`, f));
    if (ids) out.push(...ids);
  });
  return out;
}

/**
 * Validate every item: its content (looks whose fixtures are id lists), and the store request gma3_store_preset would
 * make from it (scope = every fixture the looks target). Any error refuses the whole call before anything is sent.
 */
export function validatePresetItems(items: Array<Record<string, unknown>>): { items: PresetItem[] } | { errors: string[] } {
  const v = new Validator();
  const out: PresetItem[] = [];
  if (items.some((raw) => raw.exclusive !== true)) v.fail("exclusive must be true: the presets are built in the console's Preview environment (its own programmer and selection; the operator's Normal programmer and the output are not touched), and nobody else may use the console while the build runs");
  items.forEach((raw, i) => {
    const path = `presets[${i}]`;
    const scope = new Set<string>();
    // Looks name their fixtures as id lists (the scope); they are applied as selection commands.
    const toLook = (l: Record<string, unknown>, p: string, fallback: unknown): Record<string, unknown> => {
      const list = l.fixtures ?? fallback;
      const ids = idsOf(v, `${p}.fixtures`, list);
      ids?.forEach((id) => scope.add(id));
      return { ...l, fixtures: ids ? selectionOf(list as unknown[]) : undefined };
    };
    if (raw.table !== undefined) {
      if (raw.looks !== undefined || raw.presets !== undefined || raw.intensity !== undefined || raw.values !== undefined) v.fail(`${path}: give table (its rows name the fixtures), or looks / fixtures / presets / intensity / values, not both`);
      const listed = raw.fixtures === undefined ? undefined : idsOf(v, `${path}.fixtures`, raw.fixtures);
      raw = { ...raw, looks: tableLooks(v, `${path}.table`, raw.table), fixtures: undefined, table: undefined };
      if (!(raw.looks as unknown[]).length) return;
      // fixtures next to a table says the same thing twice; accepted when it does.
      if (listed) {
        const rows = new Set((raw.looks as Array<{ fixtures?: unknown[] }>).flatMap((l) => (l.fixtures ?? []).flatMap((f) => { try { return expandFixtures("table", f); } catch { return []; } })));
        const odd = [...new Set([...listed.filter((x) => !rows.has(x)), ...[...rows].filter((x) => !listed.includes(x))])];
        if (odd.length) v.fail(`${path}: fixtures and the table's rows name different fixtures (${odd.slice(0, 8).join(", ")}${odd.length > 8 ? ", ..." : ""}); the rows are enough, leave fixtures out`);
      }
    }
    const content: Record<string, unknown> = Object.fromEntries(CONTENT_KEYS.filter((k) => raw[k] !== undefined).map((k) => [k, raw[k]]));
    if (Array.isArray(raw.looks)) content.looks = (raw.looks as Array<Record<string, unknown>>).map((l, j) => toLook(l ?? {}, `${path}.looks[${j}]`, raw.fixtures));
    else if (raw.fixtures !== undefined || content.presets !== undefined || content.intensity !== undefined || content.values !== undefined) Object.assign(content, toLook(content, path, raw.fixtures));
    const looks = validateLooks(v, content, path, undefined, false, MAX_PRESET_LOOKS);
    const store: StorePresetArgs = {
      ...(Object.fromEntries(Object.entries(raw).filter(([k]) => !(CONTENT_KEYS as readonly string[]).includes(k))) as unknown as StorePresetArgs),
      fixtures: [...scope],
      exclusive: true,
      environment: "Preview",
    };
    if (raw.force !== undefined) v.fail(`${path}: force (a forced conversion) is for the single form; the batch form stores new content`);
    if (raw.keep_activation === true) v.fail(`${path}: keep_activation is not available in the batch form (the Preview programmer is cleared between presets)`);
    if (raw.preview === true) v.fail("preview is not available in the batch form; check one preset with the single form");
    if (scope.size) {
      const prep = prepareStorePreset({ bridge: undefined as never, mutations: undefined as never, requestTimeoutMs: 0, luaToolAllowed: false }, store);
      if ("operation" in prep) for (const e of prep.validationErrors ?? []) v.fail(`${path}: ${e}`);
    }
    if (typeof raw.preset === "string" || typeof raw.preset === "number") out.push({ preset: String(raw.preset), scope: [...scope], looks, store });
  });
  for (const d of duplicates(out.map((p) => p.preset))) v.fail(`preset ${d} appears more than once in presets`);
  if (items.length > MAX_BATCH_ITEMS) v.fail(`presets: at most ${MAX_BATCH_ITEMS} items per call`);
  return v.ok ? { items: out } : { errors: v.errors };
}

/** Store the validated items: one Preview build, one gma3_store_preset run per preset, a batch result per preset. */
export async function storePresetsFromContent(ctx: ToolContext, merged: Array<Record<string, unknown>>, o: { detail: boolean; verify: boolean; stopOnFailure?: boolean }): Promise<OperationResult> {
  const checked = validatePresetItems(merged);
  if ("errors" in checked) return validationFailure(OP, { presets: "refused" }, checked.errors);
  const items = checked.items;
  return ctx.mutations.run(async () => {
    const stored: Array<OperationResult | undefined> = items.map(() => undefined);
    // Each target pool's names are read once for the whole call; a preset stored earlier in the call holds its name (#102).
    const names: PoolNames = new Map();
    const preview: PreviewItem[] = items.map((p, i) => {
      const pre = `preset ${p.preset}: `;
      const run: StepFn = async (): Promise<StepResult> => {
        const prep = prepareStorePreset(ctx, p.store, { names });
        const r = "operation" in prep ? prep : await prep.body();
        stored[i] = r;
        const ok = r.outcome === "succeeded" && r.verification.status !== "mismatched";
        // A store whose own steps include one without a reply (its name write, say) is uncertain, not failed: the build
        // stops there (review round 1).
        const status = hasUncertainStep(r) ? "unknown" : ok ? "succeeded" : "failed";
        return { name: `${pre}store`, status, op: "gma3_store_preset", detail: { outcome: r.outcome, verification: r.verification.status }, ...(status === "succeeded" ? {} : { error: r.summary }) };
      };
      return { prefix: pre, looks: p.looks, store: [{ name: `${pre}store`, run }] };
    });
    const built = await buildInPreview(ctx, { items: preview, verify: o.verify, noun: "presets", inspect: [], continueAfterFailure: o.stopOnFailure !== true, storeFilterExplicit: "/Active" });
    const common = built.steps.filter((s) => !items.some((p) => s.name.startsWith(`preset ${p.preset}: `)));
    if (!built.sent) {
      return buildResult({ operation: OP, target: { presets: items.map((p) => p.preset) }, steps: common, verification: { status: "unavailable", detail: "nothing was sent" }, summary: `${OP} was not performed; nothing was sent: ${common.find((s) => s.status !== "succeeded")?.error ?? "the inspection failed"}`, warnings: built.warnings });
    }
    const entries: BatchEntry[] = items.map((p, i) => {
      const label = `Preset ${p.preset}`;
      const report = built.items[i];
      if (report.status === "not_attempted") return { label, skipped: o.stopOnFailure ? "not attempted: an earlier preset did not succeed and stop_on_failure is set" : "not attempted: the build stopped before this preset (an uncertain step, or see the build steps)" };
      const store = stored[i];
      const lookSteps = report.steps.filter((s) => s.name !== `preset ${p.preset}: store`);
      if (!store) {
        const bad = report.steps.find((s) => s.status === "failed" || s.status === "unknown");
        return { label, result: { operation: OP, target: { preset: p.preset }, outcome: bad?.status === "unknown" ? "unknown" : "failed", verification: report.verification, steps: lookSteps, summary: `${label} was not stored: ${report.error ?? "a look did not apply"}`, looks: report.looks } };
      }
      const both: Verification[] = [report.verification, store.verification];
      const verification: Verification = both.some((x) => x.status === "mismatched")
        ? { status: "mismatched", checked: "the looks in the Preview programmer and the stored preset", detail: both.map((x) => x.detail).filter(Boolean).join("; ") }
        : both.every((x) => x.status === "matched")
          ? { status: "matched", checked: "the looks in the Preview programmer and the stored preset" }
          : store.verification.status === "not_requested" && report.verification.status === "not_requested"
            ? { status: "not_requested" }
            : { status: "unavailable", checked: "the looks in the Preview programmer and the stored preset", detail: both.map((x) => x.detail).filter(Boolean).join("; ") || "not verified" };
      return { label, result: { ...store, verification, steps: [...lookSteps, ...store.steps], looks: report.looks } };
    });
    const warnings = [...built.warnings];
    if (built.normalProgrammer === "changed") warnings.push("the Normal programmer changed during the build");
    if (!built.backInNormal) warnings.push("the console was not confirmed back in the Normal environment after the build; run gma3_phaser_release");
    const result = summarizeBatch(OP, entries, {
      detail: o.detail,
      warnings,
      extra: { normalProgrammer: built.normalProgrammer, backInNormal: built.backInNormal, build: common.map((s) => (s.status === "succeeded" ? { name: s.name, status: s.status } : { name: s.name, status: s.status, error: s.error })) },
    });
    // The build's own steps (Preview in and out, the Normal programmer check) decide too.
    const buildBad = common.find((s) => s.status === "failed" || s.status === "unknown");
    if (built.normalProgrammer === "changed") result.verification = { status: "mismatched", checked: result.verification.checked, detail: ["the Normal programmer changed during the build", result.verification.detail].filter(Boolean).join("; ") };
    if (buildBad && result.outcome === "succeeded") {
      result.outcome = "partial";
      result.steps.push(asRead({ name: buildBad.name, status: buildBad.status, error: buildBad.error }));
    }
    return result;
  });
}
