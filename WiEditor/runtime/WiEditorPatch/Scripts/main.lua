-- WiEditorPatch (UE4SS 4.0.0+ / Lua 5.4)
-- Applies a WiEditor patch (wi_patch.json, format "wi-editor-patch" version 2) to the game's
-- DataTables in memory. Nothing is written to game files; restart the game to undo everything.
--
-- Patch v2 shape (produced by WiEditor's Export Patch button):
--   tables.DT_Items / DT_Blueprints / DT_CraftingLists / DT_LootLists = {
--     modified: { rowName: { rawFieldKey: newValue, ... } },
--     added:    { rowName: { base: "ExistingRow", fields: { rawFieldKey: newValue, ... } } },
--     removed:  [ rowName, ... ]
--   }
--
-- Conversion JSON -> UE4SS Lua values is driven by the row's *existing* values (probing the current
-- row / a sample row for each field) so FName, FText, enums, structs, DataTable handles and arrays
-- get the exact types UE4SS expects. Fields whose type cannot be determined safely are skipped
-- and reported in UE4SS.log instead of risking a native crash.

local TAG = '[WiEditorPatch] '
local M = { done = false, ticks = 0, tables = {} }

local function log(msg) print(TAG .. tostring(msg) .. '\n') end
local function valid_obj(o) return o ~= nil and o:IsValid() and not o:HasAnyInternalFlags(0x10200000) end
local function valid_row(o) return o ~= nil and o:IsValid() end

local DT_DIR = '/Game/EasySurvivalRPG/Blueprints/DataTables/'
local TABLE_NAMES = { 'DT_Items', 'DT_Blueprints', 'DT_CraftingLists', 'DT_LootLists' }

local function table_path(name) return DT_DIR .. name .. '.' .. name end
local function find_table(name)
  local t = StaticFindObject(table_path(name))
  if valid_obj(t) then return t end
  pcall(function() LoadAsset(table_path(name)) end)
  t = StaticFindObject(table_path(name))
  if valid_obj(t) then return t end
  return nil
end

-- ---------------------------------------------------------------------------
-- Minimal JSON decoder (objects, arrays, strings incl. \u escapes, numbers, booleans, null)
-- ---------------------------------------------------------------------------
local JSON_NULL = setmetatable({}, { __tostring = function() return 'null' end })
local ARRAY_MT = { __json_array = true }

local function utf8_encode(cp)
  if cp < 0x80 then return string.char(cp) end
  if cp < 0x800 then return string.char(0xC0 + (cp >> 6), 0x80 + (cp & 0x3F)) end
  if cp < 0x10000 then return string.char(0xE0 + (cp >> 12), 0x80 + ((cp >> 6) & 0x3F), 0x80 + (cp & 0x3F)) end
  return string.char(0xF0 + (cp >> 18), 0x80 + ((cp >> 12) & 0x3F), 0x80 + ((cp >> 6) & 0x3F), 0x80 + (cp & 0x3F))
end

