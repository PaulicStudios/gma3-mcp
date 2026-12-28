-- Regression harness for the bridge's SB-03 preset reads (preset.read, preset.context) under stock Lua (5.4 or
-- newer).
--
-- Presets are modelled with userdata handles and GetPresetData tables shaped as onPC 2.5.1 returns them
-- (by_fixtures[<fid>][<attribute>] = { [1] = step, preset_store_mode, ui_channel_index, fade, delay, dict_flags,
-- abs_preset }), Get("Dependencies") as { { key = <handle>, content_crc, name_crc } }, and a deleted source as a
-- handle IsObjectValid reports invalid.
--
-- Run from the repository root:   lua test/lua/preset_ops_test.lua

local here = (arg and arg[0] or ""):match("^(.*)[/\\]") or "."
package.path = here .. "/?.lua;" .. package.path
local pluginPath = here .. "/../../plugin/gma3_mcp_bridge.lua"

package.preload["socket"] = function()
  return { gettime = function() return os.clock() end, bind = function() return nil, "stub: no bind" end }
end
Echo = function() end
ErrEcho = Echo; Printf = Echo; ErrPrintf = Echo
GetPath = function() return nil end
Enums = { PathType = { Temp = 1 }, Roles = { Display = 1, Edit = 2 }, VirtualKeyCode = {}, KeyboardCodes = {} }
Keyboard = function() end
CurrentProfile = function() return { name = "Default", KeyboardShortCuts = { Get = function() return "true" end, Count = function() return 0 end } } end
GetDisplayByIndex = function() return nil end
BuildDetails = function() return {} end
Root = function() return { Get = function() return false end, VirtualKeys = { Count = function() return 0 end }, MANetSocket = { Get = function() return nil end }, maNetSocket = {} } end
CurrentUser = function() return nil end

-------------------------------------------------------------------------------
-- Fake handles
-------------------------------------------------------------------------------

local registry = setmetatable({}, { __mode = "k" })
local fileMeta = getmetatable(io.stdout)
local handleMeta = { __gc = fileMeta and fileMeta.__gc, __close = fileMeta and fileMeta.__close, __name = "FakeHandle" }
local methods = {}
handleMeta.__index = function(u, key)
  local def = registry[u]
  if not def then return nil end
  if methods[key] then return methods[key] end
  if key == "name" then return def.name end
  if key == "no" then return def.no end
  return def.props[tostring(key):lower()]
end
function methods.Get(u, name, role)
  local v = registry[u].props[tostring(name):lower()]
  if type(v) == "function" then return v(role) end
  return v
end
function methods.GetClass(u) return registry[u].class end
function methods.Addr(u) return registry[u].addr or ("addr:" .. tostring(registry[u].name)) end
function methods.Parent(u) return registry[u].parent end
function methods.Children(u) return registry[u].children or {} end
function methods.AddrNative(u) return "native:" .. tostring(registry[u].name) end

local function H(def)
  local u = io.tmpfile()
  debug.setmetatable(u, handleMeta)
  local lowered = {}
  for k, v in pairs(def.props or {}) do lowered[tostring(k):lower()] = v end
  def.props = lowered
  registry[u] = def
  return u
end


local fixtures = H({ name = "Fixtures", class = "Fixtures" })
local f401 = H({ name = "Par 1", class = "Fixture", no = 1, parent = fixtures, props = { FID = 401, FixtureType = "6 Mega Hex Par" } })
local f402 = H({ name = "Par 2", class = "Fixture", no = 2, parent = fixtures, props = { FID = 402, FixtureType = "6 Mega Hex Par" } })
local f501 = H({ name = "Wash 1", class = "Fixture", no = 3, parent = fixtures, props = { FID = 501, FixtureType = "5 Wall Washer" } })
local c2 = H({ name = "[Instance3]", class = "SubFixture", no = 2, parent = f501, props = {} })
local bySf = { [63] = f401, [64] = f402, [12] = c2 }
local uiToSf = { [320] = 63, [321] = 63, [330] = 64, [700] = 12 }
GetSubfixture = function(i) return bySf[i] end
GetUIChannel = function(ui) local sf = uiToSf[ui]; return sf and { sf_index = sf, ui_index = ui } or nil end

