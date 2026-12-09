const STATE_EVERY_MS = 2000;
const BOARD_EVERY_MS = 3000;
const TOAST_MS = 3800;
const RESULT_MS = 12000;
const AMOUNTS = [1, 5, 10, 25, 50, 100];
const MIN_STAKE = AMOUNTS[0];
const CANDLE_MS = 10000;
const CHART_SPAN_MS = 3 * 60000;
const PRICE_STALE_MS = 6000;
const PRICE_RETRY_MS = 15000;
const MAX_POSITIONS = 4;

// telegram-web-app.js also defines WebApp in a plain browser; it counts only when Telegram passed initData.
const webApp = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
const initData = webApp && webApp.initData ? webApp.initData : '';
const tg = initData ? webApp : null;
const devId = new URLSearchParams(location.search).get('dev');

const $ = (id) => document.getElementById(id);
const el = {
  gate: $('gate'), app: $('app'), game: $('screenGame'), places: $('screenPlaces'),
  chart: $('chart'), chartRoom: $('chartRoom'),
  tName: $('tName'), tLeft: $('tLeft'), meChip: $('meChip'), mePoints: $('mePoints'), meRank: $('meRank'),
  price: $('price'), stage: $('stage'), stageText: $('stageText'), stageTimer: $('stageTimer'),
  result: $('result'), resultIcon: $('resultIcon'), resultTitle: $('resultTitle'), resultSub: $('resultSub'),
  poolBar: $('poolBar'), poolUp: $('poolUp'), poolDown: $('poolDown'),
  poolUpAmt: $('poolUpAmt'), poolDownAmt: $('poolDownAmt'), oddsUp: $('oddsUp'), oddsDown: $('oddsDown'),
  chips: $('chips'), btnUp: $('btnUp'), btnDown: $('btnDown'), btnRollback: $('btnRollback'), betRule: $('betRule'), balance: $('balance'), btnTopUp: $('btnTopUp'), btnBurst: $('btnBurst'),
  tNamePlaces: $('tNamePlaces'), myRankBig: $('myRankBig'), myPointsBig: $('myPointsBig'),
  lb: $('lb'), lbEmpty: $('lbEmpty'), bets: $('bets'), betsEmpty: $('betsEmpty'),
  tabs: document.querySelectorAll('.tab'), tabRank: $('tabRank'), toast: $('toast'), positions: $('positions'),
};

const model = { state: null, board: null, quote: null, quoteSeenAt: 0, clockOffset: 0, amount: 10, busy: false, tab: 'game' };

const nf = new Intl.NumberFormat('ru-RU');
const money = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return '$' + n.toLocaleString('ru-RU', { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 });
};
const usd = (n) => '$' + n.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const now = () => Date.now() + model.clockOffset;
const plural = (n, one, few, many) => {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b === 1) return one;
  return b >= 2 && b <= 4 ? few : many;
};
const pointsWord = (n) => plural(Number(n), 'очко', 'очка', 'очков');

function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}
function setClass(node, name, on) {
  if (node.classList.contains(name) !== on) node.classList.toggle(name, on);
}
function restartAnimation(node, name) {
  node.classList.remove(name);
  void node.offsetWidth;
  node.classList.add(name);
}

function haptic(kind, type) {
  try {
    const h = tg && tg.HapticFeedback;
    if (!h) return;
    if (kind === 'impact') h.impactOccurred(type || 'light');
    else if (kind === 'notify') h.notificationOccurred(type);
  } catch { /* вне Telegram */ }
}

/* ---------- сеть ---------- */

function authHeader() {
  if (initData) return 'tma ' + initData;
  if (devId) return 'dev ' + devId;
  return '';
}

let toastTimer = 0;
function toast(text, isError) {
  el.toast.textContent = text;
  el.toast.className = 'toast' + (isError ? ' error' : '');
  el.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.toast.hidden = true; }, TOAST_MS);
}

class ApiError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

function fallbackMessage(status) {
  if (status === 401) return 'Не удалось войти. Откройте приложение заново через бота';
  if (status === 404) return 'Ничего не найдено';
  if (status === 409) return 'Приём ставок на этот раунд уже закрыт';
  if (status === 429) return 'Слишком часто, подождите немного';
  return 'Ошибка сервера, попробуйте ещё раз';
}

