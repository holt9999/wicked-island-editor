#!/usr/bin/env node
'use strict';
/*
 * WiEditor prompt -> patch (CLI prototype).
 *
 *   node prompt/make_patch.js --prompt "make a copy of Punisher, make it craftable with the same cost as the blacksteel greatsword and make the base damage 140"
 *   node prompt/make_patch.js --plan prompt/example_punisher_plan.json --out prompt/out/example_punisher_patch.json
 *
 * The natural-language prompt is translated to a JSON plan by the local LM Studio / Bionic
 * server (localhost:1235), then the deterministic engine resolves names against data.js,
 * applies the ops in memory and exports a normal patch v2 (same format as Export Patch).
 * It never writes to the game folder; deploy with tools\install_wi_patch.ps1 yourself.
 */

const fs = require('fs');
const path = require('path');
const { applyPlan, PlanError } = require('./plan_lib');
const { promptToPlan, DEFAULT_MODEL, DEFAULT_URL } = require('./llm');

const USAGE = [
  'WiEditor prompt -> patch',
  '',
  'Usage:',
  '  node prompt/make_patch.js --prompt "<request>"',
  '  node prompt/make_patch.js --plan <plan.json> [--out <patch.json>]',
  '',
  'Options:',
  '  --prompt <text>      natural-language request (sent to the local LM Studio server)',
  '  --plan <file>        apply a plan JSON instead of calling the LLM',
  '  --out <file>         patch output (default prompt/out/prompt_patch.json)',
  '  --plan-out <file>    where the LLM plan is saved (default prompt/out/prompt_plan.json)',
  '  --model <id>         LM Studio model (default ' + DEFAULT_MODEL + ')',
  '  --url <url>          chat completions endpoint (default ' + DEFAULT_URL + ')',
  '  --timeout <seconds>  LLM timeout (default 180)',
  '  --dry                do not write files (print the summary only)',
  '  --json               print the patch JSON to stdout instead of the summary'
].join('\n');

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--dry') o.dry = true;
    else if (a === '--json') o.json = true;
    else if (a.startsWith('--')) {
      const k = a.slice(2);
      const v = argv[++i];
      if (v === undefined) throw new Error('Missing value for ' + a);
      o[k] = v;
    } else throw new Error('Unexpected argument: ' + a + ' (put quotes around the prompt text)');
  }
  return o;
}

function printPlanOps(plan) {
  const ops = Array.isArray(plan) ? plan : (plan && (plan.ops || plan.operations || plan.plan)) || [plan];
  console.log('Plan ops:');
  ops.forEach((op, i) => console.log('  ' + (i + 1) + '. ' + JSON.stringify(op)));
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help || (!o.prompt && !o.plan)) {
    console.log(USAGE);
    process.exitCode = o.help ? 0 : 1;
    return;
  }
  if (o.prompt && o.plan) throw new Error('Use either --prompt or --plan, not both.');

  let plan;
  let planNote;
  if (o.plan) {
    const planPath = path.resolve(o.plan);
    plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
    planNote = 'plan ' + planPath;
  } else {
    const timeoutSec = Number(o.timeout) || 180;
    const model = o.model || DEFAULT_MODEL;
    const url = o.url || DEFAULT_URL;
    console.log('[llm] asking ' + model + ' at ' + url + ' ...');
    const started = Date.now();
    const r = await promptToPlan(o.prompt, { model, url, timeoutMs: timeoutSec * 1000 });
    plan = r.plan;
    planNote = 'LLM plan (' + model + ', ' + ((Date.now() - started) / 1000).toFixed(1) + 's)';
    const planOut = path.resolve(o['plan-out'] || path.join(__dirname, 'out', 'prompt_plan.json'));
    if (o.dry) {
      printPlanOps(plan);
    } else {
      fs.mkdirSync(path.dirname(planOut), { recursive: true });
      fs.writeFileSync(planOut, JSON.stringify(plan, null, 2) + '\n');
      console.log('[llm] plan saved: ' + planOut);
    }
  }

  let result;
  try {
    result = applyPlan(plan);
  } catch (err) {
    if (err instanceof PlanError) {
      console.error('\nPlan failed: ' + err.message);
      if (err.candidates && err.candidates.length) console.error('Candidates: ' + err.candidates.join(', '));
      printPlanOps(plan);
      console.error('\nFix the plan text (or rerun the prompt) and try again.');
      process.exitCode = 1;
      return;
    }
    throw err;
  }

  const outPath = path.resolve(o.out || path.join(__dirname, 'out', 'prompt_patch.json'));
  if (!o.dry) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(result.patch, null, 2) + '\n');
  }

  if (o.json) {
    console.log(JSON.stringify(result.patch, null, 2));
  } else {
    console.log('\nSource: ' + planNote + ' — ' + result.ops + ' ops');
    console.log('\nChanges:');
    result.actions.forEach((a, i) => console.log('  ' + (i + 1) + '. ' + a));
    if (result.warnings.length) {
      console.log('\nWarnings:');
      result.warnings.forEach((w) => console.log('  ! ' + w));
    }
    console.log('\nPatch summary:');
    for (const [tn, c] of Object.entries(result.counts)) {
      console.log('  ' + tn.padEnd(18) + ' modified ' + c.modified + '   added ' + c.added + '   removed ' + c.removed);
    }
    if (o.dry) console.log('\nDry run: no files written.');
    else console.log('\nWrote patch: ' + outPath);
  }
  if (!o.dry) {
    console.log('\nNext step (not run automatically):');
    console.log('  powershell -NoProfile -ExecutionPolicy Bypass -File "' + path.join(__dirname, '..', 'tools', 'install_wi_patch.ps1') + '" -PatchPath "' + outPath + '"');
  }
}

main().catch((err) => {
  console.error('ERROR: ' + (err && err.message ? err.message : err));
  process.exit(1);
});
