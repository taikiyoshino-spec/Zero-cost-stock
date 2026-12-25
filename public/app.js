/**
 * 恩株管理ツール（NISA用）- フロントエンド
 */
'use strict';

// ─── API クライアント ──────────────────────────────────────────────────────────

const API = {
  async request(method, path, body) {
    const opts = { method, headers: { 'Content-Type': 'application/json' } };
    if (body !== undefined) opts.body = JSON.stringify(body);
    const res = await fetch('/api' + path, opts);
    if (res.status === 401) {
      // ログイン期限切れ → ログイン画面へ
      location.href = '/login';
      throw new Error('ログインが必要です');
    }
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'APIエラーが発生しました');
    return data;
  },
  get:    path        => API.request('GET',    path),
  post:   (path, b)   => API.request('POST',   path, b),
  put:    (path, b)   => API.request('PUT',    path, b),
  delete: path        => API.request('DELETE', path),
};

// ─── スクレイピングキャッシュ（localStorage・30分 TTL）───────────────────────

const Cache = {
  TTL: 30 * 60 * 1000,
  key: code => `onkabu:stock:${code}`,
  get(code) {
    try {
      const raw = localStorage.getItem(this.key(code));
      if (!raw) return null;
      const { data, ts } = JSON.parse(raw);
      if (Date.now() - ts > this.TTL) { localStorage.removeItem(this.key(code)); return null; }
      return data;
    } catch { return null; }
  },
  set(code, data) {
    try { localStorage.setItem(this.key(code), JSON.stringify({ data, ts: Date.now() })); } catch {}
  },
  clear(code) { localStorage.removeItem(this.key(code)); },
};

const TAX_RATE = 0.20315;

// ─── フォーマットヘルパー ─────────────────────────────────────────────────────

const fmt     = (n, d = 0) => (n == null || isNaN(n)) ? '—'
                : n.toLocaleString('ja-JP', { minimumFractionDigits: d, maximumFractionDigits: d });
const fmtYen  = n => (n == null || isNaN(n)) ? '—' : `¥${fmt(n)}`;
const fmtPct  = n => (n == null || isNaN(n)) ? '—' : `${(+n).toFixed(2)}%`;
const signCls = n => (n == null || isNaN(n)) ? '' : n > 0 ? 'pos' : n < 0 ? 'neg' : '';

function daysUntil(dateStr) {
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const d = new Date(dateStr); d.setHours(0, 0, 0, 0);
  return Math.floor((d - today) / 86400000);
}
function fmtDaysLeft(days) {
  if (days < 0) return '期限切れ';
  if (days === 0) return '今日まで';
  return `残り${days}日`;
}
function fmtDaysLeftShort(days) {
  if (days < 0) return '期限切れ';
  if (days === 0) return '今日まで';
  return `${days}日`;
}
function expiryRowCls(days) {
  if (days < 0) return 'expiry-expired';
  if (days <= 7) return 'expiry-danger';
  if (days <= 30) return 'expiry-warn';
  return '';
}
function daysCls(days) {
  if (days < 0) return 'days-left-expired';
  if (days <= 7) return 'days-left-danger';
  if (days <= 30) return 'days-left-warn';
  return '';
}

function escHtml(s) {
  return String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}
const loadingSpan = () => '<span class="cell-loading">読込中</span>';
const errSpan     = () => '<span class="cell-error">取得失敗</span>';

// 恩株差がマイナスのとき、現在株価に対する必要上昇率を表示
function riseRateHtml(onKabuDiff, closingPrice) {
  if (onKabuDiff == null || closingPrice == null || closingPrice === 0 || onKabuDiff >= 0) return '';
  const rate = (-onKabuDiff / closingPrice * 100).toFixed(1);
  return `<span class="rise-rate">↑${rate}%</span>`;
}

function parseMonths(str) {
  try { return JSON.parse(str || '[]'); } catch { return []; }
}
function offsetMonth(base, n) {
  return ((base - 1 + n) % 12) + 1;
}
function statusBadge(status) {
  if (status === 'min_hold') return statusBadgeHtml('status-min-hold', '🔖', '最小保有');
  if (status === 'holding')  return statusBadgeHtml('status-holding', '✅', '保有中');
  return statusBadgeHtml('status-watching', '👀', 'ウォッチ中');
}
function statusBadgeHtml(cls, icon, text) {
  return `<span class="status-badge ${cls}"><span class="status-icon">${icon}</span><span class="status-text">${text}</span></span>`;
}
function monthBadgesHtml(benefit_months, dividend_months, hlMonth) {
  const bm = parseMonths(benefit_months);
  const dm = parseMonths(dividend_months);
  if (!bm.length && !dm.length) return '—';
  const row = (months, cls) => months.length
    ? `<div class="month-badge-row">${months.map(m =>
        `<span class="month-badge ${cls}${m === hlMonth ? ' active' : ''}">${m}月</span>`
      ).join('')}</div>`
    : '';
  return row(dm, 'dividend') + row(bm, '');
}

function nameHtml(code, s, isLoad, hasErr) {
  if (isLoad) return loadingSpan();
  if (hasErr) return errSpan();
  const yahooUrl     = `https://finance.yahoo.co.jp/quote/${code}.T`;
  const incentiveUrl = `${yahooUrl}/incentive`;
  const warn = s?.issues?.length
    ? `<span class="fetch-warn" title="${escHtml(s.issues.join('\n'))}">⚠</span>`
    : '';
  return `<a class="company-link" href="${yahooUrl}" target="_blank" rel="noopener">${escHtml(s?.companyName || code)}</a>` +
         `<a class="incentive-link" href="${incentiveUrl}" target="_blank" rel="noopener" title="株主優待">優待</a>` + warn;
}

// ─── 計算：購入検討 ───────────────────────────────────────────────────────────

function calculate(stock, scraped) {
  const t = stock.target_shares  | 0;
  const o = stock.on_kabu_shares | 0;
  const p = scraped?.closingPrice    ?? null;
  const d = scraped?.dividendPerShare ?? null;

  // 現在保有：複数口座対応
  const lots = getLots(stock);
  const c = lots.reduce((s, l) => s + (l.current_shares | 0), 0);
  const currentCost = lots.reduce((s, l) => s + (l.current_shares | 0) * (+(l.avg_acquisition_price) || 0), 0);
  const a = c > 0 ? currentCost / c : 0;

  const purchaseCount    = t - c;
  const currentAcq       = c * a;
  const totalAcq         = currentAcq + purchaseCount * (p ?? 0);
  const sellCount        = t - o;
  const onKabuPrice      = sellCount > 0 ? totalAcq / sellCount : null;
  const purchaseAmt      = purchaseCount * (p ?? 0);
  const purchaseAfterAvg = t > 0 ? totalAcq / t : null;
  // 非NISA比率の計算：現在保有ロット + 新規購入口座設定
  const nonNisaLots   = lots.filter(l => (l.is_nisa ?? 1) === 0);
  const nonNisaShares = nonNisaLots.reduce((s, l) => s + (l.current_shares | 0), 0);
  const nonNisaCost   = nonNisaLots.reduce((s, l) => s + (l.current_shares | 0) * (+(l.avg_acquisition_price) || 0), 0);

  const purchaseIsNisa   = (stock.purchase_nisa ?? 1) !== 0;
  const newPurchaseNonNisa = purchaseIsNisa ? 0 : purchaseCount;
  const combinedNonNisaShares = nonNisaShares + newPurchaseNonNisa;
  const combinedNonNisaCost   = nonNisaCost   + newPurchaseNonNisa * (p ?? 0);
  const combinedNonNisaAvg    = combinedNonNisaShares > 0 ? combinedNonNisaCost / combinedNonNisaShares : 0;
  const combinedNonNisaFrac   = t > 0 ? combinedNonNisaShares / t : 0;

  let onKabuDiff;
  if (combinedNonNisaFrac > 0 && onKabuPrice != null && sellCount > 0) {
    const mixedBE = (onKabuPrice - combinedNonNisaFrac * combinedNonNisaAvg * TAX_RATE) / (1 - combinedNonNisaFrac * TAX_RATE);
    onKabuDiff = p != null ? p - mixedBE : null;
  } else {
    onKabuDiff = (p != null && onKabuPrice != null) ? p - onKabuPrice : null;
  }
  const dividendAmt      = d != null ? t * d : null;
  const currentAmt       = p != null ? p * c : null;
  const profitLoss       = currentAmt != null ? currentAmt - currentAcq : null;
  const currentSellAmt   = purchaseAfterAvg != null ? sellCount * purchaseAfterAvg : null;

  return { purchaseCount, purchaseAmt, onKabuPrice, onKabuDiff, dividendAmt,
           currentAmt, profitLoss, sellCount, totalAcq, currentAcq,
           purchaseAfterAvg, currentSellAmt };
}

// ─── 計算：恩株待ち ───────────────────────────────────────────────────────────

function getLots(stock) {
  if (stock?.lots) {
    try {
      const parsed = typeof stock.lots === 'string' ? JSON.parse(stock.lots) : stock.lots;
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    } catch {}
  }
  if ((stock?.current_shares | 0) > 0) {
    return [{ current_shares: stock.current_shares | 0,
              avg_acquisition_price: +(stock.avg_acquisition_price) || 0,
              is_nisa: stock.is_nisa ?? 1 }];
  }
  return [];
}

// 口座ごとの内訳に付く証券会社（証券会社の CSV で取り込んだ分）
const LOT_BROKERS = { sbi: 'SBI', rakuten: '楽天' };

function createLotRow(lot = {}, opts = {}) {
  const isNisa = (lot.is_nisa ?? 1) !== 0;
  const div = document.createElement('div');
  div.className = 'lot-row';
  if (LOT_BROKERS[lot.broker]) div.dataset.broker = lot.broker;
  div.innerHTML = `${LOT_BROKERS[lot.broker] ? `<span class="lot-broker">${LOT_BROKERS[lot.broker]}</span>` : ''}
    <button type="button" class="lot-nisa-chip" data-nisa="${isNisa ? 1 : 0}">${isNisa ? 'NISA' : '非NISA'}</button>
    <input type="number" class="lot-shares-input" placeholder="保有数" min="0" step="100" value="${lot.current_shares || ''}">
    <span class="lot-unit">株</span>
    <input type="number" class="lot-avg-input" placeholder="均価" min="0" step="0.01" value="${lot.avg_acquisition_price ?? ''}">
    <span class="lot-unit">円</span>
    <button type="button" class="btn-icon danger lot-remove-btn" title="削除">−</button>`;
  if (opts.withPurpose) {
    const sel = document.createElement('select');
    sel.className = 'lot-purpose';
    sel.title = 'この口座の分の目的';
    sel.innerHTML = '<option value="">目的：銘柄と同じ</option><option value="income">目的：配当・優待</option><option value="long">目的：長期</option>';
    sel.value = LOT_PURPOSES.includes(lot.purpose) ? lot.purpose : '';
    div.appendChild(sel);
    div.classList.add('with-purpose');
  }
  div.querySelector('.lot-nisa-chip').addEventListener('click', function() {
    const next = parseInt(this.dataset.nisa) === 1 ? 0 : 1;
    this.dataset.nisa = next;
    this.textContent = next === 1 ? 'NISA' : '非NISA';
  });
  div.querySelector('.lot-remove-btn').addEventListener('click', () => {
    if (div.parentElement.querySelectorAll('.lot-row').length > 1) div.remove();
    else { div.querySelector('.lot-shares-input').value = ''; div.querySelector('.lot-avg-input').value = ''; }
  });
  return div;
}

function collectLots(containerId) {
  return Array.from($(containerId).querySelectorAll('.lot-row')).map(row => ({
    current_shares:        parseInt(row.querySelector('.lot-shares-input').value) || 0,
    avg_acquisition_price: parseFloat(row.querySelector('.lot-avg-input').value) || 0,
    is_nisa:               parseInt(row.querySelector('.lot-nisa-chip').dataset.nisa),
  })).filter(l => l.current_shares > 0);
}

function calculateWaiting(stock, scraped) {
  const lots = getLots(stock);
  const o = stock.on_kabu_shares | 0;
  const p = scraped?.closingPrice    ?? null;
  const d = scraped?.dividendPerShare ?? null;

  // 全口座を集計
  const totalShares = lots.reduce((s, l) => s + (l.current_shares | 0), 0);
  const totalCost   = lots.reduce((s, l) => s + (l.current_shares | 0) * (+(l.avg_acquisition_price) || 0), 0);
  const weightedAvg = totalShares > 0 ? totalCost / totalShares : 0;

  // 非NISA口座を集計
  const nonNisaLots   = lots.filter(l => (l.is_nisa ?? 1) === 0);
  const nonNisaShares = nonNisaLots.reduce((s, l) => s + (l.current_shares | 0), 0);
  const nonNisaCost   = nonNisaLots.reduce((s, l) => s + (l.current_shares | 0) * (+(l.avg_acquisition_price) || 0), 0);
  const nonNisaAvg    = nonNisaShares > 0 ? nonNisaCost / nonNisaShares : 0;
  const nonNisaFrac   = totalShares > 0 ? nonNisaShares / totalShares : 0;

  const sellCount = totalShares - o;
  const sellPrice = sellCount > 0 ? totalCost / sellCount : null;
  const sellAmt   = totalCost;

  const currentAmt = p != null ? p * totalShares : null;
  const profitLoss = currentAmt != null ? currentAmt - totalCost : null;
  const currentDiv = d != null ? totalShares * d : null;
  const afterDiv   = d != null ? o * d : null;

  const currentSellRaw = p != null ? sellCount * p : null;
  const onKabuDiffRaw  = (p != null && sellPrice != null) ? p - sellPrice : null;

  // 非NISA比率に応じて税を按分（比例売却を仮定）
  // 混合損益分岐点: p_b = (nisaBE − nonNisaFrac × nonNisaAvg × TAX) / (1 − nonNisaFrac × TAX)
  let currentSell = currentSellRaw;
  let onKabuDiff  = onKabuDiffRaw;
  if (nonNisaFrac > 0 && p != null && sellCount > 0 && nonNisaAvg > 0) {
    const nonNisaSellProceeds = (currentSellRaw || 0) * nonNisaFrac;
    const nonNisaSellCost     = sellCount * nonNisaFrac * nonNisaAvg;
    const profit = Math.max(0, nonNisaSellProceeds - nonNisaSellCost);
    currentSell = (currentSellRaw || 0) - profit * TAX_RATE;
    const mixedBE = (sellPrice - nonNisaFrac * nonNisaAvg * TAX_RATE) / (1 - nonNisaFrac * TAX_RATE);
    onKabuDiff = p - mixedBE;
  }

  return { totalShares, weightedAvg, nonNisaFrac, lots,
           currentAcq: totalCost, sellCount, sellPrice, sellAmt, onKabuDiff,
           currentAmt, profitLoss, currentSell, currentDiv, afterDiv };
}

// ─── アプリ状態 ───────────────────────────────────────────────────────────────

let currentSection   = 'consider';   // 'consider' | 'assets' | 'yuutai'
let currentConsiderTab = 'purchase'; // 'purchase' | 'watch'
let currentAssetsTab = 'all';        // 'all' | 'waiting' | 'achieved' | 'income'
let purchaseRaw     = [];   // 購入検討（API のまま）
let stocks          = [];   // 購入検討に、資産の保有分を重ねたもの
let waitingStocks   = [];   // 資産のうち 恩株待ち
let achievedStocks  = [];   // 資産のうち 恩株化
let benefits        = [];
let watchlist       = [];
let holdings        = [];
let holdingsLoaded  = false;  // 資産を読み終えたか（ホームで「¥0」と出さないため）
let currentWatchTab = 'all';
let scraped         = {};
const loading       = new Set();
let drawerContext   = null;

// ─── DOM 参照 ──────────────────────────────────────────────────────────────────

const $ = id => document.getElementById(id);

/// ─── タブ切り替え ──────────────────────────────────────────────────────────────

const PANELS = {
  consider: { purchase: 'tab-purchase', watch: 'tab-watch' },
  assets:   { all: 'tab-holdings', waiting: 'tab-waiting', achieved: 'tab-achieved', income: 'tab-income', fund: 'tab-fund', deposit: 'tab-deposit' },
};
// タブのない画面
const SINGLE_PANELS = { home: 'tab-home', yuutai: 'tab-benefit', autotrade: 'tab-autotrade' };
const ADD_LABELS = {
  consider: { purchase: '銘柄追加', watch: 'ウォッチ追加' },
  assets:   { all: '保有株追加', waiting: '保有株追加', achieved: '保有株追加', income: '保有株追加', fund: '投信追加', deposit: '口座追加' },
};

function currentTabOf(section) {
  return section === 'consider' ? currentConsiderTab : currentAssetsTab;
}

function switchSection(section) {
  currentSection = section;
  document.querySelectorAll('.bottom-nav-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.section === section);
  });
  document.querySelectorAll('.tab-btn').forEach(b => {
    b.classList.toggle('hidden', b.dataset.section !== section);
  });
  const hasTabs = !SINGLE_PANELS[section];
  $('tabNav').classList.toggle('hidden', !hasTabs);
  document.querySelector('.sub-bar').classList.toggle('hidden', section === 'yuutai' || section === 'autotrade');
  $('addBtn').classList.toggle('hidden', section === 'home' || section === 'autotrade');
  if (hasTabs) {
    switchTab(currentTabOf(section));
  } else {
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.add('hidden'));
    $(SINGLE_PANELS[section]).classList.remove('hidden');
    if (section === 'yuutai') $('addBtn').querySelector('.label').textContent = '優待追加';
    if (section === 'home') { renderDashboard(); refreshDashboardData(); }
    if (section === 'autotrade') loadAutotrade();
  }
}

function switchTab(tab) {
  const section = currentSection;
  if (section === 'consider') currentConsiderTab = tab;
  else currentAssetsTab = tab;
  document.querySelectorAll(`.tab-btn[data-section="${section}"]`).forEach(b => {
    b.classList.toggle('active', b.dataset.tab === tab);
  });
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.add('hidden'));
  $(PANELS[section][tab]).classList.remove('hidden');
  $('addBtn').querySelector('.label').textContent = ADD_LABELS[section][tab];
  if (tab === 'watch') renderWatchlist();
}

function switchWatchTab(tab) {
  currentWatchTab = tab;
  document.querySelectorAll('#watchMonthFilter .month-filter-btn').forEach(b => {
    b.classList.toggle('active', b.dataset.wtab === tab);
  });
  renderWatchlist();
}

$('watchMonthFilter').addEventListener('click', e => {
  const btn = e.target.closest('.month-filter-btn');
  if (btn) switchWatchTab(btn.dataset.wtab);
});