async function api(path, { method = 'GET', body, headers = {} } = {}) {
  let res;
  try {
    res = await fetch(path, {
      method,
      headers: { Authorization: authHeader(), ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store',
    });
  } catch {
    throw new ApiError('Нет связи с сервером', 0);
  }
  let data = null;
  try { data = await res.json(); } catch { /* пустой ответ */ }
  if (!res.ok) {
    let msg = data && data.message;
    if (Array.isArray(msg)) msg = msg.join(', ');
    throw new ApiError(typeof msg === 'string' && msg ? msg : fallbackMessage(res.status), res.status);
  }
  return data;
}

let lastPollToast = 0;
function pollError(err) {
  const t = Date.now();
  if (t - lastPollToast > 15000) {
    lastPollToast = t;
    toast(err.message, true);
  }
}

/* ---------- свечной график ---------- */

const chart = (() => {
  const canvas = el.chart;
  const ctx = canvas.getContext('2d');
  const colors = {};
  let candles = [];
  let tick = null;
  let lock = null;
  let finishAt = null;
  let fixAt = null;
  let mySide = null;
  let span = null;
  let shownClose = null;
  let yLo = null;
  let yHi = null;
  let w = 0;
  let h = 0;
  let dpr = 1;

  function readColors() {
    const css = getComputedStyle(document.documentElement);
    for (const name of ['up', 'down', 'hint', 'line', 'accent', 'bg']) colors[name] = css.getPropertyValue('--' + name).trim();
  }

  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 3);
    w = canvas.clientWidth;
    h = canvas.clientHeight;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }

  /**
   * `round`: the locked round (lock price and close time) and the side of my bets in it, if any.
   * `nextFixAt`: when the round now taking bets fixes its price, the point new bets are measured from.
   */
  function setData(next, round, nextFixAt) {
    candles = next.map((c) => ({ t: Date.parse(c.at), o: +c.open, h: +c.high, l: +c.low, c: +c.close }));
    lock = round ? Number(round.lockPrice) : null;
    finishAt = round ? Date.parse(round.closesAt) : null;
    mySide = round ? round.mySide : null;
    fixAt = nextFixAt ?? null;
    applyTick();
    if (shownClose === null && candles.length) shownClose = candles[candles.length - 1].c;
  }

  /** A streamed trade moves the forming candle between state polls. */
  function setLive(price, at) {
    tick = { price, at };
    applyTick();
    if (shownClose === null) shownClose = price;
  }

  function applyTick() {
    if (!tick) return;
    const t = Math.floor(tick.at / CANDLE_MS) * CANDLE_MS;
    const last = candles[candles.length - 1];
    if (last && t < last.t) return;
    if (last && t === last.t) {
      last.c = tick.price;
      last.h = Math.max(last.h, tick.price);
      last.l = Math.min(last.l, tick.price);
      return;
    }
    const open = last ? last.c : tick.price;
    candles.push({ t, o: open, h: Math.max(open, tick.price), l: Math.min(open, tick.price), c: tick.price });
  }

  // The plot fills the free room between the price block and the bet card.
  function area() {
    const top = el.chartRoom.offsetTop + 4;
    const bottom = el.chartRoom.offsetTop + el.chartRoom.offsetHeight - 8;
    return { top, bottom, left: 12, right: w - 78 };
  }

  function frame() {
    requestAnimationFrame(frame);
    if (model.tab !== 'game' || !w) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    if (!candles.length) return;

    const a = area();
    const tNow = now();
    const t0 = tNow - CHART_SPAN_MS;
    // The right edge reaches the finish of the locked round, so the price visibly runs toward it.
    const want = Math.max(CANDLE_MS * 1.5, Math.max(finishAt ?? 0, fixAt ?? 0) - tNow + 4000);
    span = span === null ? want : span + (want - span) * 0.05;
    const tEnd = tNow + span;
    const x = (t) => a.left + ((t - t0) / (tEnd - t0)) * (a.right - a.left);
    const visible = candles.filter((c) => c.t + CANDLE_MS >= t0);
    if (!visible.length) return;

    const last = candles[candles.length - 1];
    shownClose += (last.c - shownClose) * 0.12;

    let lo = Math.min(...visible.map((c) => c.l), shownClose);
    let hi = Math.max(...visible.map((c) => c.h), shownClose);
    if (lock !== null) { lo = Math.min(lo, lock); hi = Math.max(hi, lock); }
    const pad = Math.max((hi - lo) * 0.15, 6);
    lo -= pad; hi += pad;
    yLo = yLo === null ? lo : yLo + (lo - yLo) * 0.08;
    yHi = yHi === null ? hi : yHi + (hi - yHi) * 0.08;
    const y = (v) => a.bottom - ((v - yLo) / (yHi - yLo)) * (a.bottom - a.top);

    grid(a, y);
    if (lock !== null && mySide) winZone(a, y(lock));
    const finishing = finishAt !== null && finishAt > tNow;
    const fixing = fixAt !== null && fixAt > tNow;
    // Rounds run back to back, so the running round usually ends at the very moment the next one fixes its price.
    if (finishing && fixing && Math.abs(finishAt - fixAt) < 1000) timeLine(a, x(fixAt), mySide ? 'итог и фиксация' : 'фиксация', fixAt - tNow);
    else {
      if (finishing) timeLine(a, x(finishAt), 'итог', finishAt - tNow);
      if (fixing) timeLine(a, x(fixAt), 'фиксация', fixAt - tNow);
    }

    const slot = ((a.right - a.left) * CANDLE_MS) / (tEnd - t0);
    const bodyW = Math.max(3, slot * 0.62);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, a.top - 4, a.right, a.bottom - a.top + 8);
    ctx.clip();
    for (const c of visible) {
      const isLast = c === last;
      const close = isLast ? shownClose : c.c;
      const high = isLast ? Math.max(c.h, close) : c.h;
      const low = isLast ? Math.min(c.l, close) : c.l;
      const cx = x(c.t + CANDLE_MS / 2);
      ctx.strokeStyle = ctx.fillStyle = close >= c.o ? colors.up : colors.down;
      ctx.globalAlpha = Math.min(1, 0.25 + (cx - a.left) / 60);
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(cx, y(high));
      ctx.lineTo(cx, y(low));
      ctx.stroke();
      const top = y(Math.max(c.o, close));
      const bh = Math.max(2, y(Math.min(c.o, close)) - top);
      roundRect(cx - bodyW / 2, top, bodyW, bh, Math.min(3, bodyW / 3));
      ctx.fill();
    }
    ctx.restore();

    if (lock !== null) {
      const label = mySide ? `Фиксация ${usd(lock)}, ваша ставка ${mySide === 'up' ? '▲' : '▼'}` : `Фиксация идущего раунда ${usd(lock)}`;
      priceLine(a, y(lock), colors.accent, label);
    }
    const upNow = lock === null ? shownClose >= last.o : shownClose >= lock;
    priceTag(a, y(shownClose), upNow ? colors.up : colors.down, usd(shownClose));
  }

  function grid(a, y) {
    const step = niceStep((yHi - yLo) / 4);
    ctx.font = '11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    for (let v = Math.ceil(yLo / step) * step; v < yHi; v += step) {
      const yy = Math.round(y(v)) + 0.5;
      if (yy < a.top + 8 || yy > a.bottom - 8) continue;
      ctx.strokeStyle = colors.line;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(a.left, yy);
      ctx.lineTo(a.right, yy);
      ctx.stroke();
      ctx.fillStyle = colors.hint;
      ctx.fillText(nf.format(Math.round(v)), a.right + 8, yy);
    }
  }

  // My winning side of the lock line, lightly tinted.
  function winZone(a, yy) {
    ctx.save();
    ctx.globalAlpha = 0.08;
    ctx.fillStyle = mySide === 'up' ? colors.up : colors.down;
    if (mySide === 'up') ctx.fillRect(a.left, a.top, a.right - a.left, Math.max(0, yy - a.top));
    else ctx.fillRect(a.left, yy, a.right - a.left, Math.max(0, a.bottom - yy));
    ctx.restore();
  }

  function timeLine(a, xx, label, leftMs) {
    if (xx > a.right) return;
    ctx.save();
    ctx.strokeStyle = colors.hint;
    ctx.globalAlpha = 0.7;
    ctx.setLineDash([3, 4]);
    ctx.beginPath();
    ctx.moveTo(xx, a.top);
    ctx.lineTo(xx, a.bottom);
    ctx.stroke();
    ctx.restore();
    ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.fillStyle = colors.hint;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'top';
    ctx.fillText(label + ' ' + fmtClock(Math.ceil(leftMs / 1000)), xx - 4, a.top + 2);
  }

  function priceLine(a, yy, color, label) {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.2;
    ctx.setLineDash([5, 5]);
    ctx.beginPath();
    ctx.moveTo(a.left, yy);
    ctx.lineTo(a.right, yy);
    ctx.stroke();
    ctx.restore();
    ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    ctx.textAlign = 'left';
    ctx.textBaseline = 'bottom';
    ctx.fillStyle = color;
    ctx.fillText(label, a.left + 2, yy - 4);
  }

  function priceTag(a, yy, color, label) {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.globalAlpha = 0.6;
    ctx.setLineDash([2, 4]);
    ctx.beginPath();
    ctx.moveTo(a.left, yy);
    ctx.lineTo(a.right, yy);
    ctx.stroke();
    ctx.restore();
    ctx.font = '700 11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
    const tw = ctx.measureText(label).width + 12;
    const bx = Math.min(a.right + 4, w - tw - 4);
    ctx.fillStyle = color;
    roundRect(bx, yy - 10, tw, 20, 6);
    ctx.fill();
    ctx.fillStyle = colors.bg;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, bx + 6, yy + 0.5);
  }

  function roundRect(x, y, rw, rh, r) {
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, rw, rh, r);
    else ctx.rect(x, y, rw, rh);
  }

  function niceStep(raw) {
    const p = 10 ** Math.floor(Math.log10(Math.max(raw, 1)));
    const n = raw / p;
    return (n < 1.5 ? 1 : n < 3.5 ? 2 : n < 7.5 ? 5 : 10) * p;
  }

  new ResizeObserver(resize).observe(canvas);
  return { setData, setLive, readColors, start: () => { resize(); requestAnimationFrame(frame); } };
})();

