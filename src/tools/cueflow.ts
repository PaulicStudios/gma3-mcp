/**
 * Go or Goto for a timecode event that names its cue.
 *
 *   Goto Cue n   also asserts every value that tracks into the cue: an effect that runs since an earlier cue starts over
 *                and jumps (seen on the console 2026-12-27; manual "Play Back Cues", "Timecode Settings")
 *   Go+ Cue n    triggers the cue without asserting: running effects go on, but values of cues that were skipped, or
 *                that a jump back should take away, are missing
 *
 * So Go is right only when the cue directly before it in the sequence was called last; everywhere else it is Goto.
 */
export interface FlowEvent {
  /** Action name, or "auto": Go or Goto is chosen here. Null: a token these tools do not model. */
  action: string | null;
  /** The cue the event names (Go and Goto). */
  cue: number | null;
}

export interface Flow {
  /** Go or Goto for a cue event, null for the others. */
  best: "go" | "goto" | null;
}

/** `events` in the order they run; `cues`: every cue number of the sequence, ascending. */
export function cueFlow(events: FlowEvent[], cues: number[]): Flow[] {
  /** The cue the sequence is in after the events so far; null when it is off or that is not known. */
  let at: number | null = null;
  const next = (c: number | null): number | null => (c === null ? null : cues[cues.indexOf(c) + 1] ?? null);
  return events.map(({ action, cue }) => {
    if (cue !== null && (action === "go" || action === "goto" || action === "auto")) {
      const direct = at !== null && cues.includes(at) && next(at) === cue;
      at = cue;
      return { best: direct ? "go" : "goto" };
    }
    if (action === "go") at = at !== null && cues.includes(at) ? next(at) : null;
    else if (action === "top") at = cues[0] ?? null;
    // A pause keeps the cue; after anything else (off, a flash, a toggle, a fader) the cue is taken as unknown.
    else if (action !== "pause") at = null;
    return { best: null };
  });
}

const some = (xs: number[]) => `${xs.slice(0, 8).join(", ")}${xs.length > 8 ? ` and ${xs.length - 8} more` : ""}`;

/** What to say about cue events that are not as cueFlow would choose. `own`: the events this call sets the action of. */
export function flowWarnings(events: FlowEvent[], flow: Flow[], own: (i: number) => boolean): string[] {
  const go = events.flatMap((e, i) => (e.action === "go" && flow[i].best === "goto" ? [e.cue!] : []));
  const goto = events.flatMap((e, i) => (e.action === "goto" && flow[i].best === "go" && own(i) ? [e.cue!] : []));
  return [
    ...(go.length ? [`go to cue ${some(go)}, but the cue directly before is not the one called last: values of the cues in between are missing there; use goto (or action auto)`] : []),
    ...(goto.length ? [`goto cue ${some(goto)} right after the cue before it: effects that run on from earlier cues start over there and jump; go with the cue lets them run (action auto chooses it)`] : []),
  ];
}
export const ASSERT_WARNING = "Assert Previous Events is off: started in the middle, the show plays go events without the values of the cues before; set it to Yes";