document.querySelectorAll('.tab-btn').forEach(btn => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

document.querySelectorAll('.bottom-nav-btn').forEach(btn => {
  btn.addEventListener('click', () => switchSection(btn.dataset.section));
});

// ─── 資産から各一覧を作る ──────────────────────────────────────────────────────
// 持っている株は資産（holdings）1 か所だけに入れる。
// 恩株待ち・恩株化の一覧と、購入検討の「今持っている株」は資産から作る。

function holdingByCode(code) {
  return holdings.find(h => h.code === code) || null;
}

// 内訳（lot）ごとに銘柄の目的と分けられる目的。目的の付いていない内訳は銘柄の目的
const LOT_PURPOSES = ['income', 'long'];
const lotSplitPurpose = (l, h) => (LOT_PURPOSES.includes(l?.purpose) && l.purpose !== h?.purpose) ? l.purpose : null;
// 銘柄の目的の内訳（恩株の計算はこれだけで行う）と、目的を分けた内訳
const mainLots = h => getLots(h).filter(l => !lotSplitPurpose(l, h));
const splitLots = h => getLots(h).filter(l => lotSplitPurpose(l, h));

// 銘柄を目的ごとの部分に分ける。先頭は銘柄の目的の部分。株数・平均単価はその部分の内訳だけで出す。
// 分けていない銘柄はそのまま 1 つだけ返す。
function holdingParts(h) {
  if (!h) return [];
  const extra = splitLots(h);
  if (extra.length === 0) return [h];
  const part = (lots, purpose) => {
    const shares = lots.reduce((a, l) => a + (l.current_shares | 0), 0);
    const cost   = lots.reduce((a, l) => a + (l.current_shares | 0) * (+l.avg_acquisition_price || 0), 0);
    return { ...h, lots, shares, avg_price: shares ? cost / shares : 0,
             ...(purpose ? { purpose, onkabu_stage: null, on_kabu_shares: 0, isPart: true } : {}) };
  };
  const parts = [part(mainLots(h), null)];
  for (const p of LOT_PURPOSES) {
    const ls = extra.filter(l => l.purpose === p);
    if (ls.length) parts.push(part(ls, p));
  }
  return parts.filter(p => p.shares > 0);
}
const mainPart = h => holdingParts(h)[0] || h;
const allParts = () => holdings.flatMap(holdingParts);

// 恩株化の評価額・配当にかける率（非NISA分は税引後で見る）
function achievedTaxMult(h) {
  const lots = getLots(h);
  const total = lots.reduce((s, l) => s + (l.current_shares | 0), 0);
  const nonNisa = lots.filter(l => (l.is_nisa ?? 1) === 0).reduce((s, l) => s + (l.current_shares | 0), 0);
  return total > 0 ? 1 - (nonNisa / total) * TAX_RATE : 1;
}

function deriveLists() {
  const mains = holdings.map(mainPart);
  waitingStocks  = mains.filter(h => h.purpose === 'onkabu' && h.onkabu_stage === 'waiting');
  achievedStocks = mains.filter(h => h.purpose === 'onkabu' && h.onkabu_stage === 'achieved')
    .map(h => ({ ...h, current_shares: h.shares }));
  stocks = purchaseRaw.map(p => {
    const h = holdingByCode(p.code) && mainPart(holdingByCode(p.code));
    return { ...p,
      lots: h ? h.lots : null,
      current_shares: h ? h.shares : 0,
      avg_acquisition_price: h ? h.avg_price : 0 };
  });
}

// ウォッチ（権利月の検討）に出すのは買う前のものだけ。
// 以前「保有中」で登録したものは資産に移したので、資産にあれば出さない
function watchCandidates() {
  return watchlist.filter(w => w.status === 'watching' || !holdingByCode(w.code));
}

async function reloadHoldings() {
  holdings = await API.get('/holdings');
  deriveLists();
  renderBoth();
}
async function reloadPurchase() {
  purchaseRaw = await API.get('/stocks');
  deriveLists();
  renderPurchase();
}

// ─── スクレイピングデータ取得 ─────────────────────────────────────────────────

// refresh：会社名・配当予想も取り直す（ふだんは株価だけ取り、会社名・配当予想はサーバーに保存した値を使う）
async function fetchScraped(code, force = false, refresh = false) {
  if (!force) {
    const cached = Cache.get(code);
    if (cached) { scraped[code] = cached; renderBoth(); return; }
  }
  loading.add(code);
  renderBoth();
  try {
    const data = await API.get(`/stock-data/${code}${refresh ? '?refresh=1' : ''}`);
    scraped[code] = data;
    // 取得に問題があった結果はキャッシュしない（次回の表示・更新で取り直す）
    if (!data.issues?.length) Cache.set(code, data);
    $('lastUpdated').textContent = `最終更新: ${new Date().toLocaleTimeString('ja-JP')}`;
  } catch (e) {
    scraped[code] = { error: e.message };
  } finally {
    loading.delete(code);
    renderBoth();
  }
}

function renderBoth() { renderPurchase(); renderWaiting(); renderAchieved(); renderBenefits(); renderWatchlist(); renderHoldings(); renderIncome(); renderFetchIssues(); renderDashboard(); }

// ─── データ取得の問題一覧 ─────────────────────────────────────────────────────

function trackedCodes() {
  return new Set([
    ...stocks.map(s => s.code),
    ...waitingStocks.map(s => s.code),
    ...achievedStocks.map(s => s.code),
    ...watchlist.map(s => s.code),
    ...holdings.map(s => s.code),
  ]);
}

// 取得に失敗した（または一部の値が取れなかった）銘柄の一覧
function collectFetchIssues() {
  const list = [];
  for (const code of trackedCodes()) {
    const s = scraped[code];
    if (!s) continue;
    let messages = s.error ? [`取得エラー: ${s.error}`] : (s.issues || []);
    if (!messages.length) continue;
    // 再取得中は前回の結果の代わりに進行中であることを表示する
    if (loading.has(code)) messages = ['再取得中…'];
    const name = (s.companyName && s.companyName !== code)
      ? s.companyName
      : (watchlist.find(w => w.code === code)?.company_name
         || holdings.find(h => h.code === code)?.company_name || '');
    list.push({ code, name, messages });
  }
  return list;
}

function renderFetchIssues() {
  const btn = $('fetchIssuesBtn');
  const panel = $('fetchIssuesPanel');
  if (!btn || !panel) return;
  const issues = collectFetchIssues();
  if (!issues.length) {
    btn.classList.add('hidden');
    panel.classList.add('hidden');
    btn.setAttribute('aria-expanded', 'false');
    return;
  }
  btn.classList.remove('hidden');
  panel.classList.toggle('hidden', btn.getAttribute('aria-expanded') !== 'true');
  btn.textContent = `⚠ 取得できない銘柄 ${issues.length}件`;
  $('fetchIssuesList').innerHTML = issues.map(i => `
    <li>
      <span class="code-badge">${escHtml(i.code)}</span>
      <span class="fi-name">${escHtml(i.name)}</span>
      ${i.messages.map(m => `<span class="fi-msg">${escHtml(m)}</span>`).join('')}
    </li>`).join('');
  $('fetchIssuesRetryBtn').disabled = loading.size > 0;
}

$('fetchIssuesBtn').addEventListener('click', () => {
  const panel = $('fetchIssuesPanel');
  const open = panel.classList.toggle('hidden') === false;
  $('fetchIssuesBtn').setAttribute('aria-expanded', String(open));
});

// ─── LINE 通知テスト ─────────────────────────────────────────────────────────

$('notifyTestBtn').addEventListener('click', async () => {
  if (!confirm('LINE にテスト通知を送りますか？')) return;
  const btn = $('notifyTestBtn');
  btn.disabled = true;
  try {
    await API.post('/notify/test', {});
    alert('テスト通知を送りました。LINE を確認してください。');
  } catch (e) {
    alert(`送信できませんでした。\n${e.message}`);
  } finally {
    btn.disabled = false;
  }
});

$('fetchIssuesRetryBtn').addEventListener('click', () => {
  for (const { code } of collectFetchIssues()) { Cache.clear(code); fetchScraped(code, true, true); }
});

/// ─── ドロワーアクションボタン生成 ─────────────────────────────────────────────

function buildDrawerActions(type) {
  const edit    = `<button class="btn-drawer-action da-edit">✏️ 編集</button>`;
  const ref     = `<button class="btn-drawer-action da-ref">↻ 更新</button>`;
  const del     = `<button class="btn-drawer-action danger da-del">🗑️ 削除</button>`;
  const sold    = `<button class="btn-drawer-action danger da-del">🗑️ 売った（削除）</button>`;
  const bought    = `<button class="btn-drawer-action move da-bought">🛒 買った</button>`;
  const toWait    = `<button class="btn-drawer-action move da-move">↗ 恩株待ちへ</button>`;
  const toAchieve = `<button class="btn-drawer-action move da-achieve">🎯 恩株化へ</button>`;
  const toYuutai  = `<button class="btn-drawer-action da-benefit-reg">🎁 優待登録</button>`;
  const grid = (...btns) => `<div class="drawer-action-grid">${btns.join('')}</div>`;
  const last = b => `<div class="drawer-action-span2">${b}</div>`;
  if (type === 'purchase') return grid(edit, bought, toWait, ref, last(del));
  if (type === 'watch') {
    const toPurchaseReg = `<button class="btn-drawer-action da-to-purchase-reg">🔍 恩株の検討へ</button>`;
    return grid(edit, bought, toPurchaseReg, ref, last(del));
  }
  if (type === 'waiting')  return grid(edit, toAchieve, toYuutai, ref, last(sold));
  if (type === 'achieved') return grid(edit, toYuutai, ref, last(sold));
  if (type === 'holding')  return grid(edit, toYuutai, ref, last(sold));
  if (type === 'benefit')  return grid(edit, last(del));
  return grid(edit, ref, last(del));
}

// ─── 購入検討 描画 ────────────────────────────────────────────────────────────

function renderPurchase() {
  const tbody = $('tableBody');
  tbody.innerHTML = '';
  if (stocks.length === 0) {
    tbody.innerHTML = `<tr class="empty-row"><td colspan="13"><span class="empty-icon">📋</span>銘柄が登録されていません。</td></tr>`;
    return;
  }
  for (const stock of stocks) {
    const s  = scraped[stock.code];
    const cv = calculate(stock, s);
    const isLoad = loading.has(stock.code);
    const hasErr = !!s?.error;
    const tr = document.createElement('tr');
    tr.dataset.id = stock.id; tr.dataset.code = stock.code;
    tr.innerHTML = `
      <td class="code-cell"><span class="code-badge">${stock.code}</span></td>
      <td class="name-cell"><span class="company-name">${nameHtml(stock.code, s, isLoad, hasErr)}</span></td>
      <td class="num-cell ${signCls(cv.onKabuDiff)}">${fmtYen(cv.onKabuDiff)}${riseRateHtml(cv.onKabuDiff, s?.closingPrice)}</td>
      <td class="num-cell">${fmtYen(cv.purchaseAmt)}</td>
      <td class="num-cell">${isLoad ? loadingSpan() : (hasErr ? errSpan() : fmtYen(s?.closingPrice))}</td>
      <td class="num-cell">${fmt(cv.purchaseCount)}</td>
      <td class="num-cell">${isLoad ? loadingSpan() : (hasErr ? errSpan() : fmtYen(cv.dividendAmt))}</td>
      <td class="num-cell">${isLoad ? loadingSpan() : (hasErr ? errSpan() : fmtPct(s?.yieldValue))}</td>
      <td class="num-cell desktop-only input-col">${fmt(stock.target_shares)}</td>
      <td class="num-cell desktop-only input-col">${fmt(stock.on_kabu_shares)}</td>
      <td class="num-cell desktop-only input-col">${fmt(stock.current_shares)}</td>
      <td class="num-cell desktop-only input-col">${stock.current_shares > 0 ? fmtYen(stock.avg_acquisition_price) : '—'}</td>
      <td class="num-cell ${signCls(cv.profitLoss)}">${fmtYen(cv.profitLoss)}</td>`;
    tbody.appendChild(tr);
  }
}

// ─── 恩株待ち 描画 ────────────────────────────────────────────────────────────

function renderWaiting() {
  const tbody = $('waitingTableBody');
  tbody.innerHTML = '';
  if (waitingStocks.length === 0) {
    tbody.innerHTML = `<tr class="empty-row"><td colspan="14"><span class="empty-icon">📋</span>銘柄が登録されていません。</td></tr>`;
    return;
  }
  for (const stock of waitingStocks) {
    const s  = scraped[stock.code];
    const cv = calculateWaiting(stock, s);
    const isLoad = loading.has(stock.code);
    const hasErr = !!s?.error;
    const tr = document.createElement('tr');
    tr.dataset.wid = stock.id; tr.dataset.code = stock.code;
    tr.innerHTML = `
      <td class="code-cell"><span class="code-badge">${stock.code}</span></td>
      <td class="name-cell"><span class="company-name">${nameHtml(stock.code, s, isLoad, hasErr)}</span></td>
      <td class="num-cell ${signCls(cv.onKabuDiff)}">${fmtYen(cv.onKabuDiff)}${riseRateHtml(cv.onKabuDiff, s?.closingPrice)}</td>
      <td class="num-cell">${isLoad ? loadingSpan() : (hasErr ? errSpan() : fmtYen(s?.closingPrice))}</td>
      <td class="num-cell">${fmtYen(cv.sellPrice)}</td>
      <td class="num-cell">${fmtYen(cv.currentSell)}</td>
      <td class="num-cell">${isLoad ? loadingSpan() : (hasErr ? errSpan() : fmtYen(cv.currentDiv))}</td>
      <td class="num-cell">${isLoad ? loadingSpan() : (hasErr ? errSpan() : fmtYen(cv.afterDiv))}</td>
      <td class="num-cell ${signCls(cv.profitLoss)}">${fmtYen(cv.profitLoss)}</td>
      <td class="num-cell desktop-only">${fmtYen(cv.sellAmt)}</td>
      <td class="num-cell desktop-only">${isLoad ? loadingSpan() : (hasErr ? errSpan() : fmtPct(s?.yieldValue))}</td>
      <td class="num-cell desktop-only input-col">${fmt(cv.totalShares)}</td>
      <td class="num-cell desktop-only input-col">${fmt(stock.on_kabu_shares)}</td>
      <td class="num-cell desktop-only input-col">${fmtYen(cv.weightedAvg)}</td>`;
    tbody.appendChild(tr);
  }
}

// ─── 恩株化 描画 ──────────────────────────────────────────────────────────────

function renderAchieved() {
  const tbody = $('achievedTableBody');
  tbody.innerHTML = '';

  const anyLoading = achievedStocks.some(s => loading.has(s.code));
  const totalAssets = achievedStocks.reduce((sum, s) => {
    const p = scraped[s.code]?.closingPrice;
    if (p == null) return sum;
    const taxMult = achievedTaxMult(s);
    return sum + p * s.current_shares * taxMult;
  }, 0);
  const totalDiv = achievedStocks.reduce((sum, s) => {
    const d = scraped[s.code]?.dividendPerShare;
    if (d == null) return sum;
    const taxMult = achievedTaxMult(s);
    return sum + d * s.current_shares * taxMult;
  }, 0);
  const placeholder = achievedStocks.length === 0 ? '—' : anyLoading ? '読込中…' : null;
  $('achievedTotalAssets').textContent = placeholder ?? fmtYen(totalAssets);
  $('achievedTotalDiv').textContent    = placeholder ?? fmtYen(totalDiv);

  if (achievedStocks.length === 0) {
    tbody.innerHTML = `<tr class="empty-row"><td colspan="7"><span class="empty-icon">📋</span>銘柄が登録されていません。</td></tr>`;
    return;
  }
  for (const stock of achievedStocks) {
    const s      = scraped[stock.code];
    const isLoad = loading.has(stock.code);
    const hasErr = !!s?.error;
    const p = s?.closingPrice ?? null;
    const d = s?.dividendPerShare ?? null;
    const taxMult = achievedTaxMult(stock);
    const currentValue = p != null ? p * stock.current_shares * taxMult : null;
    const currentDiv   = d != null ? d * stock.current_shares * taxMult : null;
    const tr = document.createElement('tr');
    tr.dataset.aid  = stock.id;
    tr.dataset.code = stock.code;
    tr.innerHTML = `
      <td class="code-cell"><span class="code-badge">${stock.code}</span></td>
      <td class="name-cell"><span class="company-name">${nameHtml(stock.code, s, isLoad, hasErr)}</span></td>
      <td class="num-cell">${isLoad ? loadingSpan() : (hasErr ? errSpan() : fmtYen(currentValue))}</td>
      <td class="num-cell">${isLoad ? loadingSpan() : (hasErr ? errSpan() : fmtYen(currentDiv))}</td>
      <td class="num-cell">${isLoad ? loadingSpan() : (hasErr ? errSpan() : fmtYen(p))}</td>
      <td class="num-cell">${isLoad ? loadingSpan() : (hasErr ? errSpan() : fmtPct(s?.yieldValue))}</td>
      <td class="num-cell">${isLoad ? loadingSpan() : (hasErr ? errSpan() : (d != null ? fmtYen(d) : '—'))}</td>`;
    tbody.appendChild(tr);
  }
}

// ─── データ読み込み ───────────────────────────────────────────────────────────

async function loadAll() {
  [purchaseRaw, benefits, watchlist, holdings] = await Promise.all([
    API.get('/stocks'),
    API.get('/benefits'),
    API.get('/watchlist'),
    API.get('/holdings'),
  ]);
  holdingsLoaded = true;
  deriveLists();
  renderBoth();
  for (const code of trackedCodes()) fetchScraped(code);
}

/// ─── 購入検討 モーダル ────────────────────────────────────────────────────────

let editingId = null;
const modal        = $('modal');
const stockForm    = $('stockForm');
const calcPreview  = $('calcPreview');
const calcGrid     = $('calcPreviewGrid');

// 資産に入っている、その銘柄の保有の説明
function holdingInfoText(code) {
  const h = holdingByCode(code);
  if (!h) return 'まだ持っていません。買ったら「🛒 買った」で資産に入れてください';
  const lots = getLots(h);
  const nisa = lots.filter(l => (l.is_nisa ?? 1) !== 0).reduce((s, l) => s + (l.current_shares | 0), 0);
  const other = h.shares - nisa;
  const parts = [nisa ? `NISA ${fmt(nisa)}株` : '', other ? `非NISA ${fmt(other)}株` : ''].filter(Boolean).join('・');
  return `${fmt(h.shares)}株（${parts}）／ 平均 ${fmtUnitPrice(h.avg_price)}`;
}

function openModal(stock = null) {
  editingId = stock?.id ?? null;
  $('modalTitle').textContent = stock ? '銘柄編集' : '銘柄追加';
  $('fieldId').value          = stock?.id ?? '';
  $('fieldCode').value        = stock?.code ?? '';
  $('fieldCode').disabled     = !!stock;
  $('fieldTarget').value      = stock?.target_shares ?? '';
  $('fieldOnKabu').value      = stock?.on_kabu_shares ?? '';
  $('pHoldingInfo').textContent = stock ? holdingInfoText(stock.code) : '—';
  const pnBtn = $('pPurchaseNisaBtn');
  const pIsNisa = (stock?.purchase_nisa ?? 1) !== 0;
  pnBtn.dataset.nisa = pIsNisa ? 1 : 0;
  pnBtn.textContent  = pIsNisa ? 'NISA' : '非NISA';
  modal.classList.add('open');
  setTimeout(() => $('fieldCode').focus(), 50);
}
function closeModal() {
  modal.classList.remove('open');
  $('fieldId').value = ''; $('fieldCode').value = '';
  $('fieldTarget').value = ''; $('fieldOnKabu').value = '';
  $('pHoldingInfo').textContent = '—';
  editingId = null;
  calcPreview.classList.add('preview-hidden');
}
function updateCalcPreview() {
  const code = $('fieldCode').value.trim();
  const t = parseInt($('fieldTarget').value) || 0;
  const o = parseInt($('fieldOnKabu').value) || 0;
  const lots = holdingByCode(code) ? mainLots(holdingByCode(code)) : [];
  const purchase_nisa = parseInt($('pPurchaseNisaBtn').dataset.nisa);
  if (/^\d{4}$/.test(code)) $('pHoldingInfo').textContent = holdingInfoText(code);
  const cv = calculate({ target_shares: t, on_kabu_shares: o, lots, purchase_nisa }, scraped[code] ?? null);
  calcGrid.innerHTML = [
    { label: '購入数',   value: fmt(cv.purchaseCount) + '株' },
    { label: '売却数',   value: fmt(cv.sellCount) + '株' },
    { label: '恩株売値', value: fmtYen(cv.onKabuPrice) },
    { label: '恩株差',   value: fmtYen(cv.onKabuDiff), cls: signCls(cv.onKabuDiff) },
    { label: '購入額',   value: fmtYen(cv.purchaseAmt) },
    { label: '配当額',   value: fmtYen(cv.dividendAmt) },
  ].map(i => `<div class="preview-item"><span class="preview-label">${i.label}</span><span class="preview-value ${i.cls||''}">${i.value}</span></div>`).join('');
  calcPreview.classList.toggle('preview-hidden', !t || !code);
}

// ─── 段階の移動（資産の中で） ─────────────────────────────────────────────────

// 購入検討 → 恩株待ち：目標株数まで買った前提で口座ごとの内訳を作り、資産の編集画面で確かめてもらう
function moveToWaiting(stock) {
  const s = scraped[stock.code];
  const p = s?.closingPrice ?? null;
  const t = stock.target_shares | 0;
  const h = holdingByCode(stock.code);
  const existingLots = h ? mainLots(h) : [];
  const c = existingLots.reduce((sum, l) => sum + (l.current_shares | 0), 0);
  const purchaseIsNisa = (stock.purchase_nisa ?? 1) !== 0;
  const newPurchase = t - c;
  const moveLots = existingLots.map(l => ({ ...l }));
  if (newPurchase > 0) {
    const targetLot = moveLots.find(l => ((l.is_nisa ?? 1) !== 0) === purchaseIsNisa);
    if (targetLot) {
      // 同じ口座に買い足した分は平均単価を加重平均で更新
      const cs = targetLot.current_shares | 0;
      const price = p ?? (+targetLot.avg_acquisition_price || 0);
      targetLot.avg_acquisition_price =
        Math.round(((cs * (+targetLot.avg_acquisition_price || 0) + newPurchase * price) / (cs + newPurchase)) * 10) / 10;
      targetLot.current_shares = cs + newPurchase;
    } else {
      moveLots.push({ current_shares: newPurchase, avg_acquisition_price: p ?? 0, is_nisa: purchaseIsNisa ? 1 : 0 });
    }
  }
  openHoldingModal(h, {
    title: '恩株待ちへ（実際の株数・単価に直してください）',
    values: { code: stock.code, purpose: 'onkabu', onkabu_stage: 'waiting',
              on_kabu_shares: stock.on_kabu_shares, lots: [...moveLots, ...(h ? splitLots(h) : [])] },
    removePurchaseId: stock.id,
  });
}

// 恩株待ち → 恩株化：恩株数だけ残して売った状態にする（取得単価は 0＝元本回収済み）
async function moveToAchieved(h) {
  const lots = mainLots(h);
  const is_nisa = lots.some(l => (l.is_nisa ?? 1) === 0) ? 0 : 1;
  const keep = h.on_kabu_shares | 0;
  if (keep <= 0) { alert('恩株数が入っていません。編集で恩株数を入れてください'); return; }
  if (!confirm(`売却して ${fmt(keep)}株だけ残した状態にします。\n取得単価は0円（元本回収済み）になります。よろしいですか？`)) return;
  try {
    await API.put(`/holdings/${h.id}`, {
      onkabu_stage: 'achieved',
      lots: [{ current_shares: keep, avg_acquisition_price: 0, is_nisa }, ...splitLots(h)],
    });
    await reloadHoldings();
  } catch (err) { alert(err.message); }
}

// ─── 詳細ドロワー ──────────────────────────────────────────────────────────────

const detailDrawer  = $('detailDrawer');
const drawerOverlay = $('drawerOverlay');

// ─── 行タップ選択ロジック ─────────────────────────────────────────────────────
let selectedTr = null;

function clearSelection() {
  if (selectedTr) { selectedTr.classList.remove('selected'); selectedTr = null; }
}

// 1回目タップ → 選択ハイライト、2回目タップ → ドロワーを開く
// <a> リンクはそのまま通す
function handleRowTap(e, openFn) {
  if (e.target.closest('a')) return;
  const tr = e.target.closest('tr[data-code]');
  if (!tr) return;
  if (tr === selectedTr) {
    openFn(tr);
  } else {
    clearSelection();
    selectedTr = tr;
    tr.classList.add('selected');
  }
}

function buildDrawer(sections) {
  return sections.map(sec => `
    <div class="drawer-section">
      <div class="drawer-section-title">${sec.title}</div>
      <div class="drawer-grid">
        ${sec.rows.map(r => `<div class="drawer-item${r.full ? ' full' : ''}">
          <span class="drawer-label">${r.label}</span>
          <span class="drawer-value ${r.cls||''}">${r.value}</span>
        </div>`).join('')}
      </div>
    </div>`).join('');
}

function openDrawer(code) {
  const stock = stocks.find(s => s.code === code);
  if (!stock) return;
  const s = scraped[code];
  const cv = calculate(stock, s);
  $('drawerTitle').textContent = `${code} ${s?.companyName || ''}`;
  $('drawerBody').innerHTML = buildDrawer([
    { title: '市場データ', rows: [
      { label: '終値',     value: fmtYen(s?.closingPrice) },
      { label: '利回り',   value: fmtPct(s?.yieldValue) },
      { label: '配当予想', value: s?.dividendPerShare != null ? `¥${fmt(s.dividendPerShare)}` : '—' },
    ]},
    { title: 'インプット', rows: (() => {
        const currentLots = getLots(stock);
        const totalC = currentLots.reduce((s,l) => s + (l.current_shares|0), 0);
        const rows = [
          { label: '目標保有数', value: fmt(stock.target_shares) + '株' },
          { label: '恩株数',     value: fmt(stock.on_kabu_shares) + '株' },
          { label: '現在保有数', value: fmt(totalC) + '株' },
        ];
        if (totalC > 0) rows.push({ label: '加重平均', value: fmtYen(cv.currentAcq / totalC) });
        return rows;
      })()
    },
    { title: '購入計画', rows: [
      { label: '購入数',         value: fmt(cv.purchaseCount) + '株' },
      { label: '購入額',         value: fmtYen(cv.purchaseAmt) },
      { label: '取得金額',       value: fmtYen(cv.totalAcq) },
      { label: '購入後取得平均', value: fmtYen(cv.purchaseAfterAvg) },
      { label: '配当額',         value: fmtYen(cv.dividendAmt) },
    ]},
    { title: '恩株化', rows: [
      { label: '売却数',     value: fmt(cv.sellCount) + '株' },
      { label: '恩株売値',   value: fmtYen(cv.onKabuPrice) },
      { label: '現在売却額', value: fmtYen(cv.currentSellAmt) },
      { label: '恩株差',     value: fmtYen(cv.onKabuDiff), cls: signCls(cv.onKabuDiff) },
    ]},
    { title: '現在保有', rows: [
      { label: '現在金額',     value: fmtYen(cv.currentAmt) },
      { label: '現在取得金額', value: fmtYen(cv.currentAcq) },
      { label: '現在損益',     value: fmtYen(cv.profitLoss), cls: signCls(cv.profitLoss) },
    ]},
  ]);
  drawerContext = { type: 'purchase', id: stock.id, code };
  $('drawerActions').innerHTML = buildDrawerActions('purchase');
  drawerOverlay.classList.add('open');
  detailDrawer.classList.add('open');
}

function openWaitingDrawer(code) {
  const stock = waitingStocks.find(s => s.code === code);
  if (!stock) return;
  const s = scraped[code];
  const cv = calculateWaiting(stock, s);
  $('drawerTitle').textContent = `${code} ${s?.companyName || ''}（恩株待ち）`;
  $('drawerBody').innerHTML = buildDrawer([
    { title: '市場データ', rows: [
      { label: '終値',     value: fmtYen(s?.closingPrice) },
      { label: '利回り',   value: fmtPct(s?.yieldValue) },
      { label: '配当予想', value: s?.dividendPerShare != null ? `¥${fmt(s.dividendPerShare)}` : '—' },
    ]},
    { title: '保有口座', rows: [
      { label: '合計保有数', value: fmt(cv.totalShares) + '株' },
      { label: '恩株数',     value: fmt(stock.on_kabu_shares) + '株' },
      { label: '加重平均',   value: fmtYen(cv.weightedAvg) },
      { label: '非NISA比率', value: cv.nonNisaFrac > 0 ? fmtPct(cv.nonNisaFrac * 100) : '全NISA' },
    ]},
    { title: '恩株化', rows: [
      { label: '売数',   value: fmt(cv.sellCount) + '株' },
      { label: '売値',   value: fmtYen(cv.sellPrice) },
      { label: '売値額', value: fmtYen(cv.sellAmt) },
      { label: '恩株差', value: fmtYen(cv.onKabuDiff), cls: signCls(cv.onKabuDiff) },
      { label: '現売値', value: fmtYen(cv.currentSell) },
    ]},
    { title: '配当', rows: [
      { label: '現配当（全株）',   value: fmtYen(cv.currentDiv) },
      { label: '後配当（恩株後）', value: fmtYen(cv.afterDiv) },
    ]},
    { title: '現在保有', rows: [
      { label: '現在金額',     value: fmtYen(cv.currentAmt) },
      { label: '現在取得金額', value: fmtYen(cv.currentAcq) },
      { label: '現在損益',     value: fmtYen(cv.profitLoss), cls: signCls(cv.profitLoss) },
    ]},
  ]);
  drawerContext = { type: 'waiting', id: stock.id, code };
  $('drawerActions').innerHTML = buildDrawerActions('waiting');
  drawerOverlay.classList.add('open');
  detailDrawer.classList.add('open');
}

function openAchievedDrawer(code) {
  const stock = achievedStocks.find(s => s.code === code);
  if (!stock) return;
  const s = scraped[code];
  const isLoad = loading.has(code);
  const hasErr = !!s?.error;
  const p = s?.closingPrice ?? null;
  const d = s?.dividendPerShare ?? null;
  const taxMult = achievedTaxMult(stock);
  const isNisaStock = taxMult === 1;
  const currentValue    = p != null ? p * stock.current_shares * taxMult : null;
  const currentValueRaw = p != null ? p * stock.current_shares : null;
  const currentDiv      = d != null ? d * stock.current_shares * taxMult : null;
  $('drawerTitle').textContent = `${code} ${s?.companyName || ''}（恩株化）`;
  $('drawerBody').innerHTML = buildDrawer([
    { title: '市場データ', rows: [
      { label: '終値',     value: isLoad ? '読込中' : (hasErr ? '—' : fmtYen(p)) },
      { label: '利回り',   value: isLoad ? '読込中' : (hasErr ? '—' : fmtPct(s?.yieldValue)) },
      { label: '配当予想', value: isLoad ? '読込中' : (hasErr ? '—' : (d != null ? fmtYen(d) : '—')) },
    ]},
    { title: '保有情報', rows: [
      { label: '口座種別',   value: lotsSummary(stock) },
      { label: '保有数',     value: fmt(stock.current_shares) + '株' },
      { label: isNisaStock ? '現在評価額' : '現在評価額(税引後)', value: isLoad ? '読込中' : fmtYen(currentValue) },
      ...(!isNisaStock ? [{ label: '現在評価額(税引前)', value: isLoad ? '読込中' : fmtYen(currentValueRaw) }] : []),
      { label: isNisaStock ? '年間配当' : '年間配当(税引後)', value: isLoad ? '読込中' : fmtYen(currentDiv) },
    ]},
  ]);
  drawerContext = { type: 'achieved', id: stock.id, code };
  $('drawerActions').innerHTML = buildDrawerActions('achieved');
  drawerOverlay.classList.add('open');
  detailDrawer.classList.add('open');
}

function closeDrawer() {
  drawerOverlay.classList.remove('open');
  detailDrawer.classList.remove('open');
  drawerContext = null;
  clearSelection();
}

/// ─── イベントリスナー ──────────────────────────────────────────────────────────

$('addBtn').addEventListener('click', () => {
  if (currentSection === 'yuutai') { openBenefitModal(); return; }
  if (currentSection === 'consider') {
    if (currentConsiderTab === 'watch') openWatchModal(); else openModal();
    return;
  }
  if (currentAssetsTab === 'deposit') { openDepAccountModal(); return; }
  if (currentAssetsTab === 'fund') { openFundModal(); return; }
  // 資産：開いているタブに合わせて目的・段階を選んだ状態で開く
  const preset = {
    all:      { purpose: 'long' },
    waiting:  { purpose: 'onkabu', onkabu_stage: 'waiting' },
    achieved: { purpose: 'onkabu', onkabu_stage: 'achieved' },
    income:   { purpose: 'income' },
  }[currentAssetsTab];
  openHoldingModal(null, { values: preset });
});
$('refreshAllBtn').addEventListener('click', () => {
  if (currentSection === 'yuutai') return;
  if (currentSection === 'assets' && currentAssetsTab === 'deposit') { reloadDeposits(); return; }
  if (currentSection === 'assets' && currentAssetsTab === 'fund') { reloadFunds(); return; }
  const targets = currentSection === 'home' ? holdings
    : currentSection === 'consider'
    ? (currentConsiderTab === 'watch' ? watchCandidates() : stocks)
    : ({ all: holdings, waiting: waitingStocks, achieved: achievedStocks,
         income: allParts().filter(h => h.purpose === 'income') }[currentAssetsTab]);
  for (const s of targets) { Cache.clear(s.code); fetchScraped(s.code, true); }
  if (currentSection === 'home') refreshDashboardData();
});

// 購入検討 モーダル
$('cancelBtn').addEventListener('click', closeModal);
modal.addEventListener('click', e => { if (e.target === modal) closeModal(); });
['fieldTarget','fieldOnKabu','fieldCode'].forEach(id => $(id).addEventListener('input', updateCalcPreview));
$('pPurchaseNisaBtn').addEventListener('click', function() {
  const next = parseInt(this.dataset.nisa) === 1 ? 0 : 1;
  this.dataset.nisa = next;
  this.textContent  = next === 1 ? 'NISA' : '非NISA';
  updateCalcPreview();
});

stockForm.addEventListener('submit', async e => {
  e.preventDefault();
  const code   = $('fieldCode').value.trim();
  const target = parseInt($('fieldTarget').value);
  const onKabu = parseInt($('fieldOnKabu').value);
  const purchase_nisa = parseInt($('pPurchaseNisaBtn').dataset.nisa);
  if (!editingId && !/^\d{4}$/.test(code)) { alert('証券コードは4桁の数字で入力してください'); return; }
  if (onKabu >= target) { alert('恩株数は目標保有数より小さくしてください'); return; }
  const btn = $('saveBtn');
  btn.disabled = true; btn.textContent = '保存中…';
  try {
    // 今持っている株は資産から読むので、検討側には保存しない（lots は空）
    const body = { target_shares: target, on_kabu_shares: onKabu, lots: [], purchase_nisa };
    if (editingId) await API.put(`/stocks/${editingId}`, body);
    else           await API.post('/stocks', { code, ...body });
    closeModal();
    await reloadPurchase();
    fetchScraped(code);
  } catch (err) { alert(err.message); }
  finally { btn.disabled = false; btn.textContent = '保存'; }
});

// テーブル行タップ
$('tableBody').addEventListener('click', e => {
  handleRowTap(e, tr => openDrawer(tr.dataset.code));
});
$('waitingTableBody').addEventListener('click', e => {
  handleRowTap(e, tr => openWaitingDrawer(tr.dataset.code));
});
$('achievedTableBody').addEventListener('click', e => {
  handleRowTap(e, tr => openAchievedDrawer(tr.dataset.code));
});

// ─── ドロワーアクション ────────────────────────────────────────────────────────

const HOLDING_TYPES = ['waiting', 'achieved', 'holding'];

$('drawerActions').addEventListener('click', async e => {
  if (!drawerContext) return;
  const { type, id, code } = drawerContext;

  if (e.target.closest('.da-edit')) {
    closeDrawer();
    if (type === 'purchase')     { const s = stocks.find(x => x.id == id);    if (s) openModal(s); }
    else if (type === 'benefit') { const s = benefits.find(x => x.id == id);  if (s) openBenefitModal(s); }
    else if (type === 'watch')   { const s = watchlist.find(x => x.id == id); if (s) openWatchModal(s); }
    else if (HOLDING_TYPES.includes(type)) { const h = holdings.find(x => x.id == id); if (h) openHoldingModal(h); }
  } else if (e.target.closest('.da-bought')) {
    closeDrawer();
    if (type === 'purchase') {
      const s = stocks.find(x => x.id == id);
      if (!s) return;
      const h = holdingByCode(s.code);
      // 既に持っていれば、その保有の編集（口座を足す）。なければ新しく資産に入れる
      openHoldingModal(h, {
        title: '買った株を資産に入れる',
        values: h ? {} : { code: s.code, purpose: 'onkabu', onkabu_stage: 'buying',
                           on_kabu_shares: s.on_kabu_shares,
                           lots: [{ is_nisa: (s.purchase_nisa ?? 1) !== 0 ? 1 : 0 }] },
      });
    } else if (type === 'watch') {
      const w = watchlist.find(x => x.id == id);
      if (!w) return;
      const h = holdingByCode(w.code);
      openHoldingModal(h, {
        title: '買った株を資産に入れる',
        values: { code: w.code, company_name: w.company_name,
                  ...(h ? {} : { purpose: 'income', lots: [{ current_shares: w.shares || '', is_nisa: 1 }] }),
                  benefit_months: w.benefit_months, dividend_months: w.dividend_months,
                  dividend_yield: w.dividend_yield, memo: w.memo },
        removeWatchId: w.id,
      });
    }
  } else if (e.target.closest('.da-move')) {
    closeDrawer();
    const s = stocks.find(x => x.id == id);
    if (s) moveToWaiting(s);
  } else if (e.target.closest('.da-achieve')) {
    closeDrawer();
    const h = holdings.find(x => x.id == id);
    if (h) moveToAchieved(h);
  } else if (e.target.closest('.da-benefit-reg')) {
    closeDrawer();
    const shares = holdingByCode(code)?.shares ?? 0;
    const companyName = scraped[code]?.companyName || holdingByCode(code)?.company_name || '';
    openBenefitModal(null, { code, company_name: companyName, shares });
  } else if (e.target.closest('.da-to-purchase-reg')) {
    closeDrawer();
    const item = watchlist.find(x => x.id == id);
    if (!item) return;
    openModal();
    $('fieldCode').value = item.code;
    updateCalcPreview();
  } else if (e.target.closest('.da-ref')) {
    closeDrawer();
    Cache.clear(code);
    fetchScraped(code, true, true);
  } else if (e.target.closest('.da-del')) {
    const msg = HOLDING_TYPES.includes(type)
      ? 'この銘柄を資産から削除しますか？\n（売った株は削除してください。記録は残りません）'
      : 'この銘柄を削除しますか？';
    if (!confirm(msg)) return;
    closeDrawer();
    try {
      if (type === 'purchase') {
        await API.delete(`/stocks/${id}`);
        await reloadPurchase();
      } else if (type === 'benefit') {
        await API.delete(`/benefits/${id}`);
        benefits = await API.get('/benefits');
        renderBenefits();
      } else if (type === 'watch') {
        await API.delete(`/watchlist/${id}`);
        watchlist = await API.get('/watchlist');
        renderWatchlist();
      } else if (HOLDING_TYPES.includes(type)) {
        await API.delete(`/holdings/${id}`);
        await reloadHoldings();
      }
    } catch (err) { alert(err.message); }
  }
});

// ドロワー・キーボード
$('drawerClose').addEventListener('click', closeDrawer);
drawerOverlay.addEventListener('click', closeDrawer);
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') { closeModal(); closeBenefitModal(); closeWatchModal(); closeHoldingModal(); closeDepAccountModal(); closeDepBalanceModal(); closeCsvModal(); closeStockCsvModal(); closeDrawer(); }
});

