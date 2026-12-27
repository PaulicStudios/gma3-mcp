/**
 * What the tools changed: one line per call that may have written to the console, in a file on this computer, so that a
 * later session can look up what was done without searching a chat. gma3_change_log reads it.
 *
 * GMA3_CHANGE_LOG: another file, or 0 / off for none. Default: ~/.gma3-mcp/changes.jsonl. The file stays on this
 * computer. Typed text and keys are never written, and neither are the values of console variables. Writing is best
 * effort: it never fails or delays a tool.
 */
import { appendFile, mkdir, open, rename, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ToolResult } from "./results.js";

export interface Change {
  time: string;
  tool: string;
  show?: string;
  outcome: string;
  summary?: string;
  input: unknown;
}

const MAX_BYTES = 4_000_000;
const MAX_INPUT = 6000;
/** Tools without the shared result model that write (or may). */
const WRITERS = new Set(["gma3_command", "gma3_lua", "gma3_set_property", "gma3_playback", "gma3_set_fader", "gma3_osc", "gma3_undo"]);
/** What was typed or set may be private: only that it happened. */
const PRIVATE = /^gma3_(type|keyboard|hardkey|input_|set_variable|configure_osc|dialog)/;
/** Steps that send nothing. */
const READ_ONLY = /was not (?:attempted|performed)|nothing was sent|Preview only|^cannot connect to bridge/i;

export function changeLogPath(env: Record<string, string | undefined> = process.env): string | null {
  const v = (env.GMA3_CHANGE_LOG ?? "").trim();
  if (/^(0|off|no|false)$/i.test(v)) return null;
  return v || join(homedir(), ".gma3-mcp", "changes.jsonl");
}

/** The line for one call, or null when it wrote nothing. */
export function changeOf(tool: string, args: unknown, result: ToolResult, now = new Date()): Change | null {
  const text = result?.content?.[0]?.text ?? "";
  let r: Record<string, unknown> = {};
  try { const p: unknown = JSON.parse(text); if (p && typeof p === "object" && !Array.isArray(p)) r = p as Record<string, unknown>; } catch { /* plain text */ }
  const modelled = typeof r.operation === "string" && typeof r.outcome === "string";
  if (!modelled && !WRITERS.has(tool)) return null;
  const summary = typeof r.summary === "string" ? r.summary : undefined;
  if (result.isError && !modelled && READ_ONLY.test(text)) return null;
  if (r.preview === true || (r.outcome !== "succeeded" && summary && READ_ONLY.test(summary))) return null;
  if (modelled && Array.isArray(r.steps) && r.steps.length > 0 && r.steps.every((s) => (s as { kind?: string }).kind === "read")) return null;
  const { detail: _d, exclusive: _e, ...input } = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  const said = JSON.stringify(input);
  return {
    time: now.toISOString(),
    tool,
    outcome: typeof r.outcome === "string" ? r.outcome : result.isError ? "failed" : "sent",
    ...(PRIVATE.test(tool) ? {} : { ...(summary ? { summary: summary.slice(0, 600) } : result.isError ? { summary: text.slice(0, 300) } : {}) }),
    input: PRIVATE.test(tool) ? "not logged" : said.length > MAX_INPUT ? `${said.slice(0, MAX_INPUT)}… (${said.length} characters)` : input,
  };
}

let queue: Promise<void> = Promise.resolve();
export function logChange(path: string, change: Change): Promise<void> {
  queue = queue.then(async () => {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    // One older file is kept.
    if (((await stat(path).catch(() => null))?.size ?? 0) > MAX_BYTES) await rename(path, `${path}.1`);
    await appendFile(path, `${JSON.stringify(change)}\n`, { mode: 0o600 });
  }).catch(() => {});
  return queue;
}

async function linesOf(path: string): Promise<string[]> {
  const f = await open(path, "r").catch(() => null);
  if (!f) return [];
  try { return (await f.readFile("utf8")).split("\n").filter(Boolean); } finally { await f.close(); }
}

export interface LogQuery { contains?: string | string[]; tool?: string; since?: string; show?: string; limit?: number; input?: boolean }

/** The newest matching changes, oldest of them first. */
export async function readChanges(path: string, q: LogQuery): Promise<Record<string, unknown>> {
  await queue;
  const words = (Array.isArray(q.contains) ? q.contains : q.contains ? [q.contains] : []).map((w) => w.toLowerCase());
  const since = q.since === undefined ? undefined : Date.parse(q.since);
  if (since !== undefined && Number.isNaN(since)) throw new Error('since must be a time such as "2026-01-31T20:00:00Z"');
  const limit = Math.min(200, Math.max(1, Math.trunc(q.limit ?? 20)));
  const found: Change[] = [];
  let unreadable = 0;
  for (const l of [...(await linesOf(`${path}.1`)), ...(await linesOf(path))]) {
    let c: Change;
    try { c = JSON.parse(l) as Change; } catch { unreadable++; continue; }
    if (q.tool && c.tool.replace(/^gma3_/, "") !== q.tool.replace(/^gma3_/, "")) continue;
    if (q.show && (c.show ?? "").toLowerCase() !== q.show.toLowerCase()) continue;
    if (since !== undefined && Date.parse(c.time) < since) continue;
    const low = l.toLowerCase();
    if (words.some((w) => !low.includes(JSON.stringify(w).slice(1, -1)))) continue;
    found.push(c);
  }
  const shown = found.slice(-limit);
  return {
    matching: found.length,
    ...(found.length > shown.length ? { shown: shown.length, note: "the newest; narrow with contains, tool or since, or raise limit (at most 200)" } : {}),
    ...(unreadable ? { unreadableLines: unreadable } : {}),
    changes: shown.map((c) => ({ time: c.time.slice(0, 19) + "Z", ...(q.show ? {} : { show: c.show ?? null }), tool: c.tool.replace(/^gma3_/, ""), outcome: c.outcome, summary: c.summary ?? null, ...(q.input ? { input: c.input } : {}) })),
  };
}
