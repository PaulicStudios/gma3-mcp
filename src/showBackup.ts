/**
 * A copy of the show file gma3_save_show just wrote, for going back to an earlier state (`backup`). The console is not
 * involved: SaveShow under another name would make that name the current show. The copy is made on the computer this
 * server runs on, so it works only when the console's shows folder is on it: the file found there must have the size
 * and time the console reported.
 *
 *   GMA3_BACKUP_DIR   folder for the copies. Unset or empty: "backups" inside the console's shows folder.
 *
 * An existing file is never replaced. The copy is compared byte for byte (SHA-256) with the original.
 */
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, mkdir, stat, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ValidationError } from "./validate.js";

export const BACKUP_LABEL_MAX = 80;

/** The label a backup's file name ends in. */
export function backupLabel(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim() || raw !== raw.trim() || raw.length > BACKUP_LABEL_MAX || /[\u0000-\u001f"/\\:*?<>|]/.test(raw)) {
    throw new ValidationError(`backup must be true or a short label (1-${BACKUP_LABEL_MAX} characters without quotes, slashes, \\ : * ? < > | or control characters, and without leading or trailing spaces)`, "backup");
  }
  return raw;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** "Show 2026-01-31 18-05-09 before the rebuild.show" (this computer's local time). */
export function backupName(show: string, label: string | undefined, now: Date): string {
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}-${pad(now.getMinutes())}-${pad(now.getSeconds())}`;
  return `${show} ${stamp}${label ? ` ${label}` : ""}.show`;
}

const sha256 = (path: string) =>
  new Promise<string>((done, fail) => {
    const h = createHash("sha256");
    createReadStream(path).on("error", fail).on("data", (d) => h.update(d)).on("end", () => done(h.digest("hex")));
  });

export interface BackupSource {
  /** The console's shows folder. */
  folder: string | undefined;
  file: string;
  size: number | null | undefined;
  /** Seconds since 1970. */
  time: number | null | undefined;
}

/** Copies the saved file; throws a readable reason. */
export async function backupShow(src: BackupSource, show: string, label: string | undefined, opts: { env?: NodeJS.ProcessEnv; now?: Date } = {}): Promise<{ path: string; size: number }> {
  if (!src.folder) throw new Error("the console did not report its shows folder");
  const from = join(src.folder, src.file);
  let s;
  try {
    s = await stat(from);
  } catch {
    throw new Error(`${from} is not on this computer (does the console run on another one?)`);
  }
  // The console reports whole seconds; a file that differs is not the one it just saved.
  if (!s.isFile() || typeof src.size !== "number" || s.size !== src.size || typeof src.time !== "number" || Math.abs(s.mtimeMs / 1000 - src.time) > 2) {
    throw new Error(`${from} on this computer is not the file the console saved (size or time differ)`);
  }
  const configured = (opts.env ?? process.env).GMA3_BACKUP_DIR?.trim();
  const dir = configured ? resolve(configured) : join(src.folder, "backups");
  await mkdir(dir, { recursive: true });
  const to = join(dir, backupName(show, label, opts.now ?? new Date()));
  if (await stat(to).then(() => true, () => false)) throw new Error(`${to} already exists; nothing was replaced`);
  try {
    // A clone where the file system has them (APFS): no second copy of the data is written.
    await copyFile(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`${to} already exists; nothing was replaced`);
    // No file of that name was there, so what is there now is this call's unfinished copy.
    await rm(to, { force: true }).catch(() => {});
    throw err;
  }
  const [a, b, copy] = await Promise.all([sha256(from), sha256(to), stat(to)]);
  if (a !== b) {
    await rm(to, { force: true }).catch(() => {});
    throw new Error("the copy differed from the original (was the file still being written?) and was removed");
  }
  return { path: to, size: copy.size };
}