// ─── 優待期限 描画 ────────────────────────────────────────────────────────────

function renderBenefits() {
  const tbody = $('benefitTableBody');
  tbody.innerHTML = '';
  if (benefits.length === 0) {
    tbody.innerHTML = `<tr class="empty-row"><td colspan="7"><span class="empty-icon">🎁</span>優待が登録されていません。</td></tr>`;
    return;
  }
  for (const b of benefits) {
    const days = daysUntil(b.expires_at);
    const rowCls = expiryRowCls(days);
    const dCls   = daysCls(days);
    const tr = document.createElement('tr');
    if (rowCls) tr.className = rowCls;
    tr.dataset.bid  = b.id;
    tr.dataset.code = b.code;
    tr.innerHTML = `
      <td class="code-cell"><span class="code-badge">${escHtml(b.code)}</span></td>
      <td class="name-cell"><span class="company-name">
        <a class="company-link" href="https://finance.yahoo.co.jp/quote/${b.code}.T" target="_blank" rel="noopener">${escHtml(b.company_name || b.code)}</a>
        <a class="incentive-link" href="https://finance.yahoo.co.jp/quote/${b.code}.T/incentive" target="_blank" rel="noopener" title="株主優待">優待</a>
      </span></td>
      <td class="num-cell desktop-only">${b.shares ? fmt(b.shares) + '株' : '—'}</td>
      <td class="code-cell desktop-only">${b.tag ? `<span class="tag-chip">${escHtml(b.tag)}</span>` : '—'}</td>
      <td class="memo-cell desktop-only">${escHtml(b.memo || '—')}</td>
      <td class="num-cell">${escHtml(b.expires_at)}</td>
      <td class="num-cell"><span class="${dCls}">${fmtDaysLeftShort(days)}</span></td>`;
    tbody.appendChild(tr);
  }
}

/// ─── ウォッチリスト 描画 ───────────────────────────────────────────────────────
// 検討の「権利月」タブ：配当・優待の権利月の前に、買うかどうかを見る銘柄

function watchTargetMonths() {
  const cm = new Date().getMonth() + 1;
  return { month0: cm, month1: offsetMonth(cm, 1), month2: offsetMonth(cm, 2) };
}
function filterByMonth(list, tab) {
  if (tab === 'all') return list;
  const tm = watchTargetMonths()[tab];
  return list.filter(item =>
    parseMonths(item.benefit_months).includes(tm) || parseMonths(item.dividend_months).includes(tm));
}

