const STATE_EVERY_MS = 2000;
const BOARD_EVERY_MS = 3000;
const TOAST_MS = 3800;
const AMOUNTS = [1, 5, 10, 25, 50, 100];

const tg = window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
const initData = tg && tg.initData ? tg.initData : '';
const devId = new URLSearchParams(location.search).get('dev');

const $ = (id) => document.getElementById(id);
const el = {
  gate: $('gate'), app: $('app'),
  tName: $('tName'), tLeft: $('tLeft'), meName: $('meName'), mePoints: $('mePoints'), meRank: $('meRank'),
  roundTitle: $('roundTitle'), openTimer: $('openTimer'), openPhase: $('openPhase'), price: $('price'),
  poolBar: $('poolBar'), poolUp: $('poolUp'), poolDown: $('poolDown'),
  poolUpAmt: $('poolUpAmt'), poolDownAmt: $('poolDownAmt'), oddsUp: $('oddsUp'), oddsDown: $('oddsDown'),
  chips: $('chips'), btnUp: $('btnUp'), btnDown: $('btnDown'), betHint: $('betHint'),
  liveCard: $('liveCard'), liveTimer: $('liveTimer'), lockPrice: $('lockPrice'), livePrice: $('livePrice'), liveDelta: $('liveDelta'),
  lastCard: $('lastCard'), lastText: $('lastText'),
  btnRollback: $('btnRollback'), btnBurst: $('btnBurst'), burstResult: $('burstResult'),
  bets: $('bets'), lb: $('lb'), plate: $('myPlate'), plateRank: $('plateRank'), platePoints: $('platePoints'),
  toast: $('toast'),
};

const model = {
  state: null,
  board: null,
  clockOffset: 0,
  amount: 10,
  busy: false,
};

const nf = new Intl.NumberFormat('ru-RU');
const money = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return '—';
  return '$' + n.toLocaleString('ru-RU', { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 });
};
const price = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? '$' + n.toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—';
};
const now = () => Date.now() + model.clockOffset;

function setText(node, text) {
  if (node.textContent !== text) node.textContent = text;
}
function setClass(node, name, on) {
  if (node.classList.contains(name) !== on) node.classList.toggle(name, on);
}

function haptic(kind, type) {
  try {
    const h = tg && tg.HapticFeedback;
    if (!h) return;
    if (kind === 'impact') h.impactOccurred(type || 'light');
    else if (kind === 'notify') h.notificationOccurred(type);
  } catch { /* вне Telegram */ }
}

/* ---------- Telegram / тема ---------- */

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
}

if (tg) {
  try { tg.ready(); tg.expand(); } catch { /* ignore */ }
  tg.onEvent && tg.onEvent('themeChanged', applyTheme);
}
applyTheme();
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme);

function authHeader() {
  if (initData) return 'tma ' + initData;
  if (devId) return 'dev ' + devId;
  return '';
}

/* ---------- сеть и уведомления ---------- */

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
  if (status === 409) return 'Действие сейчас недоступно';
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

/* ---------- имена ---------- */

function playerLabel(playerId, myId) {
  if (playerId === myId) return { text: 'Вы', bot: false };
  if (playerId.startsWith('bot:')) return { text: playerId.slice(4) || 'Игрок', bot: true };
  if (playerId.startsWith('tg:')) return { text: 'Игрок ' + playerId.slice(-4), bot: false };
  return { text: playerId.length > 18 ? playerId.slice(0, 17) + '…' : playerId, bot: false };
}

/* ---------- ключевой список без мерцания ---------- */

function syncList(container, items, keyOf, store, create, update) {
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
}

function flash(node) {
  node.classList.remove('flash');
  void node.offsetWidth;
  node.classList.add('flash');
}

/* ---------- отрисовка: шапка ---------- */

function fmtDuration(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400);
  const hh = String(Math.floor((s % 86400) / 3600)).padStart(2, '0');
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return (d > 0 ? d + ' д ' : '') + `${hh}:${mm}:${ss}`;
}
const fmtClock = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;

