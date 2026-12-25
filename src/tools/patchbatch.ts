/**
 * gma3_patch_batch: remove, change and add fixtures in ONE patch session.
 *
 * A rig change is usually all three (old fixtures out, the ones that stay readdressed, new ones in at the freed FIDs and
 * addresses). As three calls that is three sessions, and the isolation check, which fingerprints the whole patch on both
 * sides, takes most of each: three sessions took 80-96 s each on one show (onPC 2.5.1, 2026-12-25). Here the check and
 * the commit run once.
 *
 *   order   remove, then set (all edits together), then each add: a later step may use what an earlier one freed
 *   check   patch.check {batch} (bridge 0.61.0) checks the whole plan against the live patch before anything is sent:
 *           what the plan frees counts as free, and the new ranges are checked against each other. It is strict because
 *           a removal in the copy cannot be taken back: a later step that fails leaves the copy open with the change.
 *   freed   the console's CheckFIDCollision and CheckDMXCollision answer from the committed patch, not the copy (KB-25),
 *           so each patch.add names the FIDs this session removed or readdressed; the bridge sets a collision aside only
 *           when all of it is held by those, and always checks the copy itself in full.
 */
import { z } from "zod";
import { BridgeError } from "../bridge.js";
import { asRead, compactItems, isNoReply, stepFromError, unavailable, validationFailure, type OperationResult, type StepResult } from "../results.js";
import { Validator, finiteNumber, objectName } from "../validate.js";
import { operation, type RegisterTools, type ToolContext } from "./context.js";
import {
  DETAIL_DESC,
  EDIT_MS_PER_CALL,
  EXCLUSIVE_DESC,
  MAX_COUNT,
  SESSION_DESC,
  VERIFY_DESC,
  blockAddress,
  bridgeWaitMs,
  dmxAddress,
  fidNumber,
  listFids,
  numberOrName,
  occupancyMessage,
  patchText,
  requireExclusive,
  runSession,
  skippedSteps,
  waitForBridge,
  type FixtureRow,
} from "./patch.js";

const MAX_ADDS = 50;
/** Fixtures the call may touch in all: every one is read back, and left out of the isolation check. */
const MAX_TOTAL = 1024;
/** The bridge refuses a longer fixture name (nameArg), in the middle of the session. */
const MAX_NAME = 128;

interface BatchArgs {
  remove?: number[];
  set?: Array<{ fid: number; address?: string; unpatch?: boolean; name?: string }>;
  add?: Array<{ type: number | string; mode: number | string; fid: number; count?: number; address?: string; name?: string }>;
  stage?: string;
  exclusive?: boolean;
  verify?: boolean;
  detail?: boolean;
}

interface Edit {
  fid: number;
  address?: string;
  name?: string;
}
interface Add {
  type: number | string;
  mode: number | string;
  fid: number;
  count: number;
  address?: string;
  name?: string;
}

interface BatchCheck {
  remove: Array<{ fid: number; exists: boolean; current?: FixtureRow }>;
  edits: Array<{ fid: number; exists: boolean; singleBreak?: boolean; footprint?: number; current?: FixtureRow }>;
  add: Array<{ fid: number; count: number; taken: number[]; refused?: string; singleBreak: boolean; type: { no: number; name: string }; mode: { name: string; footprint?: number } }>;
  conflicts: unknown[];
  occupancyUnknown: Array<{ fid: number | string; reason: string }>;
}

/** FIDs as text, consecutive ones as a range: "101-112, 603". */
export function fidRanges(fids: number[]): string {
  const sorted = [...fids].sort((a, b) => a - b);
  const out: string[] = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j] + 1) j++;
    out.push(j > i ? `${sorted[i]}-${sorted[j]}` : `${sorted[i]}`);
    i = j + 1;
  }
  return out.join(", ");
}

const fidsOf = (a: { fid: number; count: number }) => Array.from({ length: a.count }, (_, i) => a.fid + i);