function renderWatchlist() {
  const tbody = $('watchTableBody');
  if (!tbody) return;
  tbody.innerHTML = '';
  const candidates = watchCandidates();
  ['all','month2','month1','month0'].forEach(tab => {
    const el = $(`tabCount-${tab}`);
    if (el) el.textContent = filterByMonth(candidates, tab).length;
  });
  const filtered = filterByMonth(candidates, currentWatchTab);
  if (filtered.length === 0) {
    const label = { all:'全て', month2:'前々月', month1:'前月', month0:'当月' }[currentWatchTab] || '';
    tbody.innerHTML = `<tr class="empty-row"><td colspan="6"><span class="empty-icon">📋</span>${label}に該当する銘柄がありません。</td></tr>`;
    return;
  }
  const hlMonth = currentWatchTab !== 'all' ? watchTargetMonths()[currentWatchTab] : null;
  for (const item of filtered) {
    const s = scraped[item.code];
    const isLoad = loading.has(item.code);
    const hasErr = !!s?.error;
    const cell = html => isLoad ? loadingSpan() : (hasErr ? errSpan() : html);
    const tr = document.createElement('tr');
    tr.dataset.wkid = item.id;
    tr.dataset.code  = item.code;
    tr.innerHTML = `
      <td class="code-cell"><span class="code-badge">${escHtml(item.code)}</span></td>
      <td class="name-cell"><span class="company-name">
        <a class="company-link" href="https://finance.yahoo.co.jp/quote/${item.code}.T" target="_blank" rel="noopener">${escHtml(item.company_name || item.code)}</a>
        <a class="incentive-link" href="https://finance.yahoo.co.jp/quote/${item.code}.T/incentive" target="_blank" rel="noopener" title="株主優待">優待</a>
      </span></td>
      <td class="months-cell">${monthBadgesHtml(item.benefit_months, item.dividend_months, hlMonth)}</td>
      <td class="num-cell">${cell(fmtYen(s?.closingPrice))}</td>
      <td class="num-cell">${cell(fmtPct(s?.yieldValue))}</td>
      <td class="num-cell desktop-only">${item.shares ? fmt(item.shares) + '株' : '—'}</td>`;
    tbody.appendChild(tr);
  }
}

// ─── 優待期限 モーダル ────────────────────────────────────────────────────────

let editingBId = null;
const benefitModal = $('benefitModal');
const benefitForm  = $('benefitForm');
let bFetchTimer    = null;

async function prefillBenefitTemplate(code) {
  try {
    const tmpl = await API.get(`/benefit-templates/${code}`);
    if (!tmpl) return;
    if (!$('bFieldMemo').value) $('bFieldMemo').value = tmpl.memo || '';
    if (!$('bFieldTag').value)  $('bFieldTag').value  = tmpl.tag  || '';
    // 前回の期限から予想した日付を入れる（新規登録で、まだ期限が空のときだけ）
    if (!editingBId && !$('bFieldExpires').value && tmpl.suggested_expires_at) {
      $('bFieldExpires').value = tmpl.suggested_expires_at;
      $('bExpiresHint').textContent =
        `前回の期限（${tmpl.last_expires_at}）から予想しました。券面の日付と違えば直してください`;
    }
  } catch {}
}

// 期限を手で変えたら「予想しました」の案内を消す
$('bFieldExpires').addEventListener('input', () => { $('bExpiresHint').textContent = ''; });

async function autoFillIncentiveMemo(code, shares) {
  if ($('bFieldMemo').value) return; // 既に内容があれば上書きしない
  const el = $('bFieldMemo');
  const origPlaceholder = el.placeholder;
  el.placeholder = 'Yahoo優待情報を取得中…';
  try {
    const data = await API.get(`/incentive-info/${code}?shares=${shares}`);
    if (data?.text && !el.value) el.value = data.text;
  } catch {}
  el.placeholder = origPlaceholder;
}

function openBenefitModal(benefit = null, prefill = null) {
  editingBId = benefit?.id ?? null;
  $('benefitModalTitle').textContent = benefit ? '優待期限 編集' : '優待期限 追加';
  $('bFieldId').value      = benefit?.id ?? '';
  $('bFieldCode').value    = benefit?.code ?? prefill?.code ?? '';
  $('bFieldCode').disabled = !!(benefit) || !!(prefill?.code);
  $('bFieldTag').value     = benefit?.tag ?? '';
  $('bFieldMemo').value    = benefit?.memo ?? '';
  $('bFieldShares').value  = benefit?.shares || prefill?.shares || '';
  $('bFieldExpires').value = benefit?.expires_at ?? '';
  $('bExpiresHint').textContent = '';
  $('bCompanyHint').textContent = benefit?.company_name ?? prefill?.company_name ?? '';
  benefitModal.classList.add('open');
  // 他の株エントリからプリフィルした場合、テンプレート→優待情報を順番に読み込む
  if (prefill?.code && !benefit) {
    setTimeout(async () => {
      await prefillBenefitTemplate(prefill.code);
      const shares = parseInt($('bFieldShares').value) || 0;
      await autoFillIncentiveMemo(prefill.code, shares);
    }, 100);
  }
  setTimeout(() => {
    if (!$('bFieldCode').disabled) $('bFieldCode').focus();
    else $('bFieldExpires').focus();
  }, 50);
}
function closeBenefitModal() {
  benefitModal.classList.remove('open');
  benefitForm.reset();
  $('bCompanyHint').textContent = '';
  $('bExpiresHint').textContent = '';
  editingBId = null;
}

// コード入力 → 会社名プレビュー＋テンプレート自動入力
$('bFieldCode').addEventListener('input', function() {
  const code = this.value.trim();
  clearTimeout(bFetchTimer);
  if (!/^\d{4}$/.test(code)) { $('bCompanyHint').textContent = ''; return; }
  $('bCompanyHint').textContent = '取得中…';
  // 保有株数は資産から入れる（空のときだけ）
  const owned = holdingByCode(code);
  if (owned && !$('bFieldShares').value) $('bFieldShares').value = owned.shares;
  bFetchTimer = setTimeout(async () => {
    try {
      let name = scraped[code]?.companyName;
      if (!name) {
        const data = await API.get(`/stock-data/${code}`);
        name = data.companyName;
        scraped[code] = data;
        Cache.set(code, data);
      }
      $('bCompanyHint').textContent = name || '';
    } catch { $('bCompanyHint').textContent = ''; }
    if (!editingBId) {
      await prefillBenefitTemplate(code);
      const shares = parseInt($('bFieldShares').value) || 0;
      await autoFillIncentiveMemo(code, shares);
    }
  }, 600);
});

// 「Yahoo優待を取得」ボタン：株数変更後に手動で再取得できる
$('bFetchIncentiveBtn').addEventListener('click', async () => {
  const code = $('bFieldCode').value.trim();
  if (!/^\d{4}$/.test(code)) { alert('証券コードを入力してください'); return; }
  const shares = parseInt($('bFieldShares').value) || 0;
  const btn = $('bFetchIncentiveBtn');
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = '取得中…';
  try {
    const data = await API.get(`/incentive-info/${code}?shares=${shares}`);
    if (data?.text) {
      $('bFieldMemo').value = data.text;
    } else {
      btn.textContent = '情報なし';
      setTimeout(() => { btn.textContent = orig; btn.disabled = false; }, 1500);
      return;
    }
  } catch {
    btn.textContent = '取得失敗';
    setTimeout(() => { btn.textContent = orig; btn.disabled = false; }, 1500);
    return;
  }
  btn.disabled = false;
  btn.textContent = orig;
});

benefitForm.addEventListener('submit', async e => {
  e.preventDefault();
  const code      = $('bFieldCode').value.trim();
  const tag       = $('bFieldTag').value;
  const memo      = $('bFieldMemo').value.trim();
  const shares    = parseInt($('bFieldShares').value) || 0;
  const expires_at = $('bFieldExpires').value;
  const company_name = $('bCompanyHint').textContent || scraped[code]?.companyName || code;
  if (!editingBId && !/^\d{4}$/.test(code)) { alert('証券コードは4桁の数字で入力してください'); return; }
  if (!expires_at) { alert('有効期限を入力してください'); return; }
  const btn = $('bSaveBtn');
  btn.disabled = true; btn.textContent = '保存中…';
  try {
    if (editingBId) {
      await API.put(`/benefits/${editingBId}`, { company_name, memo, tag, shares, expires_at });
    } else {
      await API.post('/benefits', { code, company_name, memo, tag, shares, expires_at });
    }
    closeBenefitModal();
    benefits = await API.get('/benefits');
    renderBenefits();
  } catch (err) { alert(err.message); }
  finally { btn.disabled = false; btn.textContent = '保存'; }
});

$('bCancelBtn').addEventListener('click', closeBenefitModal);
benefitModal.addEventListener('click', e => { if (e.target === benefitModal) closeBenefitModal(); });

// ─── 優待期限 ドロワー ────────────────────────────────────────────────────────

function openBenefitDrawer(id) {
  const b = benefits.find(x => x.id == id);
  if (!b) return;
  const days = daysUntil(b.expires_at);
  $('drawerTitle').textContent = `${b.code} ${b.company_name || ''}（優待期限）`;
  $('drawerBody').innerHTML = buildDrawer([
    { title: '基本情報', rows: [
      { label: '証券コード', value: escHtml(b.code) },
      { label: '会社名',     value: escHtml(b.company_name || b.code) },
      { label: '種類',       value: b.tag ? `<span class="tag-chip">${escHtml(b.tag)}</span>` : '—' },
      { label: '保有株数',   value: b.shares ? fmt(b.shares) + '株' : '—' },
    ]},
    { title: '期限', rows: [
      { label: '有効期限', value: escHtml(b.expires_at) },
      { label: '残り日数', value: `<span class="${daysCls(days)}">${fmtDaysLeft(days)}</span>` },
    ]},
    ...(b.memo ? [{ title: '優待内容', rows: [{ label: 'メモ', value: escHtml(b.memo), full: true }] }] : []),
  ]);
  drawerContext = { type: 'benefit', id: b.id, code: b.code };
  $('drawerActions').innerHTML = buildDrawerActions('benefit');
  drawerOverlay.classList.add('open');
  detailDrawer.classList.add('open');
}

// 優待期限 テーブル行タップ
$('benefitTableBody').addEventListener('click', e => {
  handleRowTap(e, tr => openBenefitDrawer(tr.dataset.bid));
});

// ─── ウォッチリスト ドロワー ───────────────────────────────────────────────────

function openWatchDrawer(id) {
  const item = watchlist.find(x => x.id == id);
  if (!item) return;
  const s = scraped[item.code];
  const bm = parseMonths(item.benefit_months);
  const dm = parseMonths(item.dividend_months);
  $('drawerTitle').textContent = `${item.code} ${item.company_name || ''}`;
  $('drawerBody').innerHTML = buildDrawer([
    { title: '優待', rows: [
      { label: '優待をもらえる株数', value: item.shares ? fmt(item.shares) + '株' : '—' },
    ]},
    { title: '権利情報', rows: [
      { label: '🎁 優待権利月', value: bm.length ? bm.map(m => `${m}月`).join(' / ') : '—' },
      { label: '💰 配当権利月', value: dm.length ? dm.map(m => `${m}月`).join(' / ') : '—' },
      { label: '株価',          value: fmtYen(s?.closingPrice) },
      { label: '配当利回り',    value: fmtPct(s?.yieldValue) },
    ]},
    ...(item.memo ? [{ title: 'メモ', rows: [{ label: '', value: escHtml(item.memo), full: true }] }] : []),
  ]);
  drawerContext = { type: 'watch', id: item.id, code: item.code };
  $('drawerActions').innerHTML = buildDrawerActions('watch');
  drawerOverlay.classList.add('open');
  detailDrawer.classList.add('open');
}

// ウォッチリスト テーブル行タップ
$('watchTableBody').addEventListener('click', e => {
  handleRowTap(e, tr => openWatchDrawer(tr.dataset.wkid));
});

// ─── ウォッチリスト モーダル ─────────────────────────────────────────────────

const watchModal = $('watchModal');
const watchForm  = $('watchForm');
let editingWkId  = null;
let wkFetchTimer = null;

function parseMonthsFromChips() {
  return [...$('wkMonthChips').querySelectorAll('.month-chip.active')]
    .map(c => parseInt(c.dataset.month));
}
function parseDivMonthsFromChips() {
  return [...$('wkDivMonthChips').querySelectorAll('.month-chip.active')]
    .map(c => parseInt(c.dataset.month));
}
function setMonthChips(months) {
  $('wkMonthChips').querySelectorAll('.month-chip').forEach(chip => {
    chip.classList.toggle('active', months.includes(parseInt(chip.dataset.month)));
  });
}
function setDivMonthChips(months) {
  $('wkDivMonthChips').querySelectorAll('.month-chip').forEach(chip => {
    chip.classList.toggle('active', months.includes(parseInt(chip.dataset.month)));
  });
}

$('wkMonthChips').addEventListener('click', e => {
  const chip = e.target.closest('.month-chip');
  if (chip) chip.classList.toggle('active');
});
$('wkDivMonthChips').addEventListener('click', e => {
  const chip = e.target.closest('.month-chip');
  if (chip) chip.classList.toggle('active');
});

function openWatchModal(item = null) {
  editingWkId = item?.id ?? null;
  $('watchModalTitle').textContent = item ? 'ウォッチ 編集' : 'ウォッチ 追加';
  $('wkFieldId').value      = item?.id ?? '';
  $('wkFieldCode').value    = item?.code ?? '';
  $('wkFieldCode').disabled = !!item;
  $('wkFieldShares').value  = item?.shares ?? '';
  $('wkFieldMemo').value    = item?.memo ?? '';
  $('wkCompanyHint').textContent = item?.company_name ?? '';
  $('wkMonthHint').textContent   = '';
  $('wkDivMonthHint').textContent = '';
  setMonthChips(parseMonths(item?.benefit_months));
  setDivMonthChips(parseMonths(item?.dividend_months));
  watchModal.classList.add('open');
  setTimeout(() => {
    if (!$('wkFieldCode').disabled) $('wkFieldCode').focus();
    else $('wkFieldShares').focus();
  }, 50);
}
function closeWatchModal() {
  watchModal.classList.remove('open');
  watchForm.reset();
  $('wkCompanyHint').textContent  = '';
  $('wkMonthHint').textContent    = '';
  $('wkDivMonthHint').textContent = '';
  setMonthChips([]);
  setDivMonthChips([]);
  editingWkId = null;
}

$('wkCancelBtn').addEventListener('click', closeWatchModal);
watchModal.addEventListener('click', e => { if (e.target === watchModal) closeWatchModal(); });


// 「Yahoo優待を取得」ボタン：優待内容をメモへ転記
$('wkFetchIncentiveBtn').addEventListener('click', async () => {
  const code = $('wkFieldCode').value.trim();
  if (!/^\d{4}$/.test(code)) { alert('証券コードを入力してください'); return; }
  const shares = parseInt($('wkFieldShares').value) || 0;
  const btn = $('wkFetchIncentiveBtn');
  btn.disabled = true;
  const orig = btn.textContent;
  btn.textContent = '取得中…';
  try {
    const data = await API.get(`/incentive-info/${code}?shares=${shares}`);
    if (data?.text) {
      $('wkFieldMemo').value = data.text;
    } else {
      btn.textContent = '情報なし';
      setTimeout(() => { btn.textContent = orig; btn.disabled = false; }, 1500);
      return;
    }
  } catch {
    btn.textContent = '取得失敗';
    setTimeout(() => { btn.textContent = orig; btn.disabled = false; }, 1500);
    return;
  }
  btn.disabled = false;
  btn.textContent = orig;
});

// コード入力 → 会社名＋権利月を自動取得
$('wkFieldCode').addEventListener('input', function() {
  const code = this.value.trim();
  clearTimeout(wkFetchTimer);
  if (!/^\d{4}$/.test(code)) { $('wkCompanyHint').textContent = ''; return; }
  $('wkCompanyHint').textContent  = '取得中…';
  $('wkMonthHint').textContent    = '';
  $('wkDivMonthHint').textContent = '';
  wkFetchTimer = setTimeout(async () => {
    try {
      const info = await API.get(`/watch-info/${code}`);
      scraped[code] = info;
      Cache.set(code, info);
      $('wkCompanyHint').textContent = info.companyName || '';
      const bm = info.benefitMonths || [];
      if (bm.length) {
        setMonthChips(bm);
        $('wkMonthHint').textContent = `Yahoo Financeから取得（${bm.join('・')}月）`;
      } else {
        $('wkMonthHint').textContent = '優待情報なし';
      }
      const dm = info.dividendMonths || [];
      if (dm.length) {
        setDivMonthChips(dm);
        $('wkDivMonthHint').textContent = `Yahoo Financeから取得（${dm.join('・')}月）`;
      } else {
        $('wkDivMonthHint').textContent = '情報なし';
      }
    } catch {
      $('wkCompanyHint').textContent  = '';
      $('wkMonthHint').textContent    = '取得失敗';
      $('wkDivMonthHint').textContent = '';
    }
  }, 600);
});

watchForm.addEventListener('submit', async e => {
  e.preventDefault();
  const code         = $('wkFieldCode').value.trim();
  const status       = 'watching';
  const shares       = parseInt($('wkFieldShares').value) || 0;
  const avg_price    = null;
  const memo         = $('wkFieldMemo').value.trim();
  const company_name = $('wkCompanyHint').textContent || scraped[code]?.companyName || code;
  const benefit_months  = JSON.stringify(parseMonthsFromChips());
  const dividend_months = JSON.stringify(parseDivMonthsFromChips());
  const dividend_yield  = scraped[code]?.yieldValue ?? null;
  if (!editingWkId && !/^\d{4}$/.test(code)) { alert('証券コードは4桁の数字で入力してください'); return; }
  const btn = $('wkSaveBtn');
  btn.disabled = true; btn.textContent = '保存中…';
  try {
    if (editingWkId) {
      await API.put(`/watchlist/${editingWkId}`, { company_name, status, shares, avg_price, benefit_months, dividend_months, dividend_yield, memo });
    } else {
      await API.post('/watchlist', { code, company_name, status, shares, avg_price, benefit_months, dividend_months, dividend_yield, memo });
    }
    closeWatchModal();
    watchlist = await API.get('/watchlist');
    renderWatchlist();
    if (!scraped[code]) fetchScraped(code);
  } catch (err) { alert(err.message); }
  finally { btn.disabled = false; btn.textContent = '保存'; }
});

/// ─── 資産（保有株）────────────────────────────────────────────────────────────

// 1銘柄の評価額・損益。株価が取れていなければ評価額と損益は null
function holdingValues(h) {
  const price = scraped[h.code]?.closingPrice ?? null;
  const cost  = h.shares * h.avg_price;
  const value = price != null ? price * h.shares : null;
  const pl    = value != null ? value - cost : null;
  const rate  = pl != null && cost > 0 ? pl / cost * 100 : null;
  return { price, cost, value, pl, rate };
}

// 取得平均単価は小数（例: 1520.5円）もあるので、端数があれば小数2桁まで出す
const fmtUnitPrice = n => (n == null || isNaN(n)) ? '—'
  : `¥${n.toLocaleString('ja-JP', { maximumFractionDigits: 2 })}`;
const signedPct  = rate => `${rate > 0 ? '+' : ''}${rate.toFixed(1)}%`;
const plRateHtml = rate => rate == null ? '' : `<span class="pl-rate">${signedPct(rate)}</span>`;

// 表示用の会社名：取得できた名前 → 登録時に確認した名前 → コード
function holdingName(h) {
  const n = scraped[h.code]?.companyName;
  return (n && n !== h.code) ? n : (h.company_name || h.code);
}

const PURPOSE_LABELS = { onkabu: '恩株', income: '配当・優待', long: '長期' };
const STAGE_LABELS   = { buying: '買い増し中', waiting: '恩株待ち', achieved: '恩株化' };

function purposeText(h) {
  if (h.purpose === 'onkabu') return STAGE_LABELS[h.onkabu_stage] || '恩株';
  return PURPOSE_LABELS[h.purpose] || '—';
}
// 目的を分けた銘柄は、部分ごとのバッジを並べる
function purposeBadgesHtml(h) {
  const parts = holdingParts(h);
  if (parts.length <= 1) return purposeBadgeHtml(h);
  return parts.map(p => purposeBadgeHtml(p)).join('');
}
function purposeBadgeHtml(h) {
  const cls = h.purpose === 'onkabu' ? `pb-${h.onkabu_stage || 'buying'}` : `pb-${h.purpose}`;
  return `<span class="purpose-badge ${cls}">${escHtml(purposeText(h))}</span>`;
}

// 口座ごとの内訳（例：NISA 100株・非NISA 200株）
function lotsSummary(h) {
  const lots = getLots(h);
  const nisa  = lots.filter(l => (l.is_nisa ?? 1) !== 0).reduce((s, l) => s + (l.current_shares | 0), 0);
  const other = lots.filter(l => (l.is_nisa ?? 1) === 0).reduce((s, l) => s + (l.current_shares | 0), 0);
  return [nisa ? `NISA ${fmt(nisa)}株` : '', other ? `非NISA ${fmt(other)}株` : ''].filter(Boolean).join('・') || '—';
}

