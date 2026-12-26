import { test } from "node:test";
import assert from "node:assert/strict";
import { startHarness } from "./helpers/tool-harness.ts";
import { directionOf, registerAimTools, solutions, type Head } from "../src/tools/aim.ts";

const near = (a: number, b: number, tol = 1e-6) => assert.ok(Math.abs(a - b) <= tol, `${a} is not ${b}`);
const STANDING: Head = { pan: 270, tilt: 135, q: [0, 0, 0, 1] };
const HANGING: Head = { pan: 270, tilt: 135, q: [0, 1, 0, 0] };

test("directions and solutions agree, for a hanging, a standing and a turned head", () => {
  const s = Math.SQRT1_2;
  for (const h of [STANDING, HANGING, { ...HANGING, q: [s, s, 0, 0] as Head["q"] }]) {
    for (const [azimuth, elevation] of [[0, 0], [30, 20], [-75, -40], [120, 5]]) {
      const all = solutions(h, { azimuth, elevation });
      assert.ok(all.length >= 2, `${azimuth}/${elevation}: ${all.length} solution(s)`);
      for (const x of all) { const d = directionOf(h, x.pan, x.tilt); near(d.azimuth, azimuth, 1e-4); near(d.elevation, elevation, 1e-4); }
    }
  }
  // Tilt in the middle is along the head's own axis: down for one with identity rotation.
  near(directionOf(STANDING, 50, 50).elevation, -90);
  near(directionOf(HANGING, 50, 50).elevation, 90);
});

async function setup() {
  const h = await startHarness(registerAimTools);
  const presets: Record<string, { name: string; rows: Array<Record<string, unknown>> }> = {
    "2.1": { name: "Front", rows: [101, 102].flatMap((f) => [{ fixture: String(f), attribute: "Pan", value: 50, mode: "selective" }, { fixture: String(f), attribute: "Tilt", value: 50 + 90 / 2.7, mode: "selective" }]) },
    "2.5": { name: "Side", rows: [{ fixture: "101", attribute: "Pan", value: 85, mode: "selective" }, { fixture: "101", attribute: "Tilt", value: 70, mode: "selective" }] },
    "2.2": { name: "Circle", rows: [{ fixture: "101", attribute: "Pan", value: 50, stepCount: 4, mode: "selective" }, { fixture: "101", attribute: "Tilt", value: 50, mode: "selective" }] },
  };
  h.fake.on("preset.read", (a) => {
    const p = presets[String(a.ref).replace("Preset ", "")];
    if (!p) throw new Error("no objects found");
    return { ref: a.ref, ...p, dependencies: [] };
  });
  h.fake.on("patch.list", () => ({ total: 3, fixtures: [101, 102, 103].map((fid) => ({ fid, name: `F${fid}`, type: fid === 103 ? "Par" : "Head", mode: "1" })) }));
  h.fake.on("objects", (a) => {
    const fids = String(a.ref).replace("Fixture ", "").split(" + ").map(Number);
    return { items: fids.map((FID) => ({ class: "Fixture", name: `F${FID}`, fields: { FID, POSX: FID - 101, POSY: 0, POSZ: 0, ROTX: 0, ROTY: 0, ROTZ: 0, ROTDIRECT: "0.0,0.0,0.0,1.0", MirrorMesh: false } })) };
  });
  h.fake.on("fixtureAttributes", (a) => ({ attributes: String(a.ref) === "Fixture 103" ? [{ attribute: "Dimmer" }] : [{ attribute: "Pan", physicalFrom: -270, physicalTo: 270 }, { attribute: "Tilt", physicalFrom: 135, physicalTo: -135 }] }));
  return { h, call: (args: Record<string, unknown>) => h.callJson("gma3_aim", args) };
}