export async function patchBatch(ctx: ToolContext, raw: BatchArgs): Promise<OperationResult> {
  const op = "patch_batch";
  const v = new Validator();
  const remove: number[] = [];
  const edits: Edit[] = [];
  const adds: Add[] = [];
  /** A given section must be a list of 1..max entries. */
  const section = (name: "remove" | "set" | "add", max: number): unknown[] => {
    const list = raw[name] as unknown;
    if (list === undefined || list === null) return [];
    if (!Array.isArray(list) || list.length === 0) v.fail(`${name} must be a non-empty list (leave it out when there is nothing to ${name})`);
    else if (list.length > max) v.fail(`${name}: at most ${max} entries per call`);
    else return list;
    return [];
  };
  const removing = new Set<number>();
  section("remove", MAX_COUNT).forEach((f, i) => {
    const fid = v.check(() => fidNumber(`remove[${i}]`, f));
    if (fid === undefined) return;
    if (removing.has(fid)) v.fail(`FID ${fid} appears twice in remove`);
    else remove.push(fid);
    removing.add(fid);
  });
  const editing = new Set<number>();
  (section("set", MAX_COUNT) as NonNullable<BatchArgs["set"]>).forEach((e, i) => {
    const fid = v.check(() => fidNumber(`set[${i}].fid`, e?.fid));
    if (e?.address !== undefined && e?.unpatch === true) v.fail(`set[${i}]: give address or unpatch, not both`);
    const address = e?.unpatch === true ? "" : v.check(() => dmxAddress(`set[${i}].address`, e?.address, { optional: true }));
    const name = v.check(() => objectName(`set[${i}].name`, e?.name, { optional: true, maxLength: MAX_NAME }));
    if (address === undefined && name === undefined) v.fail(`set[${i}] changes nothing: give address, unpatch: true and/or name`);
    if (fid === undefined) return;
    if (editing.has(fid)) v.fail(`FID ${fid} appears twice in set`);
    if (removing.has(fid)) v.fail(`FID ${fid} is in remove and in set`);
    editing.add(fid);
    edits.push({ fid, ...(address !== undefined ? { address } : {}), ...(name !== undefined ? { name } : {}) });
  });
  const adding = new Set<number>();
  (section("add", MAX_ADDS) as NonNullable<BatchArgs["add"]>).forEach((a, i) => {
    const type = v.check(() => numberOrName(`add[${i}].type`, a?.type));
    const mode = v.check(() => numberOrName(`add[${i}].mode`, a?.mode));
    const fid = v.check(() => fidNumber(`add[${i}].fid`, a?.fid));
    const count = v.check(() => finiteNumber(`add[${i}].count`, a?.count ?? 1, { integer: true, min: 1, max: MAX_COUNT }));
    const address = v.check(() => dmxAddress(`add[${i}].address`, a?.address, { optional: true }));
    const name = v.check(() => objectName(`add[${i}].name`, a?.name, { optional: true, maxLength: MAX_NAME }));
    if (type === undefined || mode === undefined || fid === undefined || count === undefined) return;
    const twice = fidsOf({ fid, count }).filter((f) => adding.has(f));
    if (twice.length) v.fail(`add[${i}]: FID ${fidRanges(twice)} is already used by an earlier add`);
    const edited = fidsOf({ fid, count }).filter((f) => editing.has(f));
    if (edited.length) v.fail(`add[${i}]: FID ${fidRanges(edited)} is also in set (an added fixture gets its address and name in add)`);
    for (const f of fidsOf({ fid, count })) adding.add(f);
    adds.push({ type, mode, fid, count, ...(address !== undefined ? { address } : {}), ...(name !== undefined ? { name } : {}) });
  });
  if (raw.remove === undefined && raw.set === undefined && raw.add === undefined) v.fail("give at least one of remove, set and add");
  const touched = [...new Set([...remove, ...edits.map((e) => e.fid), ...adding])];
  if (touched.length > MAX_TOTAL) v.fail(`the call touches ${touched.length} fixtures; at most ${MAX_TOTAL}`);
  const stage = v.check(() => objectName("stage", raw.stage, { optional: true }));
  requireExclusive(v, raw.exclusive);
  const verify = raw.verify !== false;
  const target: Record<string, unknown> = { ...(raw.remove !== undefined ? { remove: raw.remove } : {}), ...(raw.set !== undefined ? { set: raw.set } : {}), ...(raw.add !== undefined ? { add: raw.add } : {}) };
  if (!v.ok) return validationFailure(op, target, v.errors);

  const t = ctx.requestTimeoutMs;
  const bridge = ctx.bridge;
  let check: BatchCheck | undefined;
  /** The touched fixtures as they were, by FID (removed and edited ones). */
  const before = new Map<number, FixtureRow>();
  const freed = [...remove, ...edits.filter((e) => e.address !== undefined).map((e) => e.fid)];

  const result = await runSession(ctx, {
    operation: op,
    target,
    touchedFids: touched,
    stage,
    verify,
    preflight: async () => {
      try {
        const batch = {
          ...(remove.length ? { remove } : {}),
          ...(edits.length ? { edits } : {}),
          ...(adds.length ? { add: adds.map(({ name: _name, ...a }) => a) } : {}),
        };
        const c = (await bridge.request("patch.check", { batch }, t)) as BatchCheck;
        check = c;
        for (const r of [...c.remove, ...c.edits]) if (r.current) before.set(r.fid, r.current);
        const problems: string[] = [];
        for (const r of c.remove) {
          if (!r.exists) problems.push(`remove: no fixture with FID ${r.fid}`);
          else if ((r.current?.subfixtures ?? 0) > 0) problems.push(`remove: FID ${r.fid} has ${r.current?.subfixtures} sub-fixture(s); removing it is not supported`);
        }
        for (const e of c.edits) {
          if (!e.exists) problems.push(`set: no fixture with FID ${e.fid}`);
          else if (e.singleBreak === false) problems.push(`set: FID ${e.fid} uses a multi-break mode; readdressing it is not supported (unpatch: true and name are)`);
          else if (edits.find((x) => x.fid === e.fid)?.address && !((e.footprint ?? 0) > 0)) problems.push(`set: FID ${e.fid} has no DMX footprint, so it cannot get an address`);
        }
        for (const [n, a] of c.add.entries()) {
          if (a.taken.length) problems.push(`add: FID ${fidRanges(a.taken)} is not free, and this call does not remove it`);
          if (!a.singleBreak) problems.push(`add FID ${a.fid}: DMX mode ${a.mode.name} has more than one DMX break; multi-break modes are not supported`);
          else if (adds[n]?.address && !((a.mode.footprint ?? 0) > 0)) problems.push(`add FID ${a.fid}: DMX mode ${a.mode.name} has no DMX footprint, so leave out its address`);
          if (a.refused) problems.push(`add FID ${a.fid}: the console refuses it: ${a.refused}`);
        }
        if (c.conflicts.length) problems.push(`the new addresses are not free once this call's changes are made: ${JSON.stringify(c.conflicts)}`);
        const needsSpace = edits.some((e) => e.address) || adds.some((a) => a.address);
        if (needsSpace && c.occupancyUnknown.length) problems.push(occupancyMessage(c.occupancyUnknown));
        const detail = { ...c, remove: c.remove.map(({ current: _c, ...r }) => r), edits: c.edits.map(({ current: _c, ...r }) => r) };
        if (problems.length) return asRead({ name: "check_batch", status: "failed", op: "patch.check", error: problems.join("; "), detail });
        return asRead({ name: "check_batch", status: "succeeded", op: "patch.check", detail });
      } catch (err) {
        const s = asRead(stepFromError("check_batch", err, { op: "patch.check" }));
        if (err instanceof BridgeError && /patch\.check needs add|unknown op/.test(err.message)) s.error = "the console runs a bridge plugin that cannot check a combined change (needs bridge 0.61.0); update the plugin, or use gma3_patch_remove, gma3_patch_set and gma3_patch_add one after the other";
        return s;
      }
    },
    editName: "edits",
    runEdit: async (entered) => {
      const calls = edits.reduce((n, e) => n + (e.address !== undefined ? 1 + Math.max(1, before.get(e.fid)?.breaks?.length ?? 1) : 0) + (e.name !== undefined ? 1 : 0), 0);
      const plan: Array<{ name: string; op: string; args: Record<string, unknown>; timeoutMs: number }> = [
        ...(remove.length ? [{ name: "remove", op: "patch.remove", args: { fids: remove }, timeoutMs: t + EDIT_MS_PER_CALL * remove.length }] : []),
        ...(edits.length ? [{ name: "set", op: "patch.set", args: { edits }, timeoutMs: t + EDIT_MS_PER_CALL * 2 * calls }] : []),
        ...adds.map((a) => ({ name: `add_${a.fid}`, op: "patch.add", args: { stage: entered ?? stage, ...a, ...(freed.length ? { freed } : {}) }, timeoutMs: t + EDIT_MS_PER_CALL * 3 * a.count })),
      ];
      const steps: StepResult[] = [];
      for (const [i, p] of plan.entries()) {
        let step: StepResult;
        try {
          const reply = await bridge.request(p.op, { exclusive: true, ...p.args }, p.timeoutMs);
          step = { name: p.name, status: "succeeded", op: p.op, detail: reply };
        } catch (err) {
          step = stepFromError(p.name, err, { op: p.op });
          if (err instanceof BridgeError && err.detail !== undefined) step.detail = err.detail;
        }
        steps.push(step);
        if (step.status === "succeeded") continue;
        let leaveOpen: string | undefined;
        if (isNoReply(step)) {
          // The bridge cannot interrupt a request: nothing more is sent before it answers again.
          const w = await waitForBridge(bridge, bridgeWaitMs(t, p.timeoutMs));
          steps.push(w);
          if (w.status !== "succeeded") leaveOpen = `the ${p.name} step got no reply and the bridge has not answered since, so the copy cannot be checked or closed (once gma3_status answers again, gma3_patch_list shows the live patch, which is unchanged)`;
        }
        steps.push(...skippedSteps(plan.slice(i + 1).map((x) => x.name), `the ${p.name} step did not succeed`));
        return { steps, ...(leaveOpen ? { leaveOpen } : {}) };
      }
      return { steps };
    },
    extra: () => ({ removed: remove.length, changed: edits.length, added: adding.size }),
    readBack: async () => {
      try {
        const rows = await listFids(bridge, touched, t);
        const mismatches: string[] = [];
        const expected: Array<Record<string, unknown>> = [];
        const compare = (fid: number, want: { patch?: string; name?: string; mode?: string }) => {
          expected.push({ fid, ...want });
          const r = rows.get(fid);
          if (!r) return void mismatches.push(`FID ${fid} is not in the patch`);
          if (want.patch !== undefined && patchText(r) !== want.patch) mismatches.push(`FID ${fid}: patch ${JSON.stringify(patchText(r))}, expected ${JSON.stringify(want.patch)}`);
          if (want.name !== undefined && r.name !== want.name) mismatches.push(`FID ${fid}: name ${JSON.stringify(r.name)}, expected ${JSON.stringify(want.name)}`);
          if (want.mode !== undefined && r.mode && !String(r.mode).endsWith(want.mode)) mismatches.push(`FID ${fid}: mode ${JSON.stringify(r.mode)}, expected ${JSON.stringify(want.mode)}`);
        };
        const gone = remove.filter((f) => !adding.has(f));
        for (const fid of gone) if (rows.has(fid)) mismatches.push(`FID ${fid} is still in the patch`);
        for (const e of edits) compare(e.fid, { ...(e.address !== undefined ? { patch: e.address } : {}), ...(e.name !== undefined ? { name: e.name } : {}) });
        adds.forEach((a, n) => {
          const mode = check?.add[n]?.mode;
          fidsOf(a).forEach((fid, i) => compare(fid, { patch: a.address ? blockAddress(a.address, mode?.footprint ?? 0, i) : "", ...(a.name !== undefined ? { name: a.name } : {}), ...(mode ? { mode: mode.name } : {}) }));
        });
        const after = touched.map((f) => rows.get(f)).filter((r): r is FixtureRow => r !== undefined);
        const checked = "removed FIDs absent, edited fixtures' address and/or name, added fixtures' address, name (when given) and mode";
        const actual = after.map((r) => ({ fid: r.fid, patch: patchText(r), name: r.name, mode: r.mode }));
        return {
          steps: [asRead({ name: "read_back", status: "succeeded", op: "patch.list", detail: { found: after.length } })],
          verification: mismatches.length ? { status: "mismatched", checked, expected, actual, detail: mismatches.join("; ") } : { status: "matched", checked, expected, actual },
          extra: { after },
        };
      } catch (err) {
        return { steps: [asRead(stepFromError("read_back", err, { op: "patch.list" }))], verification: unavailable("the patch could not be read back") };
      }
    },
  });
  result.before = [...before.values()];

  const now = new Map(((result.after as FixtureRow[] | undefined) ?? []).map((r) => [r.fid, r]));
  return compactItems(result, raw.detail === true, {
    set: { target: { remove: remove.length, set: edits.length, add: adding.size } },
    drop: ["before", "after"],
    items: [
      ...remove.map((fid) => ({ change: "removed", fid, name: before.get(fid)?.name ?? null, address: patchText(before.get(fid)) })),
      ...edits.map((e) => {
        const b = before.get(e.fid);
        const a = now.get(e.fid);
        return { change: "set", fid: e.fid, ...(e.address !== undefined ? { address: [patchText(b), a ? patchText(a) : e.address] } : {}), ...(e.name !== undefined ? { name: [b?.name ?? null, a?.name ?? e.name] } : {}) };
      }),
      ...adds.flatMap((a, n) =>
        fidsOf(a).map((fid, i) => {
          const r = now.get(fid);
          const name = r?.name ?? a.name;
          return { change: "added", fid, ...(name !== undefined ? { name } : {}), address: r ? patchText(r) : a.address ? blockAddress(a.address, check?.add[n]?.mode.footprint ?? 0, i) : "" };
        }),
      ),
    ],
    hint: "detail: true returns the arguments, every step's detail, the removed and edited fixtures before and the read-back rows",
  });
}