// 直近で過ぎた権利月（今月から見て 2 か月以内）。権利確定後の損益を見るための目印
function recentRecordMonth(h) {
  const cm = new Date().getMonth() + 1;
  const months = new Set([...parseMonths(h.benefit_months), ...parseMonths(h.dividend_months)]);
  for (const back of [1, 2]) {
    const m = offsetMonth(cm, 12 - back);
    if (months.has(m)) return m;
  }
  return null;
}

function holdingRowCells(h) {
  const s = scraped[h.code];
  const isLoad = loading.has(h.code);
  const hasErr = !!s?.error;
  const v = holdingValues(h);
  const cell = html => isLoad ? loadingSpan() : (hasErr ? errSpan() : html);
  return { s, v, cell,
    code: `<td class="code-cell"><span class="code-badge">${escHtml(h.code)}</span></td>`,
    name: `<td class="name-cell"><span class="company-name">${nameHtml(h.code, { ...s, companyName: holdingName(h) }, false, false)}</span></td>` };
}

function renderHoldings() {
  const tbody = $('holdingsTableBody');
  if (!tbody) return;
  tbody.innerHTML = '';

  // 合計：株価が取れていない銘柄があれば評価額・損益は出さない（一部だけの合計は誤解のもと）
  const totalCost = holdings.reduce((sum, h) => sum + h.shares * h.avg_price, 0);
  const missing   = holdings.some(h => scraped[h.code]?.closingPrice == null);
  const anyLoad   = holdings.some(h => loading.has(h.code));
  const totalVal  = holdings.reduce((sum, h) => sum + (holdingValues(h).value ?? 0), 0);
  const totalPl   = totalVal - totalCost;
  const wait = holdings.length === 0 ? '—' : anyLoad ? '読込中…' : missing ? '株価取得待ち' : null;
  $('hsCost').textContent   = holdings.length ? fmtYen(totalCost) : '—';
  $('hsValue').textContent  = wait ?? fmtYen(totalVal);
  $('hsProfit').textContent = wait ?? `${totalPl > 0 ? '+' : ''}${fmtYen(totalPl)}`;
  $('hsProfit').className   = `hs-value ${wait ? '' : signCls(totalPl)}`;

  if (holdings.length === 0) {
    tbody.innerHTML = `<tr class="empty-row"><td colspan="8"><span class="empty-icon">💼</span>保有株が登録されていません。右上の「保有株追加」から登録できます。</td></tr>`;
    return;
  }
  for (const h of holdings) {
    const c = holdingRowCells(h);
    const tr = document.createElement('tr');
    tr.dataset.hid  = h.id;
    tr.dataset.code = h.code;
    tr.innerHTML = `${c.code}${c.name.replace('</span></td>', `</span>${purposeBadgesHtml(h)}</td>`)}
      <td class="num-cell">${c.cell(fmtYen(c.v.value))}</td>
      <td class="num-cell ${signCls(c.v.pl)}">${c.cell(fmtYen(c.v.pl) + plRateHtml(c.v.rate))}</td>
      <td class="num-cell desktop-only">${c.cell(fmtYen(c.v.price))}</td>
      <td class="num-cell desktop-only input-col">${fmt(h.shares)}株</td>
      <td class="num-cell desktop-only input-col">${fmtUnitPrice(h.avg_price)}</td>`;
    tbody.appendChild(tr);
  }
}

// 資産：配当・優待タブ（権利確定後に含み益か含み損かを見る。表示だけ）
function renderIncome() {
  const tbody = $('incomeTableBody');
  if (!tbody) return;
  tbody.innerHTML = '';
  const list = allParts().filter(h => h.purpose === 'income');
  if (list.length === 0) {
    tbody.innerHTML = `<tr class="empty-row"><td colspan="8"><span class="empty-icon">💰</span>配当・優待が目的の保有株はありません。</td></tr>`;
    return;
  }
  for (const h of list) {
    const c = holdingRowCells(h);
    const rm = recentRecordMonth(h);
    const tr = document.createElement('tr');
    tr.dataset.hid  = h.id;
    tr.dataset.code = h.code;
    tr.innerHTML = `${c.code}${c.name}
      <td class="num-cell ${signCls(c.v.pl)}">${c.cell(fmtYen(c.v.pl) + plRateHtml(c.v.rate))}${rm ? `<span class="record-passed">${rm}月権利後</span>` : ''}</td>
      <td class="months-cell">${monthBadgesHtml(h.benefit_months, h.dividend_months, null)}</td>
      <td class="num-cell desktop-only">${c.cell(fmtYen(c.v.value))}</td>
      <td class="num-cell desktop-only">${c.cell(fmtYen(c.v.price))}</td>
      <td class="num-cell desktop-only input-col">${fmt(h.shares)}株</td>
      <td class="num-cell desktop-only input-col">${fmtUnitPrice(h.avg_price)}</td>`;
    tbody.appendChild(tr);
  }
}

function openHoldingDrawer(id) {
  const h = holdings.find(x => x.id == id);
  if (!h) return;
  const v = holdingValues(h);
  const bm = parseMonths(h.benefit_months);
  const dm = parseMonths(h.dividend_months);
  $('drawerTitle').textContent = `${h.code} ${holdingName(h)}`;
  $('drawerBody').innerHTML = buildDrawer([
    { title: '保有', rows: [
      { label: '目的',         value: holdingParts(h).length > 1
          ? holdingParts(h).map(p => `${purposeBadgeHtml(p)} ${fmt(p.shares)}株・${fmtUnitPrice(p.avg_price)}`).join('<br>')
          : purposeBadgeHtml(h) },
      { label: '口座',         value: lotsSummary(h) },
      { label: '保有数',       value: fmt(h.shares) + '株' },
      { label: '取得平均単価', value: fmtUnitPrice(h.avg_price) },
      { label: '取得額',       value: fmtYen(v.cost) },
      ...(h.purpose === 'onkabu' ? [{ label: '恩株数', value: fmt(h.on_kabu_shares) + '株' }] : []),
    ]},
    { title: '現在', rows: [
      { label: '株価',   value: fmtYen(v.price) },
      { label: '評価額', value: fmtYen(v.value) },
      { label: '損益',   value: fmtYen(v.pl) + (v.rate != null ? `（${signedPct(v.rate)}）` : ''), cls: signCls(v.pl) },
    ]},
    ...((bm.length || dm.length) ? [{ title: '権利月', rows: [
      { label: '🎁 優待', value: bm.length ? bm.map(m => `${m}月`).join(' / ') : '—' },
      { label: '💰 配当', value: dm.length ? dm.map(m => `${m}月`).join(' / ') : '—' },
    ]}] : []),
    ...(h.memo ? [{ title: 'メモ', rows: [{ label: '', value: escHtml(h.memo), full: true }] }] : []),
  ]);
  const type = h.purpose === 'onkabu' && h.onkabu_stage === 'waiting' ? 'waiting'
             : h.purpose === 'onkabu' && h.onkabu_stage === 'achieved' ? 'achieved' : 'holding';
  drawerContext = { type, id: h.id, code: h.code };
  $('drawerActions').innerHTML = buildDrawerActions(type);
  drawerOverlay.classList.add('open');
  detailDrawer.classList.add('open');
}

$('holdingsTableBody').addEventListener('click', e => {
  handleRowTap(e, tr => openHoldingDrawer(tr.dataset.hid));
});
$('incomeTableBody').addEventListener('click', e => {
  handleRowTap(e, tr => openHoldingDrawer(tr.dataset.hid));
});

// ─── 資産（保有株）モーダル ───────────────────────────────────────────────────

const holdingModal = $('holdingModal');
const holdingForm  = $('holdingForm');
const CODE_CHECK_GUIDE = '4桁のコードを入れると銘柄名が出ます';
let editingHId   = null;
let hFetchTimer  = null;
let hCheckedCode = null;   // 銘柄名を確認できたコード
let hCheckedName = '';
let hMoveFrom    = {};     // 保存できたら消す元（{ removePurchaseId, removeWatchId }）
let hExtra       = {};     // 画面に出さないが一緒に保存する値（配当利回りなど）

// 月のチップ（1〜12月）を作る
['hMonthChips', 'hDivMonthChips'].forEach(id => {
  const box = $(id);
  const extra = id === 'hDivMonthChips' ? ' dividend' : '';
  box.innerHTML = Array.from({ length: 12 }, (_, i) =>
    `<button type="button" class="month-chip${extra}" data-month="${i + 1}">${i + 1}月</button>`).join('');
  box.addEventListener('click', e => {
    const chip = e.target.closest('.month-chip');
    if (chip) chip.classList.toggle('active');
  });
});
function setChips(id, months) {
  $(id).querySelectorAll('.month-chip').forEach(c =>
    c.classList.toggle('active', months.includes(parseInt(c.dataset.month))));
}
function chipsValue(id) {
  return [...$(id).querySelectorAll('.month-chip.active')].map(c => parseInt(c.dataset.month));
}

// コード欄の下の確認表示を切り替える（state: empty / ok / ng）
function setCodeCheck(state, html) {
  const el = $('hCodeCheck');
  el.dataset.state = state;
  el.innerHTML = html;
}

// 目的が恩株のときだけ、段階と恩株数を出す
function updateHoldingPurposeUi() {
  const onkabu = $('hFieldPurpose').value === 'onkabu';
  holdingModal.querySelectorAll('.onkabu-only').forEach(el => el.classList.toggle('hidden', !onkabu));
}
$('hFieldPurpose').addEventListener('change', updateHoldingPurposeUi);

/**
 * 資産の追加・編集画面を開く
 * @param item  編集する保有（null なら追加）
 * @param opts  { title, values: 画面に入れておく値, removePurchaseId, removeWatchId }
 */
function openHoldingModal(item = null, opts = {}) {
  const v = { ...(item || {}), ...(opts.values || {}) };
  editingHId = item?.id ?? null;
  hMoveFrom  = { removePurchaseId: opts.removePurchaseId, removeWatchId: opts.removeWatchId };
  hExtra     = { dividend_yield: v.dividend_yield ?? null, company_name: v.company_name || '' };
  $('holdingModalTitle').textContent = opts.title || (item ? '保有株 編集' : '保有株 追加');
  $('hFieldCode').value    = v.code ?? '';
  $('hFieldCode').disabled = !!item;
  $('hFieldPurpose').value = v.purpose || 'long';
  $('hFieldStage').value   = v.onkabu_stage || 'buying';
  $('hFieldOnKabu').value  = v.on_kabu_shares ?? '';
  const lots = Array.isArray(v.lots) ? v.lots : getLots(v);
  const box = $('hLotsContainer');
  box.innerHTML = '';
  (lots.length ? lots : [{}]).forEach(l => box.appendChild(createLotRow(l, { withPurpose: true })));
  setChips('hMonthChips', parseMonths(v.benefit_months));
  setChips('hDivMonthChips', parseMonths(v.dividend_months));
  $('hFieldMemo').value = v.memo ?? '';
  $('hDetails').open = !!(v.memo || parseMonths(v.benefit_months).length || parseMonths(v.dividend_months).length);
  updateHoldingPurposeUi();
  hCheckedCode = v.code && (item || v.company_name) ? v.code : null;
  hCheckedName = item ? holdingName(item) : (v.company_name || '');
  if (item) setCodeCheck('ok', `<span class="cc-name">${escHtml(hCheckedName)}</span>`);
  else if (v.code) $('hFieldCode').dispatchEvent(new Event('input'));
  else setCodeCheck('empty', CODE_CHECK_GUIDE);
  holdingModal.classList.add('open');
  setTimeout(() => (v.code ? box.querySelector('.lot-shares-input') : $('hFieldCode')).focus(), 50);
}

function closeHoldingModal() {
  holdingModal.classList.remove('open');
  holdingForm.reset();
  $('hFieldCode').disabled = false;
  $('hLotsContainer').innerHTML = '';
  clearTimeout(hFetchTimer);
  hCheckedCode = null;
  hCheckedName = '';
  hMoveFrom = {};
  hExtra = {};
  setCodeCheck('empty', CODE_CHECK_GUIDE);
  editingHId = null;
}

$('hCancelBtn').addEventListener('click', closeHoldingModal);
holdingModal.addEventListener('click', e => { if (e.target === holdingModal) closeHoldingModal(); });
$('hAddLotBtn').addEventListener('click', () => $('hLotsContainer').appendChild(createLotRow({}, { withPurpose: true })));

// コード入力 → 銘柄名と株価を出して、合っているか確認できるようにする
$('hFieldCode').addEventListener('input', function() {
  const code = this.value.trim();
  clearTimeout(hFetchTimer);
  hCheckedCode = null;
  hCheckedName = '';
  if (!/^\d{4}$/.test(code)) {
    setCodeCheck('empty', code ? '4桁の数字で入れてください' : CODE_CHECK_GUIDE);
    return;
  }
  setCodeCheck('empty', '銘柄を確認中…');
  hFetchTimer = setTimeout(async () => {
    let data = scraped[code];
    if (!data?.companyName || data.companyName === code || data.error) {
      try {
        data = await API.get(`/stock-data/${code}`);
        scraped[code] = data;
        if (!data.issues?.length) Cache.set(code, data);
      } catch (e) {
        data = { error: e.message };
      }
    }
    if ($('hFieldCode').value.trim() !== code) return;   // 待っている間にコードが変わった
    if (data.error) {
      setCodeCheck('ng', '銘柄名を取得できませんでした。通信状況を確かめて、コードを入れ直してください');
      return;
    }
    if (!data.companyName || data.companyName === code) {
      setCodeCheck('ng', `「${escHtml(code)}」の銘柄が見つかりません。コードを確かめてください`);
      return;
    }
    hCheckedCode = code;
    hCheckedName = data.companyName;
    const owned = !editingHId && holdings.some(h => h.code === code);
    setCodeCheck('ok',
      `<span class="cc-name">${escHtml(data.companyName)}</span>` +
      `<span class="cc-sub">株価 ${fmtYen(data.closingPrice)}` +
      (owned ? '　※登録済みです。保存すると上書きします' : '') + '</span>');
  }, 400);
});

holdingForm.addEventListener('submit', async e => {
  e.preventDefault();
  const code = $('hFieldCode').value.trim();
  if (!editingHId) {
    if (!/^\d{4}$/.test(code)) { alert('証券コードは4桁の数字で入力してください'); return; }
    if (hCheckedCode !== code &&
        !confirm('銘柄名を確認できていません。このコードのまま保存しますか？')) return;
  }
  // 株数が空の行は無視。単価だけ空の行は 0 円にせず入力を促す
  const rows = [...$('hLotsContainer').querySelectorAll('.lot-row')];
  const lots = [];
  for (const row of rows) {
    const sh = row.querySelector('.lot-shares-input').value;
    const av = row.querySelector('.lot-avg-input').value;
    if (!sh && !av) continue;
    const shares = Number(sh);
    if (!Number.isInteger(shares) || shares <= 0) { alert('保有数は1以上の整数で入力してください'); return; }
    if (av === '') { alert('取得単価を入力してください（恩株化した株は 0）'); return; }
    lots.push({ current_shares: shares, avg_acquisition_price: Number(av),
                is_nisa: parseInt(row.querySelector('.lot-nisa-chip').dataset.nisa),
                ...(row.dataset.broker ? { broker: row.dataset.broker } : {}),
                ...(row.querySelector('.lot-purpose')?.value ? { purpose: row.querySelector('.lot-purpose').value } : {}) });
  }
  if (lots.length === 0) { alert('保有数と取得単価を入力してください'); return; }
  const purpose = $('hFieldPurpose').value;
  const body = {
    purpose,
    onkabu_stage: purpose === 'onkabu' ? $('hFieldStage').value : null,
    on_kabu_shares: purpose === 'onkabu' ? (parseInt($('hFieldOnKabu').value) || 0) : 0,
    lots,
    benefit_months:  chipsValue('hMonthChips'),
    dividend_months: chipsValue('hDivMonthChips'),
    memo: $('hFieldMemo').value.trim(),
    dividend_yield: hExtra.dividend_yield,
  };
  const btn = $('hSaveBtn');
  btn.disabled = true; btn.textContent = '保存中…';
  try {
    if (editingHId) {
      await API.put(`/holdings/${editingHId}`, body);
    } else {
      await API.post('/holdings', { code, company_name: hCheckedCode === code ? hCheckedName : hExtra.company_name, ...body });
    }
    const { removePurchaseId, removeWatchId } = hMoveFrom;
    closeHoldingModal();
    // 恩株待ちへ移したら購入検討から、買ったらウォッチから消す
    if (removePurchaseId) { await API.delete(`/stocks/${removePurchaseId}`); purchaseRaw = await API.get('/stocks'); }
    if (removeWatchId)    { await API.delete(`/watchlist/${removeWatchId}`); watchlist = await API.get('/watchlist'); }
    await reloadHoldings();
    if (scraped[code]?.closingPrice == null) fetchScraped(code);
  } catch (err) { alert(err.message); }
  finally { btn.disabled = false; btn.textContent = '保存'; }
});

// ─── 預金 ──────────────────────────────────────────────────────────────────────
// 銀行とはつながない。残高の手入力か、自分で書き出した CSV をこの画面の中で読む。

const BANK_LABELS = {
  rakuten: '楽天銀行', dneobank: 'd NEOBANK', aeon: 'イオン銀行', jrebank: 'JRE BANK', other: 'その他',
};
let depAccounts = [];
let snapshots   = [];

const depositTotal = () => depAccounts.reduce((s, a) => s + (a.balance ?? 0), 0);
const fmtMd = ymd => { const [, m, d] = ymd.split('-'); return `${+m}/${+d}`; };
const fmtYmd = ymd => { const [y, m, d] = ymd.split('-'); return `${y}/${+m}/${+d}`; };
const signedYen = n => `${n > 0 ? '+' : n < 0 ? '−' : '±'}${fmtYen(Math.abs(n))}`;

function todayLocal() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

async function reloadDeposits() {
  depAccounts = await API.get('/deposit-accounts');
  renderDeposits();
  renderDashboard();
}

function renderDeposits() {
  const list = $('depList');
  if (!list) return;
  $('depTotal').textContent = depAccounts.length ? fmtYen(depositTotal()) : '—';
  if (!depAccounts.length) {
    list.innerHTML = `<div class="dep-empty"><span class="empty-icon">🏦</span>口座が登録されていません。右上の「口座追加」から登録できます。</div>`;
    return;
  }
  list.innerHTML = depAccounts.map(a => `
    <button type="button" class="dep-card" data-dep-id="${a.id}">
      <span class="dep-bank dep-bank-${escHtml(a.bank)}">${escHtml(BANK_LABELS[a.bank] || a.bank)}</span>
      <span class="dep-name">${escHtml(a.name)}</span>
      <span class="dep-balance">${a.balance != null ? fmtYen(a.balance) : '未入力'}</span>
      <span class="dep-date">${a.balance_date ? `${fmtYmd(a.balance_date)} 時点` : '残高を入力してください'}</span>
    </button>`).join('');
}

$('depList').addEventListener('click', e => {
  const card = e.target.closest('.dep-card');
  if (card) openDepositDrawer(Number(card.dataset.depId));
});

// 口座の詳細：残高の推移と明細
async function openDepositDrawer(id) {
  const a = depAccounts.find(x => x.id === id);
  if (!a) return;
  drawerContext = { type: 'deposit', id, code: null };
  const bankLabel = BANK_LABELS[a.bank] || '';
  $('drawerTitle').textContent = a.name.includes(bankLabel) ? a.name : `${a.name}（${bankLabel}）`;
  $('drawerBody').innerHTML = '<p class="dep-loading">読込中…</p>';
  $('drawerActions').innerHTML = `<div class="drawer-action-grid">
    <button class="btn-drawer-action dd-balance">💴 残高を入力</button>
    <button class="btn-drawer-action dd-csv">📄 CSV を取り込む</button>
    <button class="btn-drawer-action dd-edit">✏️ 口座の編集</button>
    <button class="btn-drawer-action danger dd-del">🗑️ 口座を削除</button>
  </div>`;
  drawerOverlay.classList.add('open');
  detailDrawer.classList.add('open');
  try {
    const entries = await API.get(`/deposit-accounts/${id}/entries`);
    if (drawerContext?.type !== 'deposit' || drawerContext.id !== id) return;
    renderDepositDrawerBody(a, entries);
  } catch (err) {
    $('drawerBody').innerHTML = `<p class="dep-loading">読み込めませんでした：${escHtml(err.message)}</p>`;
  }
}

// 1 日 1 点（その日の最後の残高）にまとめる
function dailyBalances(entries) {
  const byDate = new Map();
  for (const e of entries) byDate.set(e.date, e.balance);   // 日付・id 順に並んでいるので最後が残る
  return [...byDate].map(([date, value]) => ({ date, value }));
}

