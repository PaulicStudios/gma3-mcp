/**
 * gma3_aim: where the beams of moving heads point in the 3D stage, and the Pan/Tilt values for a wanted direction.
 * Read-only.
 *
 * The model (checked in the console's 3D view for four head types, standing, hanging and turned): in percent of the
 * range every type behaves alike, whatever sign its profile gives the range. With P and T half the physical range:
 *   a = -P + 2P * pan% ; b = T - 2T * tilt%
 *   beam in the fixture's own axes = (sin b sin a, -sin b cos a, -cos b); rotated by the fixture's quaternion.
 * Azimuth 0 = towards the audience (-Y), positive towards stage left (+X); elevation 0 = level, positive up.
 */
import { z } from "zod";
import type { Gma3Bridge } from "../bridge.js";
import { asRead, buildResult, notRequested, stepFromError, validationFailure, type OperationResult } from "../results.js";
import { Validator, finiteNumber } from "../validate.js";
import { rowsFor } from "./clone.js";
import { MAX_PRESET_LOOKS } from "./presetbatch.js";
import { operation, type RegisterTools, type ToolContext } from "./context.js";
import { expandFixtures } from "./groups.js";
import { listFids, type FixtureRow } from "./patch.js";
import { quatRotate, readPoses, type FixturePose, type Quat, type Vec3 } from "./positions.js";
import { presetId, readPreset, type PresetRead } from "./presets.js";

const D = Math.PI / 180;
const MAX_FIXTURES = 256;
const MAX_PRESETS = 40;
export interface Head {
  /** Half the pan and tilt range in degrees. */
  pan: number;
  tilt: number;
  q: Quat;
}
export interface Direction {
  azimuth: number;
  elevation: number;
}
const inverse = (q: Quat): Quat => [-q[0], -q[1], -q[2], q[3]];

export function directionOf(h: Head, pan: number, tilt: number): Direction {
  const a = (-h.pan + 2 * h.pan * (pan / 100)) * D;
  const b = (h.tilt - 2 * h.tilt * (tilt / 100)) * D;
  const w = quatRotate(h.q, { x: Math.sin(b) * Math.sin(a), y: -Math.sin(b) * Math.cos(a), z: -Math.cos(b) });
  const el = Math.asin(Math.max(-1, Math.min(1, w.z))) / D;
  // Straight up or down has no azimuth.
  return { azimuth: Math.hypot(w.x, w.y) < 1e-6 ? 0 : Math.atan2(w.x, -w.y) / D, elevation: el };
}

const vectorOf = (d: Direction): Vec3 => ({ x: Math.cos(d.elevation * D) * Math.sin(d.azimuth * D), y: -Math.cos(d.elevation * D) * Math.cos(d.azimuth * D), z: Math.sin(d.elevation * D) });

/** Every Pan/Tilt pair in range that gives the direction: two tilt sides, each with the pan turns that fit. */
export function solutions(h: Head, d: Direction): Array<{ pan: number; tilt: number; anyPan?: true }> {
  const v = quatRotate(inverse(h.q), vectorOf(d));
  const b0 = Math.acos(Math.max(-1, Math.min(1, -v.z)));
  const out: Array<{ pan: number; tilt: number; anyPan?: true }> = [];
  // Along the pan axis every pan gives the same direction.
  if (b0 < 1e-4) return [{ pan: 50, tilt: 50, anyPan: true }];
  for (const b of [b0, -b0]) {
    const s = Math.sin(b);
    const a0 = Math.abs(s) < 1e-6 ? 0 : Math.atan2(v.x / s, -v.y / s) / D;
    for (const a of [a0 - 360, a0, a0 + 360]) {
      const pan = ((a + h.pan) / (2 * h.pan)) * 100;
      const tilt = ((h.tilt - b / D) / (2 * h.tilt)) * 100;
      if (pan >= -1e-6 && pan <= 100 + 1e-6 && tilt >= -1e-6 && tilt <= 100 + 1e-6) out.push({ pan: Math.min(100, Math.max(0, pan)), tilt: Math.min(100, Math.max(0, tilt)) });
    }
  }
  return out;
}

const round = (x: number, d: number) => Number(x.toFixed(d)) + 0;

interface Want {
  fixtures: number[];
  direction?: Direction;
  point?: Vec3;
}