export const registerPatchBatchTool: RegisterTools = (server, ctx) => {
  server.registerTool(
    "gma3_patch_batch",
    {
      title: "Remove, change and add fixtures in one patch session",
      description:
        "Use this instead of separate gma3_patch_remove, gma3_patch_set and gma3_patch_add calls when a rig change needs more than one of them: the isolation check over the whole patch, which takes most of each session, runs once. " +
        "Order: remove, then set (applied together, so addresses can be swapped), then each add. A new fixture can take the FID of a removed one and any address the removals and edits free. A removed fixture's cue, group and preset values go with it, also when its FID is used again. " +
        "The whole plan is checked before anything is sent: FIDs exist, fixtures to remove have no sub-fixtures, new FIDs and ranges are free once the earlier steps are done and do not overlap each other, a block stays in one universe, single-break modes only. No free-block search: give each add its address, or leave it out for unpatched. " +
        "All or nothing: one commit at the end. If a step fails after an earlier one changed the copy, nothing is committed, but the copy is left open with that change in it. " +
        SESSION_DESC +
        " verify reads every touched fixture back. A clean success lists {change: removed | set | added, fid, ...} per fixture in items. Needs bridge 0.61.0.",
      inputSchema: {
        remove: z.array(z.number()).optional().describe(`FIDs to delete (up to ${MAX_COUNT}).`),
        set: z
          .array(
            z.object({
              fid: z.number(),
              address: z.string().optional().describe('New DMX address "U.AAA".'),
              unpatch: z.boolean().optional().describe("Remove the DMX address."),
              name: z.string().optional(),
            }),
          )
          .optional()
          .describe(`Changes to fixtures that stay (up to ${MAX_COUNT}).`),
        add: z
          .array(
            z.object({
              type: z.union([z.number(), z.string()]).describe("Fixture type number or name (gma3_patch_types)."),
              mode: z.union([z.number(), z.string()]).describe("DMX mode number or name."),
              fid: z.number().describe("First FID of the block."),
              count: z.number().optional().describe(`Fixtures at consecutive FIDs and addresses (1-${MAX_COUNT}, default 1).`),
              address: z.string().optional().describe('DMX start address "U.AAA" (default: unpatched).'),
              name: z.string().optional().describe("Name for the block's fixtures (default: the console's naming)."),
            }),
          )
          .optional()
          .describe(`Blocks of new fixtures (up to ${MAX_ADDS}).`),
        stage: z.string().optional().describe("Stage the new fixtures go to (default: the first stage)."),
        exclusive: z.boolean().optional().describe(EXCLUSIVE_DESC),
        verify: z.boolean().optional().describe(VERIFY_DESC),
        detail: z.boolean().optional().describe(DETAIL_DESC),
      },
    },
    async (args) => operation(() => patchBatch(ctx, args as BatchArgs)),
  );
};