/* ---------- Telegram и тема ---------- */

function applyTheme() {
  const root = document.documentElement;
  const dark = tg && tg.colorScheme ? tg.colorScheme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  root.dataset.scheme = dark ? 'dark' : 'light';
  const p = (tg && tg.themeParams) || {};
  const map = {
    '--bg': p.secondary_bg_color || p.bg_color,
    '--card': p.section_bg_color || p.bg_color,
    '--text': p.text_color,
    '--hint': p.hint_color,
    '--accent': p.button_color,
    '--accent-text': p.button_text_color,
  };
  for (const [name, value] of Object.entries(map)) {
    if (value) root.style.setProperty(name, value);
    else root.style.removeProperty(name);
  }
  try {
    const bg = getComputedStyle(root).getPropertyValue('--bg').trim();
    if (tg && bg) { tg.setBackgroundColor(bg); tg.setHeaderColor(bg); }
  } catch { /* старые клиенты */ }
  chart.readColors();
}

/* ---------- вкладки ---------- */

function setTab(tab) {
  model.tab = tab;
  el.game.hidden = tab !== 'game';
  el.places.hidden = tab !== 'places';
  el.tabs.forEach((t) => {
    if (t.dataset.tab === tab) t.setAttribute('aria-current', 'page');
    else t.removeAttribute('aria-current');
  });
  try {
    if (tg && tg.BackButton) {
      if (tab === 'places') tg.BackButton.show();
      else tg.BackButton.hide();
    }
  } catch { /* старые клиенты */ }
  if (tab === 'places') { el.places.scrollTop = 0; pollBoard(); }
}

