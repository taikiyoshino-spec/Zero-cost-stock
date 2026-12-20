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

function createLotRow(lot = {}) {
  const isNisa = (lot.is_nisa ?? 1) !== 0;
  const div = document.createElement('div');
  div.className = 'lot-row';
  div.innerHTML = `
    <button type="button" class="lot-nisa-chip" data-nisa="${isNisa ? 1 : 0}">${isNisa ? 'NISA' : '非NISA'}</button>
    <input type="number" class="lot-shares-input" placeholder="保有数" min="0" step="100" value="${lot.current_shares || ''}">
    <span class="lot-unit">株</span>
    <input type="number" class="lot-avg-input" placeholder="均価" min="0" step="0.01" value="${lot.avg_acquisition_price || ''}">
    <span class="lot-unit">円</span>
    <button type="button" class="btn-icon danger lot-remove-btn" title="削除">−</button>`;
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
let currentWatchTab = 'all';
let scraped         = {};
const loading       = new Set();
let drawerContext   = null;

// ─── DOM 参照 ──────────────────────────────────────────────────────────────────

const $ = id => document.getElementById(id);

/// ─── タブ切り替え ──────────────────────────────────────────────────────────────

const PANELS = {
  consider: { purchase: 'tab-purchase', watch: 'tab-watch' },
  assets:   { all: 'tab-holdings', waiting: 'tab-waiting', achieved: 'tab-achieved', income: 'tab-income' },
};
const ADD_LABELS = {
  consider: { purchase: '銘柄追加', watch: 'ウォッチ追加' },
  assets:   { all: '保有株追加', waiting: '保有株追加', achieved: '保有株追加', income: '保有株追加' },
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
  const hasTabs = section !== 'yuutai';
  $('tabNav').classList.toggle('hidden', !hasTabs);
  document.querySelector('.sub-bar').classList.toggle('hidden', !hasTabs);
  if (hasTabs) {
    switchTab(currentTabOf(section));
  } else {
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.add('hidden'));
    $('tab-benefit').classList.remove('hidden');
    $('addBtn').querySelector('.label').textContent = '優待追加';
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

// 恩株化の評価額・配当にかける率（非NISA分は税引後で見る）
function achievedTaxMult(h) {
  const lots = getLots(h);
  const total = lots.reduce((s, l) => s + (l.current_shares | 0), 0);
  const nonNisa = lots.filter(l => (l.is_nisa ?? 1) === 0).reduce((s, l) => s + (l.current_shares | 0), 0);
  return total > 0 ? 1 - (nonNisa / total) * TAX_RATE : 1;
}

function deriveLists() {
  waitingStocks  = holdings.filter(h => h.purpose === 'onkabu' && h.onkabu_stage === 'waiting');
  achievedStocks = holdings.filter(h => h.purpose === 'onkabu' && h.onkabu_stage === 'achieved')
    .map(h => ({ ...h, current_shares: h.shares }));
  stocks = purchaseRaw.map(p => {
    const h = holdingByCode(p.code);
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

async function fetchScraped(code, force = false) {
  if (!force) {
    const cached = Cache.get(code);
    if (cached) { scraped[code] = cached; renderBoth(); return; }
  }
  loading.add(code);
  renderBoth();
  try {
    const data = await API.get(`/stock-data/${code}`);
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

function renderBoth() { renderPurchase(); renderWaiting(); renderAchieved(); renderBenefits(); renderWatchlist(); renderHoldings(); renderIncome(); renderFetchIssues(); }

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
  for (const { code } of collectFetchIssues()) { Cache.clear(code); fetchScraped(code, true); }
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
  const lots = getLots(holdingByCode(code));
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
  const existingLots = getLots(h);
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
              on_kabu_shares: stock.on_kabu_shares, lots: moveLots },
    removePurchaseId: stock.id,
  });
}

// 恩株待ち → 恩株化：恩株数だけ残して売った状態にする（取得単価は 0＝元本回収済み）
async function moveToAchieved(h) {
  const lots = getLots(h);
  const is_nisa = lots.some(l => (l.is_nisa ?? 1) === 0) ? 0 : 1;
  const keep = h.on_kabu_shares | 0;
  if (keep <= 0) { alert('恩株数が入っていません。編集で恩株数を入れてください'); return; }
  if (!confirm(`売却して ${fmt(keep)}株だけ残した状態にします。\n取得単価は0円（元本回収済み）になります。よろしいですか？`)) return;
  try {
    await API.put(`/holdings/${h.id}`, {
      onkabu_stage: 'achieved',
      lots: [{ current_shares: keep, avg_acquisition_price: 0, is_nisa }],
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
  const targets = currentSection === 'consider'
    ? (currentConsiderTab === 'watch' ? watchCandidates() : stocks)
    : ({ all: holdings, waiting: waitingStocks, achieved: achievedStocks,
         income: holdings.filter(h => h.purpose === 'income') }[currentAssetsTab]);
  for (const s of targets) { Cache.clear(s.code); fetchScraped(s.code, true); }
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
    fetchScraped(code, true);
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
  if (e.key === 'Escape') { closeModal(); closeBenefitModal(); closeWatchModal(); closeHoldingModal(); closeDrawer(); }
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
    tr.innerHTML = `${c.code}${c.name.replace('</span></td>', `</span>${purposeBadgeHtml(h)}</td>`)}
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
  const list = holdings.filter(h => h.purpose === 'income');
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
      { label: '目的',         value: purposeBadgeHtml(h) },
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
  (lots.length ? lots : [{}]).forEach(l => box.appendChild(createLotRow(l)));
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
$('hAddLotBtn').addEventListener('click', () => $('hLotsContainer').appendChild(createLotRow()));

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
                is_nisa: parseInt(row.querySelector('.lot-nisa-chip').dataset.nisa) });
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

// ─── アプリとしてインストールできるようにする（Service Worker 登録）──────────

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}

// ─── 初期化 ────────────────────────────────────────────────────────────────────

loadAll().catch(err => {
  $('tableBody').innerHTML = `<tr class="empty-row"><td colspan="14"><span class="empty-icon">⚠️</span>読み込み失敗: ${escHtml(err.message)}</td></tr>`;
});

// ─── ログイン中の表示 ──────────────────────────────────────────────────────────
// ヘッダーの「ログイン中」を押すと、いつまで有効かを見せてからログアウトを確かめる。

let loginExpiresAt = null;

(async function loadSession() {
  try {
    const s = await API.get('/session');
    loginExpiresAt = new Date(s.expires_at);
    const d = loginExpiresAt;
    document.getElementById('loginChip').title =
      `ログイン中（${d.getMonth() + 1}月${d.getDate()}日まで有効）。押すとログアウト`;
  } catch { /* 401 のときは API がログイン画面へ移す */ }
})();

document.getElementById('logoutForm').addEventListener('submit', e => {
  const d = loginExpiresAt;
  const until = d ? `\nこのログインは ${d.getMonth() + 1}月${d.getDate()}日 まで有効です。` : '';
  if (!confirm(`ログイン中です。${until}\n\nログアウトしますか？`)) e.preventDefault();
});