local colorPool = H({ name = "Color", class = "Presets", no = 4, props = { PresetMode = "Universal", InputFilter = "" } })
local allPool = H({ name = "All 3", class = "Presets", no = 23, props = { PresetMode = "Selective", InputFilter = "" } })
local source = H({ name = "Red", class = "Preset", no = 902, parent = colorPool, addr = "14.14.1.5.4.902", props = { StoredData = "Global", PresetMode = "Global", FeatureGroup = "Color", Lock = "", MaxDepth = 0, References = "1073744458:1,1073744578:1" } })
local deleted = H({ name = "Gone", class = "Preset", no = 904, parent = colorPool, addr = "14.14.1.5.4.904", props = {} })
local invalid = { [deleted] = true }
IsObjectValid = function(h) return not invalid[h] end

local function step(v) return { absolute = v, absolute_value = math.floor(v / 100 * 16777216), channel_function = 0, mask_individual = 2 } end
local function chan(ui, pm, v, extra)
  local c = { step(v), ui_channel_index = ui, preset_store_mode = pm, selective = pm == 1, mask_cooked = 0, dict_flags = { has_absolute = 1, has_relative = 0 } }
  for k, x in pairs(extra or {}) do c[k] = x end
  return c
end
local embeddedData = { count = 4, by_fixtures = {
  ["401"] = { ColorRGB_R = chan(320, 1, 100, { abs_preset = source }), Dimmer = chan(321, 1, 50, { fade = 3.0 }) },
  ["402"] = { ColorRGB_R = chan(330, 2, 0, { delay = 1.0 }) },
  ["501.2"] = { ColorRGB_R = { { absolute = 10, trans = 0, width = 50 }, { absolute = 90, accel = -100, decel = 20, accel_type = 2, integrated = source }, ui_channel_index = 700, preset_store_mode = 3, speed = 2.0, phase = 90, measure = 400, speed_master = 1, dict_flags = { has_absolute = 1, has_relative = 1 } } },
} }
local embedded = H({ name = "Look", class = "Preset", no = 3, parent = allPool, addr = "14.14.1.5.23.3", props = {
  StoredData = "Selective/Global", PresetMode = "Selective", FeatureGroup = "", Lock = "UL", MaxDepth = 0, HasAnyMAtricksData = "No",
  Dependencies = { { key = source, content_crc = 1920816742600600000, name_crc = -3 }, { key = deleted, content_crc = 7, name_crc = 8 } },
} })
local unreadable = H({ name = "Bad", class = "Preset", no = 5, parent = allPool, props = {} })
local part = H({ name = "Part 0", class = "Part", no = 0, props = {} })
local presetData = { [embedded] = embeddedData, [source] = { by_fixtures = {} }, [part] = { by_fixtures = { ["401"] = { ColorRGB_R = chan(320, 0, 100, { mask_cooked = 511 }), Dimmer = chan(321, 0, 70) } } } }
GetPresetData = function(h) return presetData[h] end
local seq = H({ name = "Seq", class = "Sequence", no = 1, props = {} })
local objects = { ["Preset 23.3"] = embedded, ["Preset 4.902"] = source, ["Preset 23.5"] = unreadable, ["Sequence 9 Cue 1 Part 0"] = part, ["Sequence 1"] = seq, ["Preset 4"] = colorPool, ["Preset 23"] = allPool }
ObjectList = function(ref) local h = objects[ref]; return h and { h } or nil end

local prefs = H({ name = "StorePreferences", class = "StorePreferences", props = { StoreMode = "Ask", StoreSource = "Programmer", ChannelFilter = "Active", StoreLook = "No", PresetMode = "Default", PresetInputFilter = "Yes", StoreEmbedded = "No", StoreMAtricks = "Yes", KeepActivation = "No" } })
local profileWithPrefs = { name = "Default", StorePreferences = prefs, KeyboardShortCuts = { Get = function() return "true" end, Count = function() return 0 end } }

-------------------------------------------------------------------------------
-- Load the plugin
-------------------------------------------------------------------------------

local signals = {}
local pluginHandle = { name = "gma3_mcp_bridge", Count = function() return 1 end, Ptr = function(_, i) return i == 1 and { name = "gma3_mcp_bridge", Get = function() return false end } or nil end }
local componentHandle = { name = "gma3_mcp_bridge", Parent = function() return pluginHandle end }
local chunk = assert(loadfile(pluginPath))
chunk("gma3_mcp_bridge", "gma3_mcp_bridge", signals, componentHandle)
local state = _G.__gma3_mcp_bridge
local json = require("json")
CurrentProfile = function() return profileWithPrefs end