function renderTournamentLeft() {
  const t = model.state && model.state.tournament;
  if (!t) { setText(el.tLeft, ''); return; }
  const start = Date.parse(t.startsAt);
  const end = Date.parse(t.endsAt);
  const n = now();
  if (n < start) setText(el.tLeft, 'начнётся через ' + fmtDuration(start - n));
  else if (n < end) setText(el.tLeft, 'до конца ' + fmtDuration(end - n));
  else setText(el.tLeft, 'турнир завершён');
}

let lastPoints = null;
function renderMe() {
  const s = model.state;
  if (!s) return;
  setText(el.tName, s.tournament ? s.tournament.name : 'Турнир ещё не идёт');
  setText(el.meName, (s.player.name || 'Игрок') + ' (вы)');
  const me = model.board && model.board.me;
  const pts = me ? me.points : 0;
  setText(el.mePoints, nf.format(pts));
  setText(el.meRank, me && me.rank ? '#' + nf.format(me.rank) : '—');
  if (lastPoints !== null && pts !== lastPoints) flash(el.mePoints);
  lastPoints = pts;
}

/* ---------- отрисовка: раунд ---------- */

function bettingOpen() {
  const o = model.state && model.state.open;
  return Boolean(o) && now() < Date.parse(o.locksAt);
}

function renderRound() {
  const s = model.state;
  if (!s) return;
  setText(el.price, s.price ? price(s.price.value) : '—');

  const o = s.open;
  setText(el.roundTitle, o ? 'Раунд ' + o.roundId : 'Ждём новый раунд');
  const up = Number(o ? o.pool.up : 0);
  const down = Number(o ? o.pool.down : 0);
  const total = up + down;
  const upShare = total > 0 ? (up / total) * 100 : 50;
  el.poolUp.style.width = upShare + '%';
  el.poolDown.style.width = 100 - upShare + '%';
  el.poolBar.style.opacity = total > 0 ? '1' : '0.45';
  el.poolBar.setAttribute('aria-label', `Банк: вверх ${money(up)}, вниз ${money(down)}`);
  setText(el.poolUpAmt, 'Вверх ' + money(up));
  setText(el.poolDownAmt, 'Вниз ' + money(down));
  const odds = (v) => (v ? 'выплата ×' + Number(v).toLocaleString('ru-RU', { minimumFractionDigits: 2 }) : 'выплата —');
  setText(el.oddsUp, odds(o && o.odds && o.odds.up));
  setText(el.oddsDown, odds(o && o.odds && o.odds.down));
  renderControls();
  renderTimers();
}

function renderTimers() {
  const s = model.state;
  if (!s) return;
  const o = s.open;
  if (o) {
    const left = Math.ceil((Date.parse(o.locksAt) - now()) / 1000);
    const open = left > 0;
    setText(el.openTimer, open ? fmtClock(left) : '00:00');
    setClass(el.openTimer, 'closed', !open);
    setClass(el.openTimer, 'urgent', open && left <= 5);
    setText(el.openPhase, open ? 'Приём ставок, осталось до закрытия' : 'Приём ставок закрыт, ждём следующий раунд');
  } else {
    setText(el.openTimer, '—');
    setClass(el.openTimer, 'closed', true);
    setClass(el.openTimer, 'urgent', false);
    setText(el.openPhase, 'Новый раунд скоро начнётся');
  }
  if (s.live) {
    const left = Math.max(0, Math.ceil((Date.parse(s.live.closesAt) - now()) / 1000));
    setText(el.liveTimer, fmtClock(left));
    setClass(el.liveTimer, 'urgent', left <= 5 && left > 0);
  }
  renderTournamentLeft();
  renderControls();
}