/* ---------- шапка и раунд ---------- */

function fmtDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  const hh = String(Math.floor((s % 86400) / 3600)).padStart(2, '0');
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  return (d > 0 ? d + ' д ' : '') + `${hh}:${mm}`;
}
const fmtClock = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

function renderTournament() {
  const t = model.state && model.state.tournament;
  setText(el.tName, t ? t.name : 'Турнир ещё не идёт');
  setText(el.tNamePlaces, t ? t.name : '');
  if (!t) { setText(el.tLeft, ''); return; }
  const end = Date.parse(t.endsAt);
  setText(el.tLeft, end > now() ? 'до конца ' + fmtDuration(end - now()) : 'турнир завершён');
}

let lastPrice = null;
let priceFlash = 0;
function setQuote(q) {
  if (!q || !q.value) return;
  if (model.quote && Date.parse(model.quote.at) > Date.parse(q.at)) return;
  model.quote = q;
  model.quoteSeenAt = Date.now();
  chart.setLive(Number(q.value), Date.parse(q.at));
  renderPrice();
}

const priceFresh = () => Boolean(model.quote && model.quote.fresh && Date.now() - model.quoteSeenAt < PRICE_STALE_MS);

let priceSource = null;
let priceRetry = null;
function streamPrice(on) {
  if (!window.EventSource) return;
  clearTimeout(priceRetry);
  if (!on) { if (priceSource) priceSource.close(); priceSource = null; return; }
  if (priceSource) return;
  const source = new EventSource('/demo/price/stream');
  priceSource = source;
  source.onmessage = (e) => {
    try { setQuote(JSON.parse(e.data)); } catch { /* пропускаем битое сообщение */ }
  };
  // После ответа 429 или 503 браузер сам не переподключается; пока потока нет, цену приносит опрос состояния.
  source.onerror = () => {
    if (source.readyState !== EventSource.CLOSED || priceSource !== source) return;
    priceSource = null;
    priceRetry = setTimeout(() => streamPrice(!document.hidden), PRICE_RETRY_MS);
  };
}

function renderPrice() {
  const p = model.quote;
  if (!p) { setText(el.price, '—'); return; }
  const v = Number(p.value);
  setText(el.price, usd(v));
  if (lastPrice !== null && v !== lastPrice) {
    setClass(el.price, 'tick-up', v > lastPrice);
    setClass(el.price, 'tick-down', v < lastPrice);
    clearTimeout(priceFlash);
    priceFlash = setTimeout(() => el.price.classList.remove('tick-up', 'tick-down'), 700);
  }
  lastPrice = v;
}

function bettingOpen() {
  const o = model.state && model.state.open;
  return Boolean(o) && now() < Date.parse(o.locksAt);
}

function renderStage() {
  const s = model.state;
  if (!s) return;
  const o = s.open;
  const left = o ? Math.ceil((Date.parse(o.locksAt) - now()) / 1000) : 0;
  if (o && left > 0 && !priceFresh()) {
    setText(el.stageText, 'Нет цены BTC, ставки на паузе');
    setText(el.stageTimer, '');
    setClass(el.stage, 'closed', true);
    setClass(el.stage, 'urgent', false);
  } else if (o && left > 0) {
    setText(el.stageText, 'Фиксация цены через');
    setText(el.stageTimer, fmtClock(left));
    setClass(el.stage, 'closed', false);
    setClass(el.stage, 'urgent', left <= 5);
  } else {
    setText(el.stageText, 'Ждём новый раунд');
    setText(el.stageTimer, '');
    setClass(el.stage, 'closed', true);
    setClass(el.stage, 'urgent', false);
  }
  const roundSeconds = o ? Math.round((Date.parse(o.closesAt) - Date.parse(o.locksAt)) / 1000) : 0;
  el.betRule.hidden = !(o && left > 0 && roundSeconds > 0);
  setText(el.betRule, `Отсчёт от цены фиксации, итог через ${roundSeconds} с после неё`);
  renderControls();
  renderTournament();
  renderPositions();
}

function renderPool() {
  const o = model.state && model.state.open;
  const up = Number(o ? o.pool.up : 0);
  const down = Number(o ? o.pool.down : 0);
  const total = up + down;
  const upShare = total > 0 ? (up / total) * 100 : 50;
  el.poolUp.style.width = upShare + '%';
  el.poolDown.style.width = 100 - upShare + '%';
  el.poolBar.setAttribute('aria-label', `Банк: вверх ${money(up)}, вниз ${money(down)}`);
  setText(el.poolUpAmt, money(up));
  setText(el.poolDownAmt, money(down));
  const odds = (v) => (v ? '×' + Number(v).toLocaleString('ru-RU', { minimumFractionDigits: 2 }) : '');
  setText(el.oddsUp, odds(o && o.odds.up));
  setText(el.oddsDown, odds(o && o.odds.down));
}