function renderDepositDrawerBody(a, entries) {
  const points = dailyBalances(entries);
  const recent = entries.slice(-50).reverse();
  $('drawerBody').innerHTML = `
    <div class="drawer-section">
      <div class="drawer-section-title">残高 ${a.balance != null ? fmtYen(a.balance) : ''}</div>
      <div class="dep-chart" id="depChart"></div>
    </div>
    <div class="drawer-section">
      <div class="drawer-section-title">明細（新しい順・${fmt(entries.length)}件中 ${fmt(recent.length)}件）</div>
      ${recent.length ? `<table class="dep-entries">
        <thead><tr><th>日付</th><th>内容</th><th class="num">入出金</th><th class="num">残高</th><th></th></tr></thead>
        <tbody>${recent.map(e => `<tr>
          <td>${fmtMd(e.date)}</td>
          <td class="dep-desc">${escHtml(e.description)}</td>
          <td class="num ${signCls(e.amount)}">${e.amount == null ? '—' : signedYen(e.amount)}</td>
          <td class="num">${fmtYen(e.balance)}</td>
          <td><button type="button" class="dep-entry-del" data-entry-id="${e.id}" title="この明細を削除">×</button></td>
        </tr>`).join('')}</tbody></table>`
      : '<p class="dep-loading">まだ明細がありません。「残高を入力」か「CSV を取り込む」から入れてください。</p>'}
    </div>`;
  lineChart($('depChart'), points, { label: '残高' });
}

$('drawerBody').addEventListener('click', async e => {
  const btn = e.target.closest('.dep-entry-del');
  if (!btn || drawerContext?.type !== 'deposit') return;
  if (!confirm('この明細を削除しますか？')) return;
  try {
    await API.delete(`/deposit-entries/${btn.dataset.entryId}`);
    const id = drawerContext.id;
    await reloadDeposits();
    openDepositDrawer(id);
  } catch (err) { alert(err.message); }
});

$('drawerActions').addEventListener('click', async e => {
  if (drawerContext?.type !== 'deposit') return;
  const id = drawerContext.id;
  const a = depAccounts.find(x => x.id === id);
  if (!a) return;
  if (e.target.closest('.dd-balance')) { closeDrawer(); openDepBalanceModal(a); }
  else if (e.target.closest('.dd-csv')) { closeDrawer(); openCsvModal(a); }
  else if (e.target.closest('.dd-edit')) { closeDrawer(); openDepAccountModal(a); }
  else if (e.target.closest('.dd-del')) {
    if (!confirm(`「${a.name}」と、その明細（${fmt(a.entry_count)}件）を削除しますか？\n元に戻せません。`)) return;
    closeDrawer();
    try { await API.delete(`/deposit-accounts/${id}`); await reloadDeposits(); }
    catch (err) { alert(err.message); }
  }
});

// 口座の追加・編集
let editingDepId = null;
function openDepAccountModal(a = null) {
  editingDepId = a?.id ?? null;
  $('depAccountTitle').textContent = a ? '口座 編集' : '口座 追加';
  $('depBank').value = a?.bank ?? 'rakuten';
  $('depName').value = a?.name ?? '';
  $('depAccountModal').classList.add('open');
  setTimeout(() => $('depName').focus(), 50);
}
function closeDepAccountModal() { $('depAccountModal').classList.remove('open'); editingDepId = null; }
$('depAccountCancel').addEventListener('click', closeDepAccountModal);
$('depBank').addEventListener('change', () => {
  // 名前が空か、銀行名のままなら、選んだ銀行の名前を入れておく
  const name = $('depName').value.trim();
  if (!name || Object.values(BANK_LABELS).includes(name)) {
    $('depName').value = $('depBank').value === 'other' ? '' : BANK_LABELS[$('depBank').value];
  }
});
$('depAccountForm').addEventListener('submit', async e => {
  e.preventDefault();
  const body = { bank: $('depBank').value, name: $('depName').value.trim() };
  if (!body.name) { alert('口座の名前を入れてください'); return; }
  const btn = $('depAccountSave'); btn.disabled = true;
  try {
    if (editingDepId) await API.put(`/deposit-accounts/${editingDepId}`, body);
    else              await API.post('/deposit-accounts', body);
    closeDepAccountModal();
    await reloadDeposits();
  } catch (err) { alert(err.message); }
  finally { btn.disabled = false; }
});

// 残高の手入力
let balanceDepId = null;
function openDepBalanceModal(a) {
  balanceDepId = a.id;
  $('depBalanceTitle').textContent = `残高を入力（${a.name}）`;
  $('depBalDate').value = todayLocal();
  $('depBalAmount').value = '';
  $('depBalMemo').value = '';
  $('depBalanceModal').classList.add('open');
  setTimeout(() => $('depBalAmount').focus(), 50);
}
function closeDepBalanceModal() { $('depBalanceModal').classList.remove('open'); balanceDepId = null; }
$('depBalanceCancel').addEventListener('click', closeDepBalanceModal);
$('depBalanceForm').addEventListener('submit', async e => {
  e.preventDefault();
  const date = $('depBalDate').value;
  const balance = Number($('depBalAmount').value);
  if (!date) { alert('日付を入れてください'); return; }
  if ($('depBalAmount').value === '' || !Number.isInteger(balance)) { alert('残高は整数の円で入れてください'); return; }
  const btn = $('depBalanceSave'); btn.disabled = true;
  try {
    await API.post(`/deposit-accounts/${balanceDepId}/entries`, { date, balance, description: $('depBalMemo').value.trim() });
    closeDepBalanceModal();
    await reloadDeposits();
  } catch (err) { alert(err.message); }
  finally { btn.disabled = false; }
});

// ─── CSV の読み取り ────────────────────────────────────────────────────────────
// 文字コード（UTF-8 / Shift_JIS）を判定し、見出しの行と列を選んでもらって明細にする。

function decodeCsv(buf) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^﻿/, ''); }
  catch { return new TextDecoder('shift_jis').decode(buf); }
}

function parseCsv(text) {
  const rows = [];
  let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows.map(r => r.map(s => s.trim())).filter(r => r.some(s => s !== ''));
}

function parseCsvDate(s) {
  const t = String(s ?? '').normalize('NFKC').trim();
  let m = t.match(/^(\d{4})[\/\-.年](\d{1,2})[\/\-.月](\d{1,2})/) || t.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (!m) return null;
  const [y, mo, d] = [+m[1], +m[2], +m[3]];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function parseYen(s) {
  let t = String(s ?? '').normalize('NFKC').replace(/[,\s円¥\\]/g, '');
  if (t === '' || t === '-') return null;
  let neg = false;
  if (/^[△▲]/.test(t)) { neg = true; t = t.slice(1); }
  if (!/^[+-]?\d+(\.\d+)?$/.test(t)) return NaN;
  const n = Math.round(Number(t));
  return neg ? -n : n;
}

let csvState = null;   // { account, rows }

function openCsvModal(a) {
  csvState = { account: a, rows: [] };
  $('csvTitle').textContent = `CSV を取り込む（${a.name}）`;
  $('csvFile').value = '';
  $('csvMapping').classList.add('hidden');
  $('csvPreview').innerHTML = '';
  $('csvImportBtn').disabled = true;
  $('csvModal').classList.add('open');
}
function closeCsvModal() { $('csvModal').classList.remove('open'); csvState = null; }
$('csvCancel').addEventListener('click', closeCsvModal);

$('csvFile').addEventListener('change', async () => {
  const file = $('csvFile').files[0];
  if (!file || !csvState) return;
  if (file.size > 5 * 1024 * 1024) { alert('ファイルが大きすぎます（5MB まで）'); return; }
  csvState.rows = parseCsv(decodeCsv(await file.arrayBuffer()));
  if (!csvState.rows.length) { alert('CSV の中身を読めませんでした'); return; }
  const rows = csvState.rows;
  // 見出しの行の候補：最初の 15 行
  $('csvHeaderRow').innerHTML = rows.slice(0, 15).map((r, i) =>
    `<option value="${i}">${i + 1}行目：${escHtml(r.join(' / ').slice(0, 60))}</option>`).join('');
  $('csvHeaderRow').value = String(guessHeaderRow(rows, csvState.account.csv_mapping));
  fillCsvColumns(true);
  $('csvMapping').classList.remove('hidden');
});

// 前回の設定（見出しの名前）があればその行、なければ「次の行が日付で始まる行」を見出しとみなす
function guessHeaderRow(rows, mappingJson) {
  const saved = (() => { try { return JSON.parse(mappingJson || 'null'); } catch { return null; } })();
  const limit = Math.min(rows.length, 15);
  if (saved?.date) {
    for (let i = 0; i < limit; i++) if (rows[i].includes(saved.date) && rows[i].includes(saved.balance)) return i;
  }
  for (let i = 0; i < limit - 1; i++) {
    if (!rows[i].some(c => parseCsvDate(c)) && rows[i + 1].some(c => parseCsvDate(c))) return i;
  }
  return 0;
}

function fillCsvColumns(useSaved) {
  const header = csvState.rows[+$('csvHeaderRow').value] || [];
  const opts = '<option value="">（なし）</option>' +
    header.map((h, i) => `<option value="${i}">${escHtml(h || `${i + 1}列目`)}</option>`).join('');
  document.querySelectorAll('#csvMapping .csv-col').forEach(sel => { sel.innerHTML = opts; });
  const saved = useSaved ? (() => { try { return JSON.parse(csvState.account.csv_mapping || 'null'); } catch { return null; } })() : null;
  // 「入出金」は 1 つの列（＋−）なので、入金・出金の列の候補からは外す
  const find = (savedName, re, skip = null) => {
    if (savedName) { const i = header.indexOf(savedName); if (i >= 0) return String(i); }
    const i = header.findIndex(h => re.test(h) && !(skip && skip.test(h)));
    return i >= 0 ? String(i) : '';
  };
  $('csvColDate').value    = find(saved?.date,    /日付|取引日|年月日|日時/);
  $('csvColBalance').value = find(saved?.balance, /残高/);
  $('csvColIn').value      = find(saved?.in,      /入金|預入|お預入|受入/, /入出金/);
  $('csvColOut').value     = find(saved?.out,     /出金|引出|お引出|支払/, /入出金/);
  $('csvColAmount').value  = find(saved?.amount,  /^(取引)?金額|入出金/);
  $('csvColDesc').value    = find(saved?.desc,    /摘要|内容|取引先|お取引内容|明細/);
  const mode = saved?.mode || ($('csvColIn').value || $('csvColOut').value ? 'split' : 'signed');
  $('csvAmountMode').value = mode;
  updateCsvMode();
}

function updateCsvMode() {
  const split = $('csvAmountMode').value === 'split';
  $('csvSplitCols').classList.toggle('hidden', !split);
  $('csvSignedCols').classList.toggle('hidden', split);
  updateCsvPreview();
}

$('csvHeaderRow').addEventListener('change', () => fillCsvColumns(false));
$('csvAmountMode').addEventListener('change', updateCsvMode);
document.querySelectorAll('#csvMapping .csv-col').forEach(sel => sel.addEventListener('change', updateCsvPreview));

// 選んだ列で明細を作る。読めない行は数えて飛ばす
function buildCsvEntries() {
  const col = id => $(id).value === '' ? -1 : +$(id).value;
  const c = { date: col('csvColDate'), bal: col('csvColBalance'), in: col('csvColIn'),
              out: col('csvColOut'), amt: col('csvColAmount'), desc: col('csvColDesc') };
  const split = $('csvAmountMode').value === 'split';
  if (c.date < 0 || c.bal < 0) return { error: '日付と残高の列を選んでください' };
  if (split ? (c.in < 0 && c.out < 0) : c.amt < 0) return { error: '入出金の列を選んでください' };
  const start = +$('csvHeaderRow').value + 1;
  const entries = [];
  let skipped = 0;
  for (const r of csvState.rows.slice(start)) {
    const date = parseCsvDate(r[c.date]);
    const balance = parseYen(r[c.bal]);
    let amount;
    if (split) {
      const i = c.in >= 0 ? parseYen(r[c.in]) : null;
      const o = c.out >= 0 ? parseYen(r[c.out]) : null;
      amount = (Number.isNaN(i) || Number.isNaN(o)) ? NaN : (i ?? 0) - Math.abs(o ?? 0);
    } else {
      amount = parseYen(r[c.amt]);
    }
    if (!date || balance == null || Number.isNaN(balance) || amount == null || Number.isNaN(amount)) { skipped++; continue; }
    entries.push({ date, amount, balance, description: c.desc >= 0 ? (r[c.desc] || '') : '' });
  }
  // 新しい順に並んだ CSV は古い順に直す（同じ日の中の順番もそのまま逆にする）
  if (entries.length > 1 && entries[0].date > entries[entries.length - 1].date) entries.reverse();
  const header = csvState.rows[start - 1] || [];
  const name = i => i >= 0 ? header[i] : null;
  const mapping = { mode: split ? 'split' : 'signed', date: name(c.date), balance: name(c.bal),
                    in: name(c.in), out: name(c.out), amount: name(c.amt), desc: name(c.desc) };
  return { entries, skipped, mapping };
}

function updateCsvPreview() {
  if (!csvState?.rows.length) return;
  const r = buildCsvEntries();
  const btn = $('csvImportBtn');
  if (r.error) { $('csvPreview').innerHTML = `<p class="csv-msg">${escHtml(r.error)}</p>`; btn.disabled = true; return; }
  const { entries, skipped } = r;
  if (!entries.length) {
    $('csvPreview').innerHTML = `<p class="csv-msg">読める明細がありません。見出しの行と列を確かめてください。</p>`;
    btn.disabled = true; return;
  }
  const first = entries[0].date, last = entries[entries.length - 1].date;
  const sample = entries.slice(-5).reverse();
  $('csvPreview').innerHTML = `
    <p class="csv-msg ok">${fmt(entries.length)}件の明細を読めました（${fmtYmd(first)}〜${fmtYmd(last)}）${skipped ? `。読めなかった ${fmt(skipped)} 行は飛ばします` : ''}</p>
    <table class="dep-entries"><thead><tr><th>日付</th><th>内容</th><th class="num">入出金</th><th class="num">残高</th></tr></thead>
    <tbody>${sample.map(e => `<tr><td>${fmtMd(e.date)}</td><td class="dep-desc">${escHtml(e.description)}</td>
      <td class="num ${signCls(e.amount)}">${signedYen(e.amount)}</td><td class="num">${fmtYen(e.balance)}</td></tr>`).join('')}</tbody></table>
    <p class="field-hint">新しい5件を表示しています。前に取り込んだ明細と同じものは二重に入りません。</p>`;
  btn.disabled = false;
}

$('csvImportBtn').addEventListener('click', async () => {
  if (!csvState) return;
  const r = buildCsvEntries();
  if (r.error || !r.entries.length) return;
  const btn = $('csvImportBtn');
  btn.disabled = true; btn.textContent = '取り込み中…';
  try {
    const res = await API.post(`/deposit-accounts/${csvState.account.id}/import`,
      { entries: r.entries, csv_mapping: r.mapping });
    const id = csvState.account.id;
    closeCsvModal();
    alert(`${fmt(res.inserted)}件を取り込みました${res.skipped ? `（取り込み済みの ${fmt(res.skipped)}件は飛ばしました）` : ''}`);
    await reloadDeposits();
    openDepositDrawer(id);
  } catch (err) { alert(err.message); }
  finally { btn.disabled = false; btn.textContent = '取り込む'; }
});

// ─── 折れ線グラフ（総資産・預金残高の推移）────────────────────────────────────
// 1 本の線。タップ／マウスを重ねると、その日の値を出す。

function lineChart(el, points, { label }) {
  if (!el) return;
  if (points.length < 2) {
    el.innerHTML = `<p class="chart-empty">${points.length ? `${fmtYmd(points[0].date)}：${fmtYen(points[0].value)}<br>` : ''}2日分たまると推移のグラフが出ます。</p>`;
    return;
  }
  const W = 600, H = 200, padL = 8, padR = 8, padT = 16, padB = 22;
  const t = p => Date.parse(p.date);
  const t0 = t(points[0]), t1 = t(points[points.length - 1]);
  const vals = points.map(p => p.value);
  let lo = Math.min(...vals), hi = Math.max(...vals);
  if (lo === hi) { lo -= 1; hi += 1; }
  const pad = (hi - lo) * 0.1; lo -= pad; hi += pad;
  const x = p => padL + (t(p) - t0) / (t1 - t0) * (W - padL - padR);
  const y = v => padT + (1 - (v - lo) / (hi - lo)) * (H - padT - padB);
  const path = points.map((p, i) => `${i ? 'L' : 'M'}${x(p).toFixed(1)},${y(p.value).toFixed(1)}`).join('');
  const area = `${path}L${x(points[points.length - 1]).toFixed(1)},${H - padB}L${x(points[0]).toFixed(1)},${H - padB}Z`;
  const last = points[points.length - 1];
  el.innerHTML = `
    <div class="chart-wrap">
      <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" class="chart-svg" aria-label="${escHtml(label)}の推移">
        <line x1="${padL}" x2="${W - padR}" y1="${H - padB}" y2="${H - padB}" class="chart-axis"/>
        <path d="${area}" class="chart-area"/>
        <path d="${path}" class="chart-line" vector-effect="non-scaling-stroke"/>
        <line class="chart-cross hidden" y1="${padT}" y2="${H - padB}" vector-effect="non-scaling-stroke"/>
      </svg>
      <span class="chart-dot" style="left:${x(last) / W * 100}%;top:${y(last.value) / H * 100}%"></span>
      <span class="chart-dot chart-hover-dot hidden"></span>
      <div class="chart-tip hidden"></div>
      <div class="chart-xlabels"><span>${fmtYmd(points[0].date)}</span><span>${fmtYmd(last.date)}</span></div>
    </div>`;
  const wrap = el.querySelector('.chart-wrap');
  const svg = el.querySelector('svg');
  const cross = el.querySelector('.chart-cross');
  const dot = el.querySelector('.chart-hover-dot');
  const tip = el.querySelector('.chart-tip');
  const show = clientX => {
    const r = svg.getBoundingClientRect();
    const px = (clientX - r.left) / r.width * W;
    let best = points[0];
    for (const p of points) if (Math.abs(x(p) - px) < Math.abs(x(best) - px)) best = p;
    const bx = x(best);
    cross.setAttribute('x1', bx); cross.setAttribute('x2', bx);
    cross.classList.remove('hidden');
    dot.style.left = `${bx / W * 100}%`; dot.style.top = `${y(best.value) / H * 100}%`;
    dot.classList.remove('hidden');
    tip.innerHTML = `<span class="chart-tip-date">${fmtYmd(best.date)}</span><span class="chart-tip-value">${fmtYen(best.value)}</span>`;
    tip.classList.remove('hidden');
    const left = bx / W * r.width;
    tip.style.left = `${Math.min(Math.max(left, 60), r.width - 60)}px`;
  };
  const hide = () => { cross.classList.add('hidden'); dot.classList.add('hidden'); tip.classList.add('hidden'); };
  wrap.addEventListener('pointermove', e => show(e.clientX));
  wrap.addEventListener('pointerdown', e => show(e.clientX));
  wrap.addEventListener('pointerleave', hide);
}

// ─── ホーム（ダッシュボード）─────────────────────────────────────────────────
// 数字を見せるだけ。売買のすすめは出さない。

// 内訳の並び（色はこの順で固定。並びは金額によらない）
// slot は色の番号（あとから足した投資信託は 6 にして、今までの色を変えない）
const DASH_GROUPS = [
  { key: 'onkabu',   label: '恩株（買い増し・待ち）', slot: 1 },
  { key: 'achieved', label: '恩株化', slot: 2 },
  { key: 'income',   label: '配当・優待', slot: 3 },
  { key: 'long',     label: '長期', slot: 4 },
  { key: 'fund',     label: '投資信託', slot: 6 },
  { key: 'deposit',  label: '預金', slot: 5 },
];

function holdingGroup(h) {
  if (h.purpose === 'onkabu') return h.onkabu_stage === 'achieved' ? 'achieved' : 'onkabu';
  return h.purpose === 'income' ? 'income' : 'long';
}

// 株価がそろったかどうかと、合計
function dashboardFigures() {
  const anyLoad = holdings.some(h => loading.has(h.code));
  const missing = holdings.some(h => scraped[h.code]?.closingPrice == null);
  const groups = Object.fromEntries(DASH_GROUPS.map(g => [g.key, 0]));
  let stockValue = 0, stockCost = 0;
  for (const h of allParts()) {
    const v = holdingValues(h);
    stockCost += v.cost;
    if (v.value != null) { stockValue += v.value; groups[holdingGroup(h)] += v.value; }
  }
  const deposit = depositTotal();
  groups.deposit = deposit;
  const ft = fundTotals();
  groups.fund = ft.value;
  return { ready: holdingsLoaded && depositsLoaded && !anyLoad && !missing,
           anyLoad: anyLoad || !holdingsLoaded || !depositsLoaded, stockValue, stockCost, deposit,
           fundValue: ft.value, fundCost: ft.cost,
           total: stockValue + ft.value + deposit, groups };
}

let snapshotSavedKey = null;   // 最後に記録したときの日付・預金・投信
const snapshotKey = f => `${todayLocal()}|${f.deposit}|${Math.round(f.fundValue)}`;

function renderDashboard() {
  if (!$('dashTotal')) return;
  const f = dashboardFigures();
  const wait = f.anyLoad ? '読込中…' : (!f.ready ? '株価取得待ち' : null);

  $('dashTotal').textContent = wait ?? fmtYen(f.total);
  // 前回の記録（今日より前）との差
  const today = todayLocal();
  const prev = [...snapshots].reverse().find(s => s.date < today);
  if (!wait && prev) {
    const diff = f.total - snapTotal(prev);
    $('dashTotalSub').innerHTML = `前回の記録（${fmtYmd(prev.date)}）から <span class="${signCls(diff)}">${signedYen(diff)}</span>`;
  } else {
    $('dashTotalSub').textContent = wait ? '' : `株 ${fmtYen(f.stockValue)} ＋ 投信 ${fmtYen(f.fundValue)} ＋ 預金 ${fmtYen(f.deposit)}`;
  }

  // 内訳の帯と一覧
  const shown = DASH_GROUPS.map(g => ({ ...g, value: f.groups[g.key] }));
  const sum = shown.reduce((s, g) => s + g.value, 0);
  $('dashBar').innerHTML = (!wait && sum > 0)
    ? shown.filter(g => g.value > 0).map(g =>
        `<span class="dash-seg slot-${g.slot}" style="flex-grow:${g.value}" title="${escHtml(g.label)} ${fmtYen(g.value)}"></span>`).join('')
    : '';
  $('dashBreakdown').innerHTML = shown.map(g => `
    <li class="${g.value > 0 ? '' : 'is-zero'}">
      <span class="dash-swatch slot-${g.slot}"></span>
      <span class="dash-legend-label">${g.label}</span>
      <span class="dash-legend-value">${!['deposit', 'fund'].includes(g.key) && wait ? '—' : fmtYen(g.value)}</span>
      <span class="dash-legend-pct">${!wait && sum > 0 ? `${(g.value / sum * 100).toFixed(1)}%` : ''}</span>
    </li>`).join('');

  // 株の合計
  const pl = f.stockValue - f.stockCost;
  $('dashStockValue').textContent = wait ?? fmtYen(f.stockValue);
  $('dashStockCost').textContent  = holdings.length ? fmtYen(f.stockCost) : '—';
  $('dashStockPl').textContent    = wait ?? signedYen(pl);
  $('dashStockPl').className      = `dash-kpi-value ${wait ? '' : signCls(pl)}`;

  // 投資信託の合計
  const fpl = f.fundValue - f.fundCost;
  $('dashFundValue').textContent = funds.length ? fmtYen(f.fundValue) : '—';
  $('dashFundCost').textContent  = funds.length ? fmtYen(f.fundCost) : '—';
  $('dashFundPl').textContent    = funds.length ? signedYen(fpl) : '—';
  $('dashFundPl').className      = `dash-kpi-value ${funds.length ? signCls(fpl) : ''}`;
  const navDate = funds.map(x => x.nav_date).filter(Boolean).sort()[0];
  $('dashFundNote').textContent = funds.length
    ? (navDate ? `基準価額は ${fmtYmd(navDate)} 時点（CSV を取り込んだ日）の値です。` : '')
    : '資産の「投信」タブで登録するか、証券会社の CSV を取り込むと出ます。';

  // 推移（今日の値は記録前でも線に含める）
  const points = snapshots.filter(s => s.date !== today)
    .map(s => ({ date: s.date, value: snapTotal(s) }));
  if (!wait) points.push({ date: today, value: f.total });
  lineChart($('dashTrend'), points, { label: '総資産' });

  if (!wait && snapshotSavedKey !== snapshotKey(f) && depositsLoaded && (holdings.length || depAccounts.length)) saveSnapshot(f);
}

// 株価がそろったら今日の値を記録する（同じ日は上書き）。預金・投信が変わったときは記録し直す
async function saveSnapshot(f) {
  snapshotSavedKey = snapshotKey(f);
  const detail = { groups: f.groups,
    accounts: depAccounts.map(a => ({ id: a.id, name: a.name, balance: a.balance ?? 0 })) };
  try {
    await API.post('/snapshots', { stock_value: f.stockValue, stock_cost: f.stockCost, deposit_value: f.deposit,
                                   fund_value: Math.round(f.fundValue), fund_cost: Math.round(f.fundCost), detail });
    snapshots = await API.get('/snapshots');
  } catch { snapshotSavedKey = null; }
}

let depositsLoaded = false;
async function loadDashboardData() {
  [depAccounts, snapshots, funds] = await Promise.all([API.get('/deposit-accounts'), API.get('/snapshots'), API.get('/funds')]);
  depositsLoaded = true;
  renderDeposits();
  renderFunds();
  renderDashboard();
}

// 開いたままの画面でも、ほかの端末などで変わった預金・投信がホームに出るように読み直す。
// 最初の読み込みが済むまでは何もしない。失敗したら前の表示のままにする
function refreshDashboardData() {
  if (depositsLoaded) loadDashboardData().catch(() => {});
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && currentSection === 'home') refreshDashboardData();
});