local failures, passes = 0, 0
local function check(name, cond, detail)
  if cond then passes = passes + 1; print("PASS " .. name)
  else failures = failures + 1; print("FAIL " .. name .. (detail and (": " .. tostring(detail)) or "")) end
end
local function J(v) local ok, s = pcall(json.encode, v); return ok and s or tostring(v) end
local function request(op, args)
  local line = json.encode({ id = "t", op = op, args = args or {} })
  local co = coroutine.create(function() return state._handleLine({ id = 1 }, line) end)
  local ok, res = coroutine.resume(co)
  while ok and coroutine.status(co) == "suspended" do ok, res = coroutine.resume(co) end
  assert(ok, res)
  return json.decode(res)
end

local r = request("ping")
check("ping reports bridge 0.30.0", r.ok and r.result.bridgeVersion == "0.65.0", J(r))

r = request("preset.read", { ref = "Preset 23.3" })
local res = r.ok and r.result or {}
local rows = res.rows or {}
local function row(fixture, attr) for _, x in ipairs(rows) do if x.fixture == fixture and x.attribute == attr then return x end end end
check("preset.read: summary fields in the edit role", r.ok and res.storedData == "Selective/Global" and res.presetMode == "Selective" and res.lock == "UL" and res.pool.no == 23 and res.pool.name == "All 3" and res.no == 3, J(res))
check("preset.read: one row per fixture and attribute, sorted by subfixture index", #rows == 4 and rows[1].fixture == "501.2" and rows[2].attribute == "ColorRGB_R" and rows[3].attribute == "Dimmer" and rows[4].fixture == "402", J(rows))
local r401 = row("401", "ColorRGB_R")
check("preset.read: mode, value, subfixture and fixture type", r401 and r401.mode == "selective" and r401.value == 100 and r401.sfIndex == 63 and r401.fixtureType == "6 Mega Hex Par" and r401.hasAbsolute == true, J(r401))
check("preset.read: an embedded value names its source preset", r401 and r401.absPreset and r401.absPreset.valid == true and r401.absPreset.addr == "14.14.1.5.4.902" and r401.absPreset.no == 902 and r401.absPreset.pool == 4, J(r401))
check("preset.read: fade and delay layers", row("401", "Dimmer").fade == 3.0 and row("402", "ColorRGB_R").delay == 1.0 and row("402", "ColorRGB_R").mode == "global", J(rows))
local cell = row("501.2", "ColorRGB_R")
check("preset.read: a cell's fixture type comes from its fixture; multi-step rows list steps", cell and cell.fixtureType == "5 Wall Washer" and cell.mode == "universal" and cell.value == nil and #cell.steps == 2 and cell.steps[2].absolute == 90 and cell.hasRelative == true, J(cell))
check("preset.read: phaser steps carry their layers and integrated preset; the row its phaser layers", cell and cell.steps[1].trans == 0 and cell.steps[1].width == 50 and cell.steps[2].accel == -100 and cell.steps[2].decel == 20 and cell.steps[2].accelType == 2 and cell.steps[2].integrated and cell.steps[2].integrated.no == 902 and cell.steps[1].integrated == nil and cell.speed == 2.0 and cell.phase == 90 and cell.measure == 400 and cell.speedMaster == 1, J(cell))
check("preset.read: dependencies with validity and checksum, a deleted source invalid", #res.dependencies == 2 and res.dependencies[1].valid == true and res.dependencies[1].addr == "14.14.1.5.4.902" and res.dependencies[1].contentCrc ~= nil and res.dependencies[2].valid == false and res.dependenciesReadable == true, J(res.dependencies))

r = request("preset.read", { ref = "Preset 23.3", typesFor = { 63, 12, 99 } })
check("preset.read: typesFor gives the fixture type of any subfixture, the same way rows do", r.ok and r.result.types["63"] == "6 Mega Hex Par" and r.result.types["12"] == "5 Wall Washer" and r.result.types["99"] == nil, J(r.result.types))

r = request("preset.read", { ref = "Preset 4.902" })
check("preset.read: references are counted, an empty preset has an empty rows array", r.ok and r.result.referencedBy == 2 and r.result.count == 0 and J(r):find('"rows":%[%]') ~= nil and J(r):find('"dependencies":%[%]') ~= nil, J(r))
r = request("preset.read", { ref = "Preset 23.5" })
check("preset.read: unreadable preset data is an error, never an empty preset", r.ok == false and r.code == "unreadable", J(r))
r = request("preset.read", { ref = "Sequence 9 Cue 1 Part 0" })
local pr = r.ok and r.result.rows or {}
check("preset.read: a cue part is read like a preset, rows say what was cooked", r.ok and r.result.class == "Part" and #pr == 2 and pr[1].attribute == "ColorRGB_R" and pr[1].cooked == true and pr[2].attribute == "Dimmer" and pr[2].cooked == false, J(r))
check("preset.read: a preset's rows are not cooked unless the channel says so", row("401", "ColorRGB_R").cooked == false, J(rows))
r = request("preset.read", { ref = "Sequence 1" })
check("preset.read: a non-preset is refused", r.ok == false and r.code == "not-preset", J(r))

-- cue.values (0.63.0)
local function cuePart(no, data, props) local p = H({ name = "Part " .. no, class = "Part", no = no, props = {} }); for k, v in pairs(props or {}) do registry[p].props[k:lower()] = v end; registry[p].props.part = no; presetData[p] = data; return p end
local function cueOf(no, name, parts, props) local c = H({ name = name, class = "Cue", no = no, children = parts, props = props or {} }); registry[c].props.no = no * 1000; return c end
local broken = cuePart(1, nil, { OwnDataPresent = "Yes" })
registry[seq].children = {
  H({ name = "OffCue", class = "Cue", props = {} }), cueOf(0, "CueZero", {}),
  cueOf(1, "One", { cuePart(0, presetData[part], { OwnDataPresent = "Yes" }) }),
  cueOf(2.5, "Two", { cuePart(0, embeddedData, { OwnDataPresent = "Yes", TrackingDistance = "2" }), broken }, { Release = "Yes" }),
  cueOf(3, "Empty", { cuePart(0, nil, { OwnDataPresent = "No" }) }),
}
registry[seq].props.tracking = "Yes"
r = request("cue.values", { sequence = 1, fixtures = { "501", 401 }, budgetMs = 1000 })
local cv = r.ok and r.result.cues or {}
check("cue.values: every numbered cue, the chosen fixtures and their cells only", r.ok and #cv == 3 and cv[1].no == 1000 and cv[2].no == 2500 and cv[2].release == "Yes" and #cv[1].parts[1].rows == 2 and #cv[2].parts[1].rows == 3 and r.result.next == nil and r.result.tracking == "Yes", J(r))
local cellRow = cv[2] and cv[2].parts[1].rows[3]
check("cue.values: a slim row has value, layers and preset, no type", cellRow and cellRow.fixture == "501.2" and cellRow.stepCount == 2 and cellRow.steps[2].integrated.no == 902 and cellRow.steps[2].integrated.addr == nil and cellRow.fixtureType == nil and cv[2].parts[1].rows[1].absPreset.pool == 4, J(cv[2]))
check("cue.values: global values are flagged, also of fixtures not asked for; distance and unread parts named", cv[2].parts[1].wide == true and cv[1].parts[1].wide == nil and cv[2].parts[1].trackingDistance == "2" and cv[2].parts[2].unread ~= nil and cv[3].parts[1].ownData == false and cv[3].parts[1].unread == nil, J(cv))
do
  -- Cue 1 and cue 2.5 store 401 ColorRGB_R and Dimmer: with only cue 3 listed the values of cue 1 are not needed.
  local n = function(listed) local x = request("cue.values", { sequence = 1, budgetMs = 1000, listed = listed }).result.cues; return #x[1].parts[1].rows, #x[2].parts[1].rows end
  local a, b = n({ 3000 })
  local c, d = n({ 1000, 3000 })
  check("cue.values: listed leaves out what is stored again before the next listed cue", a == 0 and b == 4 and c == 2 and d == 4, a .. "," .. b .. "," .. c .. "," .. d)
end
do
  local sock = require("socket")
  local real, t = sock.gettime, 0
  sock.gettime = function() t = t + 1; return t end
  local seen, from, rounds = {}, nil, 0
  repeat
    r = request("cue.values", { sequence = 1, resume = from, to = 2500, budgetMs = 1 })
    for _, c in ipairs(r.result.cues) do seen[#seen + 1] = c.no end
    from = r.result.next; rounds = rounds + 1
  until not from or rounds > 20
  sock.gettime = real
  check("cue.values: a used up budget says where to go on; to is the last cue", table.concat(seen, ",") == "1000,2500" and rounds > 1, table.concat(seen, ",") .. " in " .. rounds)
end

-- cue.sheet (0.65.0)
do
  local group = H({ name = "Wash", class = "Group", no = 31, addr = "14.14.1.6.31", props = {} })
  local function line(class, props) return H({ name = "Recipe", class = class, props = props }) end
  local gone = H({ name = "Old", class = "Cue", props = {} })
  local p0 = cuePart(0, nil, { CueInFade = "2.00", Command = "Off Sequence 9", CommandEnabled = "No" })
  registry[p0].children = {
    line("StandardRecipe", { Enabled = true, Selection = group, Values = source, XBlock = "2", XWings = "None", FadeFromX = "" }),
    line("PhaserRecipe", { Enabled = false, Selection = group }), line("Other", {}),
  }
  local p1 = cuePart(1, nil, {})
  registry[p1].children = { line("StandardRecipe", { Enabled = true, Selection = group, Values = deleted }) }
  registry[seq].children = {
    H({ name = "OffCue", class = "Cue", props = {} }), cueOf(0, "CueZero", {}), cueOf(1, "One", { p0, p1 }, { TrigType = "Follow", Note = "hi" }),
    cueOf(2.5, "Two", {}), cueOf(3, "Three", { cuePart(0, nil, {}) }), cueOf(4, "Four", {}),
  }
  local ask = function(x)
    x.ref = x.ref or "Sequence 1"; x.budgetMs = x.budgetMs or 1000
    x.fields = { "Enabled", "Selection", "Values" }; x.columns = { "XBlock", "XWings", "FadeFromX", "NotThere" }
    return request("cue.sheet", x)
  end
  local nos = function(res) local t = {}; for _, c in ipairs(res.result.cues) do t[#t + 1] = string.format("%d", c.no) end; return table.concat(t, ",") end
  local q = ask({})
  local one = q.ok and q.result.cues[1]
  local l = one and one.parts[1].lines
  check("cue.sheet: the numbered cues with settings, times and command", q.ok and nos(q) == "1000,2500,3000,4000" and q.result.unnumbered == 0 and q.result.next == nil and q.result.more == nil
    and one.name == "One" and one.props.trigType == "Follow" and one.props.note == "hi" and one.parts[1].timing.cueInFade == "2.00" and one.parts[1].command.text == "Off Sequence 9" and one.parts[1].command.enabled == false, J(q))
  check("cue.sheet: recipe lines of both kinds and every part; only columns that are set", l and #l == 2 and l[1].class == "StandardRecipe" and l[1].fields.Selection.class == "Group" and l[1].fields.Values.addr == "14.14.1.5.4.902"
    and l[1].fields.XBlock == "2" and l[1].fields.XWings == nil and l[1].fields.FadeFromX == nil and l[1].fieldErrors == nil and l[2].class == "PhaserRecipe" and l[2].fields.Enabled == false and one.parts[2].part == 1 and #one.parts[2].lines == 1, J(l))
  check("cue.sheet: a deleted preset is not named as a preset", one and one.parts[2].lines[1].fields.Values.invalid == true and one.parts[2].lines[1].fields.Values.class == nil, J(one))
  check("cue.sheet: from, to, cues and limit", nos(ask({ from = 2500, to = 3000 })) == "2500,3000" and nos(ask({ cues = { 1000, 4000, 9000 } })) == "1000,4000" and nos(ask({ limit = 2 })) == "1000,2500" and ask({ limit = 2 }).result.more == 3000 and ask({ limit = 4 }).result.more == nil)
  -- The same group and preset are described once per answer.
  local plain, reads = J(q.result.cues), 0
  local addr = methods.Addr
  methods.Addr = function(u) if u == group then reads = reads + 1 end; return addr(u) end
  local ids, n = {}, 0
  HandleToInt = function(h) if not ids[h] then n = n + 1; ids[h] = n end; return ids[h] end
  local again = ask({})
  methods.Addr = addr; HandleToInt = nil
  check("cue.sheet: known by its handle, a group is described once, with the same answer", reads == 1 and again.ok and #J(again.result.cues) == #plain and again.result.cues[1].parts[2].lines[1].fields.Selection.name == "Wash", reads)
  local kids = registry[seq].children
  invalid[gone] = true
  registry[seq].children = { kids[3], gone, kids[4] }
  check("cue.sheet: a cue without a readable number is counted", ask({}).result.unnumbered == 1 and nos(ask({})) == "1000,2500")
  registry[seq].children = kids
  check("cue.sheet: which of the asked cues are there beyond the limit", J(ask({ cues = { 1000, 3000, 4000, 9000 }, limit = 1 }).result.beyond) == "[3000,4000]" and ask({ limit = 1 }).result.beyond == nil)
  do -- One cue, line column or class that cannot be read does not hide itself or take the others along.
    local children, class = methods.Children, methods.GetClass
    methods.Children = function(u) if u == kids[4] then return { setmetatable({}, { __index = function() error("dead") end }) } end; return children(u) end
    local x = ask({})
    methods.Children = children
    check("cue.sheet: a cue that cannot be read is named, the others are read", x.ok and nos(x) == "1000,2500,3000,4000" and x.result.cues[2].unread ~= nil and x.result.cues[3].unread == nil, J(x))
    methods.GetClass = function(u) if u == kids[4] then return nil end; return class(u) end
    x = ask({})
    methods.GetClass = class
    check("cue.sheet: a cue whose class cannot be read stays", nos(x) == "1000,2500,3000,4000", J(x))
    registry[registry[p0].children[1]].props.x = function() error("busy") end
    registry[registry[p0].children[1]].props.selection = function() error("busy") end
    x = request("cue.sheet", { ref = "Sequence 1", budgetMs = 1000, to = 1000, fields = { "Selection" }, columns = { "X", "XBlock" } })
    registry[registry[p0].children[1]].props.x = nil
    registry[registry[p0].children[1]].props.selection = group
    local e = x.ok and x.result.cues[1].parts[1].lines[1].fieldErrors
    check("cue.sheet: unread fields and axis columns are named", e and e.X ~= nil and e.Selection ~= nil and x.result.cues[1].parts[1].lines[1].fields.XBlock == "2", J(x))
  end
  local bad = ask({ ref = "Preset 23.3" })
  check("cue.sheet: only a sequence", bad.ok == false and tostring(bad.error):find("not a sequence") ~= nil, J(bad))
  local sock = require("socket")
  local real, t = sock.gettime, 0
  sock.gettime = function() t = t + 1; return t end
  local seen, from, held, rounds, more = {}, nil, 0, 0, nil
  repeat
    local x = ask({ resume = from, held = held, limit = 3, budgetMs = 1 }).result
    for _, c in ipairs(x.cues) do seen[#seen + 1] = string.format("%d", c.no) end
    from, held, more, rounds = x.next, x.held, x.more, rounds + 1
  until not from or rounds > 20
  sock.gettime = real
  check("cue.sheet: resumed with the limit counted over all answers", table.concat(seen, ",") == "1000,2500,3000" and more == 4000 and rounds > 1, table.concat(seen, ",") .. " in " .. rounds)
end

r = request("preset.context", { pool = 4 })
check("preset.context: store preferences and the pool's defaults", r.ok and r.result.preferencesReadable == true and r.result.preferences.StoreMode == "Ask" and r.result.preferences.StoreEmbedded == "No" and r.result.pool.exists == true and r.result.pool.presetMode == "Universal" and r.result.pool.name == "Color", J(r))
r = request("preset.context", { pool = 99 })
check("preset.context: a missing pool", r.ok and r.result.pool.exists == false and r.result.pool.no == 99, J(r))
r = request("preset.context", {})
check("preset.context: no pool, preferences only", r.ok and r.result.pool == nil and r.result.preferences.KeepActivation == "No", J(r))

print(string.format("%d passed, %d failed", passes, failures))
if failures > 0 then print("FAILED"); os.exit(1) end
print("ALL PASSED")
