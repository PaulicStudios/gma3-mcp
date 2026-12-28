/** Small helpers that every module may use. */

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** The message of anything that was thrown. */
export const errText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A console "Yes" / "No"; null for anything else. */
export const yesNo = (v: unknown): boolean | null => {
  if (typeof v !== "string") return null;
  const s = v.trim().toLowerCase();
  return s === "yes" ? true : s === "no" ? false : null;
};