test("a table of directions per preset; an effect is named as one", async () => {
  const { h, call } = await setup();
  try {
    const { result, text, isError } = await call({ presets: ["2.1", "2.2"] });
    assert.equal(isError, false, text);
    assert.deepEqual(result.directions.cols, ["fixture", "2.1 Front", "2.2 Circle"]);
    assert.equal(result.directions.rows.length, 2);
    assert.equal(result.directions.rows[0][2], "phaser");
    assert.equal(result.directions.rows[1][2], null);
    const [az, el] = String(result.directions.rows[0][1]).split("/").map(Number);
    near(el, 0, 0.05);
    assert.ok(Number.isFinite(az));
    assert.deepEqual(h.fake.commands, []);
  } finally {
    await h.close();
  }
});

test("wanted: percent values that point there, nearest to a preset; lamps without pan are left out", async () => {
  const { h, call } = await setup();
  try {
    const { result, text } = await call({ wanted: [{ fixtures: ["101 Thru 103"], azimuth: 20, elevation: 10 }], near: "2.1" });
    assert.deepEqual(result.table.attributes, ["Pan", "Tilt"]);
    assert.equal(result.table.unit, "percent_fine");
    assert.deepEqual(result.table.rows.map((r: number[]) => r[0]), [101, 102], text);
    for (const [, pan, tilt] of result.table.rows) { const d = directionOf(STANDING, pan, tilt); near(d.azimuth, 20, 0.01); near(d.elevation, 10, 0.01); }
    assert.match(result.skipped[0], /^103: has no Pan and Tilt/);
    // The nearest solution to the preset is taken.
    const best = Math.min(...solutions(STANDING, { azimuth: 20, elevation: 10 }).map((s) => Math.max(Math.abs(s.pan - 50) * 5.4, Math.abs(s.tilt - (50 + 90 / 2.7)) * 2.7)));
    const [, p, t] = result.table.rows[0];
    near(Math.max(Math.abs(p - 50) * 5.4, Math.abs(t - (50 + 90 / 2.7)) * 2.7), best, 0.01);
    const point = await call({ wanted: [{ fixtures: [101, 102], point: { x: 0, y: -5, z: 0 } }] });
    near(directionOf(STANDING, point.result.table.rows[0][1], point.result.table.rows[0][2]).azimuth, 0, 0.01);
    assert.match(point.result.summary, /2 fixture/);
  } finally {
    await h.close();
  }
});

test("refusals before anything is read; a missing preset", async () => {
  const { h, call } = await setup();
  try {
    for (const args of [{}, { presets: ["2.1"], wanted: [{ fixtures: [101], azimuth: 0, elevation: 0 }] }, { wanted: [{ fixtures: [101], azimuth: 0 }] }, { wanted: [{ fixtures: [101], azimuth: 0, elevation: 0, point: { x: 0, y: 0, z: 0 } }] }, { wanted: [{ fixtures: ["101.2"], azimuth: 0, elevation: 0 }] }, { presets: ["2.1"], near: "2.1" }, { wanted: [{ fixtures: [101, 101], azimuth: 0, elevation: 0 }, { fixtures: [101], azimuth: 0, elevation: 0 }] }]) {
      assert.equal((await call(args)).isError, true, JSON.stringify(args));
    }
    assert.equal(h.fake.requests.length, 0);
    const gone = await call({ presets: ["2.9"] });
    assert.match(gone.text, /Preset 2.9 does not exist/);
  } finally {
    await h.close();
  }
});

test("along the pan axis any pan points there: near keeps the pan", async () => {
  const { h, call } = await setup();
  try {
    const down = await call({ wanted: [{ fixtures: [101], azimuth: 0, elevation: -90 }], near: "2.5" });
    assert.deepEqual(down.result.table.rows, [[101, 85, 50]]);
    assert.deepEqual(solutions(STANDING, { azimuth: 10, elevation: -90 }).map((s) => [s.tilt, s.anyPan]), [[50, true]]);
  } finally {
    await h.close();
  }
});
