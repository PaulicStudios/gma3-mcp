/**
 * `save` on a write tool: the show is saved while the answer is already on its way (src/followup.ts). What can refuse a save (an open
 * dialog, an unreadable show name or folder) is checked, and SaveShow is queued, before the tool answers; only the wait
 * for the console to write the file, and the backup copy, go on afterwards. The save holds the mutation lock until its
 * file is verified, so the next change waits for it and is never in the file or the copy.
 *
 * A save that fails after the answer is said in the next answer of any tool, whatever that tool is.
 *
 *   GMA3_SAVE_BACKGROUND=off   every answer waits for its save.
 */
import type { OperationResult } from "./results.js";
import { errText } from "./util.js";

const problems: string[] = [];
let running: Promise<void> | undefined;

export const savesInBackground = (env: NodeJS.ProcessEnv = process.env) => !/^(0|off|no|false)$/i.test((env.GMA3_SAVE_BACKGROUND ?? "").trim());

const verified = (r: OperationResult) => r.outcome === "succeeded" && r.verification?.status === "matched" && !r.steps.some((s) => s.name === "backup" && s.status !== "succeeded");

/**
 * Runs `save`, which calls `queued` once the console has taken the save. Resolves with the result when it ends before that
 * (it was refused), or with undefined as soon as it is queued.
 */
export async function startSave(what: string, save: (queued: () => void) => Promise<OperationResult>): Promise<OperationResult | undefined> {
  let taken!: () => void;
  const queued = new Promise<undefined>((done) => (taken = () => done(undefined)));
  const work = save(taken);
  const first = await Promise.race([queued, work]);
  if (first) return first;
  const mine: Promise<void> = work.then(
    (r) => { if (!verified(r)) problems.push(`the save after ${what} is NOT confirmed: ${r.summary}`); },
    (err: unknown) => { problems.push(`the save after ${what} failed: ${errText(err)}`); },
  ).finally(() => { if (running === mine) running = undefined; });
  running = mine;
  return undefined;
}

/** What went wrong with saves since it was last asked, for the next answer. */
export const takeSaveProblems = (): string[] => problems.splice(0);

/** Resolves when no save is going on. */
export async function savesDone(): Promise<void> {
  while (running) await running;
}
