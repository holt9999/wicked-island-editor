'use strict';
/*
 * WiEditor - Prompt tab UI (natural language -> patch-plan -> working copy).
 *
 * Loaded after app.js (same page, classic scripts share the global lexical scope):
 *   D, work, ADDED_BASE, clone, esc, updateDirty(), switchTab() come from app.js.
 *   window.WIPrompt comes from prompt/plan_lib.js.
 *
 * The browser only talks to the tiny local helper server (serve.js) at /api/prompt,
 * which forwards the sentence to the local Bionic / LM Studio model and returns a JSON plan.
 * The plan is applied atomically to the editor's working copy; nothing is written to disk
 * until the user clicks Export Patch.
 */
(function () {
  const EXAMPLES = [
    'make a copy of Punisher, make it craftable with the same cost as the blacksteel greatsword and make the base damage 140',
    'make a copy of the Steel Sword called Stormblade, give it 900 durability and 50 base damage',
    'copy the Punisher, make the copy craftable at the Anvil with the same cost as the Black steel Greatsword, and give it 160 damage, 40% crit chance and 800 durability'
  ];

  const state = { text: '', busy: false, result: null, error: null, plan: null, planNote: '' };
  let generation = 0;

  function cloneDeep(o) { return JSON.parse(JSON.stringify(o)); }

  function replaceKeys(target, src) {
    for (const k of Object.keys(target)) delete target[k];
    for (const k of Object.keys(src)) target[k] = src[k];
  }

  function renderPlanDetails() {
    if (!state.plan) return '';
    return '<details><summary>AI plan (' + esc(state.planNote || 'generated') + ')</summary>' +
      '<pre class="mono" style="white-space:pre-wrap;background:#12151a;padding:8px;border:1px solid var(--line);border-radius:4px;overflow:auto">' +
      esc(JSON.stringify(state.plan, null, 2)) + '</pre></details>';
  }

  function renderResult() {
    const r = state.result;
    if (!r) return '';
    let h = '<div style="margin-top:16px;border-top:1px solid var(--line);padding-top:10px">';
    h += '<h3 style="margin:0 0 6px">Applied to working copy</h3>';
    h += '<ol style="margin:6px 0;padding-left:24px">' + r.actions.map((a) => '<li>' + esc(a) + '</li>').join('') + '</ol>';
    if (r.warnings && r.warnings.length) {
      h += '<div class="readonly-note" style="color:var(--warn)"><b>Warnings:</b><ul style="margin:4px 0;padding-left:20px">' +
        r.warnings.map((w) => '<li>' + esc(w) + '</li>').join('') + '</ul></div>';
    }
    const c = r.counts;
    h += '<div class="statusline">Pending patch now: <b>DT_Items</b> ' + c.DT_Items.modified + ' modified / ' + c.DT_Items.added + ' added' +
      ' &middot; <b>DT_Blueprints</b> ' + c.DT_Blueprints.modified + ' / ' + c.DT_Blueprints.added +
      ' &middot; <b>DT_CraftingLists</b> ' + c.DT_CraftingLists.modified + ' / ' + c.DT_CraftingLists.added +
      ' &middot; <b>DT_LootLists</b> ' + c.DT_LootLists.modified + ' / ' + c.DT_LootLists.added + '</div>';
    h += '<div style="margin-top:8px"><button class="primary" data-prompt-act="patch">Review &amp; export in Patch tab</button></div>';
    h += '</div>';
    return h;
  }

  function renderPrompt() {
    const app = document.getElementById('app');
    if (!app) return;
    const fileMode = location.protocol === 'file:';
    const busy = state.busy;
    let h = '<div class="editor"><h2 style="margin-top:0">Prompt (AI)</h2>';
    h += '<div class="readonly-note">Describe your change in plain English. The local AI model (Bionic / LM Studio, running on this PC only) turns it into a strict edit plan, and this editor applies it to your working copy. ' +
      'Nothing is sent to the internet and nothing is written to game files until you click <b>Export Patch</b>.</div>';

    if (fileMode) {
      h += '<div class="readonly-note" style="color:var(--warn);border:1px solid #6a541f;border-radius:4px;padding:8px"><b>This page was opened directly from disk.</b> ' +
        'The prompt box needs the tiny local helper server. Close this tab and double-click <b>Ask WiEditor.bat</b> (or run <span class="mono">node serve.js</span> and open ' +
        '<span class="mono">http://localhost:8787</span>). Everything else in the editor works here as usual.</div>';
    }

    h += '<div style="margin-top:10px"><div class="info" style="margin-bottom:4px"><b>What should change?</b> &nbsp;<span class="muted">Ctrl+Enter sends</span></div>';
    h += '<textarea id="prompt-text" rows="3" placeholder="e.g. ' + esc(EXAMPLES[0]) + '"' + (busy ? ' disabled' : '') + '>' + esc(state.text) + '</textarea></div>';
    h += '<div style="display:flex;gap:8px;align-items:center;margin-top:8px;flex-wrap:wrap">' +
      '<button id="prompt-run" class="primary" data-prompt-act="run"' + (busy || fileMode ? ' disabled' : '') + '>' + (busy ? 'Asking the local model...' : 'Apply prompt') + '</button>' +
      '<button data-prompt-act="clear"' + (busy ? ' disabled' : '') + '>Clear</button>' +
      '<span class="muted" id="prompt-status">' + (busy ? 'Usually takes 5–20 seconds. Results go into your working copy, not game files.' : 'Review the change list, then export from the Patch tab.') + '</span></div>';

    h += '<div style="margin-top:10px" class="muted">Examples: ' +
      EXAMPLES.map((ex, i) => '<button class="small" data-prompt-act="example" data-idx="' + i + '" style="margin:2px 4px 2px 0">' + esc(ex.length > 52 ? ex.slice(0, 49) + '...' : ex) + '</button>').join('') +
      '</div>';

    if (state.error) {
      h += '<div style="margin-top:14px;border:1px solid #6a2e2e;border-radius:4px;padding:8px;color:#f0b0b0"><b>Could not apply:</b> ' + esc(state.error) + '</div>';
    }
    h += renderResult();
    h += renderPlanDetails();
    h += '</div>';
    app.innerHTML = h;
  }

  async function runPrompt() {
    if (state.busy) return;
    const ta = document.getElementById('prompt-text');
    const text = String(ta ? ta.value : state.text || '').trim();
    state.text = text;
    if (!text) { state.error = 'Type what you want to change first, or click an example.'; state.result = null; renderPrompt(); return; }
    if (location.protocol === 'file:') {
      state.error = 'This page was opened directly from disk. Double-click Ask WiEditor.bat (or run "node serve.js" and open http://localhost:8787) to use the prompt box.';
      state.result = null; renderPrompt(); return;
    }
    const P = window.WIPrompt;
    if (!P || typeof P.createSession !== 'function') {
      state.error = 'Prompt engine not loaded (prompt/plan_lib.js missing or broken).';
      state.result = null; renderPrompt(); return;
    }

    const myGen = generation;
    state.busy = true; state.error = null; state.result = null; state.plan = null; state.planNote = '';
    renderPrompt();

    try {
      const res = await fetch('/api/prompt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: text })
      });
      let j = null;
      try { j = await res.json(); } catch (e) { /* handled below */ }
      if (myGen !== generation) return;
      if (!j) throw new Error('The helper server answered with HTTP ' + res.status + ' (not JSON). Restart Ask WiEditor.bat so serve.js is current.');
      if (!res.ok || !j.ok) throw new Error(j.error || ('The helper server answered HTTP ' + res.status + '.'));
      state.plan = j.plan;
      state.planNote = (j.model || 'local model') + (j.seconds != null ? ', ' + j.seconds + 's' : '');

      // Apply atomically on a snapshot first; commit in place only if every op succeeds.
      const tmp = { work: cloneDeep(work), ADDED_BASE: cloneDeep(ADDED_BASE), actions: [], warnings: [] };
      const session = P.createSession(D, tmp);
      const out = session.run(state.plan);
      replaceKeys(work.items, tmp.work.items);
      replaceKeys(work.recipes, tmp.work.recipes);
      replaceKeys(work.stations, tmp.work.stations);
      replaceKeys(work.loot, tmp.work.loot);
      replaceKeys(ADDED_BASE.items, tmp.ADDED_BASE.items);
      replaceKeys(ADDED_BASE.recipes, tmp.ADDED_BASE.recipes);
      replaceKeys(ADDED_BASE.stations, tmp.ADDED_BASE.stations);
      replaceKeys(ADDED_BASE.loot, tmp.ADDED_BASE.loot);

      const counts = P.patchCounts(P.buildPatch(D, work, ADDED_BASE));
      state.result = { actions: out.actions, warnings: out.warnings, ops: out.ops, counts };
      state.error = null;
      if (typeof updateDirty === 'function') updateDirty();
    } catch (err) {
      if (myGen !== generation) return;
      state.result = null;
      let msg = (err && err.message) ? err.message : String(err);
      if (err && err.candidates && err.candidates.length && !/Candidates/i.test(msg)) msg += ' Candidates: ' + err.candidates.join(', ');
      state.error = msg;
    } finally {
      if (myGen === generation) { state.busy = false; renderPrompt(); }
    }
  }

  window.renderPrompt = renderPrompt;
  window.resetPromptUi = function () {
    generation++;
    state.busy = false; state.result = null; state.error = null; state.plan = null; state.planNote = '';
  };

  document.addEventListener('input', (e) => {
    if (e.target && e.target.id === 'prompt-text') state.text = e.target.value;
  });
  document.addEventListener('keydown', (e) => {
    if (e.target && e.target.id === 'prompt-text' && (e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      runPrompt();
    }
  });
  document.addEventListener('click', (e) => {
    const el = e.target && e.target.closest ? e.target.closest('[data-prompt-act]') : null;
    if (!el) return;
    const act = el.dataset.promptAct;
    if (act === 'run') { e.preventDefault(); runPrompt(); }
    else if (act === 'clear') {
      state.text = ''; state.error = null; state.result = null; state.plan = null; state.planNote = '';
      if (typeof ui !== 'undefined' && ui.tab === 'prompt') renderPrompt();
    } else if (act === 'example') {
      const i = Number(el.dataset.idx) || 0;
      state.text = EXAMPLES[i] || '';
      state.error = null;
      if (typeof ui !== 'undefined' && ui.tab === 'prompt') renderPrompt();
    } else if (act === 'patch') {
      if (typeof switchTab === 'function') switchTab('patch');
    }
  });
})();
