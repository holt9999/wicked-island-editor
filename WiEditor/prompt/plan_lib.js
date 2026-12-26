'use strict';
(function (root) {
/*
 * WiEditor prompt-plan engine (the deterministic half of the prompt workflow).
 *
 * Takes a small JSON "plan" (written by the local LLM, or by hand) and:
 *   1. resolves human names ("Punisher", "Black steel Greatsword", "Base.Damage")
 *      against data.js,
 *   2. applies the operations to an in-memory copy of the tables (same working-copy
 *      + ADDED_BASE model as app.js),
 *   3. builds the exact same patch v2 object that app.js exports on "Export Patch".
 *
 * It never writes to the game folder and never touches data.js / app.js.
 *
 * Supported ops (aliases in parentheses):
 *   cloneItem      (duplicateItem, copyItem)
 *   setAttr        (setAttribute, setEquipmentAttribute)
 *   setItemField   (setItemProperty)
 *   cloneRecipe    (duplicateRecipe, copyRecipe)
 *   setRecipeField (setRecipeProperty)
 *   addToStation   (addStationRecipe)
 */

const NODE = typeof module !== 'undefined' && !!module.exports && typeof require === 'function';
let fs = null, path = null, vm = null, nodeCrypto = null, editorDir = null;
if (NODE) {
  fs = require('fs');
  path = require('path');
  vm = require('vm');
  nodeCrypto = require('crypto');
  editorDir = path.resolve(__dirname, '..');
}
const PATCH_GAME = 'Wicked Island (UE5.8 / EasySurvivalRPG)';

class PlanError extends Error {
  constructor(message, info) {
    super(message);
    this.name = 'PlanError';
    if (info) Object.assign(this, info);
  }
}

/* ---------------- shared helpers (same shapes as app.js / make_test_patch.js) ---------------- */
const clone = (o) => JSON.parse(JSON.stringify(o));
const norm = (n) => String(n).replace(/_\d+_[0-9A-Fa-f]{32}$/, '');
const low = (s) => String(s == null ? '' : s).trim().toLowerCase();
const compact = (s) => low(s).replace(/[^a-z0-9]/g, '');
const isNewRef = (s) => s == null || s === '' || /^@?new$|^@?last$|^\$new$/i.test(String(s).trim());
const isNewToken = (s) => s != null && /^@?new$|^@?last$|^\$new$/i.test(String(s).trim());

function findKey(o, name) {
  if (!o) return undefined;
  for (const k of Object.keys(o)) if (norm(k) === name) return k;
  return undefined;
}
function getv(o, name) { const k = findKey(o, name); return k === undefined ? undefined : o[k]; }
function setv(o, name, v) { const k = findKey(o, name); if (k === undefined) return false; o[k] = v; return true; }
function txt(v) { return (v && typeof v === 'object' ? (v.SourceString || v.LocalizedString) : v) || ''; }
function hex32() {
  if (nodeCrypto && nodeCrypto.randomBytes) return nodeCrypto.randomBytes(16).toString('hex').toUpperCase();
  const a = new Uint8Array(16);
  const c = (typeof window !== 'undefined' && window.crypto) || (typeof globalThis !== 'undefined' && globalThis.crypto);
  if (c && c.getRandomValues) c.getRandomValues(a); else for (let i = 0; i < 16; i++) a[i] = Math.floor(Math.random() * 256);
  return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
}
function setText(o, name, text) { const v = getv(o, name); if (v && typeof v === 'object') { v.SourceString = text; v.LocalizedString = text; } }
function pick(o, keys) { for (const k of keys) if (o[k] !== undefined && o[k] !== null && o[k] !== '') return o[k]; return undefined; }
function normField(s) { return String(s == null ? '' : s).toLowerCase().replace(/[^a-z0-9]/g, ''); }
function fieldKeyFromAny(rows, name) { for (const r of rows) { const k = findKey(r, name); if (k) return k; } return undefined; }

function loadData(dataPath) {
  if (!NODE) throw new Error('loadData is only available in Node; pass the data object directly in the browser.');
  const p = dataPath || path.join(editorDir, 'data.js');
  const ctx = { window: {} };
  vm.createContext(ctx);
  vm.runInContext(fs.readFileSync(p, 'utf8'), ctx, { filename: p });
  if (!ctx.window.WI_DATA) throw new Error('data.js did not define window.WI_DATA: ' + p);
  return ctx.window.WI_DATA;
}

/* ---------------- name resolution ---------------- */
function labelScore(query, labels) {
  const ql = low(query), qc = compact(query);
  if (!ql) return 0;
  const toks = ql.split(/[^a-z0-9]+/).filter(Boolean);
  let best = 0;
  for (const label of labels) {
    if (label == null) continue;
    const ll = low(label);
    if (!ll) continue;
    const lc = compact(label);
    let s = 0;
    if (ll === ql || (qc && lc === qc)) s = 100;
    else if (qc && qc.length >= 2 && lc.includes(qc)) s = 70 + (20 * qc.length) / Math.max(lc.length, qc.length);
    else if (toks.length && toks.every((t) => ll.includes(t))) s = 55;
    if (s > best) best = s;
  }
  return best;
}

function suggestionRows(entries, query) {
  const qc = compact(query);
  const toks = low(query).split(/[^a-z0-9]+/).filter((t) => t.length >= 3);
  return entries
    .map((e) => {
      const all = e.labels.map((x) => low(x) + ' ' + compact(x)).join(' ');
      let s = 0;
      if (qc && all.includes(qc)) s += 5;
      for (const t of toks) if (all.includes(t)) s += 1;
      return { row: e.row, s };
    })
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .slice(0, 6);
}

function fmtCandidates(list) {
  return list
    .slice(0, 8)
    .map((x) => {
      const alt = x.labels.find((l) => l && low(l).replace(/_/g, ' ') !== low(x.row).replace(/_/g, ' '));
      return x.row + (alt ? ' ("' + alt + '")' : '');
    })
    .join(', ');
}

function resolveOne(kind, query, entries) {
  const q = String(query == null ? '' : query).trim();
  if (!q) throw new PlanError('Empty ' + kind + ' name.', { code: 'no_match', candidates: [] });
  const scored = entries
    .map((e) => ({ row: e.row, labels: e.labels, score: labelScore(q, e.labels) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score);
  if (!scored.length) {
    const sug = suggestionRows(entries, q);
    throw new PlanError(
      'No ' + kind + ' matches "' + q + '".' + (sug.length ? ' Closest: ' + sug.map((x) => x.row).join(', ') : ''),
      { code: 'no_match', candidates: sug.map((x) => x.row) }
    );
  }
  const top = scored[0];
  const rivals = scored.filter((x) => x.row !== top.row && (x.score === top.score || (top.score < 100 && x.score >= top.score - 8)));
  if (rivals.length) {
    const list = [top, ...rivals].slice(0, 8);
    throw new PlanError('Ambiguous ' + kind + ' "' + q + '": could be ' + fmtCandidates(list), {
      code: 'ambiguous',
      candidates: list.map((x) => x.row)
    });
  }
  return top.row;
}

/* ---------------- entries for resolvers ---------------- */
function itemEntries(work) {
  return Object.keys(work.items).map((row) => {
    const nm = txt(getv(work.items[row], 'Name'));
    return { row, labels: [row, nm].filter(Boolean) };
  });
}
function recipeEntries(work) {
  return Object.keys(work.recipes).map((row) => {
    const r = work.recipes[row];
    return { row, labels: [row, getv(r, 'ID'), txt(getv(r, 'Name'))].filter(Boolean) };
  });
}
function stationEntries(work) {
  return Object.keys(work.stations).map((row) => ({ row, labels: [row, getv(work.stations[row], 'ID')].filter(Boolean) }));
}
function attrEntries(D, workItemRow) {
  const byTag = new Map();
  const ensure = (tag) => {
    if (!tag) return;
    if (!byTag.has(tag)) {
      const short = tag.replace(/^EasyRPG\.Attributes\./i, '');
      byTag.set(tag, { row: tag, labels: [tag, short, short.split('.').pop()] });
    }
    return byTag.get(tag);
  };
  for (const a of D.attributes || []) {
    const e = ensure(a.tag);
    if (e && a.name) e.labels.push(a.name);
  }
  // attributes already present on the item (in case a tag is not in DT_Attributes)
  const row = workItemRow && D.items[workItemRow];
  if (row) for (const a of getv(row, 'EquipmentAttributes') || []) {
    ensure(getv(getv(a, 'GameplayTag') || {}, 'TagName'));
  }
  return [...byTag.values()];
}
function attrShort(tag) { return String(tag).replace(/^EasyRPG\.Attributes\./i, ''); }

function attrTemplateKeys(D) {
  for (const r of Object.values(D.items)) {
    const arr = getv(r, 'EquipmentAttributes');
    if (arr && arr.length) {
      const a = arr[0];
      const tagKey = findKey(a, 'GameplayTag'), valKey = findKey(a, 'Value');
      const tagNameKey = findKey(getv(a, 'GameplayTag') || {}, 'TagName');
      if (tagKey && valKey && tagNameKey) return { tagKey, valKey, tagNameKey };
    }
  }
  return {
    tagKey: 'GameplayTag_2_9682C35B48A5160809F4BFB3A6AECB2C',
    valKey: 'Value_5_43BD33CA455ADE70795B28BCBCDB22CD',
    tagNameKey: 'TagName'
  };
}

/* ---------------- value coercion ---------------- */
function toNumber(v, what) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const m = v.trim().match(/^(-?\d+(?:\.\d+)?)\s*(%?)$/);
    if (m) return m[2] === '%' ? Number(m[1]) / 100 : Number(m[1]);
  }
  throw new PlanError(what + ' must be a number (got ' + JSON.stringify(v) + ').');
}

function sanitizeRow(raw, fallback) {
  let s = String(raw == null ? '' : raw).trim().replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  if (!s) s = fallback;
  if (/^[0-9]/.test(s)) s = '_' + s;
  return s;
}
function uniqueRow(work, table, wanted) {
  if (!work[table][wanted]) return wanted;
  let i = 2;
  while (work[table][wanted + '_' + i]) i++;
  return wanted + '_' + i;
}

/* ---------------- diff / patch (identical logic to app.js) ---------------- */
function fieldChanges(origRow, wRow) {
  const fields = {};
  for (const k of Object.keys(wRow)) {
    if (!(k in origRow)) fields[k] = wRow[k];
    else if (JSON.stringify(origRow[k]) !== JSON.stringify(wRow[k])) fields[k] = wRow[k];
  }
  return fields;
}
function buildPatch(D, work, ADDED_BASE, generated) {
  const ORIG = { items: D.items, recipes: D.recipes, stations: D.stations, loot: D.loot };
  function resolveBase(table, name) {
    const seen = new Set();
    let cur = name;
    while (ADDED_BASE[table][cur] !== undefined && !seen.has(cur)) {
      seen.add(cur);
      cur = ADDED_BASE[table][cur];
      if (cur in ORIG[table]) return cur;
    }
    return cur in ORIG[table] ? cur : null;
  }
  function tableDiff(table, orig, w) {
    const modified = {}, added = {}, removed = [];
    for (const k of Object.keys(w)) {
      if (!(k in orig)) {
        const base = resolveBase(table, k);
        added[k] = { base, fields: base ? fieldChanges(orig[base], w[k]) : w[k] };
      } else {
        const fields = fieldChanges(orig[k], w[k]);
        if (Object.keys(fields).length) modified[k] = fields;
      }
    }
    for (const k of Object.keys(orig)) if (!(k in w)) removed.push(k);
    return { modified, added, removed };
  }
  return {
    format: 'wi-editor-patch',
    version: 2,
    game: PATCH_GAME,
    generated: generated || new Date().toISOString(),
    tables: {
      DT_Items: tableDiff('items', ORIG.items, work.items),
      DT_Blueprints: tableDiff('recipes', ORIG.recipes, work.recipes),
      DT_CraftingLists: tableDiff('stations', ORIG.stations, work.stations),
      DT_LootLists: tableDiff('loot', ORIG.loot, work.loot)
    }
  };
}

function patchCounts(patch) {
  const out = {};
  for (const [tn, t] of Object.entries(patch.tables)) {
    out[tn] = { modified: Object.keys(t.modified).length, added: Object.keys(t.added).length, removed: t.removed.length };
  }
  return out;
}

/* ---------------- plan interpreter ---------------- */
const ITEM_FIELDS = {
  name: { type: 'text', field: 'Name' },
  description: { type: 'text', field: 'Description' },
  maxdurability: { type: 'number', field: 'MaxDurability', min: 0 },
  durability: { type: 'number', field: 'MaxDurability', min: 0 },
  maxstack: { type: 'int', field: 'MaxStack', min: 0 },
  stack: { type: 'int', field: 'MaxStack', min: 0 },
  maxcharges: { type: 'int', field: 'MaxCharges' },
  charges: { type: 'int', field: 'MaxCharges' },
  weight: { type: 'number', field: 'Weight', min: 0 },
  barter: { type: 'barter' },
  bartervalue: { type: 'barter' },
  value: { type: 'barter' }
};

const RECIPE_FIELDS = {
  requiredtime: { type: 'number', field: 'RequiredTime', min: 0 },
  time: { type: 'number', field: 'RequiredTime', min: 0 },
  experience: { type: 'number', field: 'Experience', min: 0 },
  xp: { type: 'number', field: 'Experience', min: 0 },
  name: { type: 'text', field: 'Name' },
  description: { type: 'text', field: 'Description' }
};

function createSession(D, state) {
  const work = state && state.work ? state.work : clone({ items: D.items, recipes: D.recipes, stations: D.stations, loot: D.loot });
  const ADDED_BASE = state && state.ADDED_BASE ? state.ADDED_BASE : { items: {}, recipes: {}, stations: {}, loot: {} };
  for (const t of ['items', 'recipes', 'stations', 'loot']) if (!ADDED_BASE[t]) ADDED_BASE[t] = {};
  const actions = state && Array.isArray(state.actions) ? state.actions : [];
  const warnings = state && Array.isArray(state.warnings) ? state.warnings : [];
  let lastItemRow = null;
  let lastRecipeRow = null;

  function resolveItemRow(q) {
    if (isNewToken(q)) {
      if (!lastItemRow) throw new PlanError('No copied item to refer to yet — use cloneItem first.');
      return lastItemRow;
    }
    return resolveOne('item', q, itemEntries(work));
  }
  function resolveStationRow(q) { return resolveOne('station', q, stationEntries(work)); }
  function resolveRecipeRow(q) {
    if (isNewToken(q)) {
      if (!lastRecipeRow) throw new PlanError('No copied recipe to refer to yet — use cloneRecipe first.');
      return lastRecipeRow;
    }
    const raw = String(q == null ? '' : q).trim();
    try {
      return resolveOne('recipe', raw, recipeEntries(work));
    } catch (err) {
      if (!(err instanceof PlanError) || err.code !== 'no_match') throw err;
      // Fall back to "the recipe that makes this item".
      let itemRow;
      try { itemRow = resolveItemRow(raw); } catch (e2) { throw err; }
      const makers = Object.keys(work.recipes).filter((rn) =>
        (getv(work.recipes[rn], 'ResultItems') || []).some((e) => (getv(e, 'ItemHandle') || {}).RowName === itemRow)
      );
      if (makers.length === 1) return makers[0];
      if (!makers.length) throw new PlanError('No recipe matches "' + raw + '" and no recipe makes item ' + itemRow + '.');
      throw new PlanError(
        'Item ' + itemRow + ' ("' + txt(getv(work.items[itemRow], 'Name')) + '") is made by ' + makers.length + ' recipes: ' + makers.slice(0, 8).join(', '),
        { code: 'ambiguous', candidates: makers }
      );
    }
  }

  function targetItem(op, keys) {
    const t = pick(op, keys || ['item', 'target', 'row', 'on']);
    if (isNewRef(t)) {
      if (!lastItemRow) throw new PlanError('No copied item to refer to yet — use cloneItem first, or name an item.');
      return lastItemRow;
    }
    return resolveItemRow(t);
  }
  function targetRecipe(op, keys) {
    const t = pick(op, keys || ['recipe', 'target', 'row', 'on']);
    if (isNewRef(t)) {
      if (!lastRecipeRow) throw new PlanError('No copied recipe to refer to yet — use cloneRecipe first, or name a recipe.');
      return lastRecipeRow;
    }
    return resolveRecipeRow(t);
  }

  function addRecipeToStation(stationRow, recipeRow) {
    const s = work.stations[stationRow];
    if (!s) throw new PlanError('Station "' + stationRow + '" does not exist.');
    let arr = getv(s, 'Blueprints');
    if (!arr) {
      const k = findKey(s, 'Blueprints') || fieldKeyFromAny(Object.values(D.stations), 'Blueprints') || 'Blueprints_6_C9ECD794476A8A4E35A85EB6C115FFC7';
      s[k] = [];
      arr = s[k];
    }
    if (arr.some((e) => e && e.RowName === recipeRow)) {
      actions.push('Station ' + stationRow + ' already lists ' + recipeRow + ' (no change)');
      return false;
    }
    let tpl = arr.find((e) => e && e.RowName);
    if (!tpl) {
      for (const st of Object.values(work.stations)) {
        const a = getv(st, 'Blueprints') || [];
        tpl = a.find((e) => e && e.RowName);
        if (tpl) break;
      }
    }
    const entry = tpl
      ? clone(tpl)
      : { DataTable: { ObjectName: "DataTable'DT_Blueprints'", ObjectPath: '/Game/EasySurvivalRPG/Blueprints/DataTables/DT_Blueprints.0' }, RowName: '' };
    entry.RowName = recipeRow;
    arr.push(entry);
    actions.push('Add recipe ' + recipeRow + ' to station ' + stationRow);
    return true;
  }

  function stationsListing(recipeRow) {
    const out = [];
    for (const [sn, s] of Object.entries(work.stations)) {
      if ((getv(s, 'Blueprints') || []).some((e) => e && e.RowName === recipeRow)) out.push(sn);
    }
    return out;
  }

  const OPS = {
    cloneItem(op) {
      const srcQ = pick(op, ['source', 'from', 'of', 'item', 'row']);
      if (srcQ === undefined) throw new PlanError('cloneItem needs "source" (item name or row).');
      const src = resolveItemRow(srcQ);
      const srcRow = work.items[src];
      const explicit = pick(op, ['newRow', 'newId', 'rowName', 'as', 'id']);
      let nid = explicit
        ? sanitizeRow(explicit, src + '_Variant')
        : uniqueRow(work, 'items', sanitizeRow(src + '_Variant', 'Item_Variant'));
      if (explicit && work.items[nid]) throw new PlanError('Item row "' + nid + '" already exists. Pick another newRow.');
      const row = clone(srcRow);
      const h = getv(row, 'ItemHandle');
      if (h) h.RowName = nid; else warnings.push('Item ' + src + ' has no ItemHandle field; cloned row handle not updated.');
      const baseName = txt(getv(row, 'Name'));
      const newName = op.name != null ? String(op.name) : baseName + ' (variant)';
      const nm = getv(row, 'Name');
      if (nm && typeof nm === 'object') { setText(row, 'Name', newName); nm.Key = hex32(); }
      else if (nm === undefined) warnings.push('Item ' + src + ' has no Name field.');
      if (op.description != null) {
        const d = getv(row, 'Description');
        if (d && typeof d === 'object') { setText(row, 'Description', String(op.description)); d.Key = hex32(); }
        else warnings.push('Item ' + src + ' has no Description field.');
      }
      work.items[nid] = row;
      ADDED_BASE.items[nid] = src;
      lastItemRow = nid;
      actions.push('Clone item ' + src + ' ("' + baseName + '") -> ' + nid + ' ("' + newName + '")');
      return { table: 'items', row: nid };
    },

    setItemField(op) {
      const target = targetItem(op);
      const r = work.items[target];
      const rawField = pick(op, ['field', 'property', 'key', 'stat', 'what']);
      const spec = ITEM_FIELDS[normField(rawField)];
      if (!spec) throw new PlanError('Unknown item field "' + (rawField || '') + '". Use: name, description, maxDurability, maxStack, maxCharges, weight, barter.');
      const rawVal = pick(op, ['value', 'to', 'amount']);
      if (spec.type === 'text') {
        const k = findKey(r, spec.field);
        if (!k) throw new PlanError('Item ' + target + ' has no ' + spec.field + ' field.');
        const s = String(rawVal == null ? '' : rawVal);
        const old = txt(getv(r, spec.field));
        setText(r, spec.field, s);
        actions.push('Set ' + spec.field + ' on ' + target + ': "' + old + '" -> "' + s + '"');
      } else if (spec.type === 'barter') {
        const cv = getv(r, 'CostValue');
        const k = cv && findKey(cv, 'BarterValue');
        if (!k) throw new PlanError('Item ' + target + ' has no CostValue.BarterValue field.');
        const n = toNumber(rawVal, 'barter value');
        const old = cv[k];
        cv[k] = n;
        actions.push('Set barter value on ' + target + ': ' + old + ' -> ' + n);
      } else {
        const k = findKey(r, spec.field);
        if (!k) throw new PlanError('Item ' + target + ' has no ' + spec.field + ' field.');
        let n = toNumber(rawVal, spec.field);
        if (spec.type === 'int') n = Math.round(n);
        if (spec.min != null) n = Math.max(spec.min, n);
        const old = r[k];
        r[k] = n;
        actions.push('Set ' + spec.field + ' on ' + target + ': ' + old + ' -> ' + n);
      }
    },

    setAttr(op) {
      const target = targetItem(op);
      const row = work.items[target];
      const q = pick(op, ['attr', 'attribute', 'tag', 'stat', 'name', 'field']);
      if (q === undefined) throw new PlanError('setAttr needs "attr" (e.g. "Base.Damage").');
      const value = toNumber(pick(op, ['value', 'to', 'amount']), 'attribute value');
      let tag;
      try {
        tag = resolveOne('attribute', q, attrEntries(D, row ? work.items[target] : null));
      } catch (err) {
        if (err instanceof PlanError && err.code === 'no_match' && /^EasyRPG\.Attributes\./i.test(String(q).trim())) {
          tag = String(q).trim();
          warnings.push('Attribute "' + q + '" is not in DT_Attributes; using the literal tag.');
        } else throw err;
      }
      let arr = getv(row, 'EquipmentAttributes');
      if (!arr) {
        const k = findKey(row, 'EquipmentAttributes') || fieldKeyFromAny(Object.values(D.items), 'EquipmentAttributes');
        if (!k) throw new PlanError('Item ' + target + ' has no EquipmentAttributes field.');
        row[k] = [];
        arr = row[k];
      }
      let entry = null;
      for (const a of arr) {
        const tn = getv(getv(a, 'GameplayTag') || {}, 'TagName');
        if (tn === tag || low(tn) === low(tag)) { entry = a; break; }
      }
      const short = attrShort(tag);
      if (entry) {
        const vk = findKey(entry, 'Value');
        if (!vk) throw new PlanError('Attribute entry in ' + target + ' has no Value field.');
        const old = entry[vk];
        entry[vk] = value;
        actions.push('Set attribute ' + short + ' on ' + target + ': ' + old + ' -> ' + value);
      } else {
        const tpl = attrTemplateKeys(D);
        arr.push({ [tpl.tagKey]: { [tpl.tagNameKey]: tag }, [tpl.valKey]: value });
        actions.push('Add attribute ' + short + ' on ' + target + ' = ' + value);
      }
    },

    cloneRecipe(op) {
      const srcQ = pick(op, ['source', 'from', 'of', 'recipe', 'row']);
      if (srcQ === undefined) throw new PlanError('cloneRecipe needs "source" (recipe name or the item it makes).');
      const src = resolveRecipeRow(srcQ);
      const base = work.recipes[src];
      const explicit = pick(op, ['newRow', 'newId', 'rowName', 'as', 'id']);
      let nid = explicit
        ? sanitizeRow(explicit, src + '_Variant')
        : uniqueRow(work, 'recipes', sanitizeRow(src + '_Variant', 'Recipe_Variant'));
      if (explicit && work.recipes[nid]) throw new PlanError('Recipe row "' + nid + '" already exists. Pick another newRow.');

      const baseResults = getv(base, 'ResultItems') || [];
      const baseResultRow = (getv(baseResults[0] || {}, 'ItemHandle') || {}).RowName || null;
      const r = clone(base);
      const idKey = findKey(r, 'ID');
      if (idKey) r[idKey] = nid; else warnings.push('Source recipe ' + src + ' has no ID field; cloned recipe ID not set.');

      const resultQ = pick(op, ['resultItem', 'result', 'resultItemRow', 'produces', 'item']);
      let newResultRow = null;
      const results = getv(r, 'ResultItems') || [];
      if (resultQ !== undefined) {
        const qs = String(resultQ).trim();
        let rr;
        if (isNewToken(qs)) {
          if (!lastItemRow) throw new PlanError('cloneRecipe resultItem "' + resultQ + '" but no copied item exists yet — run cloneItem first.');
          rr = lastItemRow;
        } else rr = resolveItemRow(qs);
        if (!results.length) throw new PlanError('Source recipe ' + src + ' has no ResultItems entry to retarget.');
        const hk = findKey(results[0], 'ItemHandle');
        if (!hk) throw new PlanError('ResultItems entry in ' + src + ' has no ItemHandle field.');
        results[0][hk].RowName = rr;
        newResultRow = rr;
      }

      let newName;
      if (op.name != null) newName = String(op.name);
      else if (newResultRow && newResultRow !== baseResultRow && work.items[newResultRow]) newName = txt(getv(work.items[newResultRow], 'Name'))
        || txt(getv(base, 'Name')) + ' (variant)';
      else newName = txt(getv(base, 'Name')) + ' (variant)';
      const nm = getv(r, 'Name');
      if (nm && typeof nm === 'object') { setText(r, 'Name', newName); nm.Key = hex32(); }
      else if (nm === undefined) warnings.push('Source recipe ' + src + ' has no Name field.');
      if (op.description != null) {
        const d = getv(r, 'Description');
        if (d && typeof d === 'object') { setText(r, 'Description', String(op.description)); d.Key = hex32(); }
        else warnings.push('Source recipe ' + src + ' has no Description field.');
      }

      work.recipes[nid] = r;
      ADDED_BASE.recipes[nid] = src;
      lastRecipeRow = nid;
      const costNote = (getv(r, 'RequiredItems') || []).length + ' required items, ' + getv(r, 'RequiredTime') + 's, ' + getv(r, 'Experience') + ' XP (from ' + src + ')';
      actions.push('Clone recipe ' + src + ' ("' + txt(getv(base, 'Name')) + '") -> ' + nid + ' ("' + newName + '") keeping cost: ' + costNote);
      if (newResultRow) actions.push('Recipe ' + nid + ' now makes ' + newResultRow + ' ("' + txt(getv(work.items[newResultRow], 'Name')) + '")');

      const explicitStations = op.stations != null ? op.stations : (op.station != null ? op.station : null);
      if (explicitStations != null) {
        for (const sq of (Array.isArray(explicitStations) ? explicitStations : [explicitStations])) addRecipeToStation(resolveStationRow(sq), nid);
      } else if (op.addToStations !== false) {
        const list = stationsListing(src);
        if (list.length) for (const sn of list) addRecipeToStation(sn, nid);
        else warnings.push('Recipe ' + nid + ' is not listed in any station yet (source ' + src + ' is not in a crafting list). Add it with addToStation or "stations".');
      } else {
        warnings.push('addToStations=false: recipe ' + nid + ' will not appear at any station until added.');
      }
      return { table: 'recipes', row: nid };
    },

    setRecipeField(op) {
      const target = targetRecipe(op);
      const r = work.recipes[target];
      const rawField = pick(op, ['field', 'property', 'key', 'stat', 'what']);
      const spec = RECIPE_FIELDS[normField(rawField)];
      if (!spec) throw new PlanError('Unknown recipe field "' + (rawField || '') + '". Use: requiredTime, experience, name, description.');
      const rawVal = pick(op, ['value', 'to', 'amount']);
      if (spec.type === 'text') {
        const k = findKey(r, spec.field);
        if (!k) throw new PlanError('Recipe ' + target + ' has no ' + spec.field + ' field.');
        const old = txt(getv(r, spec.field));
        setText(r, spec.field, String(rawVal == null ? '' : rawVal));
        actions.push('Set ' + spec.field + ' on ' + target + ': "' + old + '" -> "' + String(rawVal) + '"');
      } else {
        const k = findKey(r, spec.field);
        if (!k) throw new PlanError('Recipe ' + target + ' has no ' + spec.field + ' field.');
        let n = toNumber(rawVal, spec.field);
        if (spec.min != null) n = Math.max(spec.min, n);
        const old = r[k];
        r[k] = n;
        actions.push('Set ' + spec.field + ' on ' + target + ': ' + old + ' -> ' + n);
      }
    },

    addToStation(op) {
      const rq = pick(op, ['recipe', 'blueprint', 'recipeRow', 'recipeId', 'source', 'name']);
      if (rq === undefined) throw new PlanError('addToStation needs "recipe".');
      const rr = resolveRecipeRow(rq);
      const sq = pick(op, ['station', 'stations', 'to', 'list', 'at']);
      if (sq === undefined) throw new PlanError('addToStation needs "station" (e.g. Workbench, Anvil, Furnace).');
      for (const s of (Array.isArray(sq) ? sq : [sq])) addRecipeToStation(resolveStationRow(s), rr);
    }
  };

  const ALIASES = {
    cloneitem: 'cloneItem', duplicateitem: 'cloneItem', copyitem: 'cloneItem', additem: 'cloneItem',
    setattr: 'setAttr', setattribute: 'setAttr', setequipmentattribute: 'setAttr', setequipmentattributes: 'setAttr',
    setitemfield: 'setItemField', setitemproperty: 'setItemField', setitemprop: 'setItemField',
    clonerecipe: 'cloneRecipe', duplicaterecipe: 'cloneRecipe', copyrecipe: 'cloneRecipe', addrecipe: 'cloneRecipe',
    setrecipefield: 'setRecipeField', setrecipeproperty: 'setRecipeField', setrecipeprop: 'setRecipeField',
    addtostation: 'addToStation', addstationrecipe: 'addToStation', addtocraftinglist: 'addToStation', addstation: 'addToStation'
  };

  function run(plan) {
    let ops = plan;
    if (plan && !Array.isArray(plan) && typeof plan === 'object') {
      if (Array.isArray(plan.ops)) ops = plan.ops;
      else if (Array.isArray(plan.operations)) ops = plan.operations;
      else if (Array.isArray(plan.plan)) ops = plan.plan;
      else if (plan.op) ops = [plan];
    }
    if (!Array.isArray(ops)) throw new PlanError('Plan must be a JSON array of ops (or { "ops": [...] }).');
    if (!ops.length) throw new PlanError('Plan is empty — nothing to do.');
    ops.forEach((raw, i) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new PlanError('Op #' + (i + 1) + ' is not an object.');
      const opName = raw.op || raw.action || raw.type;
      const key = normField(opName);
      const name = ALIASES[key];
      if (!name) throw new PlanError('Op #' + (i + 1) + ': unknown op "' + (opName || '') + '". Supported: cloneItem, setAttr, setItemField, cloneRecipe, setRecipeField, addToStation.');
      try {
        OPS[name](raw);
      } catch (err) {
        if (err instanceof PlanError) {
          err.message = 'Op #' + (i + 1) + ' (' + name + '): ' + err.message;
          err.opIndex = i;
          err.opName = name;
        }
        throw err;
      }
    });
    return { ops: ops.length, work, ADDED_BASE, actions, warnings };
  }

  return { run };
}

function applyPlan(plan, dataOrPath, state) {
  const D = dataOrPath && typeof dataOrPath === 'object' ? dataOrPath : loadData(dataOrPath);
  const session = createSession(D, state);
  const out = session.run(plan);
  const patch = buildPatch(D, out.work, out.ADDED_BASE);
  return {
    patch,
    counts: patchCounts(patch),
    actions: out.actions,
    warnings: out.warnings,
    ops: out.ops
  };
}

const api = {
  PlanError,
  PATCH_GAME,
  loadData,
  applyPlan,
  createSession,
  buildPatch,
  patchCounts,
  // exported for tests
  _internals: { resolveOne, itemEntries, recipeEntries, stationEntries, attrEntries, labelScore }
};
if (NODE) module.exports = api;
if (root && typeof window !== 'undefined' && root === window) root.WIPrompt = api;
})(typeof window !== 'undefined' ? window : globalThis);