// ─── 投資信託 ─────────────────────────────────────────────────────────────────
// 証券会社とはつながない。手入力か、証券会社の保有一覧 CSV（株と同じファイル）を画面の中で読む。
// 基準価額・取得単価は 1 万口あたり。基準価額は自動では取りに行かないので、CSV を取り込んだ日の値のまま。

const FUND_ACCOUNT_LABELS = {
  tsumitate: 'NISA つみたて', growth: 'NISA 成長', old_tsumitate: '旧つみたてNISA', old_nisa: '旧NISA',
  tokutei: '特定', ippan: '一般',
};
let funds = [];

function fundValues(x) {
  const cost  = x.units * (x.avg_cost || 0) / 10000;
  const value = x.nav != null ? x.units * x.nav / 10000 : null;
  return { cost, value, pl: value != null ? value - cost : null };
}
function fundTotals() {
  let value = 0, cost = 0;
  for (const x of funds) { const v = fundValues(x); cost += v.cost; value += v.value ?? v.cost; }
  return { value, cost };
}
const snapTotal = s => s.stock_value + s.deposit_value + (s.fund_value || 0);

async function reloadFunds() {
  funds = await API.get('/funds');
  renderFunds();
  renderDashboard();
}

function renderFunds() {
  const list = $('fundList');
  if (!list) return;
  const t = fundTotals();
  $('fundValue').textContent  = funds.length ? fmtYen(t.value) : '—';
  $('fundCost').textContent   = funds.length ? fmtYen(t.cost) : '—';
  $('fundProfit').textContent = funds.length ? signedYen(t.value - t.cost) : '—';
  $('fundProfit').className   = `hs-value ${funds.length ? signCls(t.value - t.cost) : ''}`;
  if (!funds.length) {
    list.innerHTML = `<div class="dep-empty"><span class="empty-icon">📈</span>投資信託が登録されていません。右上の「投信追加」か、「📄 証券会社の CSV」から登録できます。</div>`;
    return;
  }
  list.innerHTML = funds.map(x => {
    const v = fundValues(x);
    const pct = v.cost > 0 && v.pl != null ? `（${v.pl >= 0 ? '+' : '−'}${Math.abs(v.pl / v.cost * 100).toFixed(1)}%）` : '';
    const where = [x.broker ? BROKER_LABELS[x.broker] : '手入力', FUND_ACCOUNT_LABELS[x.account] || x.account].join('・');
    return `
    <button type="button" class="dep-card fund-card" data-fund-id="${x.id}">
      <span class="dep-bank">${escHtml(where)}</span>
      <span class="dep-name">${escHtml(x.name)}</span>
      <span class="dep-balance">${v.value != null ? fmtYen(Math.round(v.value)) : '基準価額 未入力'}</span>
      <span class="fund-pl ${signCls(v.pl)}">${v.pl != null ? signedYen(Math.round(v.pl)) + pct : ''}</span>
      <span class="fund-meta">${fmt(x.units)}口・取得 ${fmt(x.avg_cost, 0)}円 → ${x.nav != null ? fmt(x.nav, 0) + '円' : '—'}（1万口）${x.nav_date ? `・${fmtYmd(x.nav_date)} 時点` : ''}</span>
    </button>`;
  }).join('');
}

$('fundList').addEventListener('click', e => {
  const card = e.target.closest('.fund-card');
  if (card) openFundModal(funds.find(x => x.id === Number(card.dataset.fundId)));
});
$('fundCsvBtn').addEventListener('click', () => openStockCsvModal());

let editingFundId = null;
function openFundModal(x = null) {
  editingFundId = x?.id ?? null;
  $('fundModalTitle').textContent = x ? '投信 編集' : '投信 追加';
  $('fundName').value = x?.name ?? '';
  $('fundBroker').value = x?.broker ?? '';
  $('fundAccount').value = x?.account ?? 'tsumitate';
  $('fundUnits').value = x?.units ?? '';
  $('fundAvg').value = x?.avg_cost ?? '';
  $('fundNav').value = x?.nav ?? '';
  $('fundNavDate').value = x?.nav_date ?? todayLocal();
  $('fundDelete').classList.toggle('hidden', !x);
  $('fundModal').classList.add('open');
  setTimeout(() => $('fundName').focus(), 50);
}
function closeFundModal() { $('fundModal').classList.remove('open'); editingFundId = null; }
$('fundCancel').addEventListener('click', closeFundModal);
$('fundModal').addEventListener('click', e => { if (e.target === $('fundModal')) closeFundModal(); });
$('fundDelete').addEventListener('click', async () => {
  const x = funds.find(f => f.id === editingFundId);
  if (!x || !confirm(`「${x.name}」を消します。よろしいですか？`)) return;
  try {
    await API.delete(`/funds/${x.id}`);
    closeFundModal();
    await reloadFunds();
  } catch (err) { alert(err.message); }
});
$('fundForm').addEventListener('submit', async e => {
  e.preventDefault();
  const num = id => $(id).value === '' ? null : Number($(id).value);
  const body = { name: $('fundName').value.trim(), broker: $('fundBroker').value || null, account: $('fundAccount').value,
                 units: num('fundUnits'), avg_cost: num('fundAvg') ?? 0, nav: num('fundNav'), nav_date: $('fundNavDate').value || null };
  if (!body.name) { alert('ファンド名を入れてください'); return; }
  if (!Number.isInteger(body.units) || body.units <= 0) { alert('口数を入れてください'); return; }
  const btn = $('fundSave'); btn.disabled = true;
  try {
    if (editingFundId) await API.put(`/funds/${editingFundId}`, body);
    else               await API.post('/funds', body);
    closeFundModal();
    await reloadFunds();
  } catch (err) { alert(err.message); }
  finally { btn.disabled = false; }
});

// CSV の取り込み画面に出す、投資信託の差分
function fundCsvChanged(st) {
  return (st.fundChanges || []).some(c => c.status !== 'same');
}
function fundCsvPreviewHtml(st, broker) {
  const ch = st.fundChanges || [];
  if (!st.funds.length) {
    return `<p class="field-hint">投資信託はこの CSV にありませんでした（アプリに入っている${escHtml(broker)}の投資信託はそのままです）。</p>`;
  }
  const label = { new: '追加', update: '変わる', same: '変わらない', missing: '消す' };
  const order = { new: 0, update: 1, missing: 2, same: 3 };
  const cell = x => x ? `${fmt(x.units)}口<br>${x.nav != null ? fmtYen(Math.round(x.units * x.nav / 10000)) : '—'}` : '—';
  let html = `<div class="csv-msg ok">投資信託：${st.funds.length}件を読みました（追加 ${ch.filter(c => c.status === 'new').length}・変わる ${ch.filter(c => c.status === 'update').length}）</div>`;
  if (ch.some(c => c.status === 'missing')) {
    html += `<p class="field-hint">「消す」は、アプリに入っている${escHtml(broker)}の投資信託のうち CSV に無いものです（解約したとみなします）。</p>`;
  }
  html += '<div class="sc-table-wrap"><table class="sc-table"><thead><tr><th>ファンド</th><th class="num-cell">今</th><th class="num-cell">取り込み後</th></tr></thead><tbody>';
  for (const c of [...ch].sort((a, b) => order[a.status] - order[b.status])) {
    const badge = c.status === 'missing' ? 'error' : c.status;
    html += `<tr class="sc-row sc-${c.status}"><td>${escHtml(c.name)}
      <span class="sc-note">${escHtml(FUND_ACCOUNT_LABELS[c.account] || c.account)}</span>
      <span class="sc-badge sc-b-${badge}">${label[c.status]}</span></td>
      <td class="num-cell">${cell(c.before)}</td><td class="num-cell">${c.status === 'missing' ? '—' : cell(c.after)}</td></tr>`;
  }
  return html + '</tbody></table></div>';
}

// ─── 証券会社の保有一覧 CSV ─────────────────────────────────────────────────────
// SBI証券・楽天証券から書き出した保有一覧を画面の中で読み、銘柄ごとの株数・平均取得単価・NISAかどうかにまとめる。
// どの内訳を置き換えるかはサーバーが決め、取り込む前に差分（dry_run）を見せる。

const BROKER_LABELS = { sbi: 'SBI証券', rakuten: '楽天証券' };
let stockCsvState = null;   // { items, skipped, foundHeader, changes }

// 株数・単価（小数あり）。空や「-」は null、読めないものは NaN
function parseNum(s) {
  const t = String(s ?? '').normalize('NFKC').replace(/[,\s円株口¥\\]/g, '');
  if (t === '' || /^-+$/.test(t)) return null;
  return /^[+-]?\d+(\.\d+)?$/.test(t) ? Number(t) : NaN;
}

function findCsvCol(cells, re, not) {
  return cells.findIndex(c => re.test(c) && !(not && not.test(c)));
}

// 見出しの行（コード・数量・取得単価のある行）を探し、その下の行を読む。
// SBI証券のように「特定預り」「NISA預り」などの区切りごとに見出しが繰り返される形にも合わせる。
function parseBrokerCsv(rows) {
  const lots = new Map();   // "code|nisa" → { code, is_nisa, shares, cost }
  const names = {};
  const skipped = [];
  const fundMap = new Map();  // "名前|口座" → { name, account, units, cost, nav }
  const addFund = (name, acctText, unitsS, avgS, navS) => {
    name = String(name || '').replace(/\s+/g, ' ').trim();
    const units = parseNum(unitsS), avg = parseNum(avgS), nav = parseNum(navS);
    if (!name || !/[^\d.,+\-\s]/.test(name)) return false;
    if (unitsS == null || units === null || Number.isNaN(units)) return false;   // 見出しや合計の行
    if (!Number.isInteger(units) || units <= 0 || !Number.isFinite(avg) || avg < 0 || !Number.isFinite(nav) || nav < 0) {
      skipped.push(`${name}（口数か単価が読めません）`); return true;
    }
    const account = fundAccountOf(acctText);
    const key = `${name}|${account}`;
    const cur = fundMap.get(key) || { name, account, units: 0, cost: 0, nav };
    cur.units += units; cur.cost += units * avg; cur.nav = nav;
    fundMap.set(key, cur);
    return true;
  };
  let cols = null, fcols = null, section = '';
  for (const r of rows) {
    const cells = r.map(c => c.normalize('NFKC').trim());
    // SBI証券の投資信託の見出し（ファンド名・数量・取得単価・現在値）
    const fName = findCsvCol(cells, /ファンド名/);
    if (fName >= 0) {
      fcols = { name: fName, units: findCsvCol(cells, /^数量$|保有数量|口数/), avg: findCsvCol(cells, /取得単価|平均取得/),
                nav: findCsvCol(cells, /^現在値$|基準価額/) };
      cols = null;
      continue;
    }
    if (fcols && fcols.units >= 0 && !/合計/.test(cells[0] || '')
        && addFund(cells[fcols.name], section, cells[fcols.units], cells[fcols.avg], cells[fcols.nav])) continue;
    // 楽天証券：種別が「投資信託」の行
    if (cols && cols.type >= 0 && /投資信託/.test(cells[cols.type] || '')) {
      addFund(cells[cols.name], cols.acct >= 0 ? cells[cols.acct] : section, cells[cols.sh], cells[cols.pr], cells[cols.nav]);
      continue;
    }
    const code = findCsvCol(cells, /コード|ティッカー/);
    const sh   = findCsvCol(cells, /数量|保有数|株数/, /注文|売却|単位/);
    const pr   = findCsvCol(cells, /取得単価|平均取得|取得価額|取得価格/, /金額|総額|合計/);
    if (code >= 0 && sh >= 0 && pr >= 0) {
      cols = { code, sh, pr, name: findCsvCol(cells, /^銘柄(名)?$|銘柄名/), acct: findCsvCol(cells, /口座|預り|預かり/),
               type: findCsvCol(cells, /^種別$/), nav: findCsvCol(cells, /^現在値$/) };
      fcols = null;
      continue;
    }
    const m = cols && (cells[cols.code] || '').match(/^([0-9]{3}[0-9A-Z])(?![0-9A-Za-z])\s*(.*)$/);
    if (!m) {
      const joined = cells.join(' ');
      if (/預り|預かり|口座|NISA|特定|一般/.test(joined)) section = joined;
      continue;
    }
    const acct = cols.acct >= 0 ? (cells[cols.acct] || '') : '';
    const where = acct || section;
    if (/信用/.test(where)) continue;   // 信用取引の建玉は保有株に入れない
    const name = ((cols.name >= 0 && cols.name !== cols.code ? cells[cols.name] : m[2]) || '').trim();
    const label = `${m[1]} ${name}`.trim();
    if (!/^\d{4}$/.test(m[1])) { skipped.push(`${label}（英字入りのコードは未対応）`); continue; }
    const shares = parseNum(cells[cols.sh]), price = parseNum(cells[cols.pr]);
    if (!Number.isInteger(shares) || shares <= 0 || !Number.isFinite(price) || price < 0) {
      skipped.push(`${label}（株数か単価が読めません）`); continue;
    }
    const nisa = /NISA/i.test(where) ? 1 : 0;
    const key = `${m[1]}|${nisa}`;
    const cur = lots.get(key) || { code: m[1], is_nisa: nisa, shares: 0, cost: 0 };
    cur.shares += shares;
    cur.cost   += shares * price;
    lots.set(key, cur);
    if (name && !names[m[1]]) names[m[1]] = name;
  }
  const items = new Map();
  for (const l of lots.values()) {
    if (!items.has(l.code)) items.set(l.code, { code: l.code, company_name: names[l.code] || '', lots: [] });
    items.get(l.code).lots.push({ current_shares: l.shares, is_nisa: l.is_nisa,
      avg_acquisition_price: Math.round(l.cost / l.shares * 100) / 100 });
  }
  const funds = [...fundMap.values()].map(x => ({ name: x.name, account: x.account, units: x.units,
    avg_cost: Math.round(x.cost / x.units * 100) / 100, nav: x.nav }));
  return { items: [...items.values()], funds, skipped, foundHeader: !!cols || funds.length > 0 };
}

// 投資信託の口座の種類（CSV の口座欄や区切りの見出しから）
function fundAccountOf(t) {
  t = String(t || '').normalize('NFKC');
  if (/旧/.test(t) && /つみたて/.test(t)) return 'old_tsumitate';
  if (/旧/.test(t) && /NISA/i.test(t)) return 'old_nisa';
  if (/つみたて/.test(t)) return 'tsumitate';
  if (/NISA|成長/i.test(t)) return 'growth';
  if (/一般/.test(t)) return 'ippan';
  return 'tokutei';
}

function guessBroker(rows) {
  const t = rows.slice(0, 40).flat().join(' ').normalize('NFKC');
  if (/楽天|ティッカー/.test(t)) return 'rakuten';
  if (/SBI|銘柄\(コード\)/.test(t)) return 'sbi';
  return null;
}

function openStockCsvModal() {
  stockCsvState = null;
  $('scFile').value = '';
  $('scPreview').innerHTML = '';
  $('scImportBtn').disabled = true;
  $('stockCsvModal').classList.add('open');
}
function closeStockCsvModal() { $('stockCsvModal').classList.remove('open'); stockCsvState = null; }
$('stockCsvBtn').addEventListener('click', openStockCsvModal);
$('scCancel').addEventListener('click', closeStockCsvModal);
$('stockCsvModal').addEventListener('click', e => { if (e.target === $('stockCsvModal')) closeStockCsvModal(); });