function balanceValue() {
  return model.state ? Number(model.state.balance) : 0;
}

function renderBalance() {
  const b = balanceValue();
  setText(el.balance, model.state ? (b < 0 ? '−' + usd(-b) : usd(b)) : '—');
  setClass(el.balance, 'negative', b < 0);
  el.btnTopUp.hidden = !model.state || b >= MIN_STAKE;
  el.chips.querySelectorAll('.chip').forEach((c) => { c.disabled = Number(c.dataset.amount) > b; });
  // A selected amount the balance no longer covers falls back to the largest affordable chip.
  const affordable = AMOUNTS.filter((a) => a <= b);
  if (model.amount > b && affordable.length) selectAmount(affordable[affordable.length - 1]);
}

function renderControls() {
  const canBet = bettingOpen() && priceFresh() && !model.busy && model.amount <= balanceValue();
  el.btnUp.disabled = !canBet;
  el.btnDown.disabled = !canBet;
  el.btnRollback.disabled = model.busy;
  el.btnBurst.disabled = model.busy;
  el.btnTopUp.disabled = model.busy;
}

function selectAmount(amount) {
  model.amount = amount;
  el.chips.querySelectorAll('.chip').forEach((c) => c.setAttribute('aria-pressed', String(Number(c.dataset.amount) === amount)));
}

function buildChips() {
  for (const a of AMOUNTS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip';
    b.textContent = String(a);
    b.dataset.amount = String(a);
    b.setAttribute('aria-label', `Сумма ${a} долларов`);
    b.setAttribute('aria-pressed', String(a === model.amount));
    el.chips.appendChild(b);
  }
  el.chips.addEventListener('click', (e) => {
    const b = e.target.closest('.chip');
    if (!b) return;
    selectAmount(Number(b.dataset.amount));
    haptic('impact', 'light');
  });
}

/* ---------- итог: ставка → очки → место ---------- */

let resultTimer = 0;
let watch = null;

function hideResultLater() {
  clearTimeout(resultTimer);
  resultTimer = setTimeout(() => { el.result.hidden = true; }, RESULT_MS);
}

function resultLine(text, gain) {
  setText(el.resultSub, text);
  el.resultSub.className = gain ? 'gain' : 'drop';
  hideResultLater();
}

function showResult(kind, icon, title, sub) {
  el.result.className = 'result' + (kind ? ' ' + kind : '');
  setText(el.resultIcon, icon);
  setText(el.resultTitle, title);
  setText(el.resultSub, sub || '');
  el.resultSub.className = '';
  el.result.hidden = false;
  hideResultLater();
}

const snapshot = () => {
  const me = model.board && model.board.me;
  return { points: me ? BigInt(me.points) : 0n, rank: me ? me.rank : null };
};
// Points seen while a bet was still pending: the leaderboard may show the win before the bet status does.
let beforeResult = null;

/** After an event that should change points, `show` gets the change against `base` once the leaderboard has it. */
function watchPoints(show, base = snapshot()) {
  watch = { ...base, until: Date.now() + 15000, show };
  settleWatch(model.board && model.board.me);
}

function settleWatch(me) {
  if (!watch || !me) return;
  if (Date.now() > watch.until) { watch = null; return; }
  const diff = BigInt(me.points) - watch.points;
  if (diff === 0n) return;
  const abs = diff > 0n ? diff : -diff;
  const place = watch.rank === me.rank ? '' : watch.rank && me.rank ? `, место ${watch.rank} → ${me.rank}` : me.rank ? `, вы на ${me.rank} месте` : ', вы вне таблицы';
  const show = watch.show;
  watch = null;
  const points = `${diff > 0n ? '+' : '−'}${nf.format(abs)} ${pointsWord(abs)}`;
  show(points + place, diff > 0n, points);
}

/* ---------- мои ставки в игре ---------- */

const CANCEL_TEXT = {
  price_unavailable: 'Не удалось получить цену BTC, ставка вернулась',
  price_unchanged: 'Цена не изменилась, ставка вернулась',
  one_sided: 'На другую сторону никто не поставил, ставка вернулась',
};

/** My bets of one round on one side, shown as one position. */
function groupBets(bets) {
  const groups = new Map();
  for (const b of bets) {
    if (b.status === 'rolled_back') continue;
    const key = `${b.roundId}:${b.side}`;
    const g = groups.get(key) || { key, roundId: b.roundId, side: b.side, stake: 0, win: 0, status: b.status };
    g.stake += Number(b.stake);
    g.win += Number(b.winAmount || 0);
    if (b.status === 'pending') g.status = 'pending';
    groups.set(key, g);
  }
  return groups;
}