interface Attr { attribute?: string | null; physicalFrom?: number | null; physicalTo?: number | null; functions?: Array<{ physicalFrom?: number | null; physicalTo?: number | null }> }
/** Half the pan and tilt range of a fixture, from its attributes' channel functions. */
async function ranges(bridge: Gma3Bridge, fid: number, t: number): Promise<{ pan: number; tilt: number } | string> {
  const r = (await bridge.request("fixtureAttributes", { ref: `Fixture ${fid}`, limit: 500 }, t)) as { attributes?: Attr[] };
  const half = (name: string): number | null => {
    const a = r.attributes?.find((x) => x.attribute === name);
    const [f, o] = [a?.physicalFrom ?? a?.functions?.[0]?.physicalFrom, a?.physicalTo ?? a?.functions?.[0]?.physicalTo];
    return typeof f === "number" && typeof o === "number" && f !== o ? Math.abs(o - f) / 2 : null;
  };
  const [pan, tilt] = [half("Pan"), half("Tilt")];
  return pan === null || tilt === null ? "has no Pan and Tilt with a readable range" : { pan, tilt };
}

export async function aim(ctx: ToolContext, raw: Record<string, unknown>): Promise<OperationResult> {
  const op = "aim";
  const v = new Validator();
  const { bridge } = ctx;
  const t = ctx.requestTimeoutMs;
  const fids = (field: string, x: unknown): number[] => {
    if (!Array.isArray(x) || !x.length) return v.fail(`${field} must be a list of fixture ids or "a Thru b" ranges`), [];
    const out = x.flatMap((f, i) => v.check(() => expandFixtures(`${field}[${i}]`, f)) ?? []).map(Number);
    if (out.some((n) => !Number.isInteger(n))) v.fail(`${field}: cells have no direction of their own; give whole fixtures`);
    return [...new Set(out)];
  };
  const presets: string[] = [];
  if (raw.presets !== undefined) {
    if (!Array.isArray(raw.presets) || !raw.presets.length || raw.presets.length > MAX_PRESETS) v.fail(`presets must list 1 to ${MAX_PRESETS} presets ("2.3")`);
    else raw.presets.forEach((p, i) => { const id = v.check(() => presetId(`presets[${i}]`, p)); if (id) presets.push(`${id.pool}.${id.number}`); });
  }
  const only = raw.fixtures === undefined ? undefined : fids("fixtures", raw.fixtures);
  const wants: Want[] = [];
  if (raw.wanted !== undefined) {
    if (!Array.isArray(raw.wanted) || !raw.wanted.length) v.fail("wanted must be a non-empty list");
    else raw.wanted.forEach((x, i) => {
      const f = `wanted[${i}]`;
      const r = (x ?? {}) as Record<string, unknown>;
      const extra = Object.keys(r).filter((k) => !["fixtures", "azimuth", "elevation", "point"].includes(k));
      if (extra.length) v.fail(`${f}: ${extra.join(", ")} not known (fixtures, azimuth, elevation, point)`);
      const fixtures = fids(`${f}.fixtures`, r.fixtures);
      const angles = r.azimuth !== undefined || r.elevation !== undefined;
      if (angles === (r.point !== undefined)) return void v.fail(`${f}: give azimuth and elevation, or point {x, y, z}`);
      if (angles) {
        const azimuth = v.check(() => finiteNumber(`${f}.azimuth`, r.azimuth, { min: -360, max: 360 }));
        const elevation = v.check(() => finiteNumber(`${f}.elevation`, r.elevation, { min: -90, max: 90 }));
        if (azimuth !== undefined && elevation !== undefined) wants.push({ fixtures, direction: { azimuth, elevation } });
      } else {
        const p = (r.point ?? {}) as Record<string, unknown>;
        const [px, py, pz] = (["x", "y", "z"] as const).map((k) => v.check(() => finiteNumber(`${f}.point.${k}`, p[k], { min: -1000, max: 1000 })));
        if (px !== undefined && py !== undefined && pz !== undefined) wants.push({ fixtures, point: { x: px, y: py, z: pz } });
      }
    });
    const seen = new Set<number>();
    for (const w of wants) for (const f of w.fixtures) seen.has(f) ? v.fail(`wanted: fixture ${f} is listed more than once`) : seen.add(f);
  }
  if ((raw.presets === undefined) === (raw.wanted === undefined)) v.fail("give presets (where do they point) or wanted (which Pan/Tilt values point there)");
  const nearId = raw.near === undefined ? undefined : v.check(() => presetId("near", raw.near));
  if (nearId && raw.wanted === undefined) v.fail("near goes with wanted");
  if (only && raw.wanted !== undefined) v.fail("with wanted, give the fixtures inside each entry");
  if (!v.ok) return validationFailure(op, { presets: raw.presets, wanted: raw.wanted === undefined ? undefined : "refused" }, v.errors);
  const near = nearId && `${nearId.pool}.${nearId.number}`;
  const target: Record<string, unknown> = presets.length ? { presets } : { ...(near ? { near } : {}) };
  const refuse = (error: string) => buildResult({ operation: op, target, steps: [asRead({ name: "read", status: "failed", error })], summary: `${op}: ${error}` });

  try {
    const reads = new Map<string, PresetRead>();
    for (const p of [...presets, ...(near ? [near] : [])]) {
      const r = await readPreset(bridge, `Preset ${p}`, t);
      if (!r) return refuse(`Preset ${p} does not exist`);
      if (r.truncated) return refuse(`Preset ${p} was read only in part`);
      reads.set(p, r);
    }
    const stored = [...reads.values()].flatMap((r) => r.rows).filter((r) => /^(Pan|Tilt)$/.test(r.attribute) && r.mode !== "global" && r.mode !== "universal" && /^\d+$/.test(r.fixture)).map((r) => Number(r.fixture));
    const all = [...new Set(only ?? (wants.length ? wants.flatMap((w) => w.fixtures) : stored))].sort((a, b) => a - b);
    if (!all.length) return refuse("no fixture has its own Pan or Tilt in these presets; name the fixtures for global or universal ones");
    if (all.length > MAX_FIXTURES) return refuse(`${all.length} fixtures; at most ${MAX_FIXTURES} per call`);
    const patch: Map<number, FixtureRow> = await listFids(bridge, all, t);
    const poses: Map<number, FixturePose> = await readPoses(bridge, all, t);
    const byType = new Map<string, { pan: number; tilt: number } | string>();
    const skipped: string[] = [];
    const warnings: string[] = [];
    const heads = new Map<number, Head>();
    const inside: number[] = [];
    for (const fid of all) {
      const row = patch.get(fid);
      const pose = poses.get(fid);
      if (!row || !pose) { skipped.push(`${fid}: not in the patch`); continue; }
      if (!pose.quaternion) { skipped.push(`${fid}: its rotation could not be read`); continue; }
      const key = row.type ? `${row.type}|${row.mode ?? ""}` : `#${fid}`;
      if (!byType.has(key)) byType.set(key, await ranges(bridge, fid, t));
      const r = byType.get(key)!;
      if (typeof r === "string") { skipped.push(`${fid}: ${r}`); continue; }
      if ((row.depth ?? 0) > 0) inside.push(fid);
      const n = Math.hypot(...pose.quaternion);
      heads.set(fid, { ...r, q: pose.quaternion.map((c) => c / n) as Quat });
    }
    if (inside.length) warnings.push(`fixture ${inside.join(", ")} is inside a grouping fixture: a rotation of that one is not counted`);
    const mirrored = [...heads.keys()].filter((f) => poses.get(f)!.mirrorMesh);
    if (mirrored.length) warnings.push(`fixture ${mirrored.join(", ")} has a mirrored mesh: its direction was not checked in 3D`);
    const valueOf = (p: string, fid: number): { pan: number; tilt: number } | string | null => {
      const rows = rowsFor(reads.get(p)!.rows, fid, patch.get(fid)?.type);
      const get = (attr: string) => rows.get(`|${attr}`) ?? reads.get(p)!.rows.find((r) => r.mode === "universal" && r.attribute === attr);
      const [pan, tilt] = [get("Pan"), get("Tilt")];
      if (!pan && !tilt) return null;
      if ((pan?.stepCount ?? 1) > 1 || (tilt?.stepCount ?? 1) > 1) return "phaser";
      return typeof pan?.value === "number" && typeof tilt?.value === "number" ? { pan: pan.value, tilt: tilt.value } : pan && tilt ? "no absolute value" : pan ? "only Pan" : "only Tilt";
    };
    const step = asRead({ name: "read", status: "succeeded", op: "preset.read", detail: { fixtures: heads.size } });
    const common = { ...(skipped.length ? { skipped } : {}) };
    if (presets.length) {
      const rows = [...heads].map(([fid, h]) => [fid, ...presets.map((p) => { const x = valueOf(p, fid); if (x === null || typeof x === "string") return x; const d = directionOf(h, x.pan, x.tilt); return `${round(d.azimuth, 1)}/${round(d.elevation, 1)}`; })]);
      return buildResult({ operation: op, target, steps: [step], warnings, verification: notRequested(), summary: `Beam directions of ${rows.length} fixture(s) in ${presets.length} preset(s), as azimuth/elevation in degrees.`, extra: { meaning: "azimuth 0 = towards the audience, + = stage left (+X), 180 = upstage; elevation 0 = level, + = up", directions: { cols: ["fixture", ...presets.map((p) => `${p} ${reads.get(p)!.name ?? ""}`.trim())], rows }, ...common } });
    }
    const rows: number[][] = [];
    for (const w of wants) for (const fid of w.fixtures) {
      const h = heads.get(fid);
      if (!h) continue;
      let d = w.direction;
      if (w.point) {
        const p = poses.get(fid)!.position;
        const v3 = { x: w.point.x - p.x, y: w.point.y - p.y, z: w.point.z - p.z };
        const len = Math.hypot(v3.x, v3.y, v3.z);
        if (!(len > 0.01)) { skipped.push(`${fid}: ${Number.isFinite(len) ? "the point is at the fixture itself" : "its position could not be read"}`); continue; }
        d = { azimuth: Math.atan2(v3.x, -v3.y) / D, elevation: Math.asin(v3.z / len) / D };
      }
      const found: Array<{ pan: number; tilt: number; anyPan?: true }> = solutions(h, d!);
      if (!found.length) { skipped.push(`${fid}: out of its pan/tilt range`); continue; }
      const now = near ? valueOf(near, fid) : null;
      if (near && (now === null || typeof now === "string")) warnings.push(`fixture ${fid} has no fixed Pan and Tilt in Preset ${near}: the solution nearest to the middle of its pan is given`);
      const from = now && typeof now !== "string" ? now : { pan: 50, tilt: null };
      // Degrees to move, the larger of the two axes; without a start only the pan counts.
      const cost = (s: { pan: number; tilt: number }) => Math.max((Math.abs(s.pan - from.pan) / 100) * 2 * h.pan, from.tilt === null ? 0 : (Math.abs(s.tilt - from.tilt) / 100) * 2 * h.tilt);
      for (const s of found) if (s.anyPan) s.pan = from.pan;
      const best = found.reduce((a, b) => (cost(b) < cost(a) - 1e-6 ? b : a));
      rows.push([fid, round(best.pan, 3), round(best.tilt, 3)]);
    }
    const different = new Set(rows.map((r) => r.slice(1).join("/"))).size;
    if (different > MAX_PRESET_LOOKS) warnings.push(`${different} different Pan/Tilt pairs: gma3_store_preset takes ${MAX_PRESET_LOOKS} per preset and call, so give it the rows in parts, the later ones with existing: "merge"`);
    return buildResult({ operation: op, target, steps: [step], warnings, verification: notRequested(), summary: `Pan and Tilt for ${rows.length} fixture(s)${skipped.length ? `, ${skipped.length} left out` : ""}; nothing was stored: table goes into gma3_store_preset (presets: [{preset, table}]) as it is.`, extra: { table: { attributes: ["Pan", "Tilt"], unit: "percent_fine", rows }, ...common } });
  } catch (err) {
    return buildResult({ operation: op, target, steps: [asRead(stepFromError("read", err))] });
  }
}

