/**
 * 配当・優待目的の株が取得単価を上回ったときの LINE 通知
 *
 * 目的が「配当・優待」の保有分（銘柄の目的が配当・優待の分と、別の銘柄の内訳で
 * 配当・優待に分けた分）について、株価が平均取得単価以上になったら知らせる。
 * 恩株売値の到達チェックと同じ Cron Trigger（取引時間中 30 分ごと）から呼ばれる。
 * 手数料は含めない。売るかどうかの判断はしない（事実だけを伝える）。
 */

import { sendLine } from './onkabu-notify.js';

// 同じ銘柄を再通知しない期間（株価が取得単価の前後を行き来しても通知が連発しないように）
const RENOTIFY_INTERVAL_MS = 20 * 60 * 60 * 1000;

/** 保有 1 行のうち、目的が配当・優待の分（app.js の内訳の分け方と同じ：内訳に目的が無ければ銘柄の目的） */
export function incomePart(row) {
  let lots = [];
  try { lots = JSON.parse(row.lots || '[]'); } catch {}
  if (!Array.isArray(lots)) return null;
  const mine = lots.filter(l => (l.purpose || row.purpose) === 'income'
                              && (l.current_shares | 0) > 0 && (+l.avg_acquisition_price || 0) > 0);
  const shares = mine.reduce((s, l) => s + (l.current_shares | 0), 0);
  if (!shares) return null;
  const cost = mine.reduce((s, l) => s + (l.current_shares | 0) * (+l.avg_acquisition_price), 0);
  return { shares, avgPrice: cost / shares };
}

const yen = n => `${(Math.round(n * 10) / 10).toLocaleString('ja-JP')}円`;

export function buildIncomeMessage(items, appUrl) {
  const lines = ['【配当・優待の株が取得単価を上回りました】'];
  for (const it of items) {
    lines.push(
      '',
      `${it.code} ${it.name || ''}`.trim(),
      `株価 ${yen(it.price)} ／ 平均取得単価 ${yen(it.avgPrice)}（+${yen(it.diff)}）`,
      `対象 ${it.shares.toLocaleString('ja-JP')}株・含み益 約${Math.round(it.diff * it.shares).toLocaleString('ja-JP')}円（手数料・税は含まず）`,
    );
  }
  lines.push('', '※ 株価は自動取得した値です。売却前にご自身で確認してください。');
  if (appUrl) lines.push(appUrl);
  return lines.join('\n');
}

/**
 * @param env  Worker の env（DB, LINE_*, APP_URL）
 * @param deps { fetchPrice(code) => number|null, fetchName(code) => string|null }
 * @param now  現在時刻（テスト用）
 */
export async function runIncomeCheck(env, deps, now = new Date()) {
  const { results: rows } = await env.DB.prepare('SELECT * FROM holdings').all();
  const { results: states } = await env.DB.prepare('SELECT * FROM income_notify_state').all();
  const stateOf = Object.fromEntries(states.map(s => [s.code, s]));

  const targets = rows.map(r => ({ code: r.code, part: incomePart(r) })).filter(t => t.part);
  const summary = { checked: 0, ready: [], notified: [], priceUnavailable: [], lineError: null };
  const toNotify = [];
  const writes = [];
  const nowIso = now.toISOString();

  for (const { code, part } of targets) {
    const price = await deps.fetchPrice(code).catch(() => null);
    if (price == null) { summary.priceUnavailable.push(code); continue; }
    summary.checked++;

    const diff = price - part.avgPrice;
    const ready = diff >= 0;
    if (ready) summary.ready.push(code);

    const prev = stateOf[code];
    const lastNotified = prev?.notified_at ? Date.parse(prev.notified_at) : 0;
    const shouldNotify = ready && !prev?.ready && (now.getTime() - lastNotified >= RENOTIFY_INTERVAL_MS);
    if (shouldNotify) toNotify.push({ code, price, avgPrice: part.avgPrice, diff, shares: part.shares });
    writes.push({ code, ready: ready ? 1 : 0, price, diff, notifiedAt: prev?.notified_at ?? null, notify: shouldNotify });
  }

  // 通知（まとめて 1 通）。送れなかったら「通知済み」にしない → 次回また試す
  let sent = false;
  if (toNotify.length) {
    for (const it of toNotify) it.name = await deps.fetchName(it.code).catch(() => null);
    try {
      await sendLine(env, buildIncomeMessage(toNotify, env.APP_URL));
      sent = true;
      summary.notified = toNotify.map(it => it.code);
    } catch (e) {
      summary.lineError = e.message;
    }
  }

  const stmts = writes.map(w => {
    const ready = (w.notify && !sent) ? 0 : w.ready;
    const notifiedAt = (w.notify && sent) ? nowIso : w.notifiedAt;
    return env.DB.prepare(`
      INSERT INTO income_notify_state (code, ready, last_price, last_diff, notified_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(code) DO UPDATE SET
        ready = excluded.ready, last_price = excluded.last_price, last_diff = excluded.last_diff,
        notified_at = excluded.notified_at, updated_at = excluded.updated_at
    `).bind(w.code, ready, w.price, w.diff, notifiedAt, nowIso);
  });
  // 配当・優待の分が無くなった銘柄の状態は消す
  const codes = targets.map(t => t.code);
  stmts.push(codes.length
    ? env.DB.prepare(`DELETE FROM income_notify_state WHERE code NOT IN (${codes.map(() => '?').join(',')})`).bind(...codes)
    : env.DB.prepare('DELETE FROM income_notify_state'));
  await env.DB.batch(stmts);

  return summary;
}