let groupStatus = null;
const finished = new Map();
function trackPositions(s) {
  const groups = groupBets(s.myBets);
  const first = groupStatus === null;
  const before = groupStatus || new Map();
  groupStatus = new Map([...groups].map(([key, g]) => [key, g.status]));
  if (first) return;
  for (const g of groups.values()) {
    if (before.get(g.key) !== 'pending' || g.status === 'pending') continue;
    const round = s.lastResolved && s.lastResolved.roundId === g.roundId ? s.lastResolved : null;
    const entry = { ...g, until: Date.now() + RESULT_MS, lock: round && round.lockPrice, close: round && round.closePrice, reason: round && round.cancelReason, points: null };
    finished.set(g.key, entry);
    if (g.status === 'won') {
      haptic('notify', 'success');
      entry.points = 'начисляем очки';
      watchPoints((text, gain, points) => { entry.points = points; renderPositions(); }, beforeResult || snapshot());
    }
  }
}

function mySideIn(roundId) {
  if (!model.state || !roundId) return null;
  const sides = new Set(model.state.myBets.filter((b) => b.roundId === roundId && b.status === 'pending').map((b) => b.side));
  return sides.size === 1 ? [...sides][0] : null;
}

const signed = (v) => (v >= 0 ? '+' : '−') + usd(Math.abs(v));

function describe(g) {
  const s = model.state;
  const arrow = g.side === 'up' ? '▲' : '▼';
  const title = `${g.side === 'up' ? 'Вверх' : 'Вниз'} ${money(g.stake)}`;
  const base = { arrow, title, kind: '', progress: null };
  if (g.status === 'pending' && s.open && s.open.roundId === g.roundId) {
    const left = Math.max(0, Math.ceil((Date.parse(s.open.locksAt) - now()) / 1000));
    const odds = s.open.odds[g.side];
    return { ...base, sub: left > 0 ? `Цена зафиксируется через ${fmtClock(left)}` : 'Фиксируем цену', value: odds ? '≈ ' + money(g.stake * odds) : '', caption: odds ? 'если угадаете' : '' };
  }
  if (g.status === 'pending' && s.live && s.live.roundId === g.roundId && model.quote) {
    const lock = Number(s.live.lockPrice);
    const delta = Number(model.quote.value) - lock;
    const winning = g.side === 'up' ? delta > 0 : delta < 0;
    const odds = s.live.odds[g.side];
    const closes = Date.parse(s.live.closesAt);
    const left = Math.max(0, Math.ceil((closes - now()) / 1000));
    const total = closes - Date.parse(s.live.locksAt);
    return {
      ...base,
      kind: winning ? 'win' : delta === 0 ? '' : 'lose',
      sub: delta === 0 ? 'На уровне фиксации' : `${signed(delta)} от фиксации`,
      value: winning && odds ? '≈ ' + money(g.stake * odds) : '$0',
      caption: left > 0 ? `итог через ${fmtClock(left)}` : 'подводим итог',
      progress: total > 0 ? Math.min(1, Math.max(0, 1 - (closes - now()) / total)) : null,
    };
  }
  if (g.status === 'pending') return { ...base, sub: 'Ждём итог раунда', value: '', caption: '' };
  const move = g.lock && g.close ? `${usd(Number(g.lock))} → ${usd(Number(g.close))}` : '';
  if (g.status === 'won') {
    return { ...base, kind: 'win', title: title + ' выиграла', sub: move, value: money(g.win), caption: g.points };
  }
  if (g.status === 'lost') {
    return { ...base, kind: 'lose', title: title + ' не сыграла', sub: move, value: '$0', caption: 'без очков' };
  }
  return { ...base, arrow: '↺', title: title + ', раунд отменён', sub: CANCEL_TEXT[g.reason] || 'Ставка вернулась', value: money(g.stake), caption: 'вернули' };
}

const posRows = new Map();
function createPosRow() {
  const li = document.createElement('li');
  li.className = 'pos';
  const icon = document.createElement('span');
  icon.className = 'pos-icon';
  icon.setAttribute('aria-hidden', 'true');
  const main = document.createElement('span');
  main.className = 'pos-main';
  const title = document.createElement('b');
  const sub = document.createElement('small');
  main.append(title, sub);
  const right = document.createElement('span');
  right.className = 'pos-right';
  const value = document.createElement('b');
  const caption = document.createElement('small');
  right.append(value, caption);
  const bar = document.createElement('i');
  bar.className = 'pos-bar';
  li.append(icon, main, right, bar);
  return { el: li, icon, title, sub, value, caption, bar };
}
function updatePosRow(row, g) {
  const d = describe(g);
  row.el.className = 'pos ' + g.side + (d.kind ? ' ' + d.kind : '');
  setText(row.icon, d.arrow);
  setText(row.title, d.title);
  setText(row.sub, d.sub);
  setText(row.value, d.value);
  setText(row.caption, d.caption);
  row.bar.hidden = d.progress === null;
  if (d.progress !== null) row.bar.style.transform = `scaleX(${d.progress})`;
}

function renderPositions() {
  const s = model.state;
  if (!s) return;
  const t = Date.now();
  for (const [key, entry] of finished) if (entry.until < t) finished.delete(key);
  const active = [...groupBets(s.myBets).values()].filter((g) => g.status === 'pending' && !finished.has(g.key));
  const items = [...finished.values(), ...active]
    .sort((a, b) => a.roundId - b.roundId || b.side.localeCompare(a.side))
    .slice(-MAX_POSITIONS);
  syncList(el.positions, items, (g) => g.key, posRows, createPosRow, updatePosRow, false);
}

