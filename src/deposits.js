/**
 * 預金（口座・明細）と、ダッシュボード用の総資産の記録の API。
 * 銀行とはつながず、手入力か、自分で書き出した CSV を画面で読んだ結果だけを受け取る。
 */

import { todayJst } from './benefit-expiry.js';

const BANKS = ['rakuten', 'dneobank', 'aeon', 'jrebank', 'other'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_IMPORT_ROWS = 5000;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
const err = (msg, status = 400) => json({ error: msg }, status);

const isYen = n => Number.isInteger(n) && Math.abs(n) < 1e13;

// 口座の一覧に、いちばん新しい残高と、その日付を付ける
// 同じ日に複数の明細があるときは、あとから入れたもの（id が大きいもの）を最新とみなす
const ACCOUNTS_SQL = `
  SELECT a.*,
    (SELECT e.balance FROM deposit_entries e WHERE e.account_id = a.id ORDER BY e.date DESC, e.id DESC LIMIT 1) AS balance,
    (SELECT e.date    FROM deposit_entries e WHERE e.account_id = a.id ORDER BY e.date DESC, e.id DESC LIMIT 1) AS balance_date,
    (SELECT COUNT(*)  FROM deposit_entries e WHERE e.account_id = a.id) AS entry_count
  FROM deposit_accounts a
  ORDER BY a.sort_order ASC, a.id ASC`;

function validateAccount(body) {
  const bank = String(body.bank ?? '');
  const name = String(body.name ?? '').trim().slice(0, 50);
  if (!BANKS.includes(bank)) return { error: '銀行を選んでください' };
  if (!name) return { error: '口座の名前を入れてください' };
  return { bank, name };
}

function validateEntry(e) {
  const date = String(e.date ?? '');
  if (!DATE_RE.test(date) || isNaN(Date.parse(date))) return { error: '日付が正しくありません' };
  const balance = Number(e.balance);
  if (!isYen(balance)) return { error: '残高は整数の円で入れてください' };
  let amount = null;
  if (e.amount !== null && e.amount !== undefined && e.amount !== '') {
    amount = Number(e.amount);
    if (!isYen(amount)) return { error: '入出金の金額が正しくありません' };
  }
  const description = String(e.description ?? '').trim().slice(0, 200);
  return { date, balance, amount, description };
}

export async function handleDepositApi(request, env, path) {
  const method = request.method;
  const DB = env.DB;

  // ── 口座 ─────────────────────────────────────────────────────────────────────
  if (path === '/api/deposit-accounts' && method === 'GET') {
    const { results } = await DB.prepare(ACCOUNTS_SQL).all();
    return json(results);
  }

  if (path === '/api/deposit-accounts' && method === 'POST') {
    const v = validateAccount(await request.json());
    if (v.error) return err(v.error);
    const max = await DB.prepare('SELECT COALESCE(MAX(sort_order), 0) AS m FROM deposit_accounts').first();
    const row = await DB.prepare(
      'INSERT INTO deposit_accounts (bank, name, sort_order) VALUES (?, ?, ?) RETURNING *'
    ).bind(v.bank, v.name, (max?.m ?? 0) + 1).first();
    return json(row, 201);
  }

  const accMatch = path.match(/^\/api\/deposit-accounts\/(\d+)$/);
  if (accMatch && method === 'PUT') {
    const id = Number(accMatch[1]);
    const cur = await DB.prepare('SELECT * FROM deposit_accounts WHERE id = ?').bind(id).first();
    if (!cur) return err('口座が見つかりません', 404);
    const body = await request.json();
    const v = validateAccount({ bank: body.bank ?? cur.bank, name: body.name ?? cur.name });
    if (v.error) return err(v.error);
    let mapping = cur.csv_mapping;
    if (body.csv_mapping !== undefined) {
      mapping = body.csv_mapping == null ? null : JSON.stringify(body.csv_mapping).slice(0, 2000);
    }
    const row = await DB.prepare(`
      UPDATE deposit_accounts SET bank = ?, name = ?, csv_mapping = ?, updated_at = datetime('now')
      WHERE id = ? RETURNING *`
    ).bind(v.bank, v.name, mapping, id).first();
    return json(row);
  }

  if (accMatch && method === 'DELETE') {
    const id = Number(accMatch[1]);
    // D1 は外部キーの連鎖削除が効かないことがあるので、明細も明示的に消す
    await DB.batch([
      DB.prepare('DELETE FROM deposit_entries WHERE account_id = ?').bind(id),
      DB.prepare('DELETE FROM deposit_accounts WHERE id = ?').bind(id),
    ]);
    return json({ success: true });
  }

  // ── 明細 ─────────────────────────────────────────────────────────────────────
  const entriesMatch = path.match(/^\/api\/deposit-accounts\/(\d+)\/entries$/);
  if (entriesMatch && method === 'GET') {
    const { results } = await DB.prepare(
      'SELECT * FROM deposit_entries WHERE account_id = ? ORDER BY date ASC, id ASC'
    ).bind(Number(entriesMatch[1])).all();
    return json(results);
  }

  // 手入力：その日の残高（入出金の金額はなし）
  if (entriesMatch && method === 'POST') {
    const accountId = Number(entriesMatch[1]);
    const acc = await DB.prepare('SELECT id FROM deposit_accounts WHERE id = ?').bind(accountId).first();
    if (!acc) return err('口座が見つかりません', 404);
    const v = validateEntry({ ...(await request.json()), amount: null });
    if (v.error) return err(v.error);
    const row = await DB.prepare(`
      INSERT INTO deposit_entries (account_id, date, amount, balance, description, source)
      VALUES (?, ?, NULL, ?, ?, 'manual') RETURNING *`
    ).bind(accountId, v.date, v.balance, v.description || '残高を手入力').first();
    return json(row, 201);
  }

  // CSV の取り込み：画面で読んだ明細をまとめて入れる。同じ明細は二重に入れない
  const importMatch = path.match(/^\/api\/deposit-accounts\/(\d+)\/import$/);
  if (importMatch && method === 'POST') {
    const accountId = Number(importMatch[1]);
    const acc = await DB.prepare('SELECT id FROM deposit_accounts WHERE id = ?').bind(accountId).first();
    if (!acc) return err('口座が見つかりません', 404);
    const body = await request.json();
    const rows = Array.isArray(body.entries) ? body.entries : [];
    if (!rows.length) return err('取り込む明細がありません');
    if (rows.length > MAX_IMPORT_ROWS) return err(`一度に取り込めるのは ${MAX_IMPORT_ROWS} 行までです`);
    const valid = [];
    for (let i = 0; i < rows.length; i++) {
      const v = validateEntry(rows[i]);
      if (v.error) return err(`${i + 1} 行目：${v.error}`);
      valid.push(v);
    }
    const stmt = DB.prepare(`
      INSERT OR IGNORE INTO deposit_entries (account_id, date, amount, balance, description, source)
      VALUES (?, ?, ?, ?, ?, 'csv')`);
    let inserted = 0;
    // 古い順に入れる（同じ日の中の順番を id で保つため）
    for (let i = 0; i < valid.length; i += 100) {
      const chunk = valid.slice(i, i + 100).map(v =>
        stmt.bind(accountId, v.date, v.amount, v.balance, v.description));
      const res = await DB.batch(chunk);
      inserted += res.reduce((s, r) => s + (r.meta?.changes ?? 0), 0);
    }
    if (body.csv_mapping) {
      await DB.prepare("UPDATE deposit_accounts SET csv_mapping = ?, updated_at = datetime('now') WHERE id = ?")
        .bind(JSON.stringify(body.csv_mapping).slice(0, 2000), accountId).run();
    }
    return json({ inserted, skipped: valid.length - inserted });
  }

  const entryMatch = path.match(/^\/api\/deposit-entries\/(\d+)$/);
  if (entryMatch && method === 'DELETE') {
    await DB.prepare('DELETE FROM deposit_entries WHERE id = ?').bind(Number(entryMatch[1])).run();
    return json({ success: true });
  }

  // ── 総資産の記録（ダッシュボードの推移）──────────────────────────────────────
  if (path === '/api/snapshots' && method === 'GET') {
    const { results } = await DB.prepare(
      'SELECT date, stock_value, stock_cost, deposit_value, fund_value, fund_cost, detail FROM asset_snapshots ORDER BY date ASC'
    ).all();
    return json(results);
  }

  // 今日（日本時間）の値を書く。同じ日は上書き
  if (path === '/api/snapshots' && method === 'POST') {
    const body = await request.json();
    const stock_value = Math.round(Number(body.stock_value));
    const stock_cost = Math.round(Number(body.stock_cost ?? 0));
    const deposit_value = Math.round(Number(body.deposit_value));
    const fund_value = Math.round(Number(body.fund_value ?? 0));
    const fund_cost = Math.round(Number(body.fund_cost ?? 0));
    if (![stock_value, stock_cost, deposit_value, fund_value, fund_cost].every(isYen)) return err('金額が正しくありません');
    const detail = JSON.stringify(body.detail ?? {}).slice(0, 4000);
    const date = todayJst();
    await DB.prepare(`
      INSERT INTO asset_snapshots (date, stock_value, stock_cost, deposit_value, fund_value, fund_cost, detail)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(date) DO UPDATE SET stock_value = excluded.stock_value, stock_cost = excluded.stock_cost,
        deposit_value = excluded.deposit_value, fund_value = excluded.fund_value, fund_cost = excluded.fund_cost,
        detail = excluded.detail, updated_at = datetime('now')`
    ).bind(date, stock_value, stock_cost, deposit_value, fund_value, fund_cost, detail).run();
    return json({ date });
  }

  return null;
}