function renderLive() {
  const live = model.state && model.state.live;
  el.liveCard.hidden = !live;
  if (!live) return;
  setText(el.lockPrice, price(live.lockPrice));
  const cur = model.state.price ? Number(model.state.price.value) : NaN;
  const lock = Number(live.lockPrice);
  setText(el.livePrice, price(cur));
  if (Number.isFinite(cur) && Number.isFinite(lock) && lock !== 0) {
    const diff = cur - lock;
    const pct = (diff / lock) * 100;
    const sign = diff > 0 ? '+' : diff < 0 ? '−' : '';
    setText(el.liveDelta, `${sign}${Math.abs(pct).toFixed(3).replace('.', ',')}%`);
    el.liveDelta.className = diff > 0 ? 'up' : diff < 0 ? 'down' : '';
  } else {
    setText(el.liveDelta, '—');
    el.liveDelta.className = '';
  }
}

const CANCEL_REASONS = {
  price_unchanged: 'цена не изменилась',
  one_sided: 'все поставили на одну сторону',
  price_unavailable: 'не удалось получить цену',
};

function renderLast() {
  const r = model.state && model.state.lastResolved;
  el.lastCard.hidden = !r;
  if (!r) return;
  if (r.status === 'cancelled') {
    const why = CANCEL_REASONS[r.cancelReason];
    setText(el.lastText, `Раунд ${r.roundId} отменён${why ? ': ' + why : ''}. Ставки вернулись игрокам.`);
  } else {
    const side = r.winningSide === 'up' ? 'Вверх' : 'Вниз';
    setText(el.lastText, `Раунд ${r.roundId}: цена ${price(r.lockPrice)} → ${price(r.closePrice)}. Победила сторона «${side}».`);
  }
}

/* ---------- кнопки ---------- */

function renderControls() {
  const canBet = bettingOpen() && !model.busy;
  el.btnUp.disabled = !canBet;
  el.btnDown.disabled = !canBet;
  el.btnRollback.disabled = model.busy;
  el.btnBurst.disabled = model.busy;
  el.chips.querySelectorAll('.chip').forEach((c) => { c.disabled = model.busy; });
  const open = bettingOpen();
  setText(el.betHint, !model.state ? '' : open ? `Ставка ${money(model.amount)}. Угадали сторону, делите банк с другими победителями.` : 'Сейчас ставки не принимаются. Подождите следующий раунд.');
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
    if (!b || b.disabled) return;
    model.amount = Number(b.dataset.amount);
    el.chips.querySelectorAll('.chip').forEach((c) => c.setAttribute('aria-pressed', String(c === b)));
    haptic('impact', 'light');
    renderControls();
  });
}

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
    toast(`Ставка принята: ${side === 'up' ? 'вверх' : 'вниз'}, ${money(model.amount)}`);
    await pollState();
  });
}

function rollbackLast() {
  haptic('impact', 'light');
  return act(async () => {
    await api('/demo/rollback-last', { method: 'POST' });
    haptic('notify', 'success');
    toast('Последняя ставка откачена');
    await Promise.all([pollState(), pollBoard()]);
    setTimeout(pollBoard, 1200);
  });
}

function burst() {
  haptic('impact', 'heavy');
  return act(async () => {
    const r = await api('/demo/burst', { method: 'POST' });
    haptic('notify', 'success');
    setText(el.burstResult, `Отправлено событий: ${r.published}. Учтено ставок: ${r.settled}, повторов: ${r.duplicates}, откатов: ${r.rollbacks}. Заняло ${r.tookMs} мс.`);
    await Promise.all([pollState(), pollBoard()]);
    setTimeout(pollBoard, 1000);
    setTimeout(pollBoard, 2500);
  });
}

/* ---------- мои ставки ---------- */

const STATUS = {
  pending: 'Ожидает',
  won: 'Выиграла',
  lost: 'Проиграла',
  cancelled: 'Отменена',
  rolled_back: 'Откачена',
};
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
  const time = new Date(b.createdAt).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  setText(row.sub, `Раунд ${b.roundId}, ${time}`);
  const text = STATUS[b.status] || b.status;
  setText(row.status, b.status === 'won' && b.winAmount ? `${text} ${money(b.winAmount)}` : text);
  row.status.className = 'status ' + b.status;
}