/* ---------- действия ---------- */

async function act(fn) {
  if (model.busy) return;
  model.busy = true;
  renderControls();
  try {
    await fn();
  } catch (err) {
    haptic('notify', 'error');
    toast(err.message, true);
  } finally {
    model.busy = false;
    renderControls();
  }
}

function placeBet(side) {
  haptic('impact', 'medium');
  return act(async () => {
    const open = model.state && model.state.open;
    await api('/demo/bets', { method: 'POST', body: { side, amount: model.amount.toFixed(2), roundId: open ? open.roundId : undefined } });
    haptic('notify', 'success');
    await pollState(true);
  });
}

function topUp() {
  haptic('impact', 'light');
  return act(async () => {
    await api('/demo/topup', { method: 'POST' });
    haptic('notify', 'success');
    await pollState(true);
  });
}

function rollbackLast() {
  haptic('impact', 'light');
  return act(async () => {
    const r = await api('/demo/rollback-last', { method: 'POST' });
    haptic('notify', 'success');
    if (r.hadPoints) {
      showResult('loss', '↶', 'Последняя ставка откачена', 'Вычитаем очки…');
      watchPoints(resultLine);
    } else {
      showResult('loss', '↶', 'Последняя ставка откачена', 'Она не принесла очков, счёт прежний');
    }
    await pollState(true);
    setTimeout(pollBoard, 800);
  });
}

function burst() {
  haptic('impact', 'heavy');
  return act(async () => {
    const r = await api('/demo/burst', { method: 'POST' });
    haptic('notify', 'success');
    const counts = `${r.settled} ${plural(r.settled, 'ставка', 'ставки', 'ставок')}, ` +
      `${r.rollbacks} ${plural(r.rollbacks, 'откат', 'отката', 'откатов')}, дублей отброшено: ${r.duplicates}`;
    showResult('win', '⚡', `Залп: ${r.published} ${plural(r.published, 'событие', 'события', 'событий')} за ${r.tookMs} мс`, counts);
    watchPoints((text, gain) => resultLine(counts + ', ' + text, gain));
    setTimeout(pollBoard, 700);
    setTimeout(pollBoard, 2000);
  });
}

/* ---------- места ---------- */

function playerLabel(playerId, myId) {
  if (playerId === myId) return { text: 'Вы' };
  if (playerId.startsWith('bot:')) return { text: playerId.slice(4) || 'Игрок', badge: 'бот' };
  if (playerId.startsWith('burst:')) return { text: playerId.slice(6) || 'Игрок', badge: 'залп' };
  if (playerId.startsWith('tg:')) return { text: 'Игрок ' + playerId.slice(-4) };
  return { text: playerId.length > 18 ? playerId.slice(0, 17) + '…' : playerId };
}

/** Keyed list update that keeps DOM nodes, so rows can slide to their new place. */
function syncList(container, items, keyOf, store, create, update, animate) {
  const before = new Map();
  if (animate) for (const [key, row] of store) before.set(key, row.el.getBoundingClientRect().top);
  const keep = new Set(items.map(keyOf));
  for (const [key, row] of store) {
    if (!keep.has(key)) { row.el.remove(); store.delete(key); }
  }
  items.forEach((item, i) => {
    const key = keyOf(item);
    let row = store.get(key);
    if (!row) { row = create(item); store.set(key, row); }
    update(row, item);
    const at = container.children[i];
    if (at !== row.el) container.insertBefore(row.el, at || null);
  });
  if (!animate) return;
  for (const [key, row] of store) {
    const was = before.get(key);
    if (was === undefined) continue;
    const dy = was - row.el.getBoundingClientRect().top;
    if (Math.abs(dy) < 1) continue;
    row.el.classList.remove('moved');
    row.el.style.transform = `translateY(${dy}px)`;
    requestAnimationFrame(() => {
      row.el.classList.add('moved');
      row.el.style.transform = '';
    });
  }
}

const lbRows = new Map();
function createLbRow() {
  const li = document.createElement('li');
  li.className = 'lb-row';
  const rank = document.createElement('span');
  rank.className = 'lb-rank';
  const name = document.createElement('span');
  name.className = 'lb-name';
  const pts = document.createElement('span');
  pts.className = 'pts';
  li.append(rank, name, pts);
  return { el: li, rank, name, pts, points: null };
}

function updateLbRow(row, entry) {
  const myId = model.state && model.state.player.playerId;
  const label = playerLabel(entry.playerId, myId);
  setText(row.rank, String(entry.rank));
  if (row.name.dataset.t !== label.text) {
    row.name.textContent = label.text;
    row.name.dataset.t = label.text;
    if (label.badge) {
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = label.badge;
      row.name.appendChild(badge);
    }
  }
  setClass(row.el, 'me', entry.playerId === myId);
  for (const n of [1, 2, 3]) setClass(row.el, 'top' + n, entry.rank === n);
  setText(row.pts, nf.format(BigInt(entry.points)));
  if (row.points !== null && row.points !== entry.points) restartAnimation(row.pts, 'flash');
  row.points = entry.points;
}