export const registerAimTools: RegisterTools = (server, ctx) => {
  server.registerTool(
    "gma3_aim",
    {
      title: "Where moving heads point, and Pan/Tilt for a wanted direction",
      description:
        "Read-only. Uses each head's 3D rotation and its type's pan and tilt range. Directions: azimuth 0 = towards the audience (-Y), positive = towards stage left (+X), 180 = upstage; elevation 0 = level, positive = up. " +
        "presets: a table fixture x preset with azimuth/elevation in degrees (default: every fixture with its own Pan or Tilt in them; fixtures narrows it or names them for global presets). " +
        "wanted: [{fixtures, azimuth, elevation} or {fixtures, point: {x, y, z}} (metres in the stage)] returns the Pan and Tilt percent as a table that gma3_store_preset takes as it is (up to 64 different rows per call). A direction usually has two solutions (and pan turns): near: a preset picks the one closest to where each head points there, so that moves between the two do not flip; without it the one nearest to the middle of the pan range. " +
        "The model holds for ordinary moving heads (checked in the console's 3D view with several types, standing, hanging and turned); it does not know mirrored meshes, rotated grouping fixtures or DMX inversion. Compare one lamp in 3D for a new type.",
      inputSchema: {
        presets: z.array(z.string()).optional().describe('Position presets, e.g. ["2.1", "2.4"].'),
        fixtures: z.array(z.union([z.number(), z.string()])).optional().describe('With presets: only these, ids or "101 Thru 112".'),
        wanted: z.array(z.object({ fixtures: z.array(z.union([z.number(), z.string()])), azimuth: z.number().optional(), elevation: z.number().optional(), point: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional() }).passthrough()).optional(),
        near: z.string().optional().describe("With wanted: the preset the heads come from."),
      },
    },
    async (args) => operation(() => aim(ctx, args as Record<string, unknown>)),
  );
};