function renderBets() {
  const bets = (model.state && model.state.myBets) || [];
  syncList(el.bets, bets, (b) => b.betId, betRows, createBetRow, updateBetRow);
}

/* ---------- лидерборд ---------- */

const lbRows = new Map();
let myRowEl = null;
let myRowVisible = false;
const observer = 'IntersectionObserver' in window
  ? new IntersectionObserver((entries) => {
      for (const e of entries) if (e.target === myRowEl) myRowVisible = e.isIntersecting;
      renderPlate();
    }, { threshold: 0.6 })
  : null;

function createLbRow(entry) {
  const li = document.createElement('li');
  li.className = 'lb-row';
  const rank = document.createElement('span');
  rank.className = 'lb-rank';
  const name = document.createElement('span');
  name.className = 'lb-name';
  const pts = document.createElement('span');
  pts.className = 'pts';
  li.append(rank, name, pts);
  return { el: li, rank, name, pts, points: null, id: entry.playerId };
}

function updateLbRow(row, entry) {
  const myId = model.state && model.state.player.playerId;
  const label = playerLabel(entry.playerId, myId);
  const isMe = entry.playerId === myId;
  setText(row.rank, String(entry.rank));
  if (row.name.firstChild === null || row.name.dataset.t !== label.text || row.name.dataset.b !== String(label.bot)) {
    row.name.textContent = label.text;
    row.name.dataset.t = label.text;
    row.name.dataset.b = String(label.bot);
    if (label.bot) {
      const badge = document.createElement('span');
      badge.className = 'badge';
      badge.textContent = 'бот';
      row.name.appendChild(badge);
    }
  }
  setClass(row.el, 'me', isMe);
  row.el.classList.toggle('top1', entry.rank === 1);
  row.el.classList.toggle('top2', entry.rank === 2);
  row.el.classList.toggle('top3', entry.rank === 3);
  setText(row.pts, nf.format(entry.points));
  if (row.points !== null && row.points !== entry.points) flash(row.pts);
  row.points = entry.points;
  if (isMe && myRowEl !== row.el) {
    if (observer && myRowEl) observer.unobserve(myRowEl);
    myRowEl = row.el;
    if (observer) observer.observe(myRowEl);
  }
}

function renderBoard() {
  const board = model.board;
  if (!board) return;
  syncList(el.lb, board.top, (e) => e.playerId, lbRows, createLbRow, updateLbRow);
  if (myRowEl && !myRowEl.isConnected) {
    if (observer) observer.unobserve(myRowEl);
    myRowEl = null;
    myRowVisible = false;
  }
  renderPlate();
  renderMe();
}

function renderPlate() {
  const me = model.board && model.board.me;
  const show = Boolean(me) && !(myRowEl && myRowVisible);
  el.plate.hidden = !show;
  if (!me) return;
  setText(el.plateRank, me.rank ? '#' + nf.format(me.rank) : '—');
  setText(el.platePoints, nf.format(me.points) + ' очков');
}

/* ---------- опрос ---------- */

let stateBusy = null;
function pollState() {
  if (stateBusy) return stateBusy;
  stateBusy = (async () => {
    try {
      const s = await api('/demo/state');
      model.clockOffset = Date.parse(s.serverTime) - Date.now();
      model.state = s;
      renderRound();
      renderLive();
      renderLast();
      renderBets();
      renderMe();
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
      const data = await api(`/tournaments/${s.tournament.id}/leaderboard`, { headers: { 'X-Player-Id': s.player.playerId } });
      model.board = data;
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
  el.btnBurst.addEventListener('click', burst);
  setInterval(renderTimers, 250);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) { pollState().then(pollBoard); }
  });
  pollState().then(pollBoard);
  loop(pollState, STATE_EVERY_MS);
  loop(pollBoard, BOARD_EVERY_MS);
}

if (!initData && !devId) {
  el.gate.hidden = false;
} else {
  el.app.hidden = false;
  start();
}
