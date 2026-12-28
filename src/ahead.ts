/**
 * Bounded read-ahead for scans of many small bridge reads.
 *
 * The bridge answers the requests queued on a connection within one console frame (up to 64 lines, `serviceClients`),
 * and a frame is about 20 ms, so a scan that waits for every reply before it sends the next request pays a frame per
 * read. Measured on onPC 2.5.1 (60 reads): `ping` 1167 ms one at a time and 202 ms with 4 in flight, `cueContents`
 * 1301 and 349 ms, `preset.read` on cue parts 3633 and about 2700 ms. More than 4 gained little, and the bridge has no
 * time budget per frame: everything queued runs in one frame and holds the console's Lua up that long. So 4.
 *
 * Only for reads that do not depend on each other. Never for a request that changes anything.
 */
export const READ_AHEAD = 4;

/**
 * The reply timeout for a read sent ahead: its timer starts when it is sent, but the bridge answers one request after the
 * other, so it also waits for the ones in front of it.
 */
export const aheadTimeout = (t: number, window: number = READ_AHEAD): number => t * window;

/**
 * Run `run` for the items of `source`, at most `window` at a time, and yield {item, result} in the order of `source`.
 * An item is only taken from `source` when there is room for it, so a source that checks a budget before it yields
 * stops the scan at an exact item. When the consumer stops early, or a run or the source fails, the reads already
 * sent are awaited before the generator ends: nothing is left running behind the caller's back.
 */
export async function* readAhead<T, R>(source: Iterable<T> | AsyncIterable<T>, run: (item: T) => Promise<R>, window: number = READ_AHEAD): AsyncGenerator<{ item: T; result: R }> {
  const size = Math.max(1, Math.floor(window));
  const it: Iterator<T> | AsyncIterator<T> = Symbol.asyncIterator in source ? source[Symbol.asyncIterator]() : (source as Iterable<T>)[Symbol.iterator]();
  const inFlight: Array<{ item: T; settled: Promise<{ ok: true; result: R } | { ok: false; error: unknown }> }> = [];
  let ended = false;
  try {
    for (;;) {
      while (!ended && inFlight.length < size) {
        const next = await it.next();
        if (next.done) {
          ended = true;
          break;
        }
        const item = next.value;
        // Settled at once, so a failure further back never surfaces as an unhandled rejection.
        inFlight.push({ item, settled: run(item).then((result) => ({ ok: true as const, result }), (error: unknown) => ({ ok: false as const, error })) });
      }
      const head = inFlight.shift();
      if (!head) return;
      const r = await head.settled;
      if (!r.ok) throw r.error;
      yield { item: head.item, result: r.result };
    }
  } finally {
    await Promise.all(inFlight.map((x) => x.settled));
    if (!ended) await it.return?.();
  }
}

/** Like `Promise.all(items.map(run))`, with at most `window` running at a time. */
export async function mapAhead<T, R>(items: Iterable<T>, run: (item: T) => Promise<R>, window: number = READ_AHEAD): Promise<R[]> {
  const out: R[] = [];
  for await (const { result } of readAhead(items, run, window)) out.push(result);
  return out;
}
