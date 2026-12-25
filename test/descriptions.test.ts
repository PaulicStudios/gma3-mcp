import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { FakeBridge } from "./helpers/fake-bridge.ts";
import { mcpText, startMcpServer } from "./helpers/mcp-server.ts";
import { ARG_TEXT_MAX, SHORT_DESCRIPTIONS, clientSchema, shareSchemas, shortArgText } from "../src/descriptions.ts";
import { SHORT_FORMS } from "../src/shorten.ts";

/** Short descriptions and answers, end to end: what the client gets, and that the full text and answer stay reachable. */

const fake = new FakeBridge();
let short: Client;
let full: Client;
type Tool = { name: string; description?: string; inputSchema: any };
let shortTools: Tool[];
let fullTools: Tool[];

before(async () => {
  const port = await fake.listen();
  const env = { GMA3_BRIDGE_PORT: String(port), GMA3_BRIDGE_TIMEOUT_MS: "2000", GMA3_OSC_PORT: "1" };
  [short, full] = await Promise.all([startMcpServer({ ...env, GMA3_FULL_ANSWERS: "0" }), startMcpServer({ ...env, GMA3_FULL_ANSWERS: "1" })]);
  shortTools = (await short.listTools()).tools as Tool[];
  fullTools = (await full.listTools()).tools as Tool[];
});
after(async () => {
  await Promise.all([short.close().catch(() => {}), full.close().catch(() => {})]);
  await fake.close();
});

const find = (list: Tool[], n: string) => list.find((t) => t.name === n)!;

/** Replaces every $ref with what it points to, and drops the descriptions. */
function resolve(v: any, defs: any, map = false): any {
  if (Array.isArray(v)) return v.map((x) => resolve(x, defs));
  if (!v || typeof v !== "object") return v;
  if (!map && typeof v.$ref === "string" && defs) return resolve(defs[v.$ref.replace("#/$defs/", "")], defs);
  return Object.fromEntries(Object.entries(v).filter(([k]) => map || (k !== "description" && k !== "$defs")).map(([k, x]) => [k, resolve(x, defs, !map && k === "properties")]));
}

test("every short description names a registered tool, is shorter, and says where the full text is", () => {
  for (const name of Object.keys(SHORT_DESCRIPTIONS)) {
    const s = find(shortTools, name)?.description ?? "";
    const f = find(fullTools, name)?.description ?? "";
    assert.ok(f, `${name} is registered`);
    assert.ok(s.length < f.length, `${name}: ${s.length} < ${f.length}`);
    assert.ok(s.endsWith(`gma3_help topic "${name}".`), name);
  }
});

test("a short description keeps the rules that need the caller: exclusive use, no undo, preview", () => {
  for (const name of Object.keys(SHORT_DESCRIPTIONS)) {
    const s = find(shortTools, name).description!;
    const f = find(fullTools, name).description!;
    if (/Requires exclusive: true/.test(f)) assert.match(s, /exclusive: true/, `${name} says it needs exclusive use`);
    if (/NO UNDO|No undo/.test(f)) assert.match(s, /no undo/i, `${name} says there is no undo`);
    if (/HEURISTIC/.test(f)) assert.match(s, /HEURISTIC/, name);
    if (/complete: false/.test(f)) assert.match(s, /complete: false/, name);
  }
});

test("every tool's schema means the same as the full one; only the detail argument is new", () => {
  assert.deepEqual(shortTools.map((t) => t.name), fullTools.map((t) => t.name));
  for (const f of fullTools) {
    const s = find(shortTools, f.name);
    const got = resolve(s.inputSchema, s.inputSchema.$defs);
    const want = resolve(f.inputSchema, f.inputSchema.$defs);
    if (f.name in SHORT_FORMS && !want.properties?.detail) {
      assert.equal(got.properties.detail.type, "boolean", f.name);
      delete got.properties.detail;
    }
    assert.deepEqual(got.properties ?? {}, want.properties ?? {}, f.name);
    assert.deepEqual(got.required ?? [], want.required ?? [], f.name);
  }
});

test("shareSchemas defines a repeated part once and leaves small or single ones", () => {
  const big = { type: "object", properties: Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`field_number_${i}`, { type: "string" }])) };
  const schema = { type: "object", properties: { a: { ...big, description: "first" }, b: { type: "array", items: big }, c: { type: "string" } } };
  const s = shareSchemas(schema) as any;
  assert.equal(Object.keys(s.$defs).length, 1);
  assert.deepEqual(s.properties.a, { $ref: "#/$defs/s1", description: "first" });
  assert.deepEqual(resolve(s, s.$defs), resolve(schema, undefined));
  assert.equal(shareSchemas({ type: "object", properties: { a: big } } as any).$defs, undefined);
});

test("shortArgText keeps the first sentence and every rule; an argument named description is not a text", () => {
  const long = `The group's number. ${"It is shown in the pool window of the console and in many other places. ".repeat(3)}Required unless groups is given.`;
  assert.equal(shortArgText(long), "The group's number. Required unless groups is given.");
  assert.equal(shortArgText("x".repeat(ARG_TEXT_MAX)), "x".repeat(ARG_TEXT_MAX));
  assert.deepEqual(clientSchema({ type: "object", properties: { description: { type: "string", description: "short" } } }), { type: "object", properties: { description: { type: "string", description: "short" } } });
});

test("gma3_help returns a tool's full description and the argument texts that were cut", async () => {
  const res = mcpText(await short.callTool({ name: "gma3_help", arguments: { topic: "gma3_store_group" } }));
  assert.ok(res.includes(find(fullTools, "gma3_store_group").description!));
  const cut = mcpText(await short.callTool({ name: "gma3_help", arguments: { topic: "gma3_place_fixtures" } }));
  assert.ok(cut.includes(find(fullTools, "gma3_place_fixtures").description!));
});

test("a listing is short by default, whole with detail: true, and whole with GMA3_FULL_ANSWERS=1", async () => {
  const seen: any[] = [];
  const items = Array.from({ length: 5 }, (_, i) => ({ class: "Group", index: i + 1, name: `G${i + 1}`, addr: `14.14.1.6.${i + 1}`, addrNative: `ShowData.DataPools.Default.Groups.G${i + 1}`, childCount: 0 }));
  fake.on("objects", (args: any) => (seen.push(args), { count: 5, total: 5, offset: 0, items }));
  const args = { ref: "Group Thru" };
  const s = JSON.parse(mcpText(await short.callTool({ name: "gma3_objects", arguments: args })));
  assert.deepEqual(s, { count: 5, addrPrefix: "14.14.1.6.<index>", items: { all: { class: "Group", childCount: 0 }, cols: ["index", "name"], rows: items.map((x) => [x.index, x.name]) } });
  const d = JSON.parse(mcpText(await short.callTool({ name: "gma3_objects", arguments: { ...args, detail: true } })));
  assert.deepEqual(d.items, items);
  const f = JSON.parse(mcpText(await full.callTool({ name: "gma3_objects", arguments: args })));
  assert.deepEqual(f, d);
  assert.ok(seen.every((a) => !("detail" in a)), "detail never reaches the bridge");
});
