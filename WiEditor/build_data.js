#!/usr/bin/env node
/*
 * build_data.js - bundles the FModel-exported DataTables into data.js for the offline editor.
 * Usage: node build_data.js --src "<your FModel export .../Blueprints/DataTables dir>" [--out <WiEditor dir>]
 * Re-run after exporting more tables from FModel. Only reads JSON, never touches game files.
 */
const fs = require('fs');
const path = require('path');

const DEFAULT_SRC = path.join(__dirname, 'Exports');
let src = process.env.WI_DATA_DIR || DEFAULT_SRC;
let outDir = __dirname;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--src') src = argv[++i];
  if (argv[i] === '--out') outDir = argv[++i];
}

const norm = n => String(n).replace(/_\d+_[0-9A-F]{32}$/, '');
const get = (o, n) => { for (const k of Object.keys(o || {})) if (norm(k) === n) return o[k]; };
const txt = v => (v && (v.SourceString || v.LocalizedString)) || '';

function loadRows(rel) {
  const f = path.join(src, rel);
  if (!fs.existsSync(f)) { console.warn('missing (skipped):', rel); return {}; }
  const a = JSON.parse(fs.readFileSync(f, 'utf8'));
  const t = Array.isArray(a) ? a[0] : a;
  return t.Rows || {};
}

const items = loadRows('DT_Items.json');
const recipes = loadRows('DT_Blueprints.json');
const stations = loadRows('DT_CraftingLists.json');
const loot = loadRows('DT_LootLists.json');

const rawAttrs = loadRows('DT_Attributes.json');
const attributes = Object.entries(rawAttrs).map(([row, r]) => ({
  tag: (get(r, 'Tag') || {}).TagName || row,
  name: txt(get(r, 'Name')),
  description: txt(get(r, 'Description')),
  valueType: get(r, 'ValueType') || '',
  visible: get(r, 'Visible') !== false,
  dependencies: (get(r, 'Dependencies') || []).map(d => ({
    tag: ((get(d, 'GameplayTag') || {}).TagName) || '',
    value: get(d, 'Value')
  }))
}));

const rawTags = loadRows('GameplayTags/DT_GameplayTags_Items.json');
const itemTags = Object.entries(rawTags).map(([row, r]) => get(r, 'Tag') || row);

const data = {
  meta: { generated: new Date().toISOString(), source: src, tables: { items: Object.keys(items).length, recipes: Object.keys(recipes).length, stations: Object.keys(stations).length, loot: Object.keys(loot).length, attributes: attributes.length, itemTags: itemTags.length } },
  items, recipes, stations, loot, attributes, itemTags
};

fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'data.js'), 'window.WI_DATA = ' + JSON.stringify(data) + ';\n', 'utf8');
console.log('wrote', path.join(outDir, 'data.js'), '|', JSON.stringify(data.meta.tables));