$('scFile').addEventListener('change', async () => {
  const file = $('scFile').files[0];
  if (!file) return;
  const rows = parseCsv(decodeCsv(await file.arrayBuffer()));
  const guess = guessBroker(rows);
  if (guess) $('scBroker').value = guess;
  stockCsvState = { ...parseBrokerCsv(rows), changes: null };
  previewStockCsv();
});
$('scBroker').addEventListener('change', () => { if (stockCsvState) previewStockCsv(); });

async function previewStockCsv() {
  const st = stockCsvState;
  const box = $('scPreview');
  $('scImportBtn').disabled = true;
  if (!st.items.length && !st.funds.length) {
    box.innerHTML = `<div class="csv-msg">${st.foundHeader
      ? '取り込める株・投資信託が見つかりませんでした。'
      : '見出しの行（銘柄コード・数量・取得単価）が見つかりませんでした。保有一覧（ポートフォリオ）の CSV か確かめてください。'}</div>`;
    return;
  }
  box.innerHTML = '<div class="csv-msg ok">確かめています…</div>';
  try {
    const broker = $('scBroker').value;
    const [res, fres] = await Promise.all([
      st.items.length ? API.post('/holdings/import', { broker, items: st.items, dry_run: true }) : { changes: [] },
      st.funds.length ? API.post('/funds/import', { broker, items: st.funds, dry_run: true }) : { changes: [] },
    ]);
    if (stockCsvState !== st) return;
    st.changes = res.changes;
    st.fundChanges = fres.changes;
    renderStockCsvPreview();
  } catch (err) {
    if (stockCsvState === st) box.innerHTML = `<div class="csv-msg">${escHtml(err.message)}</div>`;
  }
}

function renderStockCsvPreview() {
  const st = stockCsvState;
  const ch = st.changes;
  const broker = BROKER_LABELS[$('scBroker').value];
  const order = { new: 0, update: 1, error: 2, missing: 3, same: 4 };
  const label = { new: '追加', update: '変わる', same: '変わらない', missing: 'CSV にない', error: '取り込めない' };
  const count = k => ch.filter(c => c.status === k).length;
  const fmtLot = x => x && x.shares
    ? `${fmt(x.shares)}株<br>@${fmtUnitPrice(x.avg)}${x.nisa ? `<span class="sc-nisa">うちNISA ${fmt(x.nisa)}株</span>` : ''}`
    : '—';
  const rows = [...ch].sort((a, b) => order[a.status] - order[b.status] || a.code.localeCompare(b.code));
  let html = st.items.length
    ? `<div class="csv-msg ok">${escHtml(broker)}：${st.items.length}銘柄を読みました（追加 ${count('new')}・変わる ${count('update')}・変わらない ${count('same')}）</div>`
    : `<div class="csv-msg ok">${escHtml(broker)}：株はありませんでした</div>`;
  if (st.skipped.length) {
    html += `<div class="csv-msg">取り込まない行 ${st.skipped.length}件：${escHtml(st.skipped.slice(0, 5).join('、'))}${st.skipped.length > 5 ? ' ほか' : ''}</div>`;
  }
  html += `<p class="field-hint">「今」はアプリに入っている${escHtml(broker)}の分です（証券会社を付けていない手入力の分も含みます）。新しい銘柄は「長期」で追加されるので、恩株・配当優待は追加後に編集で分けてください。</p>`;
  if (count('missing')) {
    html += `<p class="field-hint">「CSV にない」は売った株か、別の証券会社で持っている株です。売った株だけ「消す」にチェックしてください。</p>`;
  }
  html += `<div class="sc-table-wrap"><table class="sc-table"><thead><tr><th>銘柄</th><th class="num-cell">今</th><th class="num-cell">取り込み後</th></tr></thead><tbody>`;
  for (const c of rows) {
    const notes = [];
    if (c.keep_cost) notes.push('恩株化：前からある株は単価を今のまま');
    if (c.others) notes.push(`別の証券会社の ${fmt(c.others)}株はそのまま`);
    if (c.message) notes.push(c.message);
    const after = c.status === 'missing'
      ? `<label class="sc-del"><input type="checkbox" class="sc-remove" data-code="${escHtml(c.code)}"> 消す</label>`
      : fmtLot(c.after);
    html += `<tr class="sc-row sc-${c.status}">
      <td><span class="sc-code">${escHtml(c.code)}</span> ${escHtml(c.company_name || '')}
        <span class="sc-badge sc-b-${c.status}">${label[c.status]}</span>
        ${notes.map(n => `<span class="sc-note">${escHtml(n)}</span>`).join('')}</td>
      <td class="num-cell">${fmtLot(c.before)}</td>
      <td class="num-cell">${after}</td></tr>`;
  }
  html += '</tbody></table></div>';
  html += fundCsvPreviewHtml(st, broker);
  $('scPreview').innerHTML = html;
  $('scImportBtn').disabled = !ch.some(c => c.status === 'new' || c.status === 'update' || c.status === 'missing')
    && !fundCsvChanged(st);
}

$('scImportBtn').addEventListener('click', async () => {
  const st = stockCsvState;
  if (!st?.changes) return;
  const brokerKey = $('scBroker').value;
  const remove_codes = [...document.querySelectorAll('#scPreview .sc-remove:checked')].map(i => i.dataset.code);
  const n = st.changes.filter(c => c.status === 'new' || c.status === 'update').length;
  const fundN = fundCsvChanged(st) ? st.funds.length : 0;
  if (n === 0 && remove_codes.length === 0 && fundN === 0) { alert('変わる銘柄がありません'); return; }
  const parts = [];
  if (n) parts.push(`${n}銘柄を追加・更新`);
  if (remove_codes.length) parts.push(`${remove_codes.length}銘柄の${BROKER_LABELS[brokerKey]}の分を消し`);
  if (fundN) parts.push(`投資信託を CSV の${fundN}件に置き換え`);
  if (!confirm(`${BROKER_LABELS[brokerKey]}の CSV の内容で、${parts.join('、')}ます。よろしいですか？`)) return;
  const btn = $('scImportBtn');
  btn.disabled = true;
  try {
    const res = (n || remove_codes.length)
      ? await API.post('/holdings/import', { broker: brokerKey, items: st.items, remove_codes })
      : { changes: [] };
    if (fundN) await API.post('/funds/import', { broker: brokerKey, items: st.funds });
    closeStockCsvModal();
    await Promise.all([reloadHoldings(), reloadFunds()]);
    const errs = res.changes.filter(c => c.status === 'error');
    alert(errs.length
      ? `取り込みました。次の銘柄は取り込めませんでした：\n${errs.map(c => `${c.code} ${c.message}`).join('\n')}`
      : '取り込みました。');
  } catch (err) {
    alert(err.message);
    btn.disabled = false;
  }
});

// ─── アプリとしてインストールできるようにする（Service Worker 登録）──────────

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

// ─── 初期化 ────────────────────────────────────────────────────────────────────

switchSection('home');
loadAll().catch(err => {
  $('tableBody').innerHTML = `<tr class="empty-row"><td colspan="14"><span class="empty-icon">⚠️</span>読み込み失敗: ${escHtml(err.message)}</td></tr>`;
  $('dashTotal').textContent = '読み込み失敗';
});
loadDashboardData().catch(err => {
  $('depList').innerHTML = `<div class="dep-empty">読み込み失敗: ${escHtml(err.message)}</div>`;
});

// ─── ログイン中の表示 ──────────────────────────────────────────────────────────
// ヘッダーの「ログイン中」を押すと、いつまで有効かを見せてからログアウトを確かめる。

let loginExpiresAt = null;

async function loadSession() {
  try {
    const s = await API.get('/session');
    loginExpiresAt = new Date(s.expires_at);
    const d = loginExpiresAt;
    document.getElementById('loginChip').title =
      `ログイン中（${d.getMonth() + 1}月${d.getDate()}日まで有効）。押すとログアウト`;
  } catch { /* 401 のときは API がログイン画面へ移す */ }
}
loadSession();

// 開いたままのアプリに戻ってきたときも、1日以上たっていればログインの期限を延ばす
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !loginExpiresAt) return;
  if (loginExpiresAt - Date.now() < 29 * 24 * 60 * 60 * 1000) loadSession();
});

document.getElementById('logoutForm').addEventListener('submit', e => {
  const d = loginExpiresAt;
  const until = d ? `\nこのログインは ${d.getMonth() + 1}月${d.getDate()}日 まで有効です。` : '';
  if (!confirm(`ログイン中です。${until}\n\nログアウトしますか？`)) e.preventDefault();
});

// ─── 自動売買（見るだけ）──────────────────────────────────────────────────────
// auto-trade から毎晩届くまとめを、数字のまま見せるだけの画面。
// - 売買のすすめは出さない。「候補」は実験で記録したもの、という言い方にする
// - 株価そのものは載せない（届く JSON にも入っていない）

const AT_LABELS = {
  DIV_UP: '増配', DIV_RESUME: '復配', DIV_DOWN: '減配', PERK_NEW: '優待新設', PERK_UP: '優待拡充',
  PERK_DOWN: '優待縮小', EARN_UP: '業績上方修正', EARN_DOWN: '業績下方修正', BUYBACK: '自社株買い', OTHER: 'その他',
};
const AT_VERSIONS = { ai: 'AI版', title: 'タイトル版' };
const AT_EXIT = { A: '買った日の終値', B: '翌朝の寄り付き', C: '翌日の終値' };
const AT_ENTRY = { limit: '指値（前日終値+5%）', market: '成行' };
let atData = null;
let atFilter = { version: 'all', status: 'all' };

// 5 桁のコードは末尾の 0 を落として 4 桁で見せる（例: 98370 → 9837、156A0 → 156A）
const atCode = c => (c && c.length === 5 && c.endsWith('0')) ? c.slice(0, 4) : (c || '');
const atLabels = ls => (ls || []).map(l => `<span class="at-tag">${escHtml(AT_LABELS[l] || l)}</span>`).join('');
const atNum = n => n == null ? '—' : Number(n).toLocaleString('ja-JP');
const atPct = (n, d = 1) => n == null ? '—' : (n * 100).toFixed(d) + '%';
const atDateTime = iso => {
  if (!iso) return '—';
  const d = new Date(iso);
  return isNaN(d) ? escHtml(iso) : `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};

// データが届いていればメニューを出す
async function checkAutotrade() {
  try {
    const kinds = await API.get('/autotrade');
    $('autotradeNavBtn').classList.toggle('hidden', !kinds.length);
  } catch { /* 出さないままにする */ }
}
checkAutotrade();

async function loadAutotrade() {
  const root = $('atRoot');
  try {
    const r = await API.get('/autotrade?kind=events');
    atData = { ...r.data, received_at: r.received_at };
    renderAutotrade();
  } catch (e) {
    root.innerHTML = `<section class="dash-card"><p class="dash-note">まだデータが届いていません。</p></section>`;
  }
}

function renderAutotrade() {
  const d = atData;
  if (!d) return;
  const t = d.totals || {};
  const vRow = (label, o) => `<tr><th>${label}</th><td>${atNum(o?.ai)}</td><td>${atNum(o?.title)}</td></tr>`;

  const days = [...(d.days || [])].reverse().map(x => `
    <tr><td>${escHtml(x.date)}</td><td>${atNum(x.disclosures)}</td><td>${atNum(x.ai_read)}</td>
    <td>${atNum(x.buy_labels?.ai)} / ${atNum(x.buy_labels?.title)}</td>
    <td>${atNum(x.candidates?.ai)} / ${atNum(x.candidates?.title)}</td></tr>`).join('');

  const c = d.comparison || {};
  const exList = list => (list || []).map(x => `
    <li><span class="at-meta">${escHtml(x.date)} ${escHtml(atCode(x.code))} ${escHtml(x.name)}</span>
    ${atLabels(x.labels)}<div class="at-title">${escHtml(x.title)}</div></li>`).join('') || '<li class="at-meta">なし</li>';

  const sr = d.skip_reasons || {};
  const reasons = [...new Set([...Object.keys(sr.ai || {}), ...Object.keys(sr.title || {})])]
    .sort((a, b) => ((sr.ai?.[b] || 0) + (sr.title?.[b] || 0)) - ((sr.ai?.[a] || 0) + (sr.title?.[a] || 0)))
    .map(k => `<tr><th>${escHtml(k)}</th><td>${atNum(sr.ai?.[k] ?? 0)}</td><td>${atNum(sr.title?.[k] ?? 0)}</td></tr>`).join('');

    $('atRoot').innerHTML = `
      <section class="dash-card at-disclaimer">
        <h2 class="dash-title">開示イベント（試験運用・模擬）</h2>
        <p>${escHtml(d.disclaimer || '')}</p>
        <p class="dash-note">実際の売買はしていません。AI が適時開示にラベルを付け、条件に合ったものを翌朝の「候補」として紙の上で記録した実験の集計です。</p>
        <dl class="at-info">
          <dt>期間</dt><dd>${escHtml(d.period?.start || '')} 〜 ${escHtml(d.period?.end || '')}</dd>
          <dt>株価があるのは</dt><dd>${escHtml(d.price_until || '—')} まで（無料のデータは約 12 週遅れ）</dd>
          <dt>作成</dt><dd>${atDateTime(d.generated_at)}</dd>
          <dt>受け取り</dt><dd>${atDateTime(d.received_at)}</dd>
        </dl>
      </section>

      <section class="dash-card">
        <h2 class="dash-title">合計（${atNum(t.days)} 日分）</h2>
        <div class="dash-kpis">
          <div class="dash-kpi"><span class="dash-kpi-label">開示</span><span class="dash-kpi-value">${atNum(t.disclosures)}</span></div>
          <div class="dash-kpi"><span class="dash-kpi-label">AI が読んだ</span><span class="dash-kpi-value">${atNum(t.ai_read)}</span></div>
          <div class="dash-kpi"><span class="dash-kpi-label">本文なし</span><span class="dash-kpi-value">${atNum(t.no_text)}</span></div>
        </div>
        <table class="at-table at-vs"><thead><tr><th></th><th>AI版</th><th>タイトル版</th></tr></thead><tbody>
          ${vRow('増配・優待などの該当', t.buy_labels)}
          ${vRow('記録した候補', t.candidates)}
        </tbody></table>
      </section>

      <section class="dash-card">
        <h2 class="dash-title">日ごとの件数</h2>
        <div class="at-scroll"><table class="at-table">
          <thead><tr><th>日付</th><th>開示</th><th>AI 読了</th><th>該当<br><small>AI / タイトル</small></th><th>候補<br><small>AI / タイトル</small></th></tr></thead>
          <tbody>${days}</tbody></table></div>
      </section>

      <section class="dash-card">
        <h2 class="dash-title">AI版とタイトル版の違い</h2>
        <div class="dash-kpis">
          <div class="dash-kpi"><span class="dash-kpi-label">両方が該当</span><span class="dash-kpi-value">${atNum(c.both)}</span></div>
          <div class="dash-kpi"><span class="dash-kpi-label">AI版だけ</span><span class="dash-kpi-value">${atNum(c.ai_only)}</span></div>
          <div class="dash-kpi"><span class="dash-kpi-label">タイトル版だけ</span><span class="dash-kpi-value">${atNum(c.title_only)}</span></div>
        </div>
        <details class="at-details"><summary>AI版だけが該当した例</summary><ul class="at-list">${exList(c.examples?.ai_only)}</ul></details>
        <details class="at-details"><summary>タイトル版だけが該当した例</summary><ul class="at-list">${exList(c.examples?.title_only)}</ul></details>
      </section>

      <section class="dash-card">
        <h2 class="dash-title">見送りの理由</h2>
        <table class="at-table at-vs"><thead><tr><th></th><th>AI版</th><th>タイトル版</th></tr></thead><tbody>${reasons}</tbody></table>
      </section>

      <section class="dash-card">
        <h2 class="dash-title">候補・見送りの記録（直近 60 日）</h2>
        <div class="at-filters" id="atFilters">
          ${[['version', 'all', 'すべて'], ['version', 'ai', 'AI版'], ['version', 'title', 'タイトル版']].map(atChip).join('')}
          <span class="at-sep"></span>
          ${[['status', 'all', 'すべて'], ['status', '候補', '候補'], ['status', '見送り', '見送り']].map(atChip).join('')}
        </div>
        <ul class="at-list at-orders" id="atOrders"></ul>
      </section>

      <section class="dash-card">
        <h2 class="dash-title">損益（模擬）</h2>
        ${atResultsHtml(d.results)}
      </section>`;
  renderAtOrders();
}

function atChip([key, val, label]) {
  return `<button type="button" class="month-filter-btn${atFilter[key] === val ? ' active' : ''}" data-key="${key}" data-val="${escHtml(val)}">${label}</button>`;
}

function renderAtOrders() {
  const list = (atData?.orders || []).filter(o =>
    (atFilter.version === 'all' || o.version === atFilter.version) &&
    (atFilter.status === 'all' || o.status === atFilter.status));
  list.sort((a, b) => (b.disclosure_date + b.time).localeCompare(a.disclosure_date + a.time));
  $('atOrders').innerHTML = list.map(o => `
    <li class="${o.status === '候補' ? 'at-cand' : 'at-skip'}">
      <div class="at-meta">
        <span class="at-status">${escHtml(o.status === '候補' ? '候補（記録）' : '見送り')}</span>
        ${escHtml(AT_VERSIONS[o.version] || o.version)} ・ 開示 ${escHtml(o.disclosure_date)} ${escHtml(o.time || '')}（${escHtml(o.session || '')}）・ 想定日（記録上） ${escHtml(o.planned_entry || '—')}
      </div>
      <div class="at-name">${escHtml(atCode(o.code))} ${escHtml(o.name)} ${atLabels(o.labels)}</div>
      <div class="at-title">${escHtml(o.title)}</div>
      <div class="at-meta">
        ${o.magnitude != null ? `変化の大きさ ${atPct(o.magnitude)} ・ ` : ''}確からしさ ${o.confidence != null ? Math.round(o.confidence * 100) + '%' : '—'}
        ${o.status === '見送り' && o.reason ? ` ・ 理由: ${escHtml(o.reason)}` : ''}
      </div>
      ${o.evidence ? `<div class="at-evidence">根拠: 「${escHtml(o.evidence)}」</div>` : ''}
    </li>`).join('') || '<li class="at-meta">該当なし</li>';
}

function atResultsHtml(r) {
  if (!r) return '<p class="dash-note">まだありません。</p>';
  if (r.status === '株価待ち' || (!r.live?.length && !r.retro?.length)) {
    return `<p class="at-wait">株価待ち（${atNum(r.waiting)} 件）</p>
      <p class="dash-note">無料で使える株価は約 12 週遅れのため、まだ集計できません。3 月ごろから、その晩に記録した分（本番の試験運用）と、後から振り返って記録した分を分けて出します。</p>`;
  }
  const table = (rows, title, note) => `
    <h3 class="at-sub">${title}</h3><p class="dash-note">${note}</p>
    ${rows?.length ? `<div class="at-scroll"><table class="at-table">
      <thead><tr><th>版</th><th>買い方</th><th>売る時点</th><th>候補</th><th>約定</th><th>勝ち</th><th>勝率</th><th>平均</th><th>平均損益</th><th>合計損益</th></tr></thead>
      <tbody>${rows.map(x => `<tr><td>${escHtml(AT_VERSIONS[x.version] || x.version)}</td><td>${escHtml(AT_ENTRY[x.entry_mode] || x.entry_mode)}</td>
        <td>${escHtml(AT_EXIT[x.exit_rule] || x.exit_rule)}</td><td>${atNum(x.candidates)}</td><td>${atNum(x.filled)}</td><td>${atNum(x.wins)}</td>
        <td>${atPct(x.win_rate, 0)}</td><td>${atPct(x.avg_return, 2)}</td><td>${x.avg_pnl == null ? '—' : fmtYen(x.avg_pnl)}</td><td>${x.total_pnl == null ? '—' : fmtYen(x.total_pnl)}</td></tr>`).join('')}
      </tbody></table></div>` : '<p class="dash-note">まだありません。</p>'}`;
  return table(r.live, '本番の試験運用（その晩に記録した分）', '100 株ずつ買ったと仮定した計算です。')
       + table(r.retro, '振り返り（後から記録した分）', '後から当てはめた計算なので、本番より良く見えやすい点に注意してください。');
}

$('atRoot').addEventListener('click', e => {
  const b = e.target.closest('#atFilters .month-filter-btn');
  if (!b) return;
  atFilter[b.dataset.key] = b.dataset.val;
  document.querySelectorAll(`#atFilters .month-filter-btn[data-key="${b.dataset.key}"]`)
    .forEach(x => x.classList.toggle('active', x === b));
  renderAtOrders();
});
