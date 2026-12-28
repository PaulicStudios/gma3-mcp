/**
 * Several small requests in one bridge round trip (bridge op `batch`, 0.63.0).
 *
 * The bridge answers once per console frame, so a tool that waits for each reply before it sends the next request pays a
 * frame per command: a cue with three recipe lines is some twenty. `batch` runs them one after the other in one frame,
 * each exactly as if sent alone, and stops after the first that did not go through. An older bridge gets them one by one, and so does every
 * bridge with GMA3_BATCH=off.
 */
import { BridgeError, type Gma3Bridge } from "./bridge.js";
import { outcomeOf, stepFromError, type ExecutionOutcome, type StepResult } from "./results.js";

export interface SmallRequest {
  op: "cmd" | "set" | "objects" | "children";
  args: Record<string, unknown>;
  /** set: how the value should read back; the bridge ends the batch when it does not. */
  expect?: string;
  /** The next step waits for the console's next frame: it goes in the next request. Not sent. */
  endsFrame?: boolean;
}
export type Reply = { ok: true; result: unknown } | { ok: false; error: unknown };

/** Steps per request, and how long the bridge works on them before it gives the console its frame back. */
const MAX_STEPS = 100;
const BUDGET_MS = 100;
/** What a step may add to the wait for a reply. */
const MS_PER_STEP = 50;

/** Bridges that answered "unknown op 'batch'" (by the connection's own object, so a new bridge is asked again). */
const without = new WeakMap<object, number>();
const root = (b: Gma3Bridge): object => {
  // A data pool's bridge is made from the real one (datapool.ts): the real one is the last with settings of its own.
  let o: object = b;
  for (let p: object | null = b; p; p = Object.getPrototypeOf(p) as object | null) if (Object.hasOwn(p, "opts")) o = p;
  return o;
};

interface RawReply { ok?: boolean; result?: unknown; error?: unknown; code?: unknown; detail?: unknown }
const replyOf = (r: RawReply, op: string): Reply =>
  r.ok ? { ok: true, result: r.result ?? null } : { ok: false, error: new BridgeError(String(r.error ?? "unknown bridge error"), op, false, typeof r.code === "string" ? r.code : undefined, r.detail && typeof r.detail === "object" ? (r.detail as Record<string, unknown>) : undefined) };

/**
 * Send `requests` in order. `onReply` gets each reply and says whether to go on. Resolves with the number of replies. A
 * request without an answer (timeout, lost connection) is reported for the first step it held; whether that step and the
 * ones after it ran is not known, and nothing more is sent.
 */
export async function sendMany(bridge: Gma3Bridge, requests: SmallRequest[], onReply: (i: number, reply: Reply) => boolean | Promise<boolean>, opts: { timeoutMs?: number; stopOnError?: boolean } = {}): Promise<{ answered: number; lost?: { from: number; to: number } }> {
  const key = root(bridge);
  let i = 0;
  while (i < requests.length) {
    let some = requests.slice(i, i + MAX_STEPS);
    const end = some.findIndex((r) => r.endsFrame);
    if (end >= 0) some = some.slice(0, end + 1);
    if (some.length > 1 && !/^(0|off|no|false)$/i.test(process.env.GMA3_BATCH ?? "") && without.get(key) !== bridge.connectionCount) {
      let res: { replies?: RawReply[] } | null;
      try {
        res = (await bridge.request("batch", { steps: some.map(({ endsFrame: _, ...r }) => r), budgetMs: BUDGET_MS, ...(opts.stopOnError === false ? { stopOnError: false } : {}) }, (opts.timeoutMs ?? bridge.requestTimeoutMs) + MS_PER_STEP * some.length)) as typeof res;
      } catch (err) {
        if (err instanceof BridgeError && !err.dispatched && /unknown op 'batch'/.test(err.message)) {
          without.set(key, bridge.connectionCount);
          continue;
        }
        await onReply(i, { ok: false, error: err });
        const uncertain = err instanceof BridgeError && err.dispatched;
        return { answered: i + 1, ...(uncertain && some.length > 1 ? { lost: { from: i + 1, to: i + some.length } } : {}) };
      }
      const replies = res?.replies ?? [];
      if (!replies.length) {
        await onReply(i, { ok: false, error: new BridgeError("the bridge answered a batch without a reply for its first step", some[0].op, true) });
        return { answered: i + 1 };
      }
      // Every step that ran is reported, also after one the caller stops at.
      let go = true;
      for (const [k, r] of replies.entries()) go = (await onReply(i + k, replyOf(r, some[k].op))) && go;
      i += replies.length;
      if (!go) return { answered: i };
      continue;
    }
    let reply: Reply;
    try {
      reply = { ok: true, result: await bridge.request(some[0].op, some[0].args, opts.timeoutMs) };
    } catch (err) {
      reply = { ok: false, error: err };
    }
    const go = await onReply(i, reply);
    i++;
    if (!go) return { answered: i };
  }
  return { answered: i };
}

/** The bridge as one step sees it when its request was already answered: `run` judges the reply as if it had sent it. */
export function answeredBy(bridge: Gma3Bridge, ...replies: Reply[]): Gma3Bridge {
  const b = Object.create(bridge) as Gma3Bridge;
  const left = [...replies];
  b.request = (async () => {
    const r = left.shift();
    if (!r) throw new Error("no reply is left for this step");
    if (r.ok) return r.result;
    throw r.error;
  }) as Gma3Bridge["request"];
  return b;
}

export interface PlannedStep {
  name: string;
  request: SmallRequest;
  /** Judges the reply: commandStep / requestStep on the given bridge, with this step's own request. */
  run: (bridge: Gma3Bridge) => Promise<StepResult>;
}

/** runSteps for planned requests: in order, stopping at the first that is not `succeeded`, the rest `skipped`. */
export async function runPlanned(bridge: Gma3Bridge, plan: PlannedStep[], timeoutMs: number): Promise<{ steps: StepResult[]; outcome: ExecutionOutcome }> {
  const steps: StepResult[] = [];
  // Each reply is judged before anything more is sent.
  const sent = await sendMany(bridge, plan.map((p) => p.request), async (i, reply) => {
    let s: StepResult;
    try {
      s = await plan[i].run(answeredBy(bridge, reply));
    } catch (err) {
      s = stepFromError(plan[i].name, err);
    }
    steps.push({ ...s, name: plan[i].name });
    return s.status === "succeeded";
  }, { timeoutMs });
  if (sent.lost) for (let k = sent.lost.from; k < sent.lost.to; k++) steps.push({ name: plan[k].name, status: "unknown", op: plan[k].request.op, error: `sent together with '${plan[sent.lost.from - 1].name}', which got no reply: whether it ran is not known` });
  const bad = steps.find((s) => s.status !== "succeeded");
  for (const p of plan.slice(steps.length)) steps.push({ name: p.name, status: "skipped", error: `not attempted: an earlier step was ${bad?.status}` });
  return { steps, outcome: outcomeOf(steps) };
}
