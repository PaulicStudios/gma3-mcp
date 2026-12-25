/**
 * Short tool descriptions: what a client loads into its context for a tool. The full text the tool module registers is
 * unchanged and is returned by gma3_help with the tool's name as topic ("gma3_store_group").
 *
 * A short description keeps what decides whether and how to call the tool: what it does, what must be given, exclusive
 * use, what it changes besides its target (selection, programmer, output), what it refuses, whether it can be undone,
 * and what its answer does not prove. Mechanics (which command is sent, which probe established it, how a session is
 * checked) belong in the full text. When a tool's behaviour changes, change both.
 *
 * In every tool's schema, long argument descriptions are cut to the sentences that matter, and a large sub-schema that
 * occurs more than once is defined once ($defs). Validation is not affected: it runs on the tool's own schema.
 */

const PATCH_SESSION =
  "Requires exclusive: true (nobody else at the console, Patch menu closed). NO UNDO once committed. All or nothing; on a problem nothing is committed, and copyLeftOpen: true means the edit patch is still open at the console. Takes 10 s or more, whatever the size: put all changes into one call. Never resend after a missing reply.";
const BATCH = "Batch form: a list instead of the single fields; one result line per item (detail: true for every step), a failed item does not stop the others, an unknown outcome does.";

export const SHORT_DESCRIPTIONS: Readonly<Record<string, string>> = {
  gma3_build_phaser:
    "Build an effect (phaser) and store it in Preset <pool>.<number>, read back per fixture and step. Content: steps (per attribute absolute/relative values or presets, with width, transition, accel, decel) or a template (dimmer_chase, alternating_colors, pan_tilt, circle, figure8, cone, fan, bounce, runner, comet, alternate, thirds, fill, sparkle). " +
    "phaser sets the distribution over the grid (phase, repeat, shuffle) and the speed (speed_bpm, measure = beats per cycle, speed_master). mirror inverts attributes on every second wing; variants stores sync/follow/mirror versions in consecutive presets; effects builds several. " +
    "Built in Preview: no output, the operator's programmer is untouched. An existing preset or a taken name is refused unless existing / on_name_taken say otherwise. Requires exclusive: true (not for preview: true, which returns the plan). audition_ms plays it on stage and needs an empty programmer. After an interrupted build: gma3_phaser_release.",
  gma3_store_preset:
    "Store the current programmer content into Preset <pool>.<number> and read it back. fixtures is the scope: anything else active in the programmer is refused. mode selective | global | universal is required (or force, to convert an existing preset); existing: refuse (default) | merge | overwrite. layers default to absolute: name relative, fade, delay or phaser when the values have them. " +
    "Also refused: a locked preset, a name taken in the pool (on_name_taken), attributes the pool's input filter would drop, StoreLook on. embed stores references to the active presets. The programmer is not cleared. Requires exclusive: true (not for preview). " +
    `${BATCH} Its list is presets, each with explicit content (fixtures with presets, intensity, values, or looks), built in Preview without touching the programmer.`,
  gma3_edit_phaser_recipe:
    "Phaser recipe lines of a preset. create: builds 1-8 lines (selection group, shape, 2 steps from presets of one pool, MAtricks, speed_bpm, phase) in a FREE preset slot; needs exclusive: true and an empty programmer, and line 1 runs on stage while it is built. " +
    "set / add_line / remove_line edit an existing phaser preset without the programmer; every other line is checked to be unchanged, and cues that call the preset follow. Read back: groups, speeds, curves and cooked values. preview: true returns the plan. " +
    "Never Store an empty programmer into an existing phaser preset (it wipes the lines), and never answer OK to the dialog \"Update last object?\". A cue line's Speed X replaces the preset's speed.",
  gma3_patch_stages:
    `Stages of the patch (areas of the venue). list (read-only): index, name, fixtures and spaces of each. create {name | names}, rename {stage, name}, remove {stage}: only an empty stage, never the first. stage is an index or a name; stages after a removed one move up. ${PATCH_SESSION} Read back: names and fixture counts. Removing is not verified on a console yet.`,
  gma3_store_group:
    "Create or overwrite Group <n> with explicit selection-grid cells. The cells are the order MAtricks and phasers distribute along (the console itself keeps patch order). Give items [{fixture, x, y, z}] or an arrangement: row, rectangle, mirror (halves listed outside-in), rows. " +
    "Refused: duplicate or missing fixtures, shared cells (allow_shared_cells), an existing group without overwrite: true, a locked group, a taken name (on_name_taken). Requires exclusive: true (not for preview: true): it clears the fixture selection; programmer values stay. Read back: order and cells. " +
    `${BATCH} Its list is groups.`,
  gma3_patch_batch:
    `Remove, change and add fixtures in one patch session: use it instead of separate gma3_patch_remove, _set and _add calls. Order: remove, set (together, so addresses can be swapped), add; freed FIDs and addresses can be reused. A removed fixture's cue, group and preset values are lost, also when its FID is used again. Every add needs its address (none: unpatched); single-break modes only. The whole plan is checked first. ${PATCH_SESSION}`,
  gma3_pool_objects:
    "Copy, move, delete or rename a pool object (\"Group 5\", \"Sequence 3\", \"Preset 4.12\"; no ranges). Locked or missing objects are refused. copy: an occupied destination needs on_taken overwrite | merge. move: only to a free number. " +
    "delete: refused while the object is used (executors, references, cue commands, macros, timecodes, layouts, recipes, agenda) or a place could not be searched; force: true deletes anyway without that search. Deleting a used preset turns its cue values into plain values. Commands that name the object by number or old name are not changed. preview: true sends nothing. " +
    `${BATCH} Its list is objects.`,
  gma3_patch_set:
    `Change existing fixtures: a new DMX address, unpatch: true and/or a name per edit. Addresses are applied together, so fixtures can swap. Refused: unknown FIDs, overlaps, a new address for a multi-break mode. With removals or additions too, use gma3_patch_batch. ${PATCH_SESSION}`,
  gma3_place_fixtures:
    "Set fixtures' position, rotation and mesh mirroring in the 3D stage: X + stage left, Y + upstage, Z + up; unit m (default), cm, mm, ft, in. placements [{fid, position?, rotation? (always all three angles, degrees), mirror_mesh?}]; layouts expand into placements: line, arc, mirror (a pose mirrored across the centre line). " +
    "Refused while the patch copy is open, or for a fixture in a grouping fixture that is not at the origin. NO UNDO: the result's restore list holds the previous values. preview: true sends nothing. Read back.",
  gma3_patch_add:
    `Add count fixtures of one type and mode at consecutive FIDs from fid, patched from address, from the first free block after findFreeFrom, or unpatched. Refused: used FIDs or addresses, a block over the end of a universe, multi-break modes. With removals or changes too, use gma3_patch_batch. ${PATCH_SESSION}`,
  gma3_configure_executor:
    "Set key, MA-key, fader and encoder functions, Fix and Lock of the sequence executor at Page <p>.<e>. It must hold a sequence; sequence settings (priority, wrap around, ...) are gma3_configure_sequence's. Sends no playback command and does not touch selection, programmer or fader levels. A locked target is refused unless unlock: true (it is locked again afterwards). Stops at the first value the console does not take. preview: true returns the changes. Read back.",
  gma3_tracking_leaks:
    "Read-only. Candidates for tracking leaks in one sequence: values still effective at least min_cues cues after they were stored although later cues work on the same fixture (require_revisit, default true) without restating them. HEURISTIC: a candidate can be intended. Not evaluated: Break filters, TrackingDistance, released values, looping sequences. complete: false means cues were not read and never proves there are no leaks. The answer can be large: narrow with from/to and max_results.",
  gma3_patch_remove:
    `Delete fixtures by FID from the patch, with everything that refers to them (their values in cues, groups and presets). Fixtures with sub-fixtures are refused. With changes or additions too, use gma3_patch_batch. ${PATCH_SESSION}`,
  gma3_store_macro:
    "Store a macro; never runs it. mode is required: create, replace (its lines only) or append. lines [{command, wait (seconds, \"follow\", \"go\"), enabled, add_to_cmdline, execute, name, note, raw}]. References in the lines are checked first (raw: true skips that). Refused: a locked or running macro, a taken name (on_name_taken). " +
    `Every line is read back exactly; a line the console rewrote is a mismatch unless accept_console_form: true. ${BATCH} Its list is macros.`,
  gma3_patch_type_structure:
    "Read-only. One fixture type of the show (number or name): modes with footprint, breaks and cells; with mode, also its DMX channels (offset, fine, attributes, cell), the wheels' slots with colours and the channel sets that select them, and cellOrder. geometry: true adds the geometry tree. Large: give mode, and channels: false or geometry: false for what you do not need. slotColors \"unset\" means the type does not say: ask, do not guess. limitations name what could not be established.",
  gma3_store_recipe_cues:
    "Write standard recipe lines into up to 100 cue parts of one sequence. The cues must exist, or create_missing: true creates them empty (refused while the programmer holds values). cues [{cue, part?, name?, note?, lines: [{selection: group, values: \"N.M\", matricks?, enabled?, x?/y?/z? ...}]}]. mode is required: replace (deletes the part's lines first) or append. All references are checked before anything is sent. The console cooks each line itself; cook adds a gma3_cook_recipes run when everything matched. preview: true returns the plan. " +
    "Batch form: each cue part is an item; written parts stay when a later one fails (no undo). Read back per part. No phaser lines (gma3_edit_phaser_recipe).",
  gma3_pool_usage:
    "Read-only: which numbers a show already uses. pools: names (\"Groups\", \"Sequences\", \"Macros\", \"MAtricks\", ...), \"Preset 4\" / preset_pools, \"PresetPools\", \"Page 2\" (its executors), \"Pages\". Per pool: stored, used as ranges, names: true for [no, name], free: {size, from?} for the first free block. complete: false with a reason when a read failed; no free block is offered then.",
  gma3_preset_usage:
    "Read-only: which sequences, cues and parts use a preset, how, and which executors play them. For several presets give presets [...]: one scan answers all. dangling: true finds cue data whose preset reference is invalid. A scan of a long sequence takes a while; next.resume continues a stopped one. complete: false: \"no usage\" is NOT proof. Not searched: presets that embed this one, CueZero, OffCue, macros, timecodes, command text.",
  gma3_cue_contents:
    "Read-only: what a cue stores: properties, per part timing, command, MIB, recipe lines with their presets, and the stored values (cooked: true = from a recipe) with the preset they refer to. stored_values: false when the recipe lines are enough; fixtures and values_limit (default 500) bound the values, and storedValuesRead says whether the list is complete. expand_presets adds the presets' data. Values tracked in from earlier cues are not included.",
  gma3_load_show:
    "Load another show from the shows folder and bring the bridge back (loading unloads it). unsaved decides about unsaved changes: refuse (default) | save | discard (LOSES them). restart: auto | osc | keystroke | none; without OSC input an operator must start the plugin at the console, and the result says how. The loaded show must contain the bridge plugin. Requires exclusive: true. NO UNDO.",
  gma3_patch_library:
    "Read-only. Search the fixture types the console can import (grandMA3, grandMA2, user library, WorldServer): every word of query must occur in manufacturer, model or file name. An entry's file goes to gma3_patch_import; inShow means the show already has it; modes of grandMA2 types are known only after the import. For a broad query use compact: true. Paginated.",
  gma3_programmer:
    "Read-only: the programmer's active values per fixture and attribute (NOT output values: gma3_fixture_output, gma3_dmx). scope: all, selection or fixtures. value 0 with present: true is a real zero; an absent row means no value. coverage says whether the scan was complete; only then can the programmer be called empty. by_fixture: true or fields give a shorter answer.",
  gma3_clone_fixtures:
    "Copy what presets store for the fixtures in from to the fixtures in to (from[0] to to[0] ...; from repeats when to is longer). Only the listed presets change, plus presets they refer to; global values change for the whole fixture type of the destination (warned). Refused while a destination has another value for the attribute, unless replace: true. Values are copied in percent: positions and gobos can look different on another lamp type. Values stored in cues are not touched. preview: true returns the plan. Read back.",
  gma3_cook_recipes:
    "Cook the recipes of a preset, cue part, cue or whole sequence and verify it. mode is required: merge_low_priority (keeps uncooked values), merge (replaces them where a recipe has a value), overwrite (deletes ALL uncooked values), remove (removes cooked data); merge and overwrite need replace_uncooked: true when uncooked values would be lost. preview: true lists targets, problems and expected coverage. Not predicted: phaser recipes, filters.",
  gma3_playback:
    "Trigger playback, e.g. Go+, Off, Load, ReSync. Targets: 'Sequence 3', 'Executor 201', 'Page 2.201', 'Sequence 1 Cue 4', 'Master 3.1', 'Macro 5', 'Group 2', or a tag ('Tag 5'), which reaches every sequence that carries it. The playback state is read back a frame later. resync takes sequence lists and ranges; it moves the phasers' start point gradually and restarts nothing.",
  gma3_set_property:
    "Set one property of a show object, with the value as typed in the editor ('Yes', '2.5', 'Follow'), and read it back. verification: verified; failed (the console kept the old value; a lock is named); unverified (object references, a macro line's Command and Wait, tags, durations: check with the tool the hint names).",
  gma3_edit_recipe:
    "Edit one standard recipe line of an existing preset or cue part. action add {selection: group, values: \"N.M\", matricks?, name?, enabled?}, set {line, fields to change; values: null clears}, move {line, to}, remove {line}. The console re-cooks the line itself. Read back: the edited line, the others unchanged, and the coverage before and after. For many cues or per-line MAtricks columns: gma3_store_recipe_cues. No phaser lines or filters. preview: true returns the commands.",
  gma3_fixture_attributes:
    "Read-only: the attributes of one fixture or subfixture (\"Fixture 501.3\"): name, feature, activation group, unit, physical and DMX range, channel functions, DMX address. include_channel_sets adds the channel sets. A null was not supplied by the console. Large; use limit/offset. Current values: gma3_programmer, gma3_fixture_output.",
  gma3_store_layout:
    "Build Layout <layout> from elements (pool objects or fixtures with position, size, text, tap action, appearance) and/or a grid that lays out a range (objects, columns, x, y, width, height, gap). At most 200 elements. An existing layout needs overwrite: true (deleted and rebuilt, its settings are lost) or append: true. Missing objects and a taken name are refused. preview: true sends nothing. Read back.",
  gma3_preset:
    "Read-only: what a preset stores. preset \"4.12\": per fixture and attribute the mode (selective; global on a type's lowest FID; universal), value in percent or phaser steps, speedBpm, phase, measure, fade/delay, embedded source; plus its references and dependencies. presets [...]: several in one call as a summary (summary: false for the values). pool <n>: the pool's default mode and input filter and the operator's store preferences.",
  gma3_edit_cues:
    "Edit existing cues of one sequence: trigger and TrigTime, Part 0 timing, names (one per cue, in cue order), commands. Choose exactly one of cues, from/to, all: true, or edits: [{cue, name?, fade?, delay?, out_fade?, ..., command?}] for different values per cue in one call. Switching a cue away from trigger Time sets its TrigTime to 0 for good (wipedTrigTimes lists them); keep_times: true saves the times in the sequence's Note, restore_times brings them back. Stops at the first failure. Stored values and the programmer are not touched. Read back.",
  gma3_dialog:
    "Read or answer a console dialog no structured tool handles. read (read-only): the top dialog's title, message and buttons. press: one button by its exact text, only while the dialog still shows expect_title / expect_text as read. Requires exclusive: true for press. NO UNDO: read the message before pressing anything that deletes, overwrites, loads or discards.",
  gma3_set_attributes:
    "Set a look in the programmer: intensity and/or several attributes (value with unit) on fixtures, or on the current selection with use_selection: true. fixtures changes the selection; programmer values are never cleared. One colour attribute activates the whole colour group. Stops at the first rejected command. Read back per fixture.",
  gma3_cue_diff:
    "Read-only: what differs between two cues of the same or two sequences: values added, removed, changed; presets only one uses; properties, timing, command, MIB and recipe lines. Stored data only: tracked values are not part of it. complete: false when a part could not be read; identical is then null. Paged with offset/limit.",
  gma3_build_timecode:
    "Build a timecode show; never plays or records. mode is required: create (refuses an existing show), replace (removes its track groups) or append (adds one). tracks [{sequence, events: [{at, action, cue?}]}]: at in seconds, \"H:MM:SS.sss\", \"H:MM:SS:FF\" (with fps) or {frames, fps}; action go, goto (needs cue), off, on, top, pause, flash_press / flash_release, temp_press / temp_release, ... " +
    "sound: N adds that sound as a track; give duration (the song's length) with it. replace keeps the show's sound track and length by itself, unless sound: false. Refused: missing sequences, cues or sounds, a playing or locked show, unpaired presses (allow_unpaired). preview: true sends nothing. Every event is read back.",
  gma3_stored_values:
    "Read-only: which fixture stores which value, for up to 60 presets (presets) or cues of one sequence (sequence with cues, or from/to) in one call; narrow with fixtures (\"101 Thru 110\", no groups) and attributes. One row per set of fixtures with the same values, in percent; `50 = Preset 4.1 \"Red\"` comes from a preset. " +
    "Cues: only what the cue itself stores (a recipe's cooked output included), not what tracks in. complete: false with problems when something was not read or left out.",
  gma3_save_show:
    "Save the show under its current name or, with name (at most 32 characters), a new one, which then becomes the current show. Another show's file is replaced only with overwrite: true. Refused while a dialog is open. Verified by the file's time. backup: true or a label also keeps a dated copy of the saved file (only when the console runs on this computer). Requires exclusive: true. gma3_show_files lists the files.",
};