local function json_decode(text)
  local pos, len = 1, #text
  local function err(msg) error('JSON error at ' .. pos .. ': ' .. msg, 0) end
  local function skip_ws()
    while pos <= len do
      local c = text:sub(pos, pos)
      if c == ' ' or c == '\t' or c == '\r' or c == '\n' then pos = pos + 1 else break end
    end
  end
  local parse_value
  local function parse_string()
    pos = pos + 1
    local out = {}
    while pos <= len do
      local c = text:sub(pos, pos)
      if c == '"' then pos = pos + 1; return table.concat(out) end
      if c == '\\' then
        local e = text:sub(pos + 1, pos + 1)
        pos = pos + 2
        if e == '"' or e == '\\' or e == '/' then out[#out + 1] = e
        elseif e == 'b' then out[#out + 1] = '\b'
        elseif e == 'f' then out[#out + 1] = '\f'
        elseif e == 'n' then out[#out + 1] = '\n'
        elseif e == 'r' then out[#out + 1] = '\r'
        elseif e == 't' then out[#out + 1] = '\t'
        elseif e == 'u' then
          local cp = tonumber(text:sub(pos, pos + 3), 16) or 0xFFFD
          pos = pos + 4
          if cp >= 0xD800 and cp <= 0xDBFF and text:sub(pos, pos + 1) == '\\u' then
            local low = tonumber(text:sub(pos + 2, pos + 5), 16)
            if low and low >= 0xDC00 and low <= 0xDFFF then
              cp = 0x10000 + ((cp - 0xD800) << 10) + (low - 0xDC00)
              pos = pos + 6
            end
          end
          out[#out + 1] = utf8_encode(cp)
        else out[#out + 1] = e end
      else
        local j = text:find('["\\]', pos)
        if not j then err('unterminated string') end
        out[#out + 1] = text:sub(pos, j - 1)
        pos = j
      end
    end
    err('unterminated string')
  end
  parse_value = function()
    skip_ws()
    local c = text:sub(pos, pos)
    if c == '{' then
      pos = pos + 1
      local t = {}
      skip_ws()
      if text:sub(pos, pos) == '}' then pos = pos + 1; return t end
      while true do
        skip_ws()
        if text:sub(pos, pos) ~= '"' then err('expected object key') end
        local k = parse_string()
        skip_ws()
        if text:sub(pos, pos) ~= ':' then err('expected :') end
        pos = pos + 1
        t[k] = parse_value()
        skip_ws()
        local d = text:sub(pos, pos)
        if d == ',' then pos = pos + 1
        elseif d == '}' then pos = pos + 1; return t
        else err('expected , or }') end
      end
    elseif c == '[' then
      pos = pos + 1
      local t = setmetatable({}, ARRAY_MT)
      skip_ws()
      if text:sub(pos, pos) == ']' then pos = pos + 1; return t end
      local n = 0
      while true do
        n = n + 1
        t[n] = parse_value()
        skip_ws()
        local d = text:sub(pos, pos)
        if d == ',' then pos = pos + 1
        elseif d == ']' then pos = pos + 1; return t
        else err('expected , or ]') end
      end
    elseif c == '"' then return parse_string()
    elseif text:sub(pos, pos + 3) == 'true' then pos = pos + 4; return true
    elseif text:sub(pos, pos + 4) == 'false' then pos = pos + 5; return false
    elseif text:sub(pos, pos + 3) == 'null' then pos = pos + 4; return JSON_NULL
    else
      local s = text:match('^-?%d+%.?%d*[eE]?[+-]?%d*', pos)
      if not s or s == '' then err('unexpected character ' .. tostring(c)) end
      pos = pos + #s
      return tonumber(s)
    end
  end
  local v = parse_value()
  skip_ws()
  if pos <= len then err('trailing characters') end
  return v
end

-- ---------------------------------------------------------------------------
-- Patch file lookup
-- ---------------------------------------------------------------------------
local function read_patch()
  local candidates = {}
  if debug and debug.getinfo then
    local ok, info = pcall(debug.getinfo, 1, 'S')
    if ok and info and info.source then
      local dir = info.source:match('^@?(.*)[/\\][^/\\]+$')
      if dir then
        local moddir = dir:gsub('[/\\]Scripts$', '')
        candidates[#candidates + 1] = moddir .. '/wi_patch.json'
        candidates[#candidates + 1] = moddir .. '\\wi_patch.json'
      end
    end
  end
  candidates[#candidates + 1] = 'ue4ss/Mods/WiEditorPatch/wi_patch.json'
  candidates[#candidates + 1] = 'wi_patch.json'
  for _, path in ipairs(candidates) do
    local f = io.open(path, 'rb')
    if f then
      local text = f:read('*a')
      f:close()
      log('read patch file: ' .. path .. ' (' .. tostring(#text) .. ' bytes)')
      return text, path
    end
  end
  return nil
end

-- ---------------------------------------------------------------------------
-- Type helpers
-- ---------------------------------------------------------------------------
local function ud_kind(v)
  if type(v) ~= 'userdata' then return type(v) end
  local ok, t = pcall(function() return v:type() end)
  if ok and type(t) == 'string' then return 'ud:' .. t end
  return 'ud:?'
end

-- ForEach on TArray/TMap hands out Local/RemoteUnrealParam proxies; fetch the actual value when possible.
-- (The proxies have :get(), which returns the real wrapper/value for the field: FName, UScriptStruct, TArray...)
local function unwrap(v)
  local k = ud_kind(v)
  if k == 'ud:RemoteUnrealParam' or k == 'ud:LocalUnrealParam' then
    local ok, got = pcall(function() return v:get() end)
    if ok and got ~= nil then return got end
  end
  return v
end

local function safe_index(obj, key)
  if obj == nil then return nil end
  local tk = type(obj)
  if tk ~= 'userdata' and tk ~= 'table' then return nil end
  local ok, val = pcall(function() return obj[key] end)
  if ok then return val end
  return nil
end

local function dt_from_json(ref)
  if type(ref) ~= 'table' then return nil end
  local on = tostring(rawget(ref, 'ObjectName') or '')
  local name = on:match("DataTable'([^']+)'") or on:match('DataTable"([^"]+)"')
  if not name then return nil end
  return M.tables[name], name
end

local function resolve_object(ref)
  if type(ref) ~= 'table' then return nil end
  local path = rawget(ref, 'ObjectPath')
  local obj_name = tostring(rawget(ref, 'ObjectName') or '')
  if type(path) ~= 'string' or path == '' then return nil end
  local pkg = path:gsub('%.%d+$', '')
  local inner = obj_name:match("'([^']+)'")
  local short = pkg:match('([^/\\]+)$')
  local candidates = {}
  if inner then candidates[#candidates + 1] = pkg .. '.' .. inner end
  if short then candidates[#candidates + 1] = pkg .. '.' .. short end
  candidates[#candidates + 1] = pkg
  candidates[#candidates + 1] = path
  for _, p in ipairs(candidates) do
    local ok, o = pcall(function() return StaticFindObject(p) end)
    if ok and valid_obj(o) then return o end
  end
  for _, p in ipairs(candidates) do
    local ok, o = pcall(function()
      LoadAsset(p)
      return StaticFindObject(p)
    end)
    if ok and valid_obj(o) then return o end
  end
  return nil
end

-- Enum name -> integer value. Reading an EnumProperty from the game registers a global Lua table
-- named "Enum_<propertyName>" (see UE4SS push_enumproperty); find it and resolve the JSON name.
local function lookup_enum(field_key, enum_name)
  local tables = {}
  local seen = {}
  local function add(t)
    if type(t) == 'table' and not seen[t] then seen[t] = true; tables[#tables + 1] = t end
  end
  if field_key then
    add(rawget(_G, 'Enum_' .. field_key))
    local base = tostring(field_key):gsub('_%d+_[0-9A-Fa-f]+$', '')
    add(rawget(_G, 'Enum_' .. base))
  end
  pcall(function()
    for k, v in pairs(_G) do
      if type(k) == 'string' and k:sub(1, 5) == 'Enum_' and type(v) == 'table' then add(v) end
    end
  end)
  local short = tostring(enum_name):match('::([^:]+)$') or tostring(enum_name)
  for _, t in ipairs(tables) do
    local v = rawget(t, enum_name)
    if type(v) == 'number' then return v end
  end
  for _, t in ipairs(tables) do
    for k, v in pairs(t) do
      if type(k) == 'string' and type(v) == 'number' then
        if k == short or k:match('::([^:]+)$') == short then return v end
      end
    end
  end
  return nil
end

-- Find a non-empty sample of a top-level array field to learn its element type
-- (used when the edited row has an empty array, e.g. adding the first tag/mesh entry).
local function make_probe(dt, field_key)
  return function()
    local ok, names = pcall(function() return dt:GetRowNames() end)
    if not ok or type(names) ~= 'table' then return nil end
    local count = 0
    for _, rn in ipairs(names) do
      count = count + 1
      if count > 600 then break end
      local ok2, row = pcall(function() return dt:FindRow(rn) end)
      if ok2 and valid_row(row) then
        local ok3, val = pcall(function() return row[field_key] end)
        if ok3 and val ~= nil then
          local rep = nil
          pcall(function()
            local kind = ud_kind(val)
            if kind == 'ud:TArray' then
              val:ForEach(function(_, v) if rep == nil then rep = unwrap(v) end return rep ~= nil end)
            elseif kind == 'ud:TMap' then
              val:ForEach(function(k, v) if rep == nil then rep = unwrap(v) end return rep ~= nil end)
            end
          end)
          if rep ~= nil then return rep end
        end
      end
    end
    return nil
  end
end

-- ---------------------------------------------------------------------------
-- JSON -> UE4SS Lua value conversion
-- Returns converted_value, err. When err is non-nil the field is skipped (never written).
-- ---------------------------------------------------------------------------
local conv
conv = function(ctx, j, old, field_key, depth)
  depth = depth or 0
  if depth > 24 then return nil, 'too deep' end
  if j == JSON_NULL then return nil, nil end
  old = unwrap(old)
  local jt = type(j)
  if jt == 'number' or jt == 'boolean' then return j, nil end

  if jt == 'string' then
    local okind = ud_kind(old)
    if okind == 'ud:FName' then return FName(j), nil end
    if okind == 'ud:FText' then return FText(j), nil end
    if okind == 'ud:FString' or okind == 'string' then return j, nil end
    if okind == 'number' then
      local ev = lookup_enum(field_key, j)
      if ev ~= nil then return ev, nil end
      return nil, 'enum value not resolvable for ' .. tostring(field_key) .. '=' .. j
    end
    -- No old value to inspect: only convert when the field kind is unambiguous.
    local base = tostring(field_key or ''):gsub('_%d+_[0-9A-Fa-f]+$', '')
    if base == 'TagName' or base == 'ID' or base == 'RowName' or base == 'Key' then return FName(j), nil end
    if tostring(j):match('^E_[%w_]+::') then
      local ev = lookup_enum(field_key, j)
      if ev ~= nil then return ev, nil end
    end
    return nil, 'cannot infer string type for ' .. tostring(field_key)
  end

  if jt ~= 'table' then return nil, 'unsupported JSON value ' .. jt end

  -- FText
  if rawget(j, 'SourceString') ~= nil then
    return FText(tostring(rawget(j, 'SourceString') or '')), nil
  end
  -- DataTable row handle { DataTable, RowName }
  if rawget(j, 'DataTable') ~= nil and rawget(j, 'RowName') ~= nil then
    local dt, tname = dt_from_json(rawget(j, 'DataTable'))
    if not dt then return nil, 'unknown DataTable ' .. tostring(tname) end
    return { DataTable = dt, RowName = FName(tostring(rawget(j, 'RowName'))) }, nil
  end
  -- Object reference { ObjectName, ObjectPath }
  if rawget(j, 'ObjectName') ~= nil and rawget(j, 'ObjectPath') ~= nil then
    local obj = resolve_object(j)
    if obj == nil then return nil, 'object not found: ' .. tostring(rawget(j, 'ObjectPath')) end
    return obj, nil
  end

  local is_array = getmetatable(j) == ARRAY_MT
  local old_kind = ud_kind(old)

  -- Map property exported by FModel as [ { Key, Value }, ... ] (StaticMeshes, SkeletalMeshes, Sounds)
  local first = rawget(j, 1)
  local looks_map = is_array and first ~= nil and type(first) == 'table'
    and rawget(first, 'Key') ~= nil and rawget(first, 'Value') ~= nil
  if is_array or old_kind == 'ud:TArray' or old_kind == 'ud:TMap' then
    if old_kind == 'ud:TMap' or (looks_map and old_kind ~= 'ud:TArray') then
      local old_key_rep, old_val_rep
      if old_kind == 'ud:TMap' and old ~= nil then
        pcall(function()
          old:ForEach(function(k, v)
            if old_key_rep == nil then old_key_rep = unwrap(k) end
            if old_val_rep == nil then old_val_rep = unwrap(v) end
            return old_key_rep ~= nil and old_val_rep ~= nil
          end)
        end)
      end
      local out = {}
      local ok = true
      for i = 1, #j do
        local e = j[i]
        local k, v = rawget(e, 'Key'), rawget(e, 'Value')
        local cv_k, err_k = conv(ctx, k, old_key_rep, 'Key', depth + 1)
        if err_k then ok = false; log('conversion note: map key: ' .. tostring(err_k)); break end
        local cv_v, err_v = conv(ctx, v, old_val_rep, tostring(k), depth + 1)
        if err_v then ok = false; log('conversion note: map value: ' .. tostring(err_v)); break end
        out[cv_k] = cv_v
      end
      if not ok then return nil, 'map conversion failed (see note above)' end
      return out, nil
    end
    -- Array property (or array nested in a struct)
    local old_elem_rep
    if old_kind == 'ud:TArray' and old ~= nil then
      pcall(function()
        old:ForEach(function(_, v)
          if old_elem_rep == nil then old_elem_rep = unwrap(v) end
          return old_elem_rep ~= nil
        end)
      end)
    end
    if old_elem_rep == nil and depth == 0 and ctx.probe_field then
      old_elem_rep = ctx.probe_field()
    end
    local out = {}
    for i = 1, #j do
      local cv, err = conv(ctx, j[i], old_elem_rep, field_key, depth + 1)
      if err then return nil, 'array[' .. i .. ']: ' .. err end
      out[i] = cv
    end
    return out, nil
  end

  -- Struct: convert every child using the matching field of the old struct value as a type guide.
  local out = {}
  for k, v in pairs(j) do
    local old_child = safe_index(old, k)
    local cv, err = conv(ctx, v, old_child, k, depth + 1)
    if err then return nil, 'field ' .. tostring(k) .. ': ' .. err end
    out[k] = cv
  end
  return out, nil
end

-- ---------------------------------------------------------------------------
-- Apply patch
-- ---------------------------------------------------------------------------
local function apply_fields(tname, dt, row, rn, fields)
  local applied, skipped = 0, 0
  for raw_key, new_val in pairs(fields) do
    local ok_old, old_val = pcall(function() return row[raw_key] end)
    if not ok_old then old_val = nil end
    local ctx = { probe_field = make_probe(dt, raw_key) }
    local converted, err = conv(ctx, new_val, old_val, raw_key)
    if err then
      skipped = skipped + 1
      log(tname .. ' ' .. rn .. ' ' .. raw_key .. ': SKIP (' .. tostring(err) .. ')')
    else
      local ok, set_err = pcall(function() row[raw_key] = converted end)
      if ok then
        applied = applied + 1
        log(tname .. ' ' .. rn .. ' ' .. raw_key .. ': OK')
      else
        skipped = skipped + 1
        log(tname .. ' ' .. rn .. ' ' .. raw_key .. ': SET FAILED (' .. tostring(set_err) .. ')')
      end
    end
  end
  log(tname .. ' ' .. rn .. ': applied ' .. applied .. ', skipped ' .. skipped)
end

local function apply_table(tname, dt, spec)
  for _, rn in ipairs(spec.removed or {}) do
    if type(rn) == 'string' then
      local ok, err = pcall(function() dt:RemoveRow(rn) end)
      log(tname .. ': remove ' .. rn .. ' -> ' .. tostring(ok) .. (ok and '' or (' ' .. tostring(err))))
    end
  end
  for rn, add in pairs(spec.added or {}) do
    local base = type(add) == 'table' and add.base or nil
    local fields = type(add) == 'table' and add.fields or {}
    local ok_base, base_row = pcall(function() return dt:FindRow(base) end)
    if not (ok_base and valid_row(base_row)) then
      log(tname .. ': SKIP add ' .. tostring(rn) .. ' (base row not found: ' .. tostring(base) .. ')')
    else
      local ok_ex, existing = pcall(function() return dt:FindRow(rn) end)
      if not (ok_ex and valid_row(existing)) then
        local ok, err = pcall(function() dt:AddRow(rn, base_row) end)
        log(tname .. ': add ' .. rn .. ' (clone of ' .. tostring(base) .. ') -> ' .. tostring(ok) .. (ok and '' or (' ' .. tostring(err))))
      else
        log(tname .. ': add ' .. rn .. ' already present, updating fields only')
      end
      local ok_row, new_row = pcall(function() return dt:FindRow(rn) end)
      if ok_row and valid_row(new_row) then
        apply_fields(tname, dt, new_row, rn, fields)
      else
        log(tname .. ': ERROR new row ' .. tostring(rn) .. ' not found after AddRow')
      end
    end
  end
  for rn, fields in pairs(spec.modified or {}) do
    local ok_row, row = pcall(function() return dt:FindRow(rn) end)
    if ok_row and valid_row(row) then
      apply_fields(tname, dt, row, rn, fields)
    else
      log(tname .. ': SKIP modify ' .. tostring(rn) .. ' (row not found)')
    end
  end
end

local function apply_patch()
  local text = read_patch()
  if not text then
    log('ERROR wi_patch.json not found (place it next to the mod folder, i.e. Mods/WiEditorPatch/wi_patch.json)')
    return
  end
  local ok, patch = pcall(json_decode, text)
  if not ok or type(patch) ~= 'table' then
    log('ERROR could not parse wi_patch.json: ' .. tostring(patch))
    return
  end
  log('patch format=' .. tostring(patch.format) .. ' version=' .. tostring(patch.version) .. ' generated=' .. tostring(patch.generated))
  if patch.format ~= 'wi-editor-patch' then log('WARN unexpected patch format') end
  if patch.version ~= 2 then
    log('ERROR patch version ' .. tostring(patch.version) .. ' not supported (needs version 2 - re-export from WiEditor)')
    return
  end
  for _, tname in ipairs(TABLE_NAMES) do
    local spec = patch.tables and patch.tables[tname]
    if spec then
      local dt = M.tables[tname]
      if not dt then
        log(tname .. ': SKIP (table not found in game)')
      else
        local ok_t, err_t = pcall(apply_table, tname, dt, spec)
        if not ok_t then log(tname .. ': APPLY ERROR ' .. tostring(err_t)) end
      end
    end
  end
  log('DONE')
end

local function tick()
  M.ticks = M.ticks + 1
  if M.done then return end
  pcall(function()
    for _, tname in ipairs(TABLE_NAMES) do
      if not M.tables[tname] then M.tables[tname] = find_table(tname) end
    end
  end)
  if M.tables.DT_Items and M.tables.DT_Blueprints then
    M.done = true
    local ok, err = pcall(apply_patch)
    if not ok then log('APPLY ERROR ' .. tostring(err)) end
  elseif M.ticks % 40 == 1 then
    log('waiting for game DataTables...')
  end
end

LoopInGameThreadWithDelay(500, tick)
log('script loaded (waiting for game DataTables)')
