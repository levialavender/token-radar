// Token Radar v2 — Offline Dark Radar Terminal Dashboard.
// Reads window.RADAR (emitted by main.ts from snapshot.json) with zero network requests and zero
// external dependencies. All dynamic text binds via textContent to prevent HTML injection.
(() => {
  'use strict';

  const DATA = window.RADAR;
  if (!DATA || !Array.isArray(DATA.rows)) return;

  const app = document.getElementById('app');
  const svgAnchor = document.getElementById('svg-ns');
  const SVG_NS = svgAnchor ? svgAnchor.namespaceURI : null;
  const M = DATA.model;

  const state = {
    view: 'board', q: '', category: 'all', chain: 'all', wlOnly: false, minTvl: 0,
    sort: 'rank', dir: 1, selected: null, liveQ: '', liveCat: 'all', liveSort: 'mcap', liveDir: -1,
    sandbox: { baseScale: 1.0, growthWeight: M.growth_weight, useLaunchLikelihood: true },
  };

  // Formatters & safe DOM builders
  const usdFmt = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 0 });
  const fmtUsd = (n) => {
    if (n === null || n === undefined || !isFinite(n)) return 'n/a';
    const a = Math.abs(n);
    if (a >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
    if (a >= 1e6) return `$${(n / 1e6).toFixed(1)}M`;
    if (a >= 1e3) return `$${Math.round(n / 1e3)}K`;
    return usdFmt.format(n);
  };
  const fmtPct = (n) => (n === null || n === undefined || !isFinite(n)) ? 'n/a' : `${n > 0 ? '+' : ''}${n.toFixed(1)}%`;
  const fmtAge = (d) => (d === null || d === undefined) ? 'unknown' : d >= 730 ? `${(d / 365).toFixed(1)}y` : d >= 60 ? `${Math.round(d / 30.4)}m` : `${Math.max(0, Math.round(d))}d`;
  const fmtMult = (x) => (x === null || x === undefined || !isFinite(x)) ? 'n/a' : `${x.toFixed(3)}x`;
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

  function el(tag, attrs, ...kids) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const k of Object.keys(attrs)) {
        const v = attrs[k];
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = v;
        else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
        else node.setAttribute(k, v === true ? '' : String(v));
      }
    }
    for (const c of kids) {
      if (c === null || c === undefined || c === false) continue;
      if (Array.isArray(c)) c.forEach((x) => x && node.appendChild(x));
      else node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    }
    return node;
  }
  const tx = (tag, cls, text) => el(tag, cls ? { class: cls, text } : { text });
  const sp = (cls, text) => tx('span', cls, text);
  const td = (cls, text) => tx('td', cls, text);
  const th = (cls, text) => tx('th', cls, text);
  const box = (cls, ...kids) => el('div', cls ? { class: cls } : null, ...kids);
  const opt = (value, text, selected) => el('option', { value, text, selected });
  const field = (id, label, ctrl) => box('field', el('label', { for: id, text: label }), ctrl);
  const btn = (cls, text, onclick, extra) => el('button', { type: 'button', class: cls, text, onclick, ...extra });
  function svgEl(tag, attrs, text) {
    const node = SVG_NS ? document.createElementNS(SVG_NS, tag) : document.createElement(tag);
    if (attrs) for (const k of Object.keys(attrs)) if (attrs[k] !== null && attrs[k] !== undefined) node.setAttribute(k, String(attrs[k]));
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  // Value Model (exact client-side mirror of lib/model.ts for verification + live Sandbox)
  function computeGrowthMultiplier(c7, gw) {
    if (c7 === null || c7 === undefined || !isFinite(c7)) return 1.0;
    return 1 + gw * Math.tanh(clamp(c7, M.growth_floor, M.growth_cap) / M.growth_scale);
  }
  function computeMaturityMultiplier(age) {
    if (age === null || age === undefined) return M.maturity_unknown;
    if (age < M.maturity_peak_start_days) {
      return M.maturity_young_floor + (Math.max(0, age) / M.maturity_peak_start_days) * (M.maturity_peak - M.maturity_young_floor);
    }
    if (age <= M.maturity_peak_end_days) return M.maturity_peak;
    const decay = ((age - M.maturity_peak_end_days) / M.maturity_decay_span_days) * (M.maturity_peak - M.maturity_old_floor);
    return Math.max(M.maturity_old_floor, M.maturity_peak - decay);
  }
  function computeBreadthMultiplier(chains) {
    return Math.min(M.breadth_cap, 1 + M.breadth_step * (Math.log(Math.max(1, chains ? chains.length : 1)) / Math.LN2));
  }
  function computeImpliedValue(row, sb) {
    const catMult = row.model.category_multiple;
    const lp = sb.useLaunchLikelihood ? row.launch_likelihood : 1.0;
    const gm = computeGrowthMultiplier(row.change_7d, sb.growthWeight);
    const mm = computeMaturityMultiplier(row.age_days);
    const bm = computeBreadthMultiplier(row.chains);
    const implied = Math.max(1, Math.round(row.tvl_usd * catMult * sb.baseScale * lp * gm * mm * bm));
    return { implied, effective: implied / row.tvl_usd, catMult, lp, gm, mm, bm };
  }
  const isSandboxModified = () =>
    Math.abs(state.sandbox.baseScale - 1.0) > 1e-6 ||
    Math.abs(state.sandbox.growthWeight - M.growth_weight) > 1e-6 ||
    !state.sandbox.useLaunchLikelihood;

  function evaluateBoard() {
    const mod = isSandboxModified();
    const items = DATA.rows.map((r) => {
      const calc = computeImpliedValue(r, state.sandbox);
      return {
        ...r, category: r.category || 'Other', chains: r.chains || [], flags: r.flags || [], farm_steps: r.farm_steps || [],
        launch_likelihood: calc.lp, canonical_rank: r.rank, canonical_implied: r.implied_value_usd,
        implied_value_usd: mod ? calc.implied : r.implied_value_usd,
        implied_multiple: mod ? calc.effective : r.implied_multiple, calc,
      };
    });
    if (mod) items.sort((a, b) => b.implied_value_usd - a.implied_value_usd || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
    let shifts = 0;
    items.forEach((it, i) => {
      it.rank = mod ? i + 1 : it.canonical_rank;
      it.rank_delta = it.canonical_rank - it.rank;
      if (it.rank_delta !== 0) shifts++;
    });
    return { items, modified: mod, shifts };
  }

  const canonicalParityCount = DATA.rows.filter(
    (r) => computeImpliedValue(r, { baseScale: 1.0, growthWeight: M.growth_weight, useLaunchLikelihood: true }).implied === r.implied_value_usd,
  ).length;

  // Farm plan parser
  const PHASES = ['Wallet & Sybil Hygiene', 'Core Deployment', 'Weekly Cadence', 'Snapshot Hold Window', 'Points & Claim Hygiene', 'Farm Log & Exit Rule', 'Risk & Dilution Check'];
  const capitalTierFor = (tvl) => tvl >= 1e9 ? 500 : tvl >= 250e6 ? 300 : tvl >= 50e6 ? 200 : tvl >= 15e6 ? 100 : 50;
  const holdDaysFor = (age) => (age === null || age === undefined) ? 45 : age < 180 ? 75 : age <= 730 ? 50 : 35;

  function parseFarmSteps(row) {
    return (row.farm_steps || []).map((s, i) => {
      const cAt = s.indexOf(' Cost: '), tAt = s.indexOf(' Time: ');
      return {
        phase: PHASES[i] || `Step ${i + 1}`,
        action: cAt >= 0 ? s.slice(0, cAt) : s,
        cost: cAt >= 0 ? s.slice(cAt + 7, tAt >= 0 ? tAt : s.length).replace(/\.$/, '') : '',
        time: tAt >= 0 ? s.slice(tAt + 7).replace(/\.$/, '') : '',
        isRisk: i === 6,
      };
    });
  }

  // URL hash & filters
  function readHash() {
    const p = new URLSearchParams(window.location.hash.replace(/^#/, ''));
    const v = p.get('v');
    if (v === 'board' || v === 'live' || v === 'methodology') state.view = v;
    if (p.get('q') !== null) state.q = p.get('q');
    if (p.get('category')) state.category = p.get('category');
    if (p.get('chain')) state.chain = p.get('chain');
    state.wlOnly = p.get('wl') === '1';
    const mt = Number(p.get('mintvl') || 0);
    state.minTvl = isFinite(mt) && mt >= 0 ? mt : 0;
    if (p.get('sort')) state.sort = p.get('sort');
    if (p.get('dir') === '1' || p.get('dir') === '-1') state.dir = Number(p.get('dir'));
    state.selected = p.get('p') || null;
  }

  function writeHash() {
    const p = new URLSearchParams();
    if (state.view !== 'board') p.set('v', state.view);
    if (state.q) p.set('q', state.q);
    if (state.category !== 'all') p.set('category', state.category);
    if (state.chain !== 'all') p.set('chain', state.chain);
    if (state.wlOnly) p.set('wl', '1');
    if (state.minTvl > 0) p.set('mintvl', String(state.minTvl));
    if (state.sort !== 'rank') { p.set('sort', state.sort); p.set('dir', String(state.dir)); }
    if (state.selected) p.set('p', state.selected);
    const next = p.toString();
    window.history.replaceState(null, '', next ? `#${next}` : window.location.pathname + window.location.search);
  }

  const hasActiveFilters = () => Boolean(state.q.trim() || state.category !== 'all' || state.chain !== 'all' || state.wlOnly || state.minTvl > 0);
  function clearFilters() { Object.assign(state, { q: '', category: 'all', chain: 'all', wlOnly: false, minTvl: 0 }); writeHash(); render(); }

  function filterBoard(items) {
    const q = state.q.trim().toLowerCase();
    return items.filter((r) =>
      (!state.wlOnly || r.watchlist) &&
      (state.category === 'all' || r.category === state.category) &&
      (state.chain === 'all' || r.chains.includes(state.chain)) &&
      (state.minTvl <= 0 || r.tvl_usd >= state.minTvl) &&
      (!q || [r.name, r.slug, r.category, r.chains.join(' '), r.thesis].join(' ').toLowerCase().includes(q)),
    );
  }

  function sortBoard(items) {
    const k = state.sort, dir = state.dir, gr = { A: 3, B: 2, C: 1 };
    const val = (r) => k === 'name' ? r.name.toLowerCase() : k === 'implied' ? r.implied_value_usd : k === 'tvl' ? r.tvl_usd : k === 'growth' ? (r.change_7d === null ? -1e9 : r.change_7d) : k === 'age' ? (r.age_days === null ? -1 : r.age_days) : k === 'likelihood' ? r.launch_likelihood : k === 'grade' ? r.evidence_score * 10 + (gr[r.confidence] || 0) : r.rank;
    return items.slice().sort((a, b) => {
      const av = val(a), bv = val(b);
      return av < bv ? -dir : av > bv ? dir : (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);
    });
  }

  // Header, KPIs & Top 5 Picks
  function renderTopbar() {
    const navBtn = (id, label, cnt) => el('button', {
      type: 'button', 'aria-pressed': state.view === id ? 'true' : 'false',
      onclick: () => { state.view = id; writeHash(); render(); },
    }, label, cnt !== null ? sp('nav-count', String(cnt)) : null);

    return el('header', { class: 'topbar' }, box('topbar-in',
      box('brand', el('span', { class: 'radar-mark', 'aria-hidden': 'true' }),
        box(null, tx('div', 'brand-title', `Token Radar // ${DATA.model_version}`), tx('div', 'brand-sub', 'Empirical pre-token valuation & farm terminal')),
      ),
      el('nav', { class: 'nav-tabs', 'aria-label': 'Radar views' },
        navBtn('board', 'Pre-Token Board', DATA.board_size),
        navBtn('live', 'Live Comparables', DATA.live_size),
        navBtn('methodology', 'Methodology & Charts', null),
      ),
      box('meta-chips', sp('chip', `AS OF ${DATA.as_of}`), sp('chip live-dot', `WATCHLIST ${DATA.watchlist_size}/${DATA.watchlist_size}`)),
    ));
  }

  function renderKpis(ev) {
    const top10 = ev.items.slice(0, 10).reduce((s, r) => s + r.implied_value_usd, 0);
    const total = ev.items.reduce((s, r) => s + r.implied_value_usd, 0);
    const kpi = (l, v, s, ac) => box('kpi card', sp('kpi-label', l), tx('b', ac ? 'kpi-val accent' : 'kpi-val', v), sp('kpi-sub', s));
    return el('section', { class: 'kpi-grid', 'aria-label': 'Headline stats' },
      kpi('Protocols Scanned', String(DATA.total_protocols_scanned), `${DATA.live_total_size} live token · ${DATA.total_protocols_scanned - DATA.live_total_size} pre-token`, false),
      kpi('Watchlist Covered', `${DATA.watchlist_size} / ${DATA.watchlist_size}`, `100% floor >= ${fmtUsd(DATA.floor_usd)} TVL`, true),
      kpi('Ranked Pre-Token Board', String(DATA.board_size), `${DATA.watchlist_size} watchlist + ${DATA.early_size} early (<$50M)`, false),
      kpi(ev.modified ? 'Top-10 Implied (Sandbox)' : 'Top-10 Implied Value', fmtUsd(top10), `${fmtUsd(total)} board total · ${DATA.global_median_multiple.toFixed(3)}x med`, true),
    );
  }

  function renderTopPicks(ev) {
    return el('section', { 'aria-label': 'Top 5 picks' },
      box('sec-head',
        tx('h2', 'sec-title', ev.modified ? 'Top 5 Picks (Sandbox Re-Ranked)' : 'Top 5 Pre-Token Picks'),
        sp('sec-note', 'Click any card for model breakdown, live comparables & 7-step farm plan'),
      ),
      box('picks-grid', ev.items.slice(0, 5).map((r) => {
        const gCls = r.change_7d === null ? 'muted' : r.change_7d >= 0 ? 'pos' : 'neg';
        return el('button', { type: 'button', class: 'pick-card card', onclick: () => openDetail(r.slug) },
          box('pick-top', sp('pick-rank', `#${r.rank}`), box('row-flex',
            r.rank_delta !== 0 ? sp(`badge ${r.rank_delta > 0 ? 'delta-up' : 'delta-dn'}`, `${r.rank_delta > 0 ? '+' : ''}${r.rank_delta}`) : null,
            sp(`badge ${r.watchlist ? 'wl' : 'early'}`, r.watchlist ? 'WL' : 'EARLY'),
            sp(`badge grade-${r.confidence}`, r.confidence),
          )),
          box(null, tx('div', 'pick-name', r.name), tx('div', 'pick-cat', `${r.category} · ${r.chains[0] || 'Multi'}${r.chains.length > 1 ? ` +${r.chains.length - 1}` : ''}`)),
          box('pick-val-row', sp('pick-val', fmtUsd(r.implied_value_usd)), sp('pick-mult', `${(r.implied_multiple * 100).toFixed(1)}% TVL`)),
          box('pick-metrics',
            box('pick-m', sp(null, 'TVL'), tx('b', null, fmtUsd(r.tvl_usd))),
            box('pick-m', sp(null, '7d'), tx('b', gCls, fmtPct(r.change_7d))),
            box('pick-m', sp(null, 'Launch'), tx('b', null, `${Math.round(r.launch_likelihood * 100)}%`)),
          ),
          tx('p', 'pick-thesis', r.thesis),
        );
      })),
    );
  }

  // Sandbox, filters & board table
  function renderSandbox(ev) {
    const sScale = el('input', { type: 'range', min: '0.5', max: '2.0', step: '0.05', value: String(state.sandbox.baseScale), 'aria-label': 'Base multiple scale' });
    sScale.addEventListener('input', () => { state.sandbox.baseScale = Number(sScale.value); render(); });
    const sGrowth = el('input', { type: 'range', min: '0', max: '0.6', step: '0.05', value: String(state.sandbox.growthWeight), 'aria-label': '7d growth weight' });
    sGrowth.addEventListener('input', () => { state.sandbox.growthWeight = Number(sGrowth.value); render(); });

    return el('section', { class: `sandbox card${ev.modified ? ' active' : ''}`, 'aria-label': 'Model sandbox' },
      box('sandbox-head', sp('sandbox-title', 'Model Sandbox'),
        ev.modified ? sp('badge flag', `Live simulation · ${ev.shifts} rank shifts (board.json canonical)`) : sp('badge wl', `Canonical · ${canonicalParityCount}/${DATA.board_size} verified`),
      ),
      box('sandbox-controls',
        el('label', { class: 'slider-field' }, 'Multiple Scale', sScale, sp('slider-val', `${state.sandbox.baseScale.toFixed(2)}x`)),
        el('label', { class: 'slider-field' }, '7d Growth Wt', sGrowth, sp('slider-val', state.sandbox.growthWeight.toFixed(2))),
        btn('btn sm', `Launch Likelihood: ${state.sandbox.useLaunchLikelihood ? 'ON' : 'OFF'}`, () => { state.sandbox.useLaunchLikelihood = !state.sandbox.useLaunchLikelihood; render(); }, { 'aria-pressed': String(state.sandbox.useLaunchLikelihood) }),
        ev.modified ? btn('btn sm ghost', 'Reset Canonical', () => { state.sandbox = { baseScale: 1.0, growthWeight: M.growth_weight, useLaunchLikelihood: true }; render(); }) : null,
      ),
    );
  }

  function renderControls(filtered) {
    const catC = {}, chC = {};
    DATA.rows.forEach((r) => {
      const c = r.category || 'Other';
      catC[c] = (catC[c] || 0) + 1;
      (r.chains || []).forEach((ch) => { chC[ch] = (chC[ch] || 0) + 1; });
    });
    const cats = Object.keys(catC).sort();
    const chains = Object.keys(chC).sort((a, b) => chC[b] - chC[a] || (a < b ? -1 : 1));

    const search = el('input', { type: 'search', id: 'f-search', value: state.q, placeholder: 'Search protocol, category, chain...', 'aria-label': 'Search protocols', oninput: (e) => { state.q = e.target.value; writeHash(); render(true); } });
    const catSel = el('select', { id: 'f-cat', 'aria-label': 'Category filter', onchange: (e) => { state.category = e.target.value; writeHash(); render(); } },
      opt('all', `All categories (${cats.length})`), cats.map((c) => opt(c, `${c} (${catC[c]})`, c === state.category)));
    const chSel = el('select', { id: 'f-chain', 'aria-label': 'Chain filter', onchange: (e) => { state.chain = e.target.value; writeHash(); render(); } },
      opt('all', `All chains (${chains.length})`), chains.map((ch) => opt(ch, `${ch} (${chC[ch]})`, ch === state.chain)));
    const tvlSel = el('select', { id: 'f-tvl', 'aria-label': 'Minimum TVL', onchange: (e) => { state.minTvl = Number(e.target.value); writeHash(); render(); } },
      [[0, 'Any TVL ($5M+)'], [10e6, '>= $10M TVL'], [25e6, '>= $25M TVL'], [50e6, '>= $50M (Floor)'], [100e6, '>= $100M TVL'], [250e6, '>= $250M TVL']].map(([v, l]) => opt(String(v), l, v === state.minTvl)));

    const sumImp = filtered.reduce((s, r) => s + r.implied_value_usd, 0);
    return box('controls card',
      field('f-search', 'Search', search),
      field('f-cat', 'Category', catSel),
      field('f-chain', 'Chain', chSel),
      field('f-tvl', 'Min TVL', tvlSel),
      btn('btn', 'Watchlist Only (40)', () => { state.wlOnly = !state.wlOnly; writeHash(); render(); }, { 'aria-pressed': String(state.wlOnly) }),
      hasActiveFilters() ? btn('btn ghost', 'Clear Filters', clearFilters) : null,
      box('result-meta', box(null, 'Showing ', tx('b', null, String(filtered.length)), ` of ${DATA.board_size}`), tx('div', 'dim', `${fmtUsd(sumImp)} implied`)),
    );
  }

  function sortTh(key, label, right) {
    const act = state.sort === key;
    return el('th', { scope: 'col', class: right ? 'r' : null },
      el('button', {
        type: 'button', class: act ? 'sorted' : null,
        onclick: () => { state.sort === key ? (state.dir = -state.dir) : (state.sort = key, state.dir = (key === 'rank' || key === 'name') ? 1 : -1); writeHash(); render(); },
      }, label + (act ? (state.dir < 0 ? ' ↓' : ' ↑') : '')),
    );
  }

  function renderBoardTable(filtered) {
    const list = sortBoard(filtered);
    if (!list.length) {
      return box('panel card', box('empty', tx('h3', null, 'No pre-token protocols match these filters'), tx('p', null, 'Widen minimum TVL, chain, or category filters to inspect the full 200-protocol radar.'), btn('btn', 'Reset All Filters', clearFilters, { 'aria-pressed': 'true' })));
    }
    const maxImp = list.reduce((m, r) => Math.max(m, r.implied_value_usd), 1);
    return box('panel card', box('table-wrap', el('table', null,
      el('thead', null, el('tr', null,
        sortTh('rank', 'Rank', false), sortTh('name', 'Protocol / Thesis', false), sortTh('implied', 'Implied Value', true),
        sortTh('tvl', 'TVL', true), sortTh('growth', '7d', true), sortTh('age', 'Age', true), sortTh('likelihood', 'Launch', true), sortTh('grade', 'Grade', true),
      )),
      el('tbody', null, list.map((r) => {
        const gCls = r.change_7d === null ? 'dim' : r.change_7d >= 0 ? 'pos' : 'neg';
        const chTxt = r.chains.length ? r.chains.slice(0, 2).join(', ') + (r.chains.length > 2 ? ` +${r.chains.length - 2}` : '') : 'Unspecified';
        const lpPct = Math.round(r.launch_likelihood * 100);
        const barW = Math.max(4, Math.round((r.implied_value_usd / maxImp) * 100));
        const inPeak = r.age_days !== null && r.age_days >= 180 && r.age_days <= 730;
        return el('tr', {
          class: 'clickable', 'data-selected': state.selected === r.slug ? 'true' : 'false', tabindex: '0',
          onclick: () => openDetail(r.slug),
          onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(r.slug); } },
        },
          el('td', null, el('span', { class: 'rank-wrap' }, `#${r.rank}`, r.rank_delta !== 0 ? sp(`badge ${r.rank_delta > 0 ? 'delta-up' : 'delta-dn'}`, `${r.rank_delta > 0 ? '+' : ''}${r.rank_delta}`) : null)),
          el('td', null, box('proto-cell',
            box('row-flex', sp('proto-name', r.name), sp(`badge ${r.watchlist ? 'wl' : 'early'}`, r.watchlist ? 'WATCHLIST' : 'EARLY'), r.flags.includes('missing_age') ? sp('badge flag', 'NO AGE') : null, r.flags.includes('missing_growth') ? sp('badge flag', 'NO 7D') : null),
            tx('div', 'proto-sub', `${r.category} · ${chTxt}`), tx('div', 'proto-thesis', r.thesis),
          )),
          el('td', { class: 'r' }, box('imp-cell', el('div', { class: 'bar', 'aria-hidden': 'true' }, el('i', { style: `width:${barW}%` })), box('imp-stack', sp('imp-usd', fmtUsd(r.implied_value_usd)), sp('imp-sub', `${(r.implied_multiple * 100).toFixed(2)}% TVL`)))),
          td('r num', fmtUsd(r.tvl_usd)),
          td(`r num ${gCls}`, fmtPct(r.change_7d)),
          el('td', { class: 'r num' }, sp(inPeak ? 'pos' : (r.age_days === null ? 'dim' : 'muted'), fmtAge(r.age_days))),
          el('td', { class: 'r' }, box('prob-wrap', el('div', { class: 'bar sm', 'aria-hidden': 'true' }, el('i', { style: `width:${lpPct}%;opacity:${0.35 + 0.65 * r.launch_likelihood}` })), sp('num', `${lpPct}%`))),
          el('td', { class: 'r' }, sp(`badge grade-${r.confidence}`, `${r.confidence} · ${r.evidence_score}`)),
        );
      })),
    )));
  }

  function renderLiveView() {
    const cats = [...new Set(DATA.live.map((r) => r.category || 'Other'))].sort();
    const q = state.liveQ.trim().toLowerCase();
    const keyVal = (x) => state.liveSort === 'tvl' ? x.tvl_usd : state.liveSort === 'ratio' ? x.mcap_tvl_ratio : state.liveSort === 'growth' ? (x.change_7d ?? -1e9) : state.liveSort === 'name' ? x.name.toLowerCase() : x.mcap_usd;
    const rows = DATA.live
      .filter((r) => (state.liveCat === 'all' || (r.category || 'Other') === state.liveCat) && (!q || `${r.name} ${r.symbol || ''} ${r.category || ''} ${(r.chains || []).join(' ')}`.toLowerCase().includes(q)))
      .sort((a, b) => { const av = keyVal(a), bv = keyVal(b); return av < bv ? -state.liveDir : av > bv ? state.liveDir : (a.slug < b.slug ? -1 : 1); });
    const lTh = (key, label, right) => el('th', { scope: 'col', class: right ? 'r' : null }, el('button', {
      type: 'button', class: state.liveSort === key ? 'sorted' : null,
      onclick: () => { state.liveSort === key ? (state.liveDir = -state.liveDir) : (state.liveSort = key, state.liveDir = key === 'name' ? 1 : -1); render(); },
    }, label + (state.liveSort === key ? (state.liveDir < 0 ? ' ↓' : ' ↑') : '')));
    const search = el('input', { type: 'search', id: 'l-q', value: state.liveQ, placeholder: 'Filter live comparables...', 'aria-label': 'Filter live comparables', oninput: (e) => { state.liveQ = e.target.value; render(true); } });
    const sel = el('select', { id: 'l-cat', 'aria-label': 'Filter live category', onchange: (e) => { state.liveCat = e.target.value; render(); } }, opt('all', `All categories (${cats.length})`), cats.map((c) => opt(c, c, c === state.liveCat)));

    return box('stack',
      box('banner card',
        box(null, tx('h2', null, 'Live-Token Comparables Cohort (Separated from Pre-Token Board)'),
          tx('p', null, `These ${DATA.live_size} live-token protocols (mcap > 0, TVL >= ${fmtUsd(DATA.floor_usd)}, non-CEX, non-versioned) out of ${DATA.live_total_size} live protocols are excluded from the pre-token radar and calibrate empirical MCap/TVL multiples (winsorized 0.01x..1.00x, global median ${DATA.global_median_multiple.toFixed(3)}x).`)),
        sp('badge wl', `GLOBAL MEDIAN ${DATA.global_median_multiple.toFixed(3)}x`),
      ),
      box('controls card', field('l-q', 'Search Live', search), field('l-cat', 'Category', sel), box('result-meta', 'Showing ', tx('b', null, String(rows.length)), ` of ${DATA.live_size} comparables`)),
      box('panel card', box('table-wrap', el('table', null,
        el('thead', null, el('tr', null, lTh('name', 'Live Protocol / Ticker', false), lTh('tvl', 'TVL', true), lTh('mcap', 'Market Cap', true), lTh('ratio', 'Raw MCap/TVL', true), th('r', 'Winsorized'), lTh('growth', '7d TVL', true))),
        el('tbody', null, rows.map((r) => el('tr', null,
          el('td', null, box('proto-cell', box('row-flex', sp('proto-name', r.name), r.symbol ? sp('badge', r.symbol) : null), tx('div', 'proto-sub', `${r.category || 'Other'} · ${(r.chains || []).slice(0, 2).join(', ')}`))),
          td('r num', fmtUsd(r.tvl_usd)), td('r num pos', fmtUsd(r.mcap_usd)), td('r num', `${r.mcap_tvl_ratio.toFixed(3)}x`),
          td('r num muted', `${r.winsorized_ratio.toFixed(3)}x`), td(`r num ${r.change_7d === null ? 'dim' : r.change_7d >= 0 ? 'pos' : 'neg'}`, fmtPct(r.change_7d)),
        ))),
      ))),
    );
  }

  // Inline SVG charts
  function renderScatterSvg(rows) {
    const W = 640, H = 282, pL = 54, pR = 18, pT = 18, pB = 38, pw = W - pL - pR, ph = H - pT - pB;
    const minX = Math.log10(5e6), maxX = Math.log10(4.2e9), minY = Math.log10(5e4), maxY = Math.log10(1.25e8);
    const sx = (v) => pL + ((Math.log10(Math.max(5e6, v)) - minX) / (maxX - minX)) * pw;
    const sy = (v) => pT + ph - ((Math.log10(Math.max(5e4, v)) - minY) / (maxY - minY)) * ph;

    const sTxt = (x, y, fill, size, anchor, text) => svgEl('text', { x, y, fill, 'font-size': size, 'font-family': 'monospace', 'text-anchor': anchor }, text);
    const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart-svg', role: 'img', 'aria-label': 'Implied value vs TVL log-log scatter' });
    [1e7, 5e7, 2.5e8, 1e9, 3e9].forEach((v) => {
      const x = sx(v);
      svg.appendChild(svgEl('line', { x1: x, y1: pT, x2: x, y2: pT + ph, stroke: v === 5e7 ? '#2d4450' : '#18242b', 'stroke-dasharray': v === 5e7 ? '4 3' : '' }));
      svg.appendChild(sTxt(x, H - 18, v === 5e7 ? '#2ee6a6' : '#6c827c', 10, 'middle', fmtUsd(v)));
    });
    [1e5, 5e5, 2e6, 1e7, 5e7].forEach((v) => {
      const y = sy(v);
      svg.appendChild(svgEl('line', { x1: pL, y1: y, x2: pL + pw, y2: y, stroke: '#18242b' }));
      svg.appendChild(sTxt(pL - 7, y + 3, '#6c827c', 10, 'end', fmtUsd(v)));
    });
    svg.appendChild(sTxt(sx(5e7) + 4, pT + 10, '#2ee6a6', 9.5, 'start', '$50M floor'));

    [[0.15, '15% TVL'], [0.05, '5% TVL'], [0.015, '1.5% TVL']].forEach(([m, lbl]) => {
      const x1v = Math.max(5e6, 5e4 / m), x2v = Math.min(4.2e9, 1.25e8 / m);
      svg.appendChild(svgEl('line', { x1: sx(x1v), y1: sy(x1v * m), x2: sx(x2v), y2: sy(x2v * m), stroke: '#273c46', 'stroke-dasharray': '3 4' }));
      svg.appendChild(sTxt(sx(x2v) - 4, sy(x2v * m) - 4, '#5d736e', 9, 'end', lbl));
    });

    rows.slice().reverse().forEach((r) => {
      const fill = r.watchlist ? (r.launch_likelihood <= 0.35 ? '#f0b44c' : '#2ee6a6') : '#3d6d70';
      const c = svgEl('circle', { cx: sx(r.tvl_usd).toFixed(1), cy: sy(r.implied_value_usd).toFixed(1), r: r.watchlist ? (r.rank <= 5 ? 5 : 3.7) : 2.5, fill, opacity: r.watchlist ? 0.92 : 0.65, stroke: r.rank <= 5 ? '#070b0d' : 'none' });
      c.appendChild(svgEl('title', null, `#${r.rank} ${r.name} (${r.category}): TVL ${fmtUsd(r.tvl_usd)}, Implied ${fmtUsd(r.implied_value_usd)}`));
      svg.appendChild(c);
    });

    [[1, -9, 3, 'end'], [2, 0, -9, 'middle'], [3, -9, 7, 'end'], [4, 2, 15, 'end'], [5, 0, 14, 'middle'], [7, -8, -6, 'end'], [11, -8, 4, 'end']].forEach(([rk, dx, dy, anchor]) => {
      const row = rows[rk - 1];
      if (row) svg.appendChild(sTxt((sx(row.tvl_usd) + dx).toFixed(1), (sy(row.implied_value_usd) + dy).toFixed(1), '#dceae4', 9.5, anchor, `#${row.rank} ${row.name.replace(' Financial', '')}`));
    });
    svg.appendChild(sTxt(pL + pw / 2, H - 3, '#8ea39d', 9.5, 'middle', 'Total Value Locked (log scale)'));
    return svg;
  }

  function renderCategoryBarSvg() {
    const active = DATA.empirical_multiples.filter((c) => c.board_count > 0);
    const top = active.slice(0, 9), rest = active.slice(9);
    if (rest.length) {
      top.push({ category: `Other (${rest.length} cats)`, board_count: rest.reduce((s, c) => s + c.board_count, 0), board_implied_usd: rest.reduce((s, c) => s + c.board_implied_usd, 0), launch_tier: 'Moderate' });
    }
    const maxV = top.reduce((m, c) => Math.max(m, c.board_implied_usd), 1);
    const W = 500, rowH = 25, pT = 8, pL = 160, pR = 86, H = pT + top.length * rowH + 10, barMax = W - pL - pR;
    const sTxt = (x, y, fill, anchor, text) => svgEl('text', { x, y, fill, 'font-size': 10.5, 'font-family': 'monospace', 'text-anchor': anchor }, text);
    const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, class: 'chart-svg', role: 'img', 'aria-label': 'Board implied value by category' });
    top.forEach((c, i) => {
      const y = pT + i * rowH, w = Math.max(3, (c.board_implied_usd / maxV) * barMax);
      const fill = c.launch_tier === 'High' ? '#2ee6a6' : c.launch_tier === 'Low' ? '#f0b44c' : '#53b8a8';
      const lbl = c.category.length > 21 ? `${c.category.slice(0, 20)}…` : c.category;
      svg.appendChild(sTxt(pL - 8, y + 13, '#c8d8d2', 'end', lbl));
      svg.appendChild(svgEl('rect', { x: pL, y: y + 3, width: barMax, height: 13, rx: 3, fill: '#121c22' }));
      svg.appendChild(svgEl('rect', { x: pL, y: y + 3, width: w.toFixed(1), height: 13, rx: 3, fill, opacity: 0.88 }));
      svg.appendChild(sTxt(pL + barMax + 8, y + 13, '#e6f0ec', 'start', `${fmtUsd(c.board_implied_usd)} (${c.board_count})`));
    });
    return svg;
  }

  // Methodology & charts view
  function renderMethodologyView(ev) {
    const empRows = DATA.empirical_multiples.filter((c) => c.board_count > 0 || c.comp_count > 0).slice(0, 16);
    const boardCats = new Set(DATA.rows.map((r) => r.category || 'Other'));
    const priorRows = DATA.launch_priors.filter((p) => boardCats.has(p.category)).slice(0, 16);
    const factor = (t, body) => box('factor-box', tx('h4', null, t), tx('p', null, body));
    const leg = (color, lbl) => el('span', { class: 'legend-item' }, el('span', { class: 'dot', style: `background:${color}` }), lbl);

    return box('stack',
      el('section', { class: 'formula-card card' },
        box('sec-head', tx('h2', 'sec-title', `Expected-Value Model Formula (${DATA.model_version})`), sp('sec-note', 'Derived strictly from snapshot figures · zero hardcoded protocol names')),
        tx('div', 'formula-box', 'implied_value_usd = round( TVL × category_multiple × launch_likelihood × growth_mult × maturity_mult × breadth_mult )'),
        box('formula-grid',
          factor('1. Category Multiple', `Median winsorized MCap/TVL (0.01x..1.00x) of $50M+ live comps (n=${DATA.live_size}, global ${DATA.global_median_multiple.toFixed(3)}x), shrunk n/(n+4), banded 0.01x..0.60x.`),
          factor('2. Launch Likelihood', 'Category prior in 15%..85%: premium for points/airdrop DeFi & chains; steep discount for fee-only curators, RWA issuers, payments & CeDeFi.'),
          factor('3. Damped 7d Growth', '1 + 0.25 × tanh(clamp(change_7d, -60, 150) / 40). Smooth saturation caps single-week spikes at ±25%; missing 7d = 1.00x (flagged).'),
          factor('4. Maturity Window', 'Young <6m ramps 0.65x→1.10x; 6–24m peak TGE window = 1.10x; >24m decays toward 0.75x. Unknown age = 0.90x (flagged).'),
          factor('5. Chain Breadth', 'min(1.15, 1 + 0.05 × log2(chains)). Modest capped distribution bonus (+5% at 2 chains, +15% max at 8+ chains).'),
        ),
        box('caveats', sp(null, 'DefiLlama "records no token" is not proof no token exists.'), sp(null, `Frozen snapshot as of ${DATA.as_of} (DefiLlama protocols index).`), sp(null, 'Expected-value model output, not a price target or financial advice.')),
      ),
      el('section', { class: 'charts-grid' },
        box('chart-card card', box('chart-head', tx('h3', 'chart-title', 'Implied Value vs TVL (200 Pre-Token Protocols)'), sp('chart-sub', 'Log-log with iso-multiple lines')), renderScatterSvg(ev.items), box('legend', leg('#2ee6a6', 'Watchlist (Launch >= 45%)'), leg('#f0b44c', 'Watchlist Discounted (<= 35%)'), leg('#3d6d70', 'Early Radar (<$50M)'))),
        box('chart-card card', box('chart-head', tx('h3', 'chart-title', 'Board Implied Value by Category'), sp('chart-sub', 'Total USD & count')), renderCategoryBarSvg(), box('legend', leg('#2ee6a6', 'High Launch Prior'), leg('#53b8a8', 'Moderate Prior'), leg('#f0b44c', 'Low Launch Prior'))),
      ),
      el('section', { class: 'method-tables' },
        box('panel card',
          box('panel-head', tx('h3', 'chart-title', 'Empirical Category Multiples ($50M+ Comps)'), sp('chart-sub', `Shrunk n/(n+4) → ${DATA.global_median_multiple.toFixed(3)}x`)),
          box('table-wrap', el('table', null,
            el('thead', null, el('tr', null, th(null, 'Category'), th('r', 'Comps'), th('r', 'Raw Med'), th('r', 'Shrunk'), th('r', 'Board'), th('r', 'Implied'))),
            el('tbody', null, empRows.map((c) => el('tr', null, td(null, c.category), td('r num', String(c.comp_count)), td('r num muted', c.raw_median === null ? 'global' : fmtMult(c.raw_median)), td('r num pos', fmtMult(c.shrunk_multiple)), td('r num', String(c.board_count)), td('r num', fmtUsd(c.board_implied_usd))))),
          )),
        ),
        box('panel card',
          box('panel-head', tx('h3', 'chart-title', 'Category Launch-Likelihood Table'), sp('chart-sub', 'General priors (never per-name)')),
          box('table-wrap', el('table', null,
            el('thead', null, el('tr', null, th(null, 'Category'), th(null, 'Prior'), th(null, 'Business-Model Reasoning'))),
            el('tbody', null, priorRows.map((p) => el('tr', null, td(null, p.category), el('td', null, sp(`badge ${p.tier === 'High' ? 'grade-A' : p.tier === 'Low' ? 'grade-B' : 'early'}`, `${Math.round(p.likelihood * 100)}% · ${p.tier}`)), td('muted', p.rationale)))),
          )),
        ),
      ),
    );
  }

  // Detail Drawer
  const dialog = el('dialog', { class: 'detail', id: 'detail-drawer', 'aria-labelledby': 'd-title' });
  dialog.addEventListener('close', () => {
    if (state.selected !== null) {
      state.selected = null;
      writeHash();
      app.querySelectorAll('tbody tr[data-selected="true"]').forEach((tr) => tr.setAttribute('data-selected', 'false'));
    }
  });

  function openDetail(slug) {
    const ev = evaluateBoard();
    const item = ev.items.find((r) => r.slug === slug);
    if (!item) return;
    state.selected = slug;
    writeHash();

    const m = item.model, calc = item.calc, steps = parseFarmSteps(item);
    const comps = DATA.live.filter((l) => (l.category || 'Other') === item.category);
    const chCount = Math.max(1, item.chains.length);
    const gCls = item.change_7d === null ? 'dim' : item.change_7d >= 0 ? 'pos' : 'neg';
    const eqRow = (l, v, cls) => box('eq-row', sp('eq-l', l), sp(cls ? `eq-v ${cls}` : 'eq-v', v));
    const compLbl = m.category_comp_count > 0 ? `× Category Multiple (${item.category}, n=${m.category_comp_count}, raw ${fmtMult(m.category_raw_median)})` : '× Category Multiple (0 $50M+ comps → global)';

    const compSec = el('section', { class: 'd-sec' }, tx('h3', null, `Live Comparables (${item.category}, n=${comps.length})`));
    if (comps.length) {
      compSec.appendChild(el('table', { class: 'comp-table' },
        el('thead', null, el('tr', null, th(null, 'Protocol'), th('r', 'TVL'), th('r', 'MCap'), th('r', 'Ratio'))),
        el('tbody', null, comps.map((c) => el('tr', null, el('td', null, tx('b', null, c.name), c.symbol ? sp('muted', ` (${c.symbol})`) : null), td('r num', fmtUsd(c.tvl_usd)), td('r num pos', fmtUsd(c.mcap_usd)), td('r num', `${c.mcap_tvl_ratio.toFixed(2)}x`)))),
      ));
      compSec.appendChild(tx('p', 'parity-note', `Winsorized median ${fmtMult(m.category_raw_median)} shrunk n/(n+4) toward ${DATA.global_median_multiple.toFixed(3)}x global median → ${fmtMult(m.category_multiple)}.`));
    } else {
      compSec.appendChild(tx('p', 'parity-note', `No $50M+ live comparables in ${item.category}. Falls back to global empirical median (${DATA.global_median_multiple.toFixed(3)}x across ${DATA.live_size} live comps).`));
    }

    dialog.textContent = '';
    dialog.appendChild(box('d-head',
      box(null,
        box('row-flex', sp('pick-rank', `RANK #${item.rank} / ${DATA.board_size}`), sp(`badge ${item.watchlist ? 'wl' : 'early'}`, item.watchlist ? 'WATCHLIST' : 'EARLY RADAR'), sp(`badge grade-${item.confidence}`, `GRADE ${item.confidence} (${item.evidence_score}/100)`)),
        el('h2', { id: 'd-title', text: item.name }),
        tx('p', 'proto-sub', `${item.category} · ${item.chains.length ? item.chains.join(', ') : 'Unspecified'}${item.listed_at ? ` · Listed ${item.listed_at}` : ' · Age unknown'}`),
      ),
      btn('btn sm', 'Close (Esc)', () => dialog.close()),
    ));

    dialog.appendChild(box('d-body',
      box('d-kpis',
        box('d-kpi', sp(null, 'Implied Value'), tx('b', 'pos', fmtUsd(item.implied_value_usd))),
        box('d-kpi', sp(null, 'TVL'), tx('b', null, fmtUsd(item.tvl_usd))),
        box('d-kpi', sp(null, '7d Change'), tx('b', gCls, fmtPct(item.change_7d))),
        box('d-kpi', sp(null, 'Launch Prior'), tx('b', null, `${Math.round(item.launch_likelihood * 100)}%`)),
      ),
      box('d-sec', tx('h3', null, 'Why This Rank'), tx('div', 'd-thesis', item.thesis),
        item.flags.length ? box('row-flex', item.flags.map((f) => sp('badge flag', `FLAG: ${f.replace(/_/g, ' ')}`))) : null),
      box('d-split',
        el('section', { class: 'd-sec' },
          tx('h3', null, 'Valuation Model Breakdown'),
          box('eq-table',
            eqRow('Snapshot TVL', fmtUsd(item.tvl_usd)),
            eqRow(compLbl, `${(calc.catMult * state.sandbox.baseScale).toFixed(4)}x`),
            eqRow(`× Launch Likelihood (${item.category})`, `${calc.lp.toFixed(2)}x (${Math.round(calc.lp * 100)}%)`),
            eqRow('× Damped 7d Growth (tanh)', `${calc.gm.toFixed(4)}x`),
            eqRow(`× Maturity Window (${fmtAge(item.age_days)})`, `${calc.mm.toFixed(4)}x`),
            eqRow(`× Chain Breadth (${chCount} ${chCount === 1 ? 'chain' : 'chains'})`, `${calc.bm.toFixed(4)}x`),
            eqRow(`= Implied Value (${(item.implied_multiple * 100).toFixed(2)}% TVL)`, fmtUsd(item.implied_value_usd), 'pos'),
          ),
          tx('p', 'parity-note', ev.modified ? `Sandbox active (canonical board.json: #${item.canonical_rank}, ${fmtUsd(item.canonical_implied)}).` : `Recomputed live in app.js as ${fmtUsd(calc.implied)} — exact match with board.json.`),
        ),
        compSec,
      ),
      el('section', { class: 'd-sec' },
        tx('h3', null, `Actionable Farm Plan (${steps.length} Steps)`),
        box('farm-summary',
          box(null, sp(null, 'Capital Tier'), tx('b', null, `$${capitalTierFor(item.tvl_usd)}`)),
          box(null, sp(null, 'Primary Chain'), tx('b', null, item.chains[0] || 'Main chain')),
          box(null, sp(null, 'Hold Window'), tx('b', null, `${holdDaysFor(item.age_days)} days`)),
          box(null, sp(null, 'Weekly Time'), tx('b', null, '~15 min/wk')),
        ),
        el('ol', { class: 'farm-list' }, steps.map((st, i) =>
          el('li', { class: `farm-item${st.isRisk ? ' risk' : ''}` },
            sp('farm-phase', `${i + 1}. ${st.phase}`),
            tx('p', 'farm-action', st.action),
            box('farm-meta',
              st.cost ? el('span', { class: 'farm-pill' }, tx('b', null, 'COST: '), st.cost) : null,
              st.time ? el('span', { class: 'farm-pill' }, tx('b', null, 'TIME: '), st.time) : null,
            ),
          ),
        )),
      ),
    ));

    if (!dialog.isConnected) app.appendChild(dialog);
    if (typeof dialog.showModal === 'function') { if (!dialog.open) dialog.showModal(); }
    else dialog.setAttribute('open', '');
  }

  // Main render loop
  function render(keepFocus) {
    const focusId = keepFocus && document.activeElement ? document.activeElement.id : null;
    const selStart = keepFocus && document.activeElement && typeof document.activeElement.selectionStart === 'number' ? document.activeElement.selectionStart : null;
    const ev = evaluateBoard();
    const filtered = filterBoard(ev.items);

    app.textContent = '';
    app.appendChild(renderTopbar());
    const main = el('main', { class: 'shell' }, renderKpis(ev));
    if (state.view === 'board') {
      if (!hasActiveFilters()) main.appendChild(renderTopPicks(ev));
      main.appendChild(renderSandbox(ev));
      main.appendChild(renderControls(filtered));
      main.appendChild(renderBoardTable(filtered));
    } else if (state.view === 'live') {
      main.appendChild(renderLiveView());
    } else {
      main.appendChild(renderMethodologyView(ev));
    }
    main.appendChild(el('footer', { class: 'footer-bar' },
      tx('span', null, `Token Radar ${DATA.model_version} · Frozen DefiLlama snapshot ${DATA.as_of} · Offline static build`),
      tx('span', null, 'Records no token != confirmed tokenless · Model estimates are not financial advice'),
    ));
    app.appendChild(main);
    if (!dialog.isConnected) app.appendChild(dialog);
    app.setAttribute('aria-busy', 'false');

    if (focusId) {
      const target = document.getElementById(focusId);
      if (target) {
        target.focus();
        if (selStart !== null && typeof target.setSelectionRange === 'function') target.setSelectionRange(selStart, selStart);
      }
    }
  }

  readHash();
  render(false);
  if (state.selected) openDetail(state.selected);
  window.addEventListener('hashchange', () => {
    readHash();
    render(false);
    if (state.selected) openDetail(state.selected);
    else if (dialog.open) dialog.close();
  });
})();
