/**
 * What most calls are followed by, done in the same call (src/index.ts wraps the tools named here):
 *   wait_stopped  before: wait until the timecode show `timecode` stands still
 *   save          after a verified success: save the show (a text also makes a backup copy with that label)
 *   now           after a verified cue write: what every fixture does in the written cues, tracking counted in
 * The tool's own result is unchanged apart from these fields; a follow-up that fails never hides what was written.
 */
import { z } from "zod";
import { cueSheetForm } from "./shorten.js";
import type { ToolResult } from "./results.js";
import type { ToolContext } from "./tools/context.js";
import { cueSheet } from "./tools/cuesheet.js";
import { waitStopped } from "./tools/cuework.js";
import { backupLabel } from "./showBackup.js";
import { inToolScope } from "./undo.js";
import { saveShow } from "./tools/show.js";
import { withProgress } from "./progress.js";
import { savesDone, savesInBackground, startSave } from "./bgsave.js";

type Row = Record<string, unknown>;
const isRow = (v: unknown): v is Row => v !== null && typeof v === "object" && !Array.isArray(v);
const errText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Writes that are usually followed by a save. */
export const SAVING_TOOLS: ReadonlySet<string> = new Set([
  "store_recipe_cues", "edit_recipe", "swap_preset", "cook_recipes", "edit_cues", "delete_cue", "store_cues", "build_chase", "edit_timecode", "build_timecode", "store_preset", "build_phaser", "store_group", "group_switch", "pool_objects", "clone_fixtures", "store_macro",
].map((n) => `gma3_${n}`));
/** Cue writes answered with what the fixtures do now. */
export const SHOWING_TOOLS: ReadonlySet<string> = new Set(["gma3_store_recipe_cues", "gma3_swap_preset", "gma3_cook_recipes"]);
const MAX_SHOWN = 40;
const MAX_WAIT = 600;

export const saveArg = z.union([z.boolean(), z.string()]).optional().describe("After a verified success also save the show (not with verify: false); a text also makes a backup copy with that label. The answer does not wait for the file; a failure is in a later answer. exclusive use as for gma3_save_show.");
export const waitArg = z.object({ timecode: z.number(), seconds: z.number() }).optional().describe("First wait (up to seconds, at most 600) until this timecode show stops playing; nothing is sent if it still plays.");
export const nowArg = z.boolean().optional().describe("false: leave out `now` (what every fixture does in these cues).");

export const followUpShape = (tool: string): Record<string, z.ZodTypeAny> => ({
  ...(SAVING_TOOLS.has(tool) ? { save: saveArg, wait_stopped: waitArg } : {}),
  ...(tool === "gma3_save_show" ? { wait_stopped: waitArg } : {}),
  ...(SHOWING_TOOLS.has(tool) ? { now: nowArg } : {}),
});

/** The cues a call wrote: [sequence, cues], or null when it is not about cues of one sequence. */
export function writtenCues(tool: string, args: Row, r: Row): { sequence: number; cues: string[] } | null {
  const list = (xs: unknown): string[] => (Array.isArray(xs) ? [...new Set(xs.map((x) => String(Number(isRow(x) ? x.cue : x))).filter((x) => x !== "NaN"))] : []);
  let sequence = args.sequence;
  let cues: string[] = [];
  if (tool === "gma3_store_recipe_cues") cues = args.cook ? list(args.cues) : [];
  else if (tool === "gma3_swap_preset") cues = list(r.cues);
  else if (tool === "gma3_cook_recipes") {
    const t = isRow(args.target) ? args.target : {};
    sequence = t.sequence;
    cues = t.cue !== undefined ? list([t.cue]) : list(t.cues);
  }
  return typeof sequence === "number" && cues.length && args.data_pool === undefined ? { sequence, cues } : null;
}

const good = (r: Row) => r.outcome === "succeeded" && isRow(r.verification) && r.verification.status === "matched";

