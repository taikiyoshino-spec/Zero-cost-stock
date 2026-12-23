/**
 * 投資信託の保有の API。
 * 証券会社とはつながず、手入力か、自分で書き出した保有一覧 CSV を画面で読んだ結果だけを受け取る。
 * 基準価額・取得単価は 1 万口あたりの円で持つ。
 */

import { todayJst } from './benefit-expiry.js';

const BROKERS = ['sbi', 'rakuten'];
export const FUND_ACCOUNTS = ['tsumitate', 'growth', 'old_tsumitate', 'old_nisa', 'tokutei', 'ippan'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
}
const err = (msg, status = 400) => json({ error: msg }, status);

const price = v => (v === null || v === undefined || v === '') ? null : Number(v);
const okPrice = n => n === null || (Number.isFinite(n) && n >= 0 && n < 1e9);

/** 1 件分を確かめる。エラーなら { error } */
function validateFund(b, { requireNav = false } = {}) {
  const name = String(b?.name ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim().slice(0, 120);
  const account = String(b?.account ?? 'tokutei');
  const broker = b?.broker ? String(b.broker) : null;
  const units = Number(b?.units);
  const avg_cost = Number(b?.avg_cost ?? 0);
  const nav = price(b?.nav);
  const nav_date = b?.nav_date ? String(b.nav_date) : null;
  if (!name) return { error: 'ファンド名を入れてください' };
  if (!FUND_ACCOUNTS.includes(account)) return { error: `口座の種類が正しくありません: ${name}` };
  if (broker !== null && !BROKERS.includes(broker)) return { error: '証券会社の指定が正しくありません' };
  if (!Number.isInteger(units) || units <= 0 || units > 1e12) return { error: `口数が正しくありません: ${name}` };
  if (!okPrice(avg_cost) || !okPrice(nav)) return { error: `単価が正しくありません: ${name}` };
  if (requireNav && nav === null) return { error: `基準価額がありません: ${name}` };
  if (nav_date !== null && !DATE_RE.test(nav_date)) return { error: '日付が正しくありません' };
  return { name, account, broker, units, avg_cost, nav, nav_date };
}

const keyOf = f => `${f.name}|${f.account}`;
const same = (a, b) => a.units === b.units && Math.abs(a.avg_cost - b.avg_cost) < 0.005
  && Math.abs((a.nav ?? -1) - (b.nav ?? -1)) < 0.005;
const brief = f => f && { units: f.units, avg_cost: f.avg_cost, nav: f.nav };

/**
 * 証券会社の保有一覧で、その証券会社の投資信託を置き換える。
 * 証券会社が付いていない（手入力の）ものと、別の証券会社のものはそのまま残す。
 * CSV にないものは消す（売った・全部解約した、とみなす）。dry_run なら差分だけ返す。
 */
async function importFunds(body, DB) {
  const broker = String(body?.broker ?? '');
  if (!BROKERS.includes(broker)) return err('証券会社の指定が正しくありません');
  const items = Array.isArray(body.items) ? body.items : [];
  if (items.length > 200) return err('ファンドが多すぎます（200件まで）');
  const date = todayJst();
  const incoming = new Map();
  for (const it of items) {
    const v = validateFund({ ...it, broker, nav_date: date }, { requireNav: true });
    if (v.error) return err(v.error);
    if (incoming.has(keyOf(v))) return err(`同じファンドが2回あります: ${v.name}`);
    incoming.set(keyOf(v), v);
  }

  const { results: rows } = await DB.prepare('SELECT * FROM funds WHERE broker = ?').bind(broker).all();
  const changes = [], stmts = [];
  for (const r of rows) {
    const inc = incoming.get(keyOf(r));
    if (!inc) {
      changes.push({ status: 'missing', name: r.name, account: r.account, before: brief(r) });
      stmts.push(DB.prepare('DELETE FROM funds WHERE id = ?').bind(r.id));
      continue;
    }
    incoming.delete(keyOf(r));
    changes.push({ status: same(r, inc) ? 'same' : 'update', name: r.name, account: r.account, before: brief(r), after: brief(inc) });
    stmts.push(DB.prepare(`UPDATE funds SET units = ?, avg_cost = ?, nav = ?, nav_date = ?, updated_at = datetime('now') WHERE id = ?`)
      .bind(inc.units, inc.avg_cost, inc.nav, inc.nav_date, r.id));
  }
  for (const v of incoming.values()) {
    changes.push({ status: 'new', name: v.name, account: v.account, after: brief(v) });
    stmts.push(DB.prepare('INSERT INTO funds (broker, name, account, units, avg_cost, nav, nav_date) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .bind(broker, v.name, v.account, v.units, v.avg_cost, v.nav, v.nav_date));
  }
  if (!body.dry_run && stmts.length) await DB.batch(stmts);
  return json({ changes, dry_run: !!body.dry_run });
}

/** /api/funds 以下。該当しなければ null */
export async function handleFundApi(request, env, path) {
  const { DB } = env;
  const method = request.method;

  if (path === '/api/funds' && method === 'GET') {
    const { results } = await DB.prepare('SELECT * FROM funds ORDER BY broker IS NULL, broker, account, name').all();
    return json(results);
  }
  if (path === '/api/funds' && method === 'POST') {
    const v = validateFund(await request.json());
    if (v.error) return err(v.error);
    const r = await DB.prepare('INSERT INTO funds (broker, name, account, units, avg_cost, nav, nav_date) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id')
      .bind(v.broker, v.name, v.account, v.units, v.avg_cost, v.nav, v.nav_date).first();
    return json({ id: r.id }, 201);
  }
  if (path === '/api/funds/import' && method === 'POST') {
    return importFunds(await request.json(), DB);
  }
  const m = path.match(/^\/api\/funds\/(\d+)$/);
  if (m && method === 'PUT') {
    const v = validateFund(await request.json());
    if (v.error) return err(v.error);
    const r = await DB.prepare(`UPDATE funds SET broker = ?, name = ?, account = ?, units = ?, avg_cost = ?, nav = ?, nav_date = ?,
      updated_at = datetime('now') WHERE id = ?`)
      .bind(v.broker, v.name, v.account, v.units, v.avg_cost, v.nav, v.nav_date, Number(m[1])).run();
    if (!r.meta.changes) return err('見つかりません', 404);
    return json({ success: true });
  }
  if (m && method === 'DELETE') {
    await DB.prepare('DELETE FROM funds WHERE id = ?').bind(Number(m[1])).run();
    return json({ success: true });
  }
  return null;
}