/** The description a client gets: the short one with where to read the rest, or the tool's own. */
export function clientDescription(name: string, full: string | undefined): string | undefined {
  const short = SHORT_DESCRIPTIONS[name];
  return short === undefined ? full : `${short} Full text: gma3_help topic "${name}".`;
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

/** An argument description longer than this is cut to its first sentence and the ones with a rule in them. */
export const ARG_TEXT_MAX = 160;
const RULE = /\b(required|requires|must|never|refuse[sd]?|only|default|no undo|lost|deletes?|exclusive)\b/i;

export function shortArgText(text: string): string {
  if (text.length <= ARG_TEXT_MAX) return text;
  const sentences = text.split(/(?<=[.;])\s+(?=[A-Z(`"'])/);
  if (sentences.length === 1) return text;
  return sentences.filter((s, i) => i === 0 || RULE.test(s)).join(" ");
}

type Schema = { [k: string]: unknown };
const isSchema = (v: unknown): v is Schema => v !== null && typeof v === "object" && !Array.isArray(v);

/** `parentIsMap`: the keys of `properties` are argument names, so a "description" among them is an argument. */
function trimTexts(v: unknown, parentIsMap = false): unknown {
  if (Array.isArray(v)) return v.map((x) => trimTexts(x));
  if (!isSchema(v)) return v;
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, !parentIsMap && k === "description" && typeof x === "string" ? shortArgText(x) : trimTexts(x, !parentIsMap && k === "properties")]));
}

/** A sub-schema this long that occurs again is moved to $defs. */
const SHARED_MIN = 300;

/** Repeated sub-schemas once in $defs, referenced with $ref; their own descriptions stay at each place. */
export function shareSchemas(schema: Schema): Schema {
  if ("$defs" in schema || "definitions" in schema) return schema;
  const count = new Map<string, number>();
  const body = (v: Schema) => {
    const { description: _d, ...rest } = v;
    return JSON.stringify(rest);
  };
  const typed = (v: unknown): v is Schema => isSchema(v) && ("type" in v || "anyOf" in v || "oneOf" in v);
  const visit = (v: unknown, map = false): void => {
    if (Array.isArray(v)) return v.forEach((x) => visit(x));
    if (!isSchema(v)) return;
    if (!map && typed(v)) {
      const b = body(v);
      if (b.length >= SHARED_MIN) {
        const n = (count.get(b) ?? 0) + 1;
        count.set(b, n);
        // Its inner parts were counted the first time; counting them again would share a part of a shared part.
        if (n > 1) return;
      }
    }
    for (const [k, x] of Object.entries(v)) visit(x, !map && k === "properties");
  };
  for (const [k, x] of Object.entries(schema)) visit(x, k === "properties");
  const shared = new Map([...count].filter(([, n]) => n > 1).map(([b], i) => [b, `s${i + 1}`]));
  if (!shared.size) return schema;
  const replace = (v: unknown, map = false, self?: string): unknown => {
    if (Array.isArray(v)) return v.map((x) => replace(x));
    if (!isSchema(v)) return v;
    if (!map && typed(v)) {
      const b = body(v);
      const id = shared.get(b);
      if (id && b !== self) return { $ref: `#/$defs/${id}`, ...(v.description !== undefined ? { description: v.description } : {}) };
    }
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, replace(x, !map && k === "properties")]));
  };
  const out = Object.fromEntries(Object.entries(schema).map(([k, x]) => [k, replace(x, k === "properties")]));
  return { ...out, $defs: Object.fromEntries([...shared].map(([b, id]) => [id, replace(JSON.parse(b), false, b)])) };
}