export async function withFollowUps(ctx: () => ToolContext, tool: string, args: Row, run: (args: Row) => Promise<ToolResult>): Promise<ToolResult> {
  const { save, wait_stopped: wait, now, ...rest } = args;
  if (save !== undefined && save !== false && args.preview === true) return refused("save goes without preview");
  if (typeof save === "string" && save.trim()) {
    try { backupLabel(save); } catch (err) { return refused(`save: ${errText(err)}`); }
  }
  let waited = 0;
  if (isRow(wait)) {
    const { timecode, seconds } = wait as { timecode: number; seconds: number };
    if (!(seconds >= 0 && seconds <= MAX_WAIT) || !Number.isInteger(timecode) || timecode < 1) return refused(`wait_stopped needs a timecode number and seconds 0-${MAX_WAIT}`);
    // The call would wait for that save after the look, and the show could be started meanwhile.
    await savesDone();
    const w = await waitStopped(ctx().bridge, timecode, seconds, ctx().requestTimeoutMs).catch((err: unknown) => ({ error: `whether Timecode ${timecode} plays could not be read: ${errText(err)}` }));
    if ("error" in w) return refused(w.error);
    waited = w.waited;
  }
  const result = await run(rest);
  const text = result?.content?.length === 1 ? result.content[0].text : undefined;
  let r: unknown;
  try { r = text === undefined ? undefined : JSON.parse(text); } catch { r = undefined; }
  if (!isRow(r)) return save ? { ...result, content: [...(result.content ?? []), { type: "text", text: "The show was NOT saved: the call did not report a verified success." }] } : result;
  const out: Row = { ...r };
  if (waited) out.waitedSeconds = waited;
  const ok = !result.isError && good(r) && r.preview !== true;
  if (ok && now !== false && SHOWING_TOOLS.has(tool)) {
    const w = writtenCues(tool, args, r);
    if (w && w.cues.length > MAX_SHOWN) out.nowNote = `${w.cues.length} cues: gma3_cue_sheet with state "all" shows what they do`;
    else if (w) {
      try {
        const sheet = (await cueSheet(ctx(), { sequence: w.sequence, cues: w.cues, state: "all" })) as Row;
        const { sequence: _s, complete, ...shown } = cueSheetForm({ ...sheet, cues: (sheet.cues as Row[]).map((c) => ({ cue: c.cue, ...(c.state ? { state: c.state } : {}), ...(c.unread ? { unread: true } : {}) })), groups: undefined, matricks: undefined, presets: undefined });
        out.now = { ...Object.fromEntries(Object.entries(shown).filter(([, x]) => x !== undefined)), ...(complete === false ? { complete } : {}) };
      } catch (err) {
        out.now = `could not be read: ${errText(err)}`;
      }
    }
  }
  if (save !== undefined && save !== false) {
    if (!ok) out.saved = "NO: the show was not saved, because this call was not a verified success";
    else {
      const label = typeof save === "string" && save.trim() ? save : undefined;
      const run = (queued?: () => void) => inToolScope("gma3_save_show", () => saveShow(ctx(), { exclusive: true, ...(label ? { backup: label } : {}) }, queued));
      const s = await (savesInBackground() ? startSave(tool, (queued) => withProgress(undefined, () => run(queued))) : run()).catch((err: unknown) => ({ outcome: "failed", summary: errText(err), verification: { status: "unavailable" } }) as never);
      const saved = s === undefined || good(s as unknown as Row);
      out.saved = s === undefined ? `the console is saving the show now${label ? ", then the backup copy is made" : ""}; a later answer says so if that fails, and the next change waits for it` : saved ? String(s.summary) : `NO: ${s!.summary}`;
      if (!saved) out.warnings = [...(Array.isArray(r.warnings) ? r.warnings : []), "the change is in the show, but the show was NOT saved"];
    }
  }
  return { ...result, content: [{ type: "text", text: JSON.stringify(out) }] };
}

const refused = (why: string): ToolResult => ({ content: [{ type: "text", text: `${why}. Nothing was sent.` }], isError: true });
