#!/usr/bin/env node
// 在一起（Together）0.3.0 · 备份导出（去位置化 SQLite 快照；零 npm 依赖）
//
// 用途：deploy/together-backup.sh 与 server/test-restore.mjs 共用的导出实现（同一份语义，避免两处漂移）。
//   node server/backup-export.mjs <srcDb> <dstDb>
// 语义（PLAN §5 / 契约 §3 备份约束）：
//  - 从源库只读 SELECT，写入一个**全新**的 SQLite 快照（不复制原始 DB 文件；归档目录永不出现含位置的原始副本）。
//  - 去位置化：members.lat/lng/accuracy/address/loc_ts/updated_at 一律置 NULL；`sms_codes` 不导出（0 行）。
//  - 保留（恢复登录/配对必需）：accounts（含手机号）、sessions（token_hash/account_id/时间/过期，**ua 置 NULL 不导出**）、
//    couples、members 的配对/昵称/共享/last_seen_at/AI 开关/token_hash（legacy 旧 token 恢复后仍有效）。
//  - 0.3.0 复核整改（safety B-5）：备份不带会话 User-Agent（ua 非登录必需；只留 token_hash/account_id/时间/expiry）。
//  - 不打印手机号/验证码/token；只输出计数摘要（stdout 一行 JSON）。
// 退出码：0 成功；2 源库不存在/参数错；3 回检失败（快照仍含位置或完整性异常）；1 其他错误。
import { DatabaseSync } from 'node:sqlite';
import { chmodSync, existsSync, unlinkSync } from 'node:fs';
import { SCHEMA_SQL } from './db.mjs';

function die(code, msg) {
  console.error(`[backup-export] ${msg}`);
  process.exit(code);
}
function safeUnlink(p) {
  for (const f of [p, `${p}-wal`, `${p}-shm`, `${p}-journal`]) { try { if (existsSync(f)) unlinkSync(f); } catch {} }
}

const [srcDb, dstDb] = process.argv.slice(2);
if (!srcDb || !dstDb) die(2, 'usage: node backup-export.mjs <srcDb> <dstDb>');
if (!existsSync(srcDb)) die(2, 'source db missing');
if (existsSync(dstDb)) die(2, 'destination already exists');

