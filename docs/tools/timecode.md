# Timecode shows (SB-08)

Four tools author and run timecode shows from structured timestamps, with no manual timeline placement:
- `gma3_timecodes` reads the timecode pool, one show, and optionally the timecode slots;
- `gma3_build_timecode` creates a show, replaces its tracks or appends tracks: sequence tracks of cue events at
  explicit times;
- `gma3_edit_timecode` moves, adds, removes or re-cues single events and leaves everything else as it is;
- `gma3_timecode_transport` plays, stops, rewinds or seeks a show, then observes it and checks the events it crossed.

**Building never plays or records.** Only `gma3_timecode_transport` sends `Go`, `Off`, `Top` or writes the cursor. No
tool records.

Bridge **0.25.0** adds `timecode.read` and `timecode.edit` (see [the bridge protocol](../reference.md#timecode-shows-plugin-v0250-sb-08)).
Bridge **0.64.0** reads the events of a show in a compact form; with an older one everything works, more slowly.
Bridge **0.65.0** also names the events that do not run their command there, so that the event list comes from the compact form, too.
Bridge **0.62.0** adds `edit_events` to it, which `gma3_edit_timecode` needs to move, change or remove an event.
Evidence: [the SB-08 probe record](../probes/sb-08-timecode-macos-2.5.1.md).

| Tool | Changes | Programmer |
| --- | --- | --- |
| `gma3_timecodes` | nothing (read-only) | untouched |
| `gma3_build_timecode` | one timecode show: its name, settings, and one track group with its tracks and events | untouched |
| `gma3_edit_timecode` | the named events of one show | untouched |
| `gma3_timecode_transport` | **plays, stops, rewinds or moves the cursor**: whatever the events do | untouched |

## The things to know first

- **Structure:** show → track group → track (with a **target**, a sequence in this release) → time range →
  command subtrack → events.
  - Each event has a time, a **token** (the action) and, for Goto, a cue.
  - Flash and Temp events also have a status: press (On) or release (Off).
- **Time:**
  - The console stores seconds × 2^24, so every time is rounded to 1/16777216 s.
  - You can give a time as seconds, `"H:MM:SS.sss"` (fractions after a dot), `"H:MM:SS:FF"` with `fps` 24, 25, 30 or 60,
    or `{frames, fps}`.
  - Times are read back exactly and shown in seconds and as timecode.
- **Order:**
  - The console runs events by time, not by how they are stored.
  - Events at the same time run in storage order.
  - The build stores each track's events sorted by time, keeping the order you gave for events at the same time.
  - Events of different tracks at the same time are reported in `warnings`: their mutual order is not defined.
- **Go or Goto for a cue event.** Both can name the cue.
  - **Goto** also asserts: it sends every value that tracks into the cue again. An effect that runs since an earlier cue
    (a circle through several cues) starts over and jumps.
  - **Go** (`Go+` with the cue as destination) sends only what the cue stores, so running effects run on. After an off, a
    jump or skipped cues the values of the cues in between are missing.
  - So give a cue event only `at` and `cue`: `action: "auto"`, the default for an event with a cue, takes go where the cue
    directly before it in the sequence was called last, and goto everywhere else, the first event included. All tracks of
    the show that call the sequence count together, and a kill on another sequence too. Goto is also taken after anything
    that leaves the sequence's cue uncertain: a flash, two tracks at the same time, a cue that is gone, a next cue that
    starts by itself (Follow, Time).
    When that cannot be judged (cues not readable, a track with several or shifted time ranges, a sequence of another data
    pool), the build takes goto and says so, and an edit refuses `auto`.
  - An explicit `go` or `goto` that does not fit is stored as asked, with a warning.
  - `go` without a cue is the next cue, wherever the sequence is: started in the middle, the show can be off by cues.
  - Starting a show in the middle relies on its setting Assert Previous Events (on by default; the tools warn when it is off).
    That a start among go events shows the whole look is in the manual, and not yet verified on a console by these tools.
- **Source, recording, playback and reception are distinct:**
  - `settings.tc_slot` **configures** the time source: `"internal"` or a timecode slot 1–16. It does not start
    anything.
  - **Recording** is not offered. Its armed state is not readable: it is a console method the bridge does not call.
  - **Playback** is the transport tool's `play`.
  - **Receiving** external timecode (SMPTE, MIDI, Art-Net) is not readable on 2.5.1. A slot shows its time only.
- **Building is several requests.** The console creates a group's first track and a track's time range one frame later,
  and a track takes events only once its target was set in an earlier frame. The build therefore runs step by step and
  waits until each step shows on the console.
- **A deleted target takes its events with it.** The track stays, without a target or events, and `gma3_timecodes`
  lists it in `problems`.

## `gma3_timecodes`

`{timecode?, fps?, slots?, summary?}`.

- Without `timecode`: the pool (`timecode`, `name`, `groups`).
- With `timecode`:
  - `name`, `playing`, `cursorSeconds`, `durationSeconds`;
  - `source`: `tcSlot` as internal or slot N, the slot offset, auto start/stop;
  - `playback`: loop mode and count, switch off, assert previous events, restart option;
  - `recording`: the record setting, and the armed state as unavailable;
  - `groups`, and `tracks` with `target`, `sequence` and `events`. Each event has `seconds`, `time`, `raw`, `action`
    (go, goto, off, flash_press, ...), `token`, `status`, `cue` and the storage position (`subtrack`, `index`);
  - `problems`: tracks without a target, Goto events without a cue, tokens these tools do not model, truncated reads.
- `summary: true` (with `timecode`): per track the target, the number of `events`, how many per action (`actions`) and the
  `first` and `last` time, without the events, groups and recording settings. Start with it: a show of 762 events is
  139 KB in full and 4 KB in short.
- `slots: true` adds the 16 timecode slots with their time.

## `gma3_build_timecode`

`{timecode, mode, group?, name?, group_name?, fps?, settings?, tracks, sound?, duration?, allow_unpaired?, preview?, verify?}`.

| `mode` | Requires | Does |
| --- | --- | --- |
| `create` | the show does not exist | `Store Timecode N /NoConfirmation`, then the group |
| `replace` | the show exists, is not playing or locked | `Delete Timecode N.G /NoConfirmation` for every group (last first), then the group; the show's name and settings are kept, and its sound tracks and length are put back (below) |
| `append` | the same | a new track group after the existing ones, which are verified unchanged |
| `replace_group` | the same, and a track group | `Delete Timecode N.G /NoConfirmation` for the last group only, then builds it again; the other groups are verified unchanged |

**One group of several.** `replace_group` is for a part of a show that is built again and again, such as effects beside the
cues of the song. Groups are addressed by position, so only the last one can be replaced. `group`, its number, is required:
the same call sent again after a failed one is then refused instead of taking the group before for the last one. The name of
the group (`group_name`) and its sound stay unless the call says otherwise. What is not built again (markers, time ranges
with their own start, offset or speed, tracks that control something else) is named in `warnings`.

**Switched off tracks.** `play: false` on a track writes `Play` = `No` to it before it gets its events, so that a track that
must not fire yet never holds events while it is on. The read-back checks it, and `gma3_timecodes` shows `play: false` on
such a track (`null` when it could not be read). Without `play`, what is switched off stays off, in every mode:

- a sequence whose track is off now (itself or its time range) is built switched off, also in a second track by `append`;
- with `replace` and `replace_group`, a sequence that is new where every track was off is built switched off too;
- when `Play` could not be read, or a track without target or events shows that an earlier build failed halfway, the build
  is refused before anything is sent and asks for `play` on the tracks.

`keptOff` and `warnings` name what came off that way, and a build that fails after the old group was deleted names the
sequences that need `play: false` next time. Go or Goto is chosen without the events of switched off tracks.

**Sound.** `sound: N` adds a track with Sound N after the sequence tracks (`Assign Sound N At Timecode T.G.K`), playing from
the start of the show; `duration` (a time like `at`) sets the length of the show, which otherwise ends at its last event (a length that was set once stays, also with `sound: false`).
`replace` deletes the track groups, so without `sound` it reads the show's sound tracks first and adds them again, with
the length the show had. It refuses, before anything is sent, when a sound track starts later, has an offset or a speed
factor, is cut into several time ranges, or when one of these, a target or the length could not be read: give `sound` and
`duration` then. A length longer than the last event is also kept without a sound track and with another `sound`. What a
kept track had besides (its name, Play, Rec, the length of its time range) is compared and named in `warnings`. When a
step fails after the old groups were deleted, the result says which sounds are not back (`lost`). `sound: false` leaves sound out (the result
warns). The read-back checks the sound, the offset and speed factor of a kept track, and the length. The time
range of a sound has no speed factor on the console (onPC 2.5.1: the property is not listed and a write to it is ignored),
so a missing one counts as normal speed.

- `tracks: [{sequence, events, play?}]`. `events` is a list of `{at, action, cue?, for?}`, or text with one event per line
  or `;`: `"<time> <cue or action>[ go|goto][ for <seconds>]"`. Text and objects mean the same and can be mixed in a list:
  `"12.5 3; 20 off; 31 flash for 0.3; 40 4 for 5"`. `for` adds the end: `flash` and `temp` become a press and its release, a
  cue (or `go`, `on`) gets an `off` that much later. An end is stored before other events at the same time. An `off` made
  by `for` ends the sequence, so a later cue that starts before it is named in `warnings`. Each `action` maps to a token:

  | `action` | Token |
  | --- | --- |
  | `go` (`cue` optional) | Go+, to that cue; without one the next cue |
  | `go_back` | Go- |
  | `goto` (needs `cue`) | Goto + cue |
  | `auto`, or left out with a `cue` | Go+ or Goto to that cue, whichever fits |
  | `on`, `off`, `toggle`, `top`, `pause`, `kill` | the same |
  | `flash_press` / `flash_release` | Flash On / Off |
  | `temp_press` / `temp_release` | Temp On / Off |

- Press and release must pair up per track (a release after its press, every press released) unless
  `allow_unpaired: true`.
- `settings`: `loop_mode` (`loop`, the console's default, repeats; `pause`; `off` stops at the end), `loop_count`,
  `tc_slot`, `switch_off` (`keep`: the playbacks the show started keep running when it stops; `off`), and
  `assert_previous_events`.
- Before anything is sent:
  - every sequence and cue must exist;
  - an existing show must have been read as unlocked and as not playing: a lock or playback state that could not be
    read refuses the change, as do a locked or playing show and one that was not read completely.
- The steps, in order:
  1. `Store`, or the group deletions;
  2. `set` Name and each setting, each compared;
  3. `timecode.edit add_group`, waiting for its track;
  4. `add_track` per further track, waiting for its time range;
  5. `set_target` per track;
  6. `add_events` per track, at most 100 events per request in time order (a longer track is several requests, #145), retried briefly while the console reports `[not-ready]`.
- Verification reads the show back and compares:
  - every track's target;
  - every event's exact time, action, press/release status and cue, in order;
  - for `append`, the earlier groups.

  `played: false` and `recorded: false` are part of every result.

## `gma3_edit_timecode`

`{timecode, edits, sequence?, group?, track?, fps?, allow_unpaired?, preview?, verify?}`. For a few changed times: nothing is
rebuilt, so other events, tracks, the sound and the settings are never touched.

| `op` | Fields |
| --- | --- |
| `move` | which event(s), and `to` (a time, one event) or `by` (seconds, negative = earlier) |
| `remove` | which event(s) |
| `change` | which event(s) with a cue, and `new_cue` and / or `new_action` (`go`, `goto`, `auto`) |
| `add` | `at` and `cue` (go or goto is chosen), or `at` and `action`, as in `gma3_build_timecode` |

- **Which event:** `cue` (of a go or goto event), `at` (its time now, within 5 ms, or half a frame with `fps`) and / or `action`.
  Exactly one event must match (`nth` picks one of several, in time order); otherwise the call is refused and names the
  matches or the nearest events. `from` / `until`
  mean every event in that range, both ends included: `{op: "move", from: 90, by: 0.25}` moves the rest of a song.
- All edits refer to the show as it is before the call. One event can be moved and changed in one call, not named twice for the
  same thing. At most 500 edits and 2000 events per call.
- `sequence` (or `group` and `track`), for the call or per edit, is needed only when the show has several sequence tracks.
- `new_action` switches an event between go and goto and keeps its time, cue and settings (the event's `Token` is set by its
  address, after a look that it still is the event that was read). With `from` / `until` it is for the events that name a cue;
  the others stay. `{op: "change", from: 0, until: 600, new_action: "auto"}` corrects a whole show; the result lists the cues
  that are go and goto. Any other action is changed by removing the event and adding a new one.
- A moved event keeps its action. When the edits leave a go event whose cue no longer follows the one called before it, a
  warning names it.
- Refused before anything is sent: a playing or locked show, one that was not read completely, missing cues, presses and
  releases that no longer pair up (`allow_unpaired: true`), an older bridge. The bridge checks every event against what was
  read; a show that changed in between is refused.
- Order: changes, actions, new events, removals, at most 100 events per request. A length longer than the last event (a song's) is
  written again only when the console let it follow the events, after a failed step too. Event times count from the start of
  their time range; when a range with events has its own start, offset or speed, the length is left to the console and a
  warning says so.
- Verification reads the edited events, the ones beside removed events, and the number of events on every track, and compares
  every track, target and time range with before. When something differs, after a failed step, or with a bridge older than
  0.64.0, the whole show is read and compared.
- For two minutes after a full read, an edit whose edits all name their event by `at` (or add an event with its action) starts from
  what the edit before left, instead of reading every event again. Not when this server changed anything else, or when the
  show's settings, tracks, time ranges or number of events read differently. Each event an edit touches is compared with the
  console right before it is written; if one was changed by hand, the edit starts over with a full read. An edit by `cue`,
  `from`/`until` or `nth`, or with action `auto`, depends on the other events and always reads all of them first.
- Not checked: locks on groups and tracks, the length of time ranges, fader values and the settings of the show.
- There is no undo. `edits` in the result has the old time and cue of each event; removed and changed events are listed one by one with
  the exact time (`raw`, seconds x 2^24) and their own settings.

Moving events (one, a range, past a neighbour), changing the cue of an existing one, removing (Lua `Delete` on the subtrack,
checked by the count) and adding are verified live (onPC 2.5.1, bridge 0.62.0): `test/live/timecode.live.ts`, and all four
in one call on a show of 23 events with a sound track, forth and back, with the length unchanged.

## `gma3_timecode_transport`

`{timecode, action: "play" | "stop" | "rewind" | "seek", to?, fps?, observe_seconds?, interval_ms?}`.

| `action` | Sends | Verified |
| --- | --- | --- |
| `play` | `Go Timecode N` (from the cursor) | each event the cursor crossed against the target sequences' observed changes, in order |
| `stop` | `Off Timecode N` | the show is not playing (a warning when its playbacks keep running) |
| `rewind` | `Top Timecode N` | the cursor is at 0 |
| `seek` | `set Cursor` (`to`, a time as above) | the cursor is at `to` |

- The tool samples the cursor, the show's playback state, and every target sequence's current cue and playback state,
  every `interval_ms` (40) for `observe_seconds` (5 for play). A play stops observing when the show stops.
- For `play`, each crossed event gets an `expected` state where it is predictable:
  - `goto`, and `go` with a cue → that cue, running;
  - `go` without one → the next cue, or the first when the sequence was off;
  - `off` → off;
  - a press → running.

  Releases and other actions are listed with `expected: null`, since what they do depends on the state before the
  press.
- Each sequence is matched on its own, in order. An event's expected state must appear in a change of its own sequence,
  inside the event's window: from its time minus the read skew, up to the next event on that sequence (plus the skew).
  The read skew is the slowest sample's full duration, timed from before its cursor request to after its last sequence
  read, plus 0.05 s: each sample reads the cursor first, so a change can carry a cursor up to that much early. So an
  earlier, unrelated change never verifies a later event. Each event gets a `result`:
  - `matched`: seen in its window;
  - `missed`: not seen;
  - `unchanged`: the sequence was already in that state, so nothing could be seen;
  - `unpredictable`: no predicted effect;
  - `superseded`: the next event on the sequence followed within the skew.
- Across sequences, only the order the samples can resolve is checked. Two events seen in the same sample, or less
  than the skew apart, are reported as unresolved in the detail, never as wrong. An order the samples do resolve, but
  observed the wrong way round, is a mismatch.
- Verification:
  - `mismatched` when an event was missed or an order is inverted;
  - `matched` when at least one event matched and nothing was missed;
  - `unavailable` when nothing was crossed or nothing was observable.
- `execution` keeps `dispatched` separate from what was `observed`: the samples, the cursor range and the sequences'
  changes.

## What is and is not verified

- Verified live (onPC 2.5.1, `test/live/timecode.live.ts`, 1/1, 14 s, run twice):
  - a build refused for a missing sequence;
  - a show built from out-of-order events (one at `0:00:02:12` at 25 fps) and read back exactly in time order;
  - play, matched event by event: a Flash press at 0.5 s and release at 1.5 s, Go, Go, Goto, Go, Off;
  - rewind and a second play, matched;
  - a seek to 2.2 s, then play, which crossed only the later events;
  - a stop in the middle;
  - a deleted target reported, with that track's events gone and the other track untouched;
  - replace, keeping the show's name and settings;
  - single events moved, changed, added and removed, then played again.
- Verified by hand on a copy of a show (onPC 2.5.1): replace with a sound track kept with its length, refused while the
  sound had an offset, and `sound: false`.
- Not covered:
  - fader automation (FaderSubTrack) and recording;
  - targets other than sequences;
  - several time ranges per track;
  - markers;
  - external timecode sources;
  - 29.97 fps and drop-frame timecode.

## Live test

`GMA3_LIVE=1 node --import tsx --test test/live/timecode.live.ts` on a disposable show with an empty programmer and
bridge 0.25.0. It uses Timecode 901 and Sequences 908–909, refuses to run when any of them exists, and deletes them at
the end.
