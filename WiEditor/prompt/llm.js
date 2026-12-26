'use strict';
/*
 * Tiny client for the local LM Studio / Bionic OpenAI-compatible server.
 * Turns a natural-language request into the JSON ops array understood by plan_lib.js.
 * No dependencies (Node 18+ global fetch).
 *
 * Default server: http://localhost:1235/v1/chat/completions (Bionic / LM Studio local server)
 */

const DEFAULT_URL = 'http://localhost:1235/v1/chat/completions';
// Model id served by your local LLM server — set this to the model you load in LM Studio / Bionic.
const DEFAULT_MODEL = 'your-local-model-name';

const SYSTEM_PROMPT = [
  'You convert a Wicked Island modding request into a JSON plan for the WiEditor prompt engine.',
  'Reply with ONLY one JSON array - no prose, no markdown fences, no comments.',
  '',
  'Each array element is an operation object with an "op" field:',
  '',
  '1. {"op":"cloneItem","source":"<item name or row>","newRow":"<optional new row name>","name":"<display name for the copy>","description":"<optional>"}',
  '   Copy an item. Later ops can refer to the copy as "@new", by its name, or by its newRow.',
  '2. {"op":"setAttr","item":"<item name/row or @new>","attr":"<attribute>","value":<number>}',
  '   Change (or add) an equipment attribute. attr can be "Base.Damage", "Base.CriticalChance", "Damage" or a full EasyRPG.Attributes.* tag.',
  '   Values are the raw stored numbers: damage 140, armor 0.04, crit chance 0.3 for 30%.',
  '3. {"op":"setItemField","item":"<item name/row or @new>","field":"maxDurability|maxStack|maxCharges|weight|barter|name|description","value":<number or text>}',
  '4. {"op":"cloneRecipe","source":"<recipe name, or the name of the item it makes>","newRow":"<optional recipe row>","name":"<optional recipe display name>","resultItem":"<new item made by the recipe, often @new>","stations":["<optional station>"]}',
  '   Copy a recipe, keeping the source recipe cost, required time and XP. By default the new recipe is added to the same crafting station(s) that list the source recipe; name "stations" to use different ones.',
  '5. {"op":"addToStation","recipe":"<recipe name/row>","station":"<station row, e.g. Workbench, Anvil, Furnace, ArmorBench>"}',
  '6. {"op":"setRecipeField","recipe":"<recipe>","field":"requiredTime|experience|name|description","value":<number or text>}',
  '',
  'Rules:',
  '- Use the names the user wrote; the engine resolves them against the game data and reports close matches if unsure.',
  '- "Make it craftable with the same cost as X" = cloneRecipe with source X and resultItem "@new". Do not rebuild costs by hand.',
  '- After cloneItem, use "item":"@new" for attribute/field changes on the copy.',
  '- Omit optional fields you do not need and keep the plan short.',
  '',
  'Example request: make a copy of Punisher, make it craftable with the same cost as the blacksteel greatsword and make the base damage 140',
  'Example reply:',
  '[{"op":"cloneItem","source":"Punisher","name":"Punisher (Variant)"},{"op":"setAttr","item":"@new","attr":"Base.Damage","value":140},{"op":"cloneRecipe","source":"Black steel Greatsword","resultItem":"@new"}]'
].join('\n');

function buildMessages(userPrompt) {
  return [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: String(userPrompt == null ? '' : userPrompt) }
  ];
}

function parseSlice(s) {
  const start = s.search(/[\[{]/);
  if (start < 0) return null;
  const open = s[start];
  const close = open === '[' ? ']' : '}';
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(s.slice(start, i + 1)); } catch (e) { return null; }
      }
    }
  }
  return null;
}

function extractJson(text) {
  let t = String(text == null ? '' : text);
  t = t.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/```(?:json)?/gi, '').trim();
  if (!t) throw new Error('LLM response was empty after removing thinking text / code fences.');
  try { return JSON.parse(t); } catch (e) { /* try slices below */ }
  let from = 0;
  for (let n = 0; n < 8; n++) {
    const idx = t.slice(from).search(/[\[{]/);
    if (idx < 0) break;
    const candidate = parseSlice(t.slice(from + idx));
    if (candidate) return candidate;
    from = from + idx + 1;
  }
  throw new Error('Could not find valid JSON in the LLM reply. Reply started with: ' + JSON.stringify(t.slice(0, 200)));
}

async function promptToPlan(userPrompt, opts) {
  opts = opts || {};
  const url = opts.url || DEFAULT_URL;
  const model = opts.model || DEFAULT_MODEL;
  const timeoutMs = opts.timeoutMs || 180000;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let raw;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        temperature: opts.temperature == null ? 0 : opts.temperature,
        max_tokens: opts.maxTokens || 800,
        stream: false,
        // Some local reasoning models "think" in reasoning_content by default (slow, or empty content);
        // asking for "none" makes them answer directly. Adjust or remove if your model does not accept it.
        reasoning_effort: opts.reasoningEffort == null ? 'none' : opts.reasoningEffort,
        messages: buildMessages(userPrompt)
      }),
      signal: ac.signal
    });
    raw = await res.text();
    if (!res.ok) throw new Error('LM Studio HTTP ' + res.status + ' from ' + url + ': ' + raw.slice(0, 300));
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error('Local AI request timed out after ' + Math.round(timeoutMs / 1000) + 's (' + url + '). Is Bionic / LM Studio running with a model loaded?');
    const cause = (err && err.cause && (err.cause.code || err.cause.message)) || (err && err.message) || String(err);
    throw new Error('Could not reach the local AI server at ' + url + ' (' + cause + '). Start Bionic / LM Studio, load the model, and make sure the local server is ON.');
  } finally {
    clearTimeout(timer);
  }
  let j;
  try { j = JSON.parse(raw); } catch (e) { throw new Error('Local AI server returned a non-JSON HTTP body: ' + raw.slice(0, 200)); }
  const msg = j && j.choices && j.choices[0] && j.choices[0].message;
  if (!msg) throw new Error('Local AI response has no choices[0].message: ' + raw.slice(0, 300));
  let content = msg.content;
  if (Array.isArray(content)) content = content.map((p) => (typeof p === 'string' ? p : (p && p.text) || '')).join('');
  if (!content && !msg.reasoning_content) throw new Error('The local AI model returned an empty answer. Try again, or check that the model is fully loaded in Bionic / LM Studio.');
  const plan = extractJson(content || msg.reasoning_content || '');
  return { plan, text: content, model, usage: j.usage || null };
}

module.exports = { DEFAULT_URL, DEFAULT_MODEL, SYSTEM_PROMPT, buildMessages, extractJson, promptToPlan };