/** A tool's input schema as the client gets it. */
export const clientSchema = (schema: unknown): unknown => (isSchema(schema) ? shareSchemas(trimTexts(schema) as Schema) : schema);

// ---------------------------------------------------------------------------
// Full text (gma3_help)
// ---------------------------------------------------------------------------

/** Every argument description of a schema that the client got in a shorter form, as "path: text". */
function cutArgTexts(v: unknown, path = "", map = false): string[] {
  if (!isSchema(v)) return [];
  const out: string[] = [];
  for (const [k, x] of Object.entries(v)) {
    if (!map && k === "description" && typeof x === "string") {
      if (shortArgText(x) !== x) out.push(`${path}: ${x}`);
    } else if (Array.isArray(x)) for (const y of x) out.push(...cutArgTexts(y, path));
    else out.push(...cutArgTexts(x, map ? (path ? `${path}.${k}` : k) : path, !map && k === "properties"));
  }
  return [...new Set(out)];
}

/** The full description of a tool, with the argument descriptions the client got shortened. */
export function fullToolText(name: string, description: string, schema: unknown): string {
  const args = cutArgTexts(schema);
  return [`# ${name} (gma3-mcp tool)`, "", description, ...(args.length ? ["", "Arguments, full text:", ...args.map((a) => `- ${a}`)] : [])].join("\n");
}
