/* Parlay Tracker front-end */
(function () {
  'use strict';
  const E = window.NFLEval, T = window.NFLTeams, Demo = window.NFLDemo;
  const $ = function (s) { return document.querySelector(s); };
  const esc = function (s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
  };
  const LS_COLLAPSED = 'parlay-tracker.collapsed.v1', LS_BETS = 'parlay-tracker.v1', LS_KEY = 'parlay-tracker.apiKey';
  // GitHub Pages frontend talks to the Render API. Keep this URL public; never put API keys here.
  const API_BASE = 'https://nfl-parlay-tracker.onrender.com';
  const S = { parlays: [], games: {}, gamesList: [], expanded: new Set(), collapsed: new Set(), gamesOpen: false, gamesExpanded: new Set(), openBets: null, pending: [], config: {}, timer: null, demoTimer: null, lastUpdate: null, busy: false, again: false, fetchError: null, serverDown: false };

  /* ---------------- storage ---------------- */
  function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* ignore */ } }
  function load() {
    try { S.parlays = JSON.parse(lsGet(LS_BETS) || '[]'); } catch (e) { S.parlays = []; }
    // Remove any old simulated demo parlay from this browser's saved state.
    S.parlays = S.parlays.filter(function (p) { return !p.demo; });
    S.parlays.forEach(function (p) { (p.legs || []).forEach(fixTdLeg); }); // repair slips saved before this fix
    // A college team that was wrongly matched to an NFL game ("S Carolina" -> Panthers): clear it so it re-matches.
    S.parlays.forEach(function (p) { (p.legs || []).forEach(function (l) {
      if (l.gameId && l.league === 'nfl' && !l.noResolve && /^(?:[nsewc] \w|north |south |east |west |central )|\b(?:state|st|tech)\b/i.test(String(l.team || '').trim())) { l.gameId = null; l.league = null; l.teamResolved = null; }
    }); });
    save();
  }
  try { S.collapsed = new Set(JSON.parse(lsGet(LS_COLLAPSED) || '[]')); } catch (e) { S.collapsed = new Set(); }
  try { S.gamesOpen = lsGet('parlay-tracker.gamesopen.v1') === '1'; } catch (e) { /* ignore */ }
  function saveCollapsed() { try { lsSet(LS_COLLAPSED, JSON.stringify(Array.from(S.collapsed))); } catch (e) { /* ignore */ } }
  function toggleParlay(pid) {
    const art = document.querySelector('.parlay[data-p="' + pid + '"]'); if (!art) return;
    const collapse = !S.collapsed.has(pid);
    if (collapse) S.collapsed.add(pid); else S.collapsed.delete(pid);
    saveCollapsed();
    art.classList.toggle('collapsed', collapse);
    const body = art.querySelector('.pbody'); if (body) body.hidden = collapse;
    const ph = art.querySelector('.ph'); if (ph) ph.setAttribute('aria-expanded', String(!collapse));
  }
  function save() { lsSet(LS_BETS, JSON.stringify(S.parlays)); cloudDirty(); }

  /* ---------------- cloud sync (Supabase) ---------------- */
  // Local-first: everything still works from this browser's storage; when signed in, slips and the portfolio are mirrored
  // to Supabase and pulled back on every device. See lib/cloud.js and supabase/schema.sql.
  const C = { cloud: null, slips: null, pf: null, timer: null, busy: false, again: false, state: 'off', msg: '', last: null };

  function cloudInit() {
    const cfg = window.PT_CONFIG || {};
    if (!cfg.SUPABASE_URL || !cfg.SUPABASE_ANON_KEY || !window.supabase || !window.PTCloud) return;
    try {
      C.cloud = window.PTCloud.create({ client: window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY), storage: window.localStorage });
    } catch (e) { C.cloud = null; return; }
    C.slips = C.cloud.collection('slips'); C.pf = C.cloud.collection('portfolio');
    if (window.Portfolio) Portfolio.onSave(cloudDirty);
    C.cloud.onAuth(function () { acctRender(); renderBanner(); if (C.cloud.user) syncAll(); });
    C.cloud.ready.then(function () { acctRender(); renderBanner(); if (C.cloud.user) syncAll(); });
    setInterval(function () { if (!document.hidden && C.cloud && C.cloud.user) syncAll(); }, 30000);
  }

  function cloudDirty() {
    if (!C.cloud || !C.cloud.user) return;
    clearTimeout(C.timer); C.timer = setTimeout(syncAll, 700);
  }

  function setCloud(state, msg) { C.state = state; C.msg = msg || ''; if (state === 'ok') C.last = Date.now(); acctRender(); }

  function applySlips(r) {
    if (!r || !r.changed) return;
    r.dropped.forEach(function (id) { S.parlays = S.parlays.filter(function (p) { return p.id !== id; }); });
    let added = false;
    r.adopted.forEach(function (it) {
      const i = S.parlays.findIndex(function (p) { return p.id === it.id; });
      if (i >= 0) S.parlays[i] = it; else { S.parlays.push(it); added = true; }
    });
    if (added) S.parlays.sort(function (a, b) { return (b.createdAt || 0) - (a.createdAt || 0); });
    render(); renderPending();
    if (S.parlays.length) { refreshAll(); startDemoClock(); }
    else { S.games = {}; clearTimeout(S.timer); }
  }

  async function syncAll() {
    if (!C.cloud || !C.cloud.user) return;
    if (C.busy) { C.again = true; return; }
    C.busy = true; setCloud('syncing');
    try {
      const r = await C.slips.sync(S.parlays.slice());
      applySlips(r);
      lsSet(LS_BETS, JSON.stringify(S.parlays));
      if (window.Portfolio) { if (Portfolio.setAccount) Portfolio.setAccount(C.cloud.user.email); Portfolio.applyRemote(await C.pf.sync(Portfolio.entries().slice())); }
      setCloud('ok');
    } catch (e) { setCloud('error', (e && e.message) || String(e)); }
    C.busy = false;
    if (C.again) { C.again = false; cloudDirty(); }
  }

  function acctRender() {
    const box = $('#acct'); if (!box) return;
    notifRender();
    box.hidden = !C.cloud;
    $('#setTitle').textContent = !C.cloud ? 'Settings' : C.cloud.user ? 'Account' : 'Sign in or create account';
    if (!C.cloud) return;
    const u = C.cloud.user;
    $('#acctOut').hidden = !!u; $('#acctIn').hidden = !u;
    $('#acctUser').textContent = u ? String(u.email || '').split('@')[0] : '';
    const m = $('#acctMsg'); m.className = 'hint';
    if (u) {
      if (C.state === 'syncing') m.textContent = 'Syncing…';
      else if (C.state === 'error') { m.textContent = 'Sync problem: ' + C.msg + ' — will retry.'; m.className = 'hint err'; }
      else if (C.last) { m.textContent = 'Synced ' + new Date(C.last).toLocaleTimeString() + '.'; m.className = 'hint ok'; }
      else m.textContent = '';
    } else if (C.state === 'authError') { m.textContent = C.msg; m.className = 'hint err'; }
    else if (C.state === 'confirm') { m.textContent = C.msg; m.className = 'hint ok'; }
    else m.textContent = '';
  }

  /* ---------------- push notifications ---------------- */
  // The service worker (sw.js) shows pushes; the server (notify.js) watches your slips and sends them. See supabase/push.sql.
  const IS_IOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const STANDALONE = navigator.standalone === true || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches);
  const PUSH_OK = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
  function keyBytes(s) { const b = atob((s + '='.repeat((4 - s.length % 4) % 4)).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(b, function (c) { return c.charCodeAt(0); }); }
  async function currentSub() { try { const reg = await navigator.serviceWorker.getRegistration(); return reg ? await reg.pushManager.getSubscription() : null; } catch (e) { return null; } }
  function notifSay(text, cls) { const m = $('#notifMsg'); if (m) { m.textContent = text; m.className = 'hint' + (cls ? ' ' + cls : ''); } }

  async function notifRender() {
    const box = $('#notif'); if (!box) return;
    const show = !!(C.cloud && C.cloud.user && S.config && S.config.vapidPublicKey);
    box.hidden = !show; if (!show) return;
    const on = $('#notifOn'), off = $('#notifOff'), test = $('#notifTest');
    [on, off, test].forEach(function (b) { b.hidden = true; b.disabled = false; });
    if (IS_IOS && !STANDALONE) return notifSay('On iPhone: tap the Share button in Safari, choose Add to Home Screen, then open Parlay Tracker from your Home Screen, sign in there, and turn notifications on.');
    if (!PUSH_OK) return notifSay('This browser can’t receive push notifications.');
    if (Notification.permission === 'denied') return notifSay('Notifications are blocked for this site. Allow them in your browser or phone settings, then come back here.', 'err');
    if (await currentSub()) { notifSay('Notifications are on for this device: you’ll get a push when a leg hits or misses and when a slip cashes, even with the app closed.', 'ok'); off.hidden = false; test.hidden = false; }
    else { notifSay('Get a push the moment a leg hits, even with the app closed.'); on.hidden = false; }
  }

  async function notifOn() {
    const btn = $('#notifOn'); btn.disabled = true;
    try {
      const perm = await Notification.requestPermission();                          // must be the first await: it needs the tap
      if (perm !== 'granted') throw new Error('Permission wasn’t granted. Allow notifications for this site and try again.');
      const reg = await navigator.serviceWorker.register('sw.js');
      await navigator.serviceWorker.ready;
      let sub = await reg.pushManager.getSubscription();
      if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(S.config.vapidPublicKey) });
      const r = await C.cloud.client.from('push_subs').upsert({ user_id: C.cloud.user.id, endpoint: sub.endpoint, sub: sub.toJSON(), created_at: Date.now() }, { onConflict: 'user_id,endpoint' });
      if (r.error) throw new Error(r.error.message);
      toast('Notifications are on.');
    } catch (e) { await notifRender(); notifSay('Couldn’t turn on notifications: ' + ((e && e.message) || e), 'err'); $('#notifOn').hidden = false; return; }
    notifRender();
  }

  async function notifOff() {
    try {
      const sub = await currentSub();
      if (sub) {
        if (C.cloud && C.cloud.user) await C.cloud.client.from('push_subs').delete().eq('endpoint', sub.endpoint);
        await sub.unsubscribe();
      }
    } catch (e) { /* best effort */ }
    notifRender();
  }

  async function notifTest() {
    const btn = $('#notifTest'); btn.disabled = true; notifSay('Sending a test…');
    try {
      const sub = await currentSub(); if (!sub) throw new Error('This device isn’t subscribed yet.');
      await api('/api/push/test', { method: 'POST', body: JSON.stringify({ endpoint: sub.endpoint }) });
      notifSay('Test sent: it should show up in a few seconds.', 'ok');
    } catch (e) { notifSay('Test failed: ' + ((e && e.message) || e), 'err'); }
    btn.disabled = false;
  }

  async function acctDo(kind) {
    // Supabase logs in by email, so a username becomes a private pseudo-email (nothing is ever sent to it).
    const uname = $('#acctEmail').value.trim().toLowerCase(), pass = $('#acctPass').value;
    if (!/^[a-z0-9][a-z0-9._-]{1,18}[a-z0-9]$/.test(uname)) { C.state = 'authError'; C.msg = 'Username: 3–20 letters, numbers, dot, dash or underscore.'; return acctRender(); }
    if (pass.length < 6) { C.state = 'authError'; C.msg = 'Password must be at least 6 characters.'; return acctRender(); }
    const email = uname + '@' + ((window.PT_CONFIG || {}).EMAIL_DOMAIN || 'gmail.com');
    const btns = ['#acctSignIn', '#acctSignUp'].map($); btns.forEach(function (b) { b.disabled = true; });
    try {
      if (kind === 'in') await C.cloud.signIn(email, pass);
      else {
        const r = await C.cloud.signUp(email, pass);
        if (r.needsConfirm) { C.state = 'confirm'; C.msg = 'Check your email and click the confirmation link, then sign in.'; }
      }
      if (C.cloud.user) { $('#acctPass').value = ''; toast('Signed in — syncing your slips and portfolio.'); }
    } catch (e) { C.state = 'authError'; C.msg = /invalid login/i.test((e && e.message) || '') ? 'Wrong username or password.' : /already registered/i.test((e && e.message) || '') ? 'That username is taken.' : ((e && e.message) || 'Could not sign in.'); }
    btns.forEach(function (b) { b.disabled = false; });
    acctRender();
  }
  const uid = function () { return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-3); };

  function toast(msg) {
    const el = document.createElement('div');
    el.className = 'toast'; el.textContent = msg; document.body.appendChild(el);
    setTimeout(function () { el.remove(); }, 3800);
  }

  /* ---------------- api ---------------- */
  let wakePromise = null;
  async function wakeBackend() {
    if (wakePromise) return wakePromise;
    wakePromise = (async function () {
      const deadline = Date.now() + 90000;
      while (Date.now() < deadline) {
        try {
          const r = await fetch(API_BASE + '/healthz', { cache: 'no-store' });
          if (r.ok) return;
        } catch (e) { /* Render may still be waking */ }
        await new Promise(function (resolve) { setTimeout(resolve, 4000); });
      }
      throw new Error('Backend is still waking up. Please try again in a moment.');
    })();
    try { return await wakePromise; } finally { wakePromise = null; }
  }
  async function api(path, opts) {
    opts = opts || {};
    const headers = Object.assign({ 'content-type': 'application/json' }, opts.headers || {});
    const key = lsGet(LS_KEY);
    if (key) headers['x-api-key'] = key;
    let res;
    try {
      res = await fetch(API_BASE + path, Object.assign({}, opts, { headers: headers }));
    } catch (e) {
      toast('Waking live data service… this can take up to a minute on the free host.');
      await wakeBackend();
      res = await fetch(API_BASE + path, Object.assign({}, opts, { headers: headers }));
    }
    let j = {};
    try { j = await res.json(); } catch (e) { /* non-json */ }
    if (!res.ok) throw new Error(j.error || ('Server error ' + res.status));
    return j;
  }

  async function fetchGame(id, league) {
    if (Demo.isDemoId(id)) return Demo.getGame(id);
    const j = await api('/api/game/' + encodeURIComponent(id) + (league ? '?league=' + league : ''));
    return j.game;
  }

  /* ---------------- formatting ---------------- */
  const money = function (n) { return n == null || n === '' || isNaN(n) ? '—' : Number(n).toLocaleString('en-US', { style: 'currency', currency: 'USD' }); };
  const num = function (v) {
    if (v == null || v === '') return null;
    const x = typeof v === 'number' ? v : parseFloat(String(v).replace(/[^0-9.\-]/g, ''));
    return isFinite(x) ? x : null;
  };
  const LEAGUE_NAMES = { nfl: 'NFL', cfb: 'College football', nba: 'NBA', cbb: 'College basketball', mlb: 'MLB' };
  const BET_LABEL = { parlay: 'Parlay', same_game_parlay: 'Same Game Parlay', single: 'Single', round_robin: 'Round Robin', teaser: 'Teaser', other: 'Bet' };

  /* Underdog/PrizePicks-style wording ("Higher 0.5 Anytime TD") often comes back as a generic prop with an
     unknown stat. Re-map touchdown-scorer legs from the slip text so they always track. */
  function fixTdLeg(leg) {
    if (!leg || !leg.player || leg.manual) return leg;
    if (['other', 'player_prop', 'anytime_td'].indexOf(leg.market) < 0) return leg;
    if (leg.market === 'player_prop' && leg.stat && leg.stat !== 'other' && leg.stat !== 'total_tds') return leg;
    const t = ((leg.raw_text || '') + ' ' + (leg.notes || '')).toLowerCase();
    if (/\bfirst\s+(td|touchdown)/.test(t)) { leg.market = 'first_td'; leg.stat = null; leg.side = 'yes'; leg.line = null; }
    else if (/\blast\s+(td|touchdown)/.test(t)) { leg.market = 'last_td'; leg.stat = null; leg.side = 'yes'; leg.line = null; }
    else if (/\b(anytime|any\s*time)\s+(td|touchdown)|\bto\s+score\s+a\s+(td|touchdown)/.test(t)) {
      if (leg.side === 'under' || /\b(lower|less|under)\b/.test(t)) { leg.market = 'player_prop'; leg.stat = 'total_tds'; leg.side = 'under'; leg.line = 0.5; }
      else { leg.market = 'anytime_td'; leg.stat = null; leg.side = 'yes'; leg.line = null; }
    }
    return leg;
  }

  // The model likes to remark on odds, percentages, payouts and boosts; those are not things the user can act on.
  function usefulWarning() { return false; } /* model notes are never shown to users */

  /* ---------------- build parlays from parse output ---------------- */
  function normLeg(l) {
    const leg = {
      id: uid(), raw_text: l.raw_text || '', market: l.market || 'other', team: l.team || '', player: l.player || '', stat: l.stat || null,
      side: l.side || null, line: l.line == null ? null : Number(l.line), odds: l.odds || '', away_team: l.away_team || '', home_team: l.home_team || '',
      league: LEAGUE_NAMES[l.league] ? l.league : '',
      game_date: l.game_date || '', period: l.period || 'full', fantasy_system: l.fantasy_system || null, notes: l.notes || '',
      gameId: null, teamResolved: null, manual: null, manualValue: null,
    };
    if ((leg.market === 'player_prop' || leg.market === 'total' || leg.market === 'team_total') && !leg.side) leg.side = 'over';
    fixTdLeg(leg);
    if (leg.market === 'anytime_td') leg.side = 'yes';
    if (leg.line === 0 && leg.market !== 'spread') leg.line = null;   // a model "0" means "not shown", never a real line
    E.applyLadder(leg, true);                                         // "30+" is over 29.5, whatever the model returned
    if (leg.line != null && !isFinite(leg.line)) leg.line = null;
    return leg;
  }

  /* A slip without a name of your own is named after its legs: "JMU -3.5, UNT ML, Chuba 30+". Re-derived as teams resolve and legs
     are edited; once you type a name it is yours and never touched (clear the box to go back to the automatic one). */
  function refreshNames() {
    let changed = false;
    S.parlays.forEach(function (p) {
      if (p.demo || p.autoName === false || (p.name && p.autoName !== true)) return;
      const r = E.autoName(p.legs, S.games);
      if (r.text && r.text !== p.name && (r.complete || !p.name)) { p.name = r.text; p.autoName = true; changed = true; }
    });
    return changed;
  }

  /* Odds come from the money (wager → payout), not from the model's reading of the slip; a value you typed yourself is kept. */
  function applyOdds(p) {
    if (p.oddsUser === true) return false;
    if (p.printedOdds && !p.credit && E.printedOddsAgree(p.printedOdds, p.wager, p.payout)) { const q = String(p.printedOdds).replace(/\s+/g, '').replace('\u2212', '-'); if (p.odds === q) return false; p.odds = q; return true; }
    const o = E.oddsFromMoney(p.wager, p.payout);
    if (!o || p.odds === o) return false;
    p.odds = o; return true;
  }

  /* A read wager with .60 or more in cents goes up to the next dollar ($9.87 → $10, $24.99 → $25); below that it stays as read ($52.50). */
  function roundWager(w) {
    if (w == null || !isFinite(w)) return w;
    const cents = Math.round(w * 100) % 100;
    return cents >= 60 ? Math.ceil(w) : w;
  }

  function buildParlay(bet, thumb) {
    let wager = num(bet.wager);
    let payout = num(bet.payout);
    const toWin = num(bet.to_win);
    // a settled straight shows only "+$50" (what it won): the stake comes from the printed odds (-105 → risked $52.50)
    let wagerIn = wager;
    if (wagerIn == null && toWin != null) {
      const o = String(bet.total_odds || (bet.legs && bet.legs.length === 1 && bet.legs[0].odds) || '').replace('\u2212', '-').match(/^\s*([+-])\s*(\d{3,5})\s*$/);
      if (o) wagerIn = Math.round((o[1] === '+' ? toWin * 100 / +o[2] : toWin * +o[2] / 100) * 100) / 100;
    }
    wager = wagerIn;
    if (payout == null && wager != null && toWin != null) payout = Math.round((wager + toWin) * 100) / 100;
    // Ticket rows print "risk" and "to win" side by side; when the reader files the to-win figure as the payout, the printed odds give it away:
    // $54 at +115 shown as $54 / $63 is 54 risk, 63 to win (payout 117), not a 54-to-return-63 bet at -600.
    const printed = bet.total_odds || (bet.legs && bet.legs.length === 1 && bet.legs[0].odds) || '';
    if (printed && wager != null && payout != null && toWin == null && !E.printedOddsAgree(printed, wager, payout) && E.printedOddsAgree(printed, wager, wager + payout)) {
      payout = Math.round((wager + payout) * 100) / 100;
    }
    wager = roundWager(wager);
    const p = {
      id: uid(), createdAt: Date.now(), name: '', sportsbook: bet.sportsbook || '', betType: bet.bet_type || 'parlay', credit: false,
      wager: wager, payout: payout, odds: bet.total_odds || '', printedOdds: bet.total_odds || (bet.legs && bet.legs.length === 1 && bet.legs[0].odds) || '', slipStatus: bet.slip_status || '', warnings: bet.warnings || [],
      thumb: thumb || null, legs: (bet.legs || []).map(normLeg),
    };
    applyOdds(p);
    return p;
  }

  /* ---------------- rendering ---------------- */
  function resultsFor(p) {
    return p.legs.map(function (l) { return E.evaluateLeg(l, S.games[l.gameId] || null); });
  }

  const BADGE = { hit: '✓', miss: '✕', push: '–', void: '∅', unresolved: '?', live: '', pending: '' };

  function barHTML(leg, r) {
    const pct = Math.max(0, Math.min(100, Math.round(r.progress * 1000) / 10));
    const under = leg.side === 'under';
    let cls = 'fill';
    if (under) cls += (r.progress >= 0.85 && r.state !== 'hit') ? ' warn' : ' under';
    const right = r.state === 'hit' ? '<span class="chk">✓</span>' : r.state === 'miss' ? '<span class="chk">✕</span>' : under ? '<span>UNDER</span>' : '';
    const tip = r.valueText + ' of ' + r.targetText + (r.unit ? ' ' + r.unit : '');
    return '<div class="bar" role="progressbar" aria-valuemin="0" aria-valuemax="' + esc(r.target) + '" aria-valuenow="' + esc(r.current) + '" title="' + esc(tip) + '">' +
      '<div class="' + cls + '" style="width:' + pct + '%"></div>' +
      '<div class="bar-label"><span><b>' + esc(r.valueText) + '</b> / ' + esc(r.targetText) + ' ' + esc(r.unit || '') + '</span>' + right + '</div></div>';
  }

  function legHTML(p, leg, r) {
    let mid = '';
    if (r.kind === 'bar' && r.state !== 'unresolved') mid = barHTML(leg, r);
    else if (r.kind === 'bar') mid = '';
    else if (r.kind === 'score') {
      const cls = r.state === 'pending' || r.onTrack == null ? 'neutral' : r.onTrack ? 'on' : 'off';
      mid = '<div class="scoreline ' + cls + '">' + esc(r.scoreText) + '</div>';
    } else if (r.kind === 'total') {
      const pct = Math.round(r.progress * 1000) / 10;
      mid = '<div class="scoreline neutral">' + esc(r.scoreText) + '</div><div class="mini"><i style="width:' + pct + '%"></i></div>';
    }
    const manualBits = [];
    if (leg.manual && leg.manual.state) manualBits.push('Marked ' + leg.manual.state + ' manually');
    if (leg.manualValue != null && leg.manualValue !== '') manualBits.push('Value set manually: ' + leg.manualValue);
    const canValue = leg.market === 'player_prop' || leg.market === 'anytime_td' || leg.market === 'total' || leg.market === 'team_total';
    const open = S.expanded.has(leg.id);
    const a = function (act, label, cls2) { return '<button class="btn small ' + (cls2 || '') + '" data-act="' + act + '" data-p="' + p.id + '" data-l="' + leg.id + '">' + label + '</button>'; };
    const more = '<div class="more"' + (open ? '' : ' hidden') + '>' +
      (leg.raw_text ? '<div class="raw">Slip: “' + esc(leg.raw_text) + '”</div>' : '') +
      (r.playerLine ? '<div>Box score: ' + esc(r.playerLine) + '</div>' : '') +
      (r.gameText ? '<div>Game: ' + esc(r.gameText) + '</div>' : '') +
      (manualBits.length ? '<div>' + esc(manualBits.join(' · ')) + '</div>' : '') +
      '<div class="btns">' + a('edit-leg', '✎ Edit') + (canValue ? a('set-value', '# Enter value') : '') + a('mark-hit', '✓ Hit') + a('mark-miss', '✕ Miss') +
      ((leg.manual || leg.manualValue != null) ? a('auto', '↺ Auto') : '') + '</div></div>';
    return '<li class="leg s-' + r.state + '" data-leg="' + leg.id + '" tabindex="0" aria-expanded="' + open + '">' +
      '<div class="badge"><span>' + BADGE[r.state] + '</span></div>' +
      '<div class="body"><div class="l-top"><span class="l-title">' + esc(r.title) + '</span><span class="odds">' + esc(leg.odds) + '</span></div>' +
      mid +
      '<div class="l-sub"><span class="detail">' + esc(r.detail) + '</span><span class="game">' +
      esc(r.kind === 'score' ? (r.gameText.split(' · ')[1] || '') : r.gameText) +
      ((['player_prop', 'anytime_td', 'first_td', 'last_td', 'first_basket'].indexOf(leg.market) >= 0 && S.games[leg.gameId] && S.games[leg.gameId].away && S.games[leg.gameId].home) ?
        ' <small class="prop-score">' + esc(S.games[leg.gameId].away.abbr + ' ' + S.games[leg.gameId].away.score + '–' + S.games[leg.gameId].home.abbr + ' ' + S.games[leg.gameId].home.score) + '</small>' : '') +
      '</span></div>' +
      more + '</div></li>';
  }

  /* Legs in kickoff order (earliest first); legs with no matched game keep their slip order at the end. */
  function kickoffOrder(p) {
    const t = function (l) { const g = S.games[l.gameId]; const v = g && g.date ? Date.parse(g.date) : NaN; return isNaN(v) ? Infinity : v; };
    return p.legs.map(function (l, i) { return { i: i, t: t(l) }; })
      .sort(function (a, b) { return a.t === b.t ? a.i - b.i : (a.t < b.t ? -1 : 1); })
      .map(function (x) { return x.i; });
  }

  function parlayHTML(p) {
    const order = kickoffOrder(p);
    const all = resultsFor(p);
    const results = order.map(function (i) { return all[i]; });
    const legsSorted = order.map(function (i) { return p.legs[i]; });
    const sum = E.summarize(results);
    const pill = { pending: ['pending', 'Not started'], live: ['live', 'Live · ' + sum.hits + '/' + sum.total + ' ✓'], won: ['won', 'Won ✓'], lost: ['lost', 'Lost ✕'], void: ['void', 'Void'] }[sum.status];
    const title = (p.name ? esc(p.name) : (p.legs.length + '-Leg ' + (BET_LABEL[p.betType] || 'Parlay'))) +
      '<small>' + (p.name ? p.legs.length + '-Leg ' + esc(BET_LABEL[p.betType] || 'Parlay') + ' · ' : '') + esc((p.sportsbook || (p.demo ? 'Demo' : 'Bet slip')) + (p.credit ? ' · Offshore (credit)' : '')) + '</small>';
    const segs = results.map(function (r) { return '<i class="seg ' + (['hit', 'miss', 'live', 'push', 'void'].indexOf(r.state) >= 0 ? r.state : '') + '"></i>'; }).join('');
    const shownWarns = (p.warnings || []).filter(usefulWarning);
    const warns = shownWarns.length ? '<div class="hint" style="color:#fbbf24;margin-top:8px">⚠ ' + shownWarns.map(esc).join(' · ') + '</div>' : '';
    const upd = p.demo ? 'Demo · simulated games' : (S.lastUpdate ? 'Updated ' + new Date(S.lastUpdate).toLocaleTimeString() : 'Waiting for data…');
    const collapsed = S.collapsed.has(p.id);
    return '<article class="parlay p-' + sum.status + (collapsed ? ' collapsed' : '') + '" data-p="' + p.id + '">' +
      '<div class="ph" role="button" tabindex="0" aria-expanded="' + !collapsed + '"><div class="ph-top"><div class="ph-title">' + title + '</div><span class="pill ' + pill[0] + '">' + esc(pill[1]) + '</span><span class="chev" aria-hidden="true"></span></div>' +

      '<div class="money">' + (p.credit
        ? '<div><label>RISK</label><b>' + money(p.wager) + '</b></div><div class="payout"><label>TO WIN</label><b>' + money(p.wager != null && p.payout != null ? Math.round((p.payout - p.wager) * 100) / 100 : null) + '</b></div>'
        : '<div><label>WAGER</label><b>' + money(p.wager) + '</b></div><div class="payout"><label>PAYOUT</label><b>' + money(p.payout) + '</b></div>') +
      '<div><label>ODDS</label><b>' + esc(p.odds || '—') + '</b></div></div>' +
      '<div class="segs">' + segs + '</div>' + warns + (p.note ? '<div class="p-note">Your note: ' + esc(p.note) + '</div>' : '') + '</div>' +
      '<div class="pbody"' + (collapsed ? ' hidden' : '') + '>' +
      '<ul class="legs">' + legsSorted.map(function (l, i) { return legHTML(p, l, results[i]); }).join('') + '</ul>' +
      '<div class="pf"><span>' + esc(upd) + '</span><span class="btns"><button class="btn small' + (p.credit ? ' on' : '') + '" data-act="offshore" data-p="' + p.id + '" aria-pressed="' + !!p.credit + '">Offshore' + (p.credit ? ' ✓' : '') + '</button><button class="btn small" data-act="edit-bet" data-p="' + p.id + '">Edit bet</button><button class="btn small danger" data-act="clear-slip" data-p="' + p.id + '">Clear slip</button></span></div></div></article>';
  }

  /* ---------------- all-games dropdown (only when slips cover different games) ---------------- */
  // Each game is a row; open it to see every market on that game once, with the bets it is part of.
  const MARKET_ORDER = { moneyline: 0, spread: 1, total: 2, team_total: 3 };
  const GLYPH = { hit: '✓', miss: '✕', push: '–', void: '∅', unresolved: '?', live: '●', pending: '○' };
  // A leg key: the same bet on the same game in two slips is one row here.
  const legKey = function (r, l) { return r.title + '|' + (l.period || 'full'); };
  function gameLegs(gameId, slips) {
    const byKey = {};
    slips.forEach(function (sl, si) {
      sl.p.legs.forEach(function (l, li) {
        if (l.gameId !== gameId) return;
        const r = sl.results[li], key = legKey(r, l);
        const e = byKey[key] = byKey[key] || { key: key, r: r, market: l.market, slips: [] };
        if (e.slips.indexOf(si) < 0) e.slips.push(si);
      });
    });
    return Object.keys(byKey).map(function (k) { return byKey[k]; }).sort(function (x, y) {
      const a = MARKET_ORDER[x.market] == null ? 9 : MARKET_ORDER[x.market], b = MARKET_ORDER[y.market] == null ? 9 : MARKET_ORDER[y.market];
      return a - b || (x.r.title < y.r.title ? -1 : 1);
    });
  }
  const r2c = function (n) { return Math.round(n * 100) / 100; };
  /* What a set of slips puts on something: everything staked, split into still in play and already lost (a slip with a missed leg). */
  function stakeOf(list) {
    let total = 0, play = 0, lost = 0, nPlay = 0, nLost = 0;
    list.forEach(function (sl) {
      const w = sl.p.wager;
      if (sl.busted) nLost++; else nPlay++;
      if (w == null) return;
      total += w; if (sl.busted) lost += w; else play += w;
    });
    return { total: r2c(total), play: r2c(play), lost: r2c(lost), nPlay: nPlay, nLost: nLost };
  }
  // Only worth showing once money is lost: with nothing lost, the total above it IS what's in play.
  function splitHTML(st) {
    if (!st.nLost) return '';
    return '<span class="gp-split"><span class="gp-play">' + money(st.play) + ' in play</span> <span class="gp-dot">·</span> <span class="gp-lost">' + money(st.lost) + ' lost</span></span>';
  }
  /* One slip under a leg: its size, what it risked and can win, and every one of its legs as a tag colored by how that leg is doing. */
  function slipHTML(sl, key) {
    const p = sl.p, n = p.legs.length;
    const size = n === 1 ? 'Single' : n + '-leg ' + (BET_LABEL[p.betType] && p.betType !== 'single' ? BET_LABEL[p.betType] : 'Parlay').toLowerCase();
    // a payout the slip didn't show (0 or missing) has no to-win to print, rather than a negative one
    const toWin = p.wager != null && p.payout != null && p.payout > p.wager ? r2c(p.payout - p.wager) : null;
    const amt = sl.busted
      ? '<span class="gp-samt gp-lostamt">' + money(p.wager) + '</span>'
      : '<span class="gp-samt">' + money(p.wager) + (toWin != null ? ' <span class="gp-tw">to win</span> <span class="gp-win">' + money(toWin) + '</span>' : '') + '</span>';
    const tags = p.legs.map(function (l, li) {
      const r = sl.results[li], st = ['hit', 'miss', 'live', 'push'].indexOf(r.state) >= 0 ? r.state : 'pending';
      const me = l.gameId && legKey(r, l) === key && l.gameId === sl.gameId;
      return '<span class="gp-tag t-' + st + (me ? ' me' : '') + '">' + esc(sl.short[li]) + '</span>';
    }).join('');
    return '<div class="gp-slip' + (sl.busted ? ' busted' : '') + '"><div class="gp-shead"><b>' + esc(size) + (sl.busted ? ' <span class="gp-bust">· busted</span>' : '') + '</b>' + amt + '</div><div class="gp-tags">' + tags + '</div></div>';
  }

  function renderGames() {
    const el = $('#gamesPanel'); if (!el) return;
    const slips = S.parlays.filter(function (p) { return p.legs.some(function (l) { return l.gameId && S.games[l.gameId]; }); });
    const byGame = {};
    slips.forEach(function (p, pi) {
      p.legs.forEach(function (l) {
        if (!l.gameId || !S.games[l.gameId]) return;
        (byGame[l.gameId] = byGame[l.gameId] || { g: S.games[l.gameId], slips: [] });
        if (byGame[l.gameId].slips.indexOf(pi) < 0) byGame[l.gameId].slips.push(pi);
      });
    });
    const rows = Object.keys(byGame).map(function (k) { return byGame[k]; });
    // Shown whenever any slip has a game placed (one slip too: it still has the live field view and the totals).
    if (!slips.length || !rows.length) { el.hidden = true; el.innerHTML = ''; return; }
    rows.sort(function (a, b) { const x = Date.parse(a.g.date), y = Date.parse(b.g.date); return (isNaN(x) ? Infinity : x) - (isNaN(y) ? Infinity : y); });
    // every slip graded once: its legs' states, short labels and whether it is already busted
    const info = slips.map(function (p) {
      const results = p.legs.map(function (l) { return E.evaluateLeg(l, l.gameId ? S.games[l.gameId] || null : null); });
      return { p: p, results: results, busted: E.summarize(results).status === 'lost', short: p.legs.map(function (l) { return E.autoName([l], S.games).text || l.raw_text || 'Leg'; }) };
    });
    const open = !!S.gamesOpen;
    el.hidden = false;
    el.innerHTML = '<button class="gp-head" type="button" aria-expanded="' + open + '" data-gp="toggle"><span><b>All games</b><small>' + rows.length + ' game' + (rows.length === 1 ? '' : 's') + ' across ' + slips.length + ' slip' + (slips.length === 1 ? '' : 's') + '</small></span><span class="chev' + (open ? '' : ' down') + '" aria-hidden="true"></span></button>' +
      '<div class="gp-body"' + (open ? '' : ' hidden') + '>' + rows.map(function (r) {
        const g = r.g, pre = g.state === 'pre', gid = g.id, isOpen = S.gamesExpanded.has(gid);
        const legs = gameLegs(gid, info);
        let legHtml = '';
        if (isOpen) {
          const gst = stakeOf(r.slips.map(function (pi) { return info[pi]; }));
          legHtml = '<div class="gp-gtot"><span class="gp-glabel">ON THIS GAME</span><span class="gp-gnum"><b>' + money(gst.total) + '</b>' + splitHTML(gst) + '</span></div>' +
            '<ul class="gp-legs">' + legs.map(function (e) {
              const rr = e.r, prog = rr.kind === 'bar' || rr.kind === 'total' ? (rr.valueText != null && rr.targetText != null ? rr.valueText + ' / ' + rr.targetText + (rr.unit ? ' ' + rr.unit : '') : '') : (rr.scoreText || '');
              const mine = e.slips.map(function (si) { return Object.assign({ gameId: gid }, info[si]); });
              const order = mine.filter(function (x) { return !x.busted; }).concat(mine.filter(function (x) { return x.busted; }));   // busted slips sink to the bottom
              const st = stakeOf(mine);
              return '<li class="gp-leg st-' + esc(rr.state) + '"><i aria-hidden="true">' + (GLYPH[rr.state] || '○') + '</i><div class="gp-ltxt">' +
                '<div class="gp-lhead"><div><span class="gp-ltitle">' + esc(rr.title) + '</span>' + (prog ? '<span class="gp-lprog">' + esc(prog) + '</span>' : '') + '</div>' +
                // one leg on the game: its stake is the game total just above, so it isn't repeated
                (legs.length > 1 ? '<div class="gp-lstake"><b>' + money(st.total) + '</b>' + splitHTML(st) + '</div>' : '') + '</div>' +
                order.map(function (sl) { return slipHTML(sl, e.key); }).join('') + '</div></li>';
            }).join('') + '</ul>';
        }
        return '<div class="gp-row' + (isOpen ? ' open' : '') + '"><button type="button" class="gp-main" data-gp-game="' + esc(gid) + '" aria-expanded="' + isOpen + '"><span class="gp-teams">' + esc(g.away.abbr) + (pre ? '' : ' <b>' + esc(g.away.score) + '</b>') + ' @ ' + esc(g.home.abbr) + (pre ? '' : ' <b>' + esc(g.home.score) + '</b>') + '</span>' +
          '<span class="gp-right"><span class="gp-count">' + legs.length + ' bet' + (legs.length === 1 ? '' : 's') + '</span><span class="gp-status' + (g.state === 'in' ? ' live' : '') + '">' + esc(E.gameStatusText(g)) + '</span><span class="chev' + (isOpen ? '' : ' down') + '" aria-hidden="true"></span></span></button>' + sitHtml(g) + legHtml + '</div>';
      }).join('') + gamesTotals(slips, info) + openBetsHTML(info) + '</div>';
  }

  /* Live football tracker for a game row: who has the ball, down & distance, and a little field with the ball and first-down line. */
  function sitHtml(g) {
    const t = g && g.sit;
    if (!t || g.state !== 'in' || /half|end of|final|delay|postponed/i.test(String(g.detail || '') + ' ' + String(g.clock || ''))) return '';
    const pct = function (x) { return Math.max(0, Math.min(100, (10 + x) / 120 * 100)); };
    const dirCls = t.poss === 'away' ? 'r' : t.poss === 'home' ? 'l' : '';
    const head = (t.possAbbr ? '<b class="gp-ball">' + esc(t.possAbbr) + ' ball</b>' : '') +
      (t.dd ? '<span class="gp-dd">' + esc(t.dd) + '</span>' : '') +
      (t.spot ? '<span class="gp-spot">at ' + esc(t.spot) + '</span>' : '') +
      (t.red ? '<span class="gp-red">RED ZONE</span>' : '');
    const field = t.x == null ? '' :
      '<div class="gp-field" role="img" aria-label="' + esc((t.possAbbr ? t.possAbbr + ' ball, ' : '') + (t.dd ? t.dd + ', ' : '') + (t.spot ? 'at ' + t.spot : '')) + '">' +
        '<span class="gp-ez a">' + esc(g.away.abbr) + '</span><span class="gp-ez h">' + esc(g.home.abbr) + '</span>' +
        (t.poss && t.toGoal != null ? '<span class="gp-drive ' + dirCls + '" style="left:' + pct(Math.min(t.x, t.x + (dirCls === 'r' ? 1 : -1) * t.toGoal)).toFixed(2) + '%;width:' + (Math.abs(pct(t.x) - pct(dirCls === 'r' ? 100 : 0))).toFixed(2) + '%"></span>' : '') +
        (t.fd != null ? '<span class="gp-fd" style="left:' + pct(t.fd).toFixed(2) + '%"></span>' : '') +
        '<span class="gp-puck ' + dirCls + '" style="left:' + pct(t.x).toFixed(2) + '%"></span></div>';
    return '<div class="gp-sit"' + (t.red ? ' data-red="1"' : '') + '><div class="gp-sit-top">' + head + '</div>' + field +
      (t.last ? '<div class="gp-last">' + esc(t.last) + '</div>' : '') + '</div>';
  }

  /* Total risk and total to win across every slip in the panel (credit and cash alike). Risk counts every stake;
     to win counts only slips that can still pay (a busted slip can't win anything). Both open the Open bets list. */
  function gamesTotals(slips, info) {
    let risk = 0, win = 0, counted = 0;
    slips.forEach(function (p, i) {
      if (p.wager == null) return;
      risk += p.wager; counted++;
      if (p.payout != null && p.payout > p.wager && !(info && info[i] && info[i].busted)) win += p.payout - p.wager;
    });
    if (!counted) return '';
    const credit = slips.reduce(function (n, p) { return n + (p.credit && p.wager != null ? p.wager : 0); }, 0);
    const cell = function (mode, label, value, cls, extra) {
      const on = S.openBets === mode;
      return '<button type="button" class="gp-tcell' + (on ? ' sel' : '') + '" data-gp-open="' + mode + '" aria-expanded="' + on + '"><label>' + label + '</label><b' + (cls ? ' class="' + cls + '"' : '') + '>' + value + '</b>' + (extra || '') +
        '<span class="gp-thint">' + (on ? 'Hide' : 'View bets') + ' ›</span></button>';
    };
    return '<div class="gp-total">' +
      cell('risk', 'TOTAL RISK', money(Math.round(risk * 100) / 100), '', credit ? '<small>incl. ' + money(Math.round(credit * 100) / 100) + ' credit</small>' : '') +
      cell('win', 'TO WIN', money(Math.round(win * 100) / 100), 'win') +
      '<div class="gp-tcell static"><label>SLIPS</label><b>' + counted + '</b></div></div>';
  }

  /* Every open slip, the same way a slip shows under a game: stake, to win and each leg as a colored tag.
     Opened from TOTAL RISK (biggest stake first) or TO WIN (biggest payout first); busted slips sink to the bottom. */
  function openBetsHTML(info) {
    const mode = S.openBets;
    if (mode !== 'risk' && mode !== 'win') return '';
    const tw = function (x) { const p = x.p; return p.wager != null && p.payout != null && p.payout > p.wager ? p.payout - p.wager : 0; };
    const key = mode === 'risk' ? function (x) { return x.p.wager || 0; } : tw;
    const alive = info.filter(function (x) { return !x.busted; }).sort(function (a, b) { return key(b) - key(a); });
    const dead = info.filter(function (x) { return x.busted; }).sort(function (a, b) { return (b.p.wager || 0) - (a.p.wager || 0); });
    const all = alive.concat(dead), st = stakeOf(all);
    return '<div class="gp-open"><div class="gp-gtot"><span class="gp-glabel">OPEN BETS · ' + all.length + ' SLIP' + (all.length === 1 ? '' : 'S') +
      '<span class="gp-osort">Sorted by ' + (mode === 'risk' ? 'stake' : 'to win') + '</span></span>' +
      '<span class="gp-gnum"><b>' + money(st.total) + '</b>' + splitHTML(st) + '</span></div>' +
      '<div class="gp-oslips">' + all.map(function (x) { return slipHTML(x, null); }).join('') + '</div></div>';
  }

  function render() {
    const root = $('#parlays');
    const prev = {};
    root.querySelectorAll('.leg').forEach(function (li) {
      const f = li.querySelector('.fill, .mini i');
      if (f) prev[li.dataset.leg] = f.style.width;
    });
    const focusId = document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.leg : null;
    root.innerHTML = S.parlays.map(parlayHTML).join('');
    root.querySelectorAll('.leg').forEach(function (li) {
      const f = li.querySelector('.fill, .mini i');
      if (!f) return;
      const target = f.style.width;
      f.style.width = prev[li.dataset.leg] != null ? prev[li.dataset.leg] : '0%';
      void f.offsetWidth;
      requestAnimationFrame(function () { f.style.width = target; });
    });
    if (focusId) { const el = root.querySelector('.leg[data-leg="' + focusId + '"]'); if (el) el.focus({ preventScroll: true }); }
    $('#empty').hidden = S.parlays.length > 0 || S.pending.length > 0;
    renderGames();
  }

  function renderPending() {
    $('#pending').innerHTML = S.pending.map(function (x) {
      return '<div class="pending-card' + (x.error ? ' err' : '') + '" data-pid="' + x.id + '">' +
        (x.thumb ? '<img alt="" src="' + x.thumb + '">' : '') +
        '<div class="grow">' + (x.error ? '<b>Couldn’t read that slip</b><div class="msg">' + esc(x.error) + '</div>' : '<b>Reading your slip…</b><div class="hint">Finding every leg and market</div>') + '</div>' +
        (x.error ? '<button class="btn small" data-pact="retry" data-pid="' + x.id + '">Retry</button><button class="btn small ghost" data-pact="dismiss" data-pid="' + x.id + '">Dismiss</button>' : '<div class="loader"></div>') + '</div>';
    }).join('');
    $('#empty').hidden = S.parlays.length > 0 || S.pending.length > 0;
  }

  function renderBanner() {
    const b = $('#banner');
    let html = '', cls = 'banner';
    if (S.serverDown) { cls += ' error'; html = 'Can’t reach the Parlay Tracker server. Start it with <code>npm start</code> and open <b>http://localhost:3000</b> (don’t open the HTML file directly).'; }
    else if (S.fetchError) { cls += ' error'; html = 'Live scores unavailable right now: ' + esc(S.fetchError) + ' — retrying automatically.'; }
    else if (S.config.hasServerKey === false && !lsGet(LS_KEY)) { html = 'Slip reading isn’t set up yet: the server has no OPENAI_API_KEY.'; }
    else if (C.cloud && !C.cloud.user) { html = 'Sign in to sync your slips and portfolio across devices. <button class="btn small" id="bannerKey">Open Settings</button>'; }
    b.className = cls; b.hidden = !html; b.innerHTML = html;
  }

  /* ---------------- diagnostics: tell the server when something looks wrong (shows up in Render → Logs) ---------------- */
  const reported = new Set();
  let reportCount = 0;
  function report(ev, data, key) {
    try {
      if (key) { if (reported.has(key)) return; reported.add(key); }
      if (++reportCount > 40) return;
      const u = C.cloud && C.cloud.user ? String(C.cloud.user.id || '').slice(0, 8) : '';
      fetch(API_BASE + '/api/log', { method: 'POST', headers: { 'content-type': 'application/json' }, keepalive: true, body: JSON.stringify({ ev: ev, uid: u, data: data }) }).catch(function () {});
    } catch (e) { /* diagnostics must never break the app */ }
  }
  window.addEventListener('error', function (e) { report('js_error', { msg: String(e.message || '').slice(0, 200), at: String(e.filename || '').split('/').pop() + ':' + e.lineno }); });
  window.addEventListener('unhandledrejection', function (e) { report('js_rejection', { msg: String((e.reason && e.reason.message) || e.reason || '').slice(0, 200) }); });
  // Legs whose game started but whose player isn't found, and legs no game could be found for, with everything needed to see why.
  function auditLegs() {
    S.parlays.forEach(function (p) {
      if (p.demo) return;
      p.legs.forEach(function (l) {
        const brief = { slip: String(p.id).slice(0, 6), player: l.player, team: l.team, resolved: l.teamResolved, league: l.league, market: l.market, stat: l.stat, side: l.side, line: l.line, raw: String(l.raw_text || '').slice(0, 60), gameId: l.gameId };
        if (!l.gameId && l.market !== 'other' && !l.noResolve) { report('unresolved_leg', brief, 'u' + l.id); return; }
        const g = S.games[l.gameId];
        if (!g) return;
        if (l.player && g.state !== 'pre' && !l.manual) {
          const r = E.evaluateLeg(l, g);
          if (/^Not in the box score/.test(r.detail || '')) report('no_player_in_box', Object.assign({ game: g.away && g.home ? g.away.abbr + '@' + g.home.abbr : '', gl: g.league, players: (g.players || []).length, state: g.state }, brief), 'n' + l.id);
        }
        if (E.hasLine && ['spread', 'total', 'team_total', 'player_prop'].indexOf(l.market) >= 0 && l.side !== 'yes' && !E.hasLine(l)) report('missing_line', brief, 'm' + l.id);
      });
    });
  }

  const RESOLVER_V = 4;   // bump to make every prop with no matchup on its slip get placed again

  /* ---------------- refresh loop ---------------- */
  async function refreshAll() {
    if (S.busy) { S.again = true; return; }
    S.busy = true; document.body.classList.add('spinning');
    let err = null;
    try {
      const need = [], slipOf = {};
      // Props placed by the old resolver may sit in a college game with the same player name; place those once more.
      S.parlays.forEach(function (p) { if (p.demo) return; p.legs.forEach(function (l) {
        if (l.gameId && !l.pinned && ((l.player && !l.team && !l.away_team && !l.home_team) || (l.away_team && l.home_team)) && (l.rv || 0) < RESOLVER_V && Date.now() - (p.createdAt || 0) < 3 * 864e5) { l.prevGame = [l.gameId, l.teamResolved]; l.gameId = null; l.teamResolved = null; }
      }); });
      S.parlays.forEach(function (p) { p.legs.forEach(function (l) { E.applyLadder(l, false); if (!l.gameId && !l.noResolve && l.market !== 'other') { need.push(l); slipOf[l.id] = p.id; } }); });
      if (need.length) {
        try {
          const j = await api('/api/resolve', { method: 'POST', body: JSON.stringify({ legs: need.map(function (l) { return { id: l.id, slip: slipOf[l.id] || '', market: l.market, team: l.team, player: l.player, away_team: l.away_team, home_team: l.home_team, game_date: l.game_date, league: l.league || null }; }) }) });
          (j.results || []).forEach(function (r) {
            const l = need.find(function (x) { return x.id === r.id; });
            if (l) { if (r.gameId) { l.gameId = r.gameId; l.rv = RESOLVER_V; } if (r.team) l.teamResolved = r.team; if (r.league) l.league = r.league; }
          });
        } catch (e) { err = e.message; }
        // a leg that was re-checked but got no better game keeps the one it had (and on a network error it just tries again next time)
        need.forEach(function (l) {
          if (!l.prevGame) return;
          if (!l.gameId) { l.gameId = l.prevGame[0]; l.teamResolved = l.teamResolved || l.prevGame[1]; if (!err) l.rv = RESOLVER_V; }
          delete l.prevGame;
        });
      }
      const ids = [], leagueOf = {};
      S.parlays.forEach(function (p) { p.legs.forEach(function (l) { if (l.gameId && ids.indexOf(l.gameId) < 0) ids.push(l.gameId); if (l.gameId && l.league) leagueOf[l.gameId] = l.league; }); });
      await Promise.all(ids.map(async function (id) {
        try { S.games[id] = await fetchGame(id, leagueOf[id]); } catch (e) { err = e.message; }
      }));
      S.fetchError = err; S.serverDown = false;
      S.lastUpdate = Date.now();
      refreshNames();
      S.parlays.forEach(function (p) { if (!p.demo) applyOdds(p); });
      auditLegs();
      save();
    } catch (e) { S.fetchError = e.message; }
    S.busy = false; document.body.classList.remove('spinning');
    render(); renderBanner(); schedule();
    if (S.again) { S.again = false; setTimeout(refreshAll, 50); }
  }

  function schedule() {
    clearTimeout(S.timer);
    if (!S.parlays.length) return;
    const gs = [];
    S.parlays.forEach(function (p) { p.legs.forEach(function (l) { if (S.games[l.gameId]) gs.push(S.games[l.gameId]); }); });
    const unresolved = S.parlays.some(function (p) { return p.legs.some(function (l) { return !l.gameId && l.market !== 'other'; }); });
    let delay = 5 * 60000;
    if (gs.some(function (g) { return g.state === 'in'; })) delay = 20000;
    else if (gs.some(function (g) { return g.state === 'pre'; })) delay = 60000;
    if (unresolved || S.fetchError) delay = Math.min(delay, 30000);
    S.timer = setTimeout(refreshAll, delay);
  }

  function startDemoClock() {
    clearInterval(S.demoTimer);
    if (!S.parlays.some(function (p) { return p.demo; })) return;
    S.demoTimer = setInterval(function () {
      if (Demo.done()) { clearInterval(S.demoTimer); }
      Demo.tick(0.06);
      refreshAll();
    }, 2000);
  }

  /* ---------------- upload ---------------- */
  function prepImage(file) {
    return new Promise(function (resolve, reject) {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = function () {
        try {
          /* The vision model downsizes anything over ~1568px on its long edge, which turns a long phone
             screenshot (many legs) into unreadable mush. So: keep full width, and cut tall images into
             overlapping ~1500px slices that are each read at full resolution. */
          const nw = img.naturalWidth, nh = img.naturalHeight;
          const LONG = 1568, TILE = 1500, OVERLAP = 180;
          const sc = nh > nw ? Math.min(1, 1200 / nw) : Math.min(1, LONG / nw);
          const w = Math.max(1, Math.round(nw * sc)), h = Math.max(1, Math.round(nh * sc));
          const spans = [];
          if (h <= LONG) spans.push([0, h]);
          else for (let y = 0; ;) { const end = Math.min(h, y + TILE); spans.push([y, end]); if (end >= h) break; y = end - OVERLAP; }
          const tiles = spans.map(function (s) {
            const th = s[1] - s[0];
            const c = document.createElement('canvas'); c.width = w; c.height = th;
            const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, th);
            ctx.drawImage(img, 0, s[0] / sc, nw, th / sc, 0, 0, w, th);
            let q = 0.9, data = c.toDataURL('image/jpeg', q);
            while (data.length > 6.2e6 && q > 0.4) { q -= 0.1; data = c.toDataURL('image/jpeg', q); }
            return { mediaType: 'image/jpeg', data: data.split(',')[1] };
          });
          const tc = document.createElement('canvas'); const ts = 120 / Math.max(nw, nh);
          tc.width = Math.max(1, Math.round(nw * ts)); tc.height = Math.max(1, Math.round(nh * ts));
          tc.getContext('2d').drawImage(img, 0, 0, tc.width, tc.height);
          URL.revokeObjectURL(url);
          resolve({ tiles: tiles, thumb: tc.toDataURL('image/jpeg', 0.6) });
        } catch (e) { reject(e); }
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('Could not open that image. Use a PNG or JPG screenshot (HEIC isn’t supported by this browser).')); };
      img.src = url;
    });
  }

  async function processGroup(entry) {
    entry.error = null; renderPending();
    try {
      const imgs = [];
      for (const f of entry.files) imgs.push(await prepImage(f));
      if (!entry.thumb) entry.thumb = imgs[0].thumb;
      const tiles = [].concat.apply([], imgs.map(function (i) { return i.tiles; }));
      if (tiles.length > 12) throw new Error('That screenshot is extremely long (' + tiles.length + ' slices). Upload it in two or three smaller pieces.');
      renderPending();
      const j = await api('/api/parse', { method: 'POST', body: JSON.stringify({ images: tiles, note: entry.note || '', straights: !!entry.straights }) });
      const bets = (j.bets && j.bets.length ? j.bets : [j.bet || {}]).map(function (b) { return buildParlay(b, entry.thumb); }).filter(function (p) { return p.legs.length; });
      if (!bets.length) throw new Error('No bets found in that image. Try a clearer or fuller screenshot.');
      // Never load a slip whose lines didn't come through (it would show 0s and "clear" everything). The same screenshot usually reads
      // fine on the next try; after three tries it is saved anyway and the empty legs say "line missing" until they're edited.
      const bare = [];
      bets.forEach(function (p) { p.legs.forEach(function (l) {
        if (['spread', 'total', 'team_total', 'player_prop'].indexOf(l.market) >= 0 && l.side !== 'yes' && !E.hasLine(l)) bare.push(l.player || l.team || l.raw_text || 'a leg');
      }); });
      entry.tries = (entry.tries || 0) + 1;
      if (bare.length && entry.tries < 3) {
        report('parse_blocked', { try: entry.tries, legs: bets.reduce(function (n, p) { return n + p.legs.length; }, 0), bare: bare.slice(0, 6) });
        throw new Error('Couldn’t read the lines for ' + bare.slice(0, 3).join(', ') + (bare.length > 3 ? ' and ' + (bare.length - 3) + ' more' : '') + '. Tap Retry — the same screenshot usually reads fine the second time.');
      }
      if (bare.length) report('parse_saved_without_lines', { bare: bare.slice(0, 6) });
      S.pending = S.pending.filter(function (x) { return x.id !== entry.id; });
      if (entry.note) {
        bets.forEach(function (p) { p.note = entry.note; });
        const box = $('#slipNote'); if (box && box.value.trim() === entry.note) box.value = '';   // used up; a new note goes with the next slip
      }
      if (entry.straights) setStraights(false);   // like the note, it goes with one upload; the next screenshot is read normally
      bets.reverse().forEach(function (p) { S.parlays.unshift(p); });
      save(); renderPending(); render(); refreshAll();
      const warn = [].concat.apply([], bets.map(function (p) { return (p.warnings || []).filter(usefulWarning); }));
      if (bets.length > 1) toast(bets.length + ' bets found — each is tracked separately.');
      else if (warn.length) toast('Check this slip: ' + warn[0]);
    } catch (e) {
      entry.error = e.message || 'Something went wrong.';
      if (/Failed to fetch|NetworkError/i.test(entry.error)) entry.error = 'Can’t reach the server. Is it running?';
      renderPending();
    }
  }

  /* "Straight bets": tells the reader every row of the next screenshot is its own single bet. */
  function setStraights(on) {
    const b = $('#straightBtn'); if (!b) return;
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
    b.textContent = on ? 'Straight bets ✓' : 'Straight bets';
  }

  function handleFiles(list) {
    const files = Array.prototype.slice.call(list || []).filter(function (f) { return /^image\//.test(f.type) || /\.(png|jpe?g|webp|gif|heic|heif)$/i.test(f.name); });
    if (!files.length) { toast('That doesn’t look like an image.'); return; }
    const combine = files.length > 1 && $('#combine').checked;
    const groups = combine ? [files] : files.map(function (f) { return [f]; });
    groups.forEach(function (g) {
      const noteBox = $('#slipNote');
      const straightBtn = $('#straightBtn');
      const entry = { id: uid(), files: g, thumb: null, error: null, note: noteBox ? noteBox.value.trim().slice(0, 300) : '', straights: !!(straightBtn && straightBtn.getAttribute('aria-pressed') === 'true') };
      S.pending.unshift(entry);
      processGroup(entry);
    });
  }

  /* ---------------- leg / bet actions ---------------- */
  function findLeg(pid, lid) {
    const p = S.parlays.find(function (x) { return x.id === pid; });
    const l = p && p.legs.find(function (x) { return x.id === lid; });
    return { p: p, l: l };
  }

  function act(name, pid, lid) {
    const f = findLeg(pid, lid), p = f.p, l = f.l;
    if (!p) return;
    if (name === 'offshore') {
      // One tap: bet on credit. Risk stays the stake, "to win" is the profit, a win books +to-win and a loss books −stake, and the stake
      // counts as wagered in the portfolio. Offshore slips print "to win", so if the payout read from the slip is no bigger than the
      // stake it was the to-win amount: turn it into the total returned.
      p.credit = !p.credit;
      if (p.credit && p.wager != null && p.payout != null && p.payout <= p.wager) p.payout = r2(p.wager + p.payout);
      applyOdds(p); save(); render(); toast(p.credit ? 'Marked offshore (credit).' : 'Back to a regular bet.'); return;
    }
    if (name === 'edit-bet') return openBetDialog(p);
    if (name === 'clear-slip') {
      const finish = function () {
        S.parlays = S.parlays.filter(function (x) { return x.id !== p.id; });
        p.legs.forEach(function (leg) { S.expanded.delete(leg.id); });
        save(); render(); renderPending();
        if (S.parlays.length) refreshAll();
        else { S.games = {}; clearTimeout(S.timer); clearInterval(S.demoTimer); }
        toast('Slip cleared.');
      };
      if (window.Portfolio) {
        // Offer to log it in the portfolio as Placed / Won / Lost before clearing.
        const results = resultsFor(p), sum = E.summarize(results);
        Portfolio.promptSave({
          parlay: p, status: sum.status,
          legs: p.legs.map(function (l, i) { return { title: results[i].title, state: results[i].state, odds: l.odds || '' }; }),
        }, finish);
      } else if (confirm('Clear this slip? This cannot be undone.')) finish();
      return;
    }
    if (!l) return;
    if (name === 'edit-leg') return openLegDialog(p, l);
    if (name === 'mark-hit') { l.manual = { state: 'hit' }; }
    else if (name === 'mark-miss') { l.manual = { state: 'miss' }; }
    else if (name === 'auto') { l.manual = null; l.manualValue = null; }
    else if (name === 'set-value') {
      const cur = l.manualValue != null ? l.manualValue : '';
      const v = prompt('Enter the current value for:\n' + E.describeLeg(l), cur);
      if (v === null) return;
      if (v.trim() === '') l.manualValue = null;
      else { const n = num(v); if (n == null) { toast('Enter a number.'); return; } l.manualValue = n; }
    }
    save(); render();
  }

  function toggleLeg(id) { if (S.expanded.has(id)) S.expanded.delete(id); else S.expanded.add(id); render(); }

  /* ---- dialogs ---- */
  let editing = null;

  const r2 = function (x) { return Math.round(x * 100) / 100; };
  const payLabel = function () { $('#bPayLbl').textContent = $('#bCredit').checked ? 'To win ($)' : 'Payout ($)'; };

  function openBetDialog(p) {
    editing = { p: p };
    $('#bName').value = p.name || ''; $('#bWager').value = p.wager == null ? '' : p.wager;
    $('#bCredit').checked = !!p.credit; payLabel();
    $('#bPayout').value = p.payout == null ? '' : (p.credit ? r2(p.payout - (p.wager || 0)) : p.payout);
    $('#bOdds').value = p.odds || ''; $('#bBook').value = p.sportsbook || '';
    $('#dlgBet').returnValue = ''; $('#dlgBet').showModal();
  }

  function dateLabel(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    return isNaN(d) ? '' : d.toLocaleString([], { weekday: 'short', month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }

  async function openLegDialog(p, l) {
    editing = { p: p, l: l };
    const sel = $('#lStat');
    sel.innerHTML = '<option value="">—</option>' + Object.keys(E.STAT_GROUPS).map(function (grp) {
      return '<optgroup label="' + esc(grp) + '">' + E.STAT_GROUPS[grp].map(function (k) { return '<option value="' + k + '">' + esc(E.STAT_LABEL[k]) + '</option>'; }).join('') + '</optgroup>';
    }).join('');
    $('#legRaw').textContent = l.raw_text ? 'From slip: “' + l.raw_text + '”' : '';
    $('#lMarket').value = l.market; $('#lPeriod').value = l.period || 'full'; $('#lTeam').value = l.team || ''; $('#lPlayer').value = l.player || '';
    $('#lStat').value = l.stat || ''; $('#lSide').value = l.side || ''; $('#lLine').value = l.line == null ? '' : l.line;
    const gs = $('#lGame'), lgSel = $('#lLeague');
    lgSel.value = l.league || '';
    function fillGames() {
      const want = lgSel.value, keep = gs.value;
      const opts = function (list) { return list.map(function (g) { return '<option value="' + esc(g.id) + '">' + esc(g.away.abbr + ' @ ' + g.home.abbr + ' · ' + dateLabel(g.date)) + '</option>'; }).join(''); };
      gs.innerHTML = '<option value="auto">Auto-detect</option>' + Object.keys(LEAGUE_NAMES).map(function (lk) {
        const list = S.gamesList.filter(function (g) { return (g.league || 'nfl') === lk; });
        return want && want !== lk || !list.length ? '' : '<optgroup label="' + esc(LEAGUE_NAMES[lk]) + '">' + opts(list) + '</optgroup>';
      }).join('');
      if (l.gameId && !Demo.isDemoId(l.gameId) && l.pinned) gs.value = l.gameId;
      if (keep && gs.querySelector('option[value="' + keep + '"]')) gs.value = keep;
    }
    lgSel.onchange = fillGames;
    fillGames();
    $('#dlgLeg').returnValue = ''; $('#dlgLeg').showModal();
    if (!S.gamesList.length && !Demo.isDemoId(l.gameId || '')) {
      try { S.gamesList = (await api('/api/games')).games || []; fillGames(); } catch (e) { /* optional */ }
    }
  }

  function wireDialogs() {
    $('#bCredit').addEventListener('change', function () {      // re-express what is typed so the money doesn't change
      const w = num($('#bWager').value), v = num($('#bPayout').value);
      if (w != null && v != null) $('#bPayout').value = $('#bCredit').checked ? r2(v - w) : r2(v + w);
      payLabel();
    });
    $('#dlgBet').addEventListener('close', function () {
      if ($('#dlgBet').returnValue !== 'save' || !editing) return;
      const p = editing.p;
      const typed = $('#bName').value.trim();
      if (typed !== (p.name || '')) { p.autoName = typed === ''; p.name = typed; if (!typed) refreshNames(); }
      p.credit = $('#bCredit').checked;
      p.wager = num($('#bWager').value);
      const entered = num($('#bPayout').value);
      p.payout = p.credit ? (entered != null && p.wager != null ? r2(p.wager + entered) : null) : entered;   // credit slips are typed as "to win"
      const typedOdds = $('#bOdds').value.trim();
      if (typedOdds === '') { p.oddsUser = false; p.odds = ''; }
      else if (typedOdds !== (p.odds || '')) { p.oddsUser = true; p.odds = typedOdds; }
      applyOdds(p);
      p.sportsbook = $('#bBook').value.trim();
      save(); render();
    });
    $('#btnDeleteBet').addEventListener('click', function () {
      if (!editing || !confirm('Delete this bet?')) return;
      S.parlays = S.parlays.filter(function (x) { return x.id !== editing.p.id; });
      $('#dlgBet').close('cancel'); save(); render(); renderPending(); startDemoClock();
    });
    $('#dlgLeg').addEventListener('close', function () {
      if ($('#dlgLeg').returnValue !== 'save' || !editing || !editing.l) return;
      const l = editing.l;
      l.market = $('#lMarket').value; l.period = $('#lPeriod').value; l.team = $('#lTeam').value.trim(); l.player = $('#lPlayer').value.trim();
      l.stat = $('#lStat').value || null; l.side = $('#lSide').value || null;
      const ln = $('#lLine').value.replace(/[−–]/g, '-').trim(); l.line = ln === '' ? null : num(ln);
      const g = $('#lGame').value, pickedLeague = $('#lLeague').value;
      if (g !== 'auto') {
        const pg = S.gamesList.find(function (x) { return x.id === g; });
        l.gameId = g; l.pinned = true; l.noResolve = false; l.league = pg && pg.league ? pg.league : (pickedLeague || l.league || '');
      } else if (!Demo.isDemoId(l.gameId || '')) { l.pinned = false; l.gameId = null; l.teamResolved = null; l.league = pickedLeague; }
      if (l.market === 'anytime_td') l.side = 'yes';
      save(); render(); refreshAll();
    });
    $('#btnDeleteLeg').addEventListener('click', function () {
      if (!editing || !editing.l) return;
      const p = editing.p;
      p.legs = p.legs.filter(function (x) { return x.id !== editing.l.id; });
      if (!p.legs.length) S.parlays = S.parlays.filter(function (x) { return x.id !== p.id; });
      $('#dlgLeg').close('cancel'); save(); render(); renderPending(); startDemoClock();
    });
    $('#btnClearAll').addEventListener('click', function () {
      if (!confirm('Delete ALL tracked bets?')) return;
      S.parlays = []; S.games = {}; S.expanded.clear(); save(); render(); renderPending(); $('#dlgSettings').close('cancel'); clearInterval(S.demoTimer);
    });
  }

  /* ---------------- init ---------------- */
  /* ---------------- updates ----------------
     A home-screen app can keep running yesterday's files for a long time. BUILD must equal the ?v= tag on the scripts in index.html;
     when the live index.html carries a different tag, the page reloads itself once to pick up the new version. */
  const BUILD = '20261215a';
  let lastUpdateCheck = 0;
  async function checkForUpdate() {
    if (Date.now() - lastUpdateCheck < 60000 || !/^https?:/.test(location.protocol)) return;
    lastUpdateCheck = Date.now();
    try {
      const res = await fetch('index.html?check=' + Date.now(), { cache: 'no-store' });
      if (!res.ok) return;
      const m = (await res.text()).match(/app\.js\?v=([\w.-]+)/);
      if (!m || m[1] === BUILD) return;
      const key = 'pt-reloaded-for';
      let tried = null; try { tried = sessionStorage.getItem(key); } catch (e) { /* private mode */ }
      if (tried === m[1]) return;                       // already reloaded once for this version: don't loop
      try { sessionStorage.setItem(key, m[1]); } catch (e) { /* ignore */ }
      save();
      location.reload();
    } catch (e) { /* offline: try again later */ }
  }

  function init() {
    load();
    checkForUpdate();
    const drop = $('#drop'), file = $('#file');
    // Keep desktop click-to-upload, but on touch devices let the box act as a paste target.
    drop.addEventListener('click', function (e) {
      if (e.target.closest('#combineWrap')) return;
      drop.focus();
      if (!window.matchMedia('(pointer: coarse)').matches) file.click();
    });
    drop.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        if (window.matchMedia('(pointer: coarse)').matches) drop.focus();
        else file.click();
      }
    });
    const choosePhoto = $('#choosePhoto');
    if (choosePhoto) choosePhoto.addEventListener('click', function () { file.click(); });
    $('#combineWrap').hidden = false;
    $('#combineWrap').addEventListener('click', function (e) { e.stopPropagation(); });
    const sb = $('#straightBtn');
    if (sb) sb.addEventListener('click', function (e) { e.stopPropagation(); setStraights(sb.getAttribute('aria-pressed') !== 'true'); });
    file.addEventListener('change', function () { handleFiles(file.files); file.value = ''; });
    ['dragenter', 'dragover'].forEach(function (ev) { window.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.add('over'); }); });
    ['dragleave', 'drop'].forEach(function (ev) { window.addEventListener(ev, function (e) { e.preventDefault(); if (ev === 'drop' || e.target === document.documentElement || !e.relatedTarget) drop.classList.remove('over'); }); });
    window.addEventListener('drop', function (e) { if (e.dataTransfer && e.dataTransfer.files.length) handleFiles(e.dataTransfer.files); });
    document.addEventListener('paste', function (e) {
      const items = (e.clipboardData && e.clipboardData.items) || [];
      const files = [];
      for (let i = 0; i < items.length; i++) if (items[i].kind === 'file' && /^image\//.test(items[i].type)) files.push(items[i].getAsFile());
      if (files.length) { e.preventDefault(); handleFiles(files); }
    });

    $('#parlays').addEventListener('click', function (e) {
      const btn = e.target.closest('[data-act]');
      if (btn) { e.stopPropagation(); act(btn.dataset.act, btn.dataset.p, btn.dataset.l); return; }
      const ph = e.target.closest('.ph');
      if (ph) { toggleParlay(ph.closest('.parlay').dataset.p); return; }
      const li = e.target.closest('.leg');
      if (li && !e.target.closest('.more')) toggleLeg(li.dataset.leg);
    });
    $('#parlays').addEventListener('keydown', function (e) {
      if ((e.key === 'Enter' || e.key === ' ') && e.target.classList && e.target.classList.contains('ph')) { e.preventDefault(); toggleParlay(e.target.closest('.parlay').dataset.p); return; }
      if ((e.key === 'Enter' || e.key === ' ') && e.target.classList && e.target.classList.contains('leg')) { e.preventDefault(); toggleLeg(e.target.dataset.leg); }
    });
    $('#gamesPanel').addEventListener('click', function (e) {
      const ob = e.target.closest('[data-gp-open]');
      if (ob) { const m = ob.dataset.gpOpen; S.openBets = S.openBets === m ? null : m; renderGames(); return; }
      const row = e.target.closest('[data-gp-game]');
      if (row) { const id = row.dataset.gpGame; if (S.gamesExpanded.has(id)) S.gamesExpanded.delete(id); else S.gamesExpanded.add(id); renderGames(); return; }
      if (!e.target.closest('[data-gp="toggle"]')) return;
      S.gamesOpen = !S.gamesOpen; try { lsSet('parlay-tracker.gamesopen.v1', S.gamesOpen ? '1' : '0'); } catch (x) { /* ignore */ }
      renderGames();
    });
    $('#pending').addEventListener('click', function (e) {
      const b = e.target.closest('[data-pact]'); if (!b) return;
      const entry = S.pending.find(function (x) { return x.id === b.dataset.pid; });
      if (!entry) return;
      if (b.dataset.pact === 'retry') processGroup(entry);
      else { S.pending = S.pending.filter(function (x) { return x !== entry; }); renderPending(); }
    });
    $('#banner').addEventListener('click', function (e) { if (e.target.id === 'bannerKey') $('#btnSettings').click(); });

    $('#btnRefresh').addEventListener('click', function () { refreshAll(); });
    $('#btnSettings').addEventListener('click', function () { $('#dlgSettings').returnValue = ''; acctRender(); $('#dlgSettings').showModal(); });
    $('#acctSignIn').addEventListener('click', function () { acctDo('in'); });
    $('#acctSignUp').addEventListener('click', function () { acctDo('up'); });
    $('#notifOn').addEventListener('click', notifOn);
    $('#notifOff').addEventListener('click', notifOff);
    $('#notifTest').addEventListener('click', notifTest);
    $('#acctSignOut').addEventListener('click', async function () { await notifOff(); await C.cloud.signOut(); C.state = 'off'; C.last = null; acctRender(); renderBanner(); toast('Signed out. Your data stays in the cloud.'); });
    $('#acctPass').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); acctDo('in'); } });
    $('#acctEmail').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); $('#acctPass').focus(); } });
    document.addEventListener('visibilitychange', function () { if (!document.hidden) { checkForUpdate(); if (S.parlays.length) refreshAll(); syncAll(); } });

    wireDialogs();
    cloudInit();
    render(); renderPending();
    api('/api/config').then(function (c) { S.config = c; renderBanner(); notifRender(); }).catch(function () { S.serverDown = true; renderBanner(); });
    if (S.parlays.length) { refreshAll(); startDemoClock(); }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();