let lastMe = null;
function renderBoard() {
  const board = model.board;
  if (!board) return;
  syncList(el.lb, board.top, (e) => e.playerId, lbRows, createLbRow, updateLbRow, model.tab === 'places');
  el.lbEmpty.hidden = board.top.length > 0;

  const me = board.me;
  const points = me ? nf.format(BigInt(me.points)) : '0';
  setText(el.mePoints, points);
  setText(el.meRank, me && me.rank ? '#' + nf.format(me.rank) : '—');
  setText(el.myPointsBig, points);
  setText(el.myRankBig, me && me.rank ? nf.format(me.rank) : '—');
  el.tabRank.hidden = !(me && me.rank);
  setText(el.tabRank, me && me.rank ? String(me.rank) : '');
  if (lastMe && me && (lastMe.points !== me.points || lastMe.rank !== me.rank)) restartAnimation(el.meChip, 'bump');
  lastMe = me;
  settleWatch(me);
}

const STATUS = { pending: 'Ждёт итога', won: 'Выиграла', lost: 'Проиграла', cancelled: 'Отменена', rolled_back: 'Откачена' };
const betRows = new Map();
function createBetRow() {
  const li = document.createElement('li');
  li.className = 'bet-item';
  const side = document.createElement('span');
  const main = document.createElement('span');
  main.className = 'bet-main';
  const stake = document.createElement('b');
  const sub = document.createElement('small');
  main.append(stake, sub);
  const status = document.createElement('span');
  li.append(side, main, status);
  return { el: li, side, stake, sub, status };
}
function updateBetRow(row, b) {
  const up = b.side === 'up';
  setText(row.side, up ? 'Вверх' : 'Вниз');
  row.side.className = 'side-tag ' + (up ? 'up' : 'down');
  setText(row.stake, money(b.stake));
  setText(row.sub, new Date(b.createdAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' }));
  const text = STATUS[b.status] || b.status;
  setText(row.status, b.status === 'won' && b.winAmount ? `${text} ${money(b.winAmount)}` : text);
  row.status.className = 'status ' + b.status;
}

/* ---------- опрос ---------- */

let stateBusy = null;
/** `fresh`: the caller just wrote, so a poll that started earlier is not enough. */
function pollState(fresh = false) {
  if (stateBusy) return fresh ? stateBusy.then(() => pollState()) : stateBusy;
  stateBusy = (async () => {
    try {
      const s = await api('/demo/state');
      model.clockOffset = Date.parse(s.serverTime) - Date.now();
      model.state = s;
      setQuote(s.price);
      chart.setData(
        s.candles || [],
        s.live ? { lockPrice: s.live.lockPrice, closesAt: s.live.closesAt, mySide: mySideIn(s.live.roundId) } : null,
        s.open ? Date.parse(s.open.locksAt) : null,
      );
      trackPositions(s);
      renderPrice();
      renderPool();
      renderBalance();
      renderStage();
      if (s.myBets.some((b) => b.status === 'pending')) beforeResult = snapshot();
      syncList(el.bets, s.myBets, (b) => b.betId, betRows, createBetRow, updateBetRow, false);
      el.betsEmpty.hidden = s.myBets.length > 0;
    } catch (err) {
      pollError(err);
    } finally {
      stateBusy = null;
    }
  })();
  return stateBusy;
}

let boardBusy = null;
function pollBoard() {
  if (boardBusy) return boardBusy;
  const s = model.state;
  if (!s || !s.tournament) return Promise.resolve();
  boardBusy = (async () => {
    try {
      model.board = await api(`/tournaments/${s.tournament.id}/leaderboard`, { headers: { 'X-Player-Id': s.player.playerId } });
      renderBoard();
    } catch (err) {
      pollError(err);
    } finally {
      boardBusy = null;
    }
  })();
  return boardBusy;
}

function loop(fn, every) {
  const tick = async () => {
    if (!document.hidden) await fn();
    setTimeout(tick, every);
  };
  setTimeout(tick, every);
}

/* ---------- старт ---------- */

function start() {
  buildChips();
  el.btnUp.addEventListener('click', () => placeBet('up'));
  el.btnDown.addEventListener('click', () => placeBet('down'));
  el.btnRollback.addEventListener('click', rollbackLast);
  el.btnTopUp.addEventListener('click', topUp);
  el.btnBurst.addEventListener('click', burst);
  el.meChip.addEventListener('click', () => setTab('places'));
  el.tabs.forEach((t) => t.addEventListener('click', () => { haptic('impact', 'light'); setTab(t.dataset.tab); }));
  if (tg && tg.BackButton) tg.BackButton.onClick(() => setTab('game'));
  setInterval(renderStage, 250);
  document.addEventListener('visibilitychange', () => {
    streamPrice(!document.hidden);
    if (!document.hidden) pollState().then(pollBoard);
  });
  streamPrice(true);
  chart.start();
  pollState().then(pollBoard);
  loop(pollState, STATE_EVERY_MS);
  loop(pollBoard, BOARD_EVERY_MS);
}

if (tg) {
  try { tg.ready(); tg.expand(); } catch { /* ignore */ }
  if (tg.onEvent) tg.onEvent('themeChanged', applyTheme);
}
applyTheme();
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);

if (!initData && !devId) {
  el.gate.hidden = false;
} else {
  el.app.hidden = false;
  start();
}