let src = null;
let dst = null;
try {
  src = new DatabaseSync(srcDb);
  src.exec('PRAGMA busy_timeout = 5000');
  // 只读源库：任何写入都视为 bug（查询仅 SELECT；不修改源库数据）
  src.exec('PRAGMA query_only = ON');

  const accounts = src.prepare('SELECT id, phone, created_at, last_login_at, status FROM accounts ORDER BY created_at ASC, id ASC').all();
  // 去 UA（safety B-5）：会话记录只带 token_hash/account_id/时间/过期，不导出 User-Agent
  const sessions = src.prepare('SELECT token_hash, account_id, created_at, last_used_at, expires_at, NULL AS ua FROM sessions ORDER BY created_at ASC, token_hash ASC').all();
  const couples = src.prepare('SELECT id, code, code_expires_at, created_at, joined_at FROM couples ORDER BY created_at ASC, id ASC').all();
  const members = src.prepare(`SELECT id, couple_id, role, account_id, device_id, name, sharing, last_seen_at,
      analysis_on, analysis_allow, token_hash, token_kind, created_at
    FROM members ORDER BY created_at ASC, id ASC`).all();
  const meta = src.prepare('SELECT key, value FROM meta').all();
  const srcSms = src.prepare('SELECT COUNT(*) AS n FROM sms_codes').get().n;
  const strippedMembers = src.prepare(`SELECT COUNT(*) AS n FROM members
    WHERE lat IS NOT NULL OR lng IS NOT NULL OR accuracy IS NOT NULL OR address IS NOT NULL OR loc_ts IS NOT NULL OR updated_at IS NOT NULL`).get().n;

  // 目标：全新 SQLite（默认 rollback journal，单文件自包含，不产生 -wal/-shm 随归档）
  dst = new DatabaseSync(dstDb);
  dst.exec(SCHEMA_SQL);
  dst.exec('BEGIN IMMEDIATE');
  try {
    const insMeta = dst.prepare('INSERT INTO meta(key, value) VALUES (?, ?)');
    for (const r of meta) insMeta.run(r.key, r.value);
    const insAcc = dst.prepare('INSERT INTO accounts(id, phone, created_at, last_login_at, status) VALUES (?,?,?,?,?)');
    for (const r of accounts) insAcc.run(r.id, r.phone, r.created_at, r.last_login_at ?? null, r.status);
    // ua 固定写 NULL（不把源库 UA 带入快照）
    const insSess = dst.prepare('INSERT INTO sessions(token_hash, account_id, created_at, last_used_at, expires_at, ua) VALUES (?,?,?,?,?,NULL)');
    for (const r of sessions) insSess.run(r.token_hash, r.account_id, r.created_at, r.last_used_at, r.expires_at);
    const insCouple = dst.prepare('INSERT INTO couples(id, code, code_expires_at, created_at, joined_at) VALUES (?,?,?,?,?)');
    for (const r of couples) insCouple.run(r.id, r.code, r.code_expires_at ?? null, r.created_at, r.joined_at ?? null);
    // 去位置化：lat/lng/accuracy/address/loc_ts/updated_at 一律 NULL（不写入快照）
    const insMember = dst.prepare(`INSERT INTO members(id, couple_id, role, account_id, device_id, name, sharing, last_seen_at, updated_at,
        lat, lng, accuracy, address, loc_ts, analysis_on, analysis_allow, token_hash, token_kind, created_at)
      VALUES (?,?,?,?,?,?,?,?,NULL,NULL,NULL,NULL,NULL,NULL,?,?,?,?,?)`);
    for (const r of members) {
      insMember.run(r.id, r.couple_id, r.role, r.account_id ?? null, r.device_id ?? null, r.name, r.sharing ?? 0, r.last_seen_at ?? null,
        r.analysis_on ?? 0, r.analysis_allow ?? 0, r.token_hash ?? null, r.token_kind || 'legacy', r.created_at);
    }
    // sms_codes：不导出（保持 0 行）
    dst.exec('COMMIT');
  } catch (e) {
    try { dst.exec('ROLLBACK'); } catch {}
    throw e;
  }

  // 回检 1：完整性
  const ic = dst.prepare('PRAGMA integrity_check').all();
  if (!(ic.length === 1 && ic[0].integrity_check === 'ok')) die(3, 'integrity_check failed on snapshot');
  // 回检 2：快照不得含任何位置/地址/位置时间/updated_at
  const leak = dst.prepare(`SELECT COUNT(*) AS n FROM members
    WHERE lat IS NOT NULL OR lng IS NOT NULL OR accuracy IS NOT NULL OR address IS NOT NULL OR loc_ts IS NOT NULL OR updated_at IS NOT NULL`).get().n;
  if (leak !== 0) die(3, `sanitize failed: ${leak} member rows still carry location fields`);
  // 回检 3：sms_codes 必须为空
  const dstSms = dst.prepare('SELECT COUNT(*) AS n FROM sms_codes').get().n;
  if (dstSms !== 0) die(3, 'sanitize failed: sms_codes exported');
  // 回检 4：行数一致（accounts/sessions/couples/members）
  const cnt = (db, t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
  const checks = [
    ['accounts', cnt(src, 'accounts'), cnt(dst, 'accounts')],
    ['sessions', cnt(src, 'sessions'), cnt(dst, 'sessions')],
    ['couples', cnt(src, 'couples'), cnt(dst, 'couples')],
    ['members', cnt(src, 'members'), cnt(dst, 'members')],
  ];
  for (const [t, a, b] of checks) if (a !== b) die(3, `row count mismatch on ${t}: src=${a} dst=${b}`);
  // 回检 5：会话 UA 不得进入快照（safety B-5）
  const uaLeak = dst.prepare('SELECT COUNT(*) AS n FROM sessions WHERE ua IS NOT NULL').get().n;
  if (uaLeak !== 0) die(3, `sanitize failed: ${uaLeak} session rows still carry ua`);
  // 回检 6：token_hash 保留（sessions + legacy members）；账号手机号保留
  const legacyWithToken = dst.prepare("SELECT COUNT(*) AS n FROM members WHERE token_kind = 'legacy' AND token_hash IS NOT NULL").get().n;
  const legacyMembers = dst.prepare("SELECT COUNT(*) AS n FROM members WHERE token_kind = 'legacy'").get().n;
  const srcUa = src.prepare('SELECT COUNT(*) AS n FROM sessions WHERE ua IS NOT NULL').get().n;

  try { dst.close(); } catch {}
  dst = null;
  try { src.close(); } catch {}
  src = null;
  try { chmodSync(dstDb, 0o600); } catch {}

  const summary = {
    ok: true,
    accounts: accounts.length,
    sessions: sessions.length,
    couples: couples.length,
    members: members.length,
    legacyMembers,
    legacyWithToken,
    strippedMembers,
    uaStripped: srcUa,
    smsCodesExcluded: srcSms,
    note: 'members.lat/lng/accuracy/address/loc_ts/updated_at = NULL; sessions.ua = NULL; sms_codes excluded; accounts.phone + token hashes kept',
  };
  process.stdout.write(JSON.stringify(summary));
  process.exit(0);
} catch (e) {
  try { if (dst) dst.close(); } catch {}
  try { if (src) src.close(); } catch {}
  safeUnlink(dstDb);
  die(1, `export failed: ${String(e?.message || e).slice(0, 200)}`);
}
