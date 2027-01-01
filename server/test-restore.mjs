// 备份/恢复演练（test-restore.mjs，0.3.0 DB 版）：
//   「accounts/sessions/couples/members（含 legacy 旧 token）→ 去位置化 SQLite 快照（server/backup-export.mjs，
//     与 deploy/together-backup.sh 同一实现）→ 数据丢失 → 回填快照 → 账号/配对/令牌恢复、位置重新上报」
// 同时覆盖：快照不含位置/地址/验证码、保留账号手机号与 token_hash；legacy token 恢复后仍有效；
//           AI 轨迹仅内存（恢复后为空，重新上报后可推断）；恢复后可登录（isNew:false）/ 解除 / 重新配对；
//           导出失败语义（源库缺失 exit 2；损坏源库非 0 且不留半成品）。
// 全部在临时端口 + 临时数据目录进行，不触碰生产/真实数据。用法：node server/test-restore.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync, copyFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { SYNTHETIC_TEST_PHONES } from './sms.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = join(HERE, 'server.mjs');
const EXPORT = join(HERE, 'backup-export.mjs');
const sha = (s) => createHash('sha256').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now();
// 会话 UA 只在源库存在；备份/快照不得带 UA（safety B-5）——用可辨识 UA 验证
const RESTORE_UA = 'TogetherRestoreTest/0.3.0 (Android 14; secret-device-info)';
const PORT = 3211 + Math.floor(Math.random() * 500);
const BASE = `http://127.0.0.1:${PORT}`;
let passed = 0;
const ok = (m) => { passed++; console.log('  ok  ' + m); };

async function startServer(dir) {
  const child = spawn(process.execPath, [SERVER], {
    env: {
      ...process.env, TOGETHER_PORT: String(PORT), TOGETHER_HOST: '127.0.0.1', TOGETHER_DATA_DIR: dir,
      // B1 门禁：test 模式必须 显式不安全开关 + 合成号白名单（138000000xx）；本文件只用 13800000081/82
      TOGETHER_SMS_PROVIDER: 'test', TOGETHER_ALLOW_INSECURE_TEST: '1', TOGETHER_SMS_TEST_ALLOWLIST: SYNTHETIC_TEST_PHONES,
      TOGETHER_SMS_COOLDOWN_MS: '0', TOGETHER_TRACK_MIN_SPAN_MS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(BASE + '/health'); if (r.ok) return child; } catch {}
    await sleep(100);
  }
  child.kill('SIGTERM');
  throw new Error('server did not start: ' + log.slice(-1500));
}
async function stopServer(child) {
  if (!child) return;
  child.kill('SIGTERM');
  await sleep(400);
}
// call(method, path, {token, body, ua}) 或 call(method, path, body, {token})（两种写法都支持，便于读）
const call = async (m, p, a = {}, b) => {
  const opts = b === undefined ? a : { ...b, body: a };
  const { token, body, ua } = opts;
  const h = {};
  if (token) h.authorization = 'Bearer ' + token;
  if (ua) h['user-agent'] = ua;
  if (body !== undefined) h['content-type'] = 'application/json';
  const r = await fetch(BASE + '/api' + p, { method: m, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  let j = null; try { j = await r.json(); } catch {}
  return { s: r.status, j };
};
async function login(phone) {
  const sc = await call('POST', '/auth/send-code', { body: { phone } });
  assert.equal(sc.s, 200, 'send-code ' + sc.s);
  // 带可辨识 UA（源库会话会记录 UA；备份不得导出 UA —— safety B-5）
  const vr = await call('POST', '/auth/verify', { body: { phone, code: sc.j.devCode }, ua: RESTORE_UA });
  assert.equal(vr.s, 200, 'verify ' + vr.s);
  return { token: vr.j.accountToken, accountId: vr.j.accountId, isNew: vr.j.isNew, paired: vr.j.paired };
}
/** 运行去位置化导出（与 deploy/together-backup.sh 调用的同一脚本/同一语义） */
function runExport(src, dst) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [EXPORT, src, dst], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => resolve({ code, out, err }));
  });
}
function q(dbPath, sql, ...params) {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 3000');
    return db.prepare(sql).all(...params);
  } finally { try { db.close(); } catch {} }
}

const L_E = 'e5'.repeat(32), L_F = 'f6'.repeat(32);
const P_A = '13800000081', P_B = '13800000082';

const dirA = mkdtempSync(join(tmpdir(), 'together-restore-a-'));
const dirB = mkdtempSync(join(tmpdir(), 'together-restore-b-'));
const dirSnap = mkdtempSync(join(tmpdir(), 'together-restore-snap-'));
const snapPath = join(dirSnap, 'together.db');
let srv = null;
let tokA, tokB, acctA, acctB, codeA;

try {
  // ── 0) dirA 预置 0.2.2 legacy 配对（老甲/老乙；含位置/共享）→ 启动迁移 ──
  {
    const t0 = now();
    const legacy = {
      version: 1,
      couples: {
        cOld: {
          id: 'cOld', code: 'OLDOLD', createdAt: t0 - 5 * 86400e3, codeExpiresAt: t0 - 4 * 86400e3, joinedAt: t0 - 5 * 86400e3,
          members: [
            { memberId: 'm-old-e', role: 'a', deviceId: 'device-old-e-0003', name: '老甲', tokenHash: sha(L_E), joinedAt: t0 - 5 * 86400e3, sharing: true, lastSeenAt: t0 - 2000, location: { lat: 30.111, lng: 114.222, accuracy: 9, address: '老地址甲', ts: t0 - 2000 } },
            { memberId: 'm-old-f', role: 'b', deviceId: 'device-old-f-0004', name: '老乙', tokenHash: sha(L_F), joinedAt: t0 - 5 * 86400e3, sharing: true, lastSeenAt: t0 - 2000, location: { lat: 30.333, lng: 114.444, accuracy: 11, address: '老地址乙', ts: t0 - 2000 } },
          ],
        },
      },
    };
    writeFileSync(join(dirA, 'state.json'), JSON.stringify(legacy), { mode: 0o600 });
  }

  // ── 1) 正常服务：账号登录 + 配对 + 共享 + 位置 + AI 开关（轨迹仅内存） ──
  srv = await startServer(dirA);
  {
    const la = await login(P_A); tokA = la.token; acctA = la.accountId;
    const lb = await login(P_B); tokB = lb.token; acctB = lb.accountId;
    assert.equal((await call('POST', '/pair/create', { name: '甲' }, { token: tokA })).s, 200);
    const cr = await call('POST', '/pair/create', { name: '甲' }, { token: tokA });
    codeA = cr.j.coupleCode;
    const jn = await call('POST', '/pair/join', { code: codeA, name: '乙' }, { token: tokB });
    assert.equal(jn.s, 200);
    assert.equal((await call('POST', '/share', { sharing: true }, { token: tokA })).s, 200);
    assert.equal((await call('POST', '/location', { lat: 30.5928, lng: 114.3055, accuracy: 20, address: '武汉市' }, { token: tokA })).s, 200);
    assert.equal((await call('POST', '/share', { sharing: true }, { token: tokB })).s, 200);
    // AI：A 开分析、B 允许被分析（须在 B 上报位置之前）→ B 的 2 个点进内存窗口 → A 看到推断
    assert.equal((await call('POST', '/analysis', { on: true }, { token: tokA })).s, 200);
    assert.equal((await call('POST', '/analysis', { allow: true }, { token: tokB })).s, 200);
    assert.equal((await call('POST', '/location', { lat: 31.0, lng: 121.0, accuracy: 15, address: '上海' }, { token: tokB })).s, 200);
    assert.equal((await call('POST', '/location', { lat: 31.0001, lng: 121.0, accuracy: 15, address: '上海' }, { token: tokB })).s, 200);
    const inf = await call('GET', '/state', { token: tokA });
    assert.equal(inf.s, 200);
    assert.equal(inf.j.inference.available, true, 'before backup: memory track enables inference');
    assert.equal(inf.j.partner.location.lat, 31.0001);
    // legacy 旧 token 也能用（混合版本）
    assert.equal((await call('GET', '/state', { token: L_E })).s, 200);
    assert.equal((await call('GET', '/state', { token: L_F })).s, 200);
    // 源库会话记录确实带 UA（备份要把它去掉；见步骤 2）
    const srcUa = q(join(dirA, 'together.db'), "SELECT COUNT(*) AS n FROM sessions WHERE ua LIKE '%secret-device-info%'")[0].n;
    assert.equal(srcUa, 2, 'source DB sessions should store UA for the 2 account logins');
    ok('before backup: 2 accounts paired, A/B + legacy E/F locations shared, AI flags on & memory inference available; source sessions carry UA');
  }

  // ── 2) 备份 = 去位置化 SQLite 快照（同一导出实现；归档里从不出现原始 DB） ──
  {
    const ex = await runExport(join(dirA, 'together.db'), snapPath);
    assert.equal(ex.code, 0, 'export exit 0: ' + ex.err);
    const sum = JSON.parse(ex.out);
    assert.equal(sum.ok, true);
    assert.equal(sum.accounts, 2);
    assert.equal(sum.sessions, 2);
    assert.equal(sum.couples, 2); // cOld + 账号配对
    assert.equal(sum.members, 4); // 2 legacy + 2 account
    assert.equal(sum.legacyMembers, 2);
    assert.equal(sum.legacyWithToken, 2);
    assert.equal(sum.strippedMembers, 4, 'all 4 members carried location -> all stripped');
    assert.equal(sum.uaStripped, 2, '2 source sessions carried UA -> both stripped');
    assert.equal(sum.smsCodesExcluded, 0);
    // 快照结构检查（直接读快照 SQLite）
    assert.equal(q(snapPath, 'SELECT COUNT(*) AS n FROM accounts')[0].n, 2);
    assert.equal(q(snapPath, 'SELECT COUNT(*) AS n FROM sessions')[0].n, 2);
    assert.equal(q(snapPath, 'SELECT COUNT(*) AS n FROM couples')[0].n, 2);
    assert.equal(q(snapPath, 'SELECT COUNT(*) AS n FROM members')[0].n, 4);
    assert.equal(q(snapPath, 'SELECT COUNT(*) AS n FROM sms_codes')[0].n, 0, 'sms_codes not exported');
    // 去 UA（safety B-5）：快照 sessions.ua 全 NULL（保留 token_hash/account_id/时间/expiry）
    assert.equal(q(snapPath, 'SELECT COUNT(*) AS n FROM sessions WHERE ua IS NOT NULL')[0].n, 0, 'session UA must not be exported');
    assert.equal(q(snapPath, 'SELECT COUNT(*) AS n FROM sessions')[0].n, 2, 'sessions still exported (token_hash etc.)');
    // 去位置化：6 个位置/时间列全 NULL
    const leak = q(snapPath, `SELECT COUNT(*) AS n FROM members WHERE lat IS NOT NULL OR lng IS NOT NULL OR accuracy IS NOT NULL
      OR address IS NOT NULL OR loc_ts IS NOT NULL OR updated_at IS NOT NULL`)[0].n;
    assert.equal(leak, 0, 'snapshot must carry no location/address/loc_ts/updated_at');
    // 保留：账号手机号、session token_hash、legacy token_hash、昵称/共享/AI 开关
    const phones = q(snapPath, 'SELECT phone FROM accounts ORDER BY phone').map((r) => r.phone);
    assert.deepEqual(phones, [P_A, P_B]);
    const sh = q(snapPath, 'SELECT token_hash FROM sessions ORDER BY token_hash').map((r) => r.token_hash).sort();
    assert.deepEqual(sh, [sha(tokA), sha(tokB)].sort(), 'session token_hash restored for login');
    const legacy = q(snapPath, "SELECT id, token_hash, name, sharing, lat, generated FROM (SELECT id, token_hash, name, sharing, lat, 1 AS generated FROM members WHERE token_kind = 'legacy') ORDER BY id");
    assert.equal(legacy.length, 2);
    assert.ok(legacy.every((m) => /^[a-f0-9]{64}$/.test(m.token_hash) && m.lat === null && m.sharing === 1), 'legacy token_hash kept, location stripped');
    assert.deepEqual(legacy.map((m) => m.name).sort(), ['老乙', '老甲']);
    // 快照文件不得含位置/地址/会话 UA 文本；含手机号（恢复登录必需，隐私披露见 MANIFEST/README）
    const raw = readFileSync(snapPath).toString('utf8');
    for (const secret of ['30.5928', '114.3055', '30.111', '114.222', '30.333', '114.444', '武汉市', '上海', '老地址甲', '老地址乙', 'secret-device-info', 'TogetherRestoreTest']) {
      assert.ok(!raw.includes(secret), `snapshot must not contain location/address/UA data: ${secret}`);
    }
    assert.ok(raw.includes(P_A) && raw.includes(P_B), 'snapshot keeps account phones (needed to restore login)');
    ok('backup: sanitized SQLite snapshot (no location/address/session-UA/sms_codes; keeps phones, session/legacy token hashes, pairing, flags)');
  }
  await stopServer(srv); srv = null;

  // ── 3) 模拟数据丢失：空目录启动 → 旧 token 全部失效 ──
  srv = await startServer(dirB);
  {
    assert.equal((await call('GET', '/state', { token: tokA })).s, 401, 'lost state: A account token 401');
    assert.equal((await call('GET', '/auth/me', { token: tokA })).s, 401);
    assert.equal((await call('GET', '/state', { token: tokB })).s, 401, 'lost state: B account token 401');
    assert.equal((await call('GET', '/state', { token: L_E })).s, 401, 'lost state: legacy E token 401');
    assert.equal((await call('GET', '/state', { token: L_F })).s, 401, 'lost state: legacy F token 401');
    ok('data loss simulated: empty data dir -> account tokens + legacy tokens 401');
  }
  await stopServer(srv); srv = null;

  // ── 4) 恢复：回填快照到数据目录 → 重启 → 账号/会话/配对/legacy token/开关恢复；位置为空 ──
  for (const f of ['together.db-wal', 'together.db-shm', 'together.db']) {
    try { if (existsSync(join(dirB, f))) unlinkSync(join(dirB, f)); } catch {}
  }
  copyFileSync(snapPath, join(dirB, 'together.db'));
  srv = await startServer(dirB);
  {
    const meA = await call('GET', '/auth/me', { token: tokA });
    assert.equal(meA.s, 200, 'restored: A account session valid');
    assert.equal(meA.j.accountId, acctA); assert.equal(meA.j.paired, true);
    assert.equal(meA.j.phoneMasked, '138****0081');
    assert.equal((await call('GET', '/state', { token: tokB })).s, 200, 'restored: B account session valid');
    // A 视角：配对/昵称/共享/AI 开关恢复；位置为空（快照已去位置化）；轨迹仅内存 → 恢复后为空
    let sa = await call('GET', '/state', { token: tokA });
    assert.equal(sa.s, 200);
    assert.equal(sa.j.couple.code, codeA);
    assert.equal(sa.j.me.name, '甲'); assert.equal(sa.j.me.sharing, true);
    assert.equal(sa.j.me.analysisOn, true);
    assert.equal(sa.j.partner.name, '乙');
    assert.equal(sa.j.partner.sharing, true);
    assert.equal(sa.j.partner.location, null, 'restored from sanitized backup: no location');
    assert.equal(sa.j.partner.updatedAt, null);
    assert.equal(sa.j.partner.analysisAllow, true);
    assert.equal(sa.j.inference.available, false, 'memory track is not backed up');
    assert.equal(sa.j.inference.reason, 'insufficient');
    // B 视角：A 的位置也为空；A 的开关恢复
    let sb = await call('GET', '/state', { token: tokB });
    assert.equal(sb.s, 200);
    assert.equal(sb.j.partner.name, '甲'); assert.equal(sb.j.partner.location, null);
    assert.equal(sb.j.partner.analysisOn, true); assert.equal(sb.j.me.analysisAllow, true);
    // legacy 旧 token 恢复后仍有效（members.token_hash 在快照里）；位置为空、配对/昵称保留
    const se = await call('GET', '/state', { token: L_E });
    const sf = await call('GET', '/state', { token: L_F });
    assert.equal(se.s, 200, 'restored: legacy E token valid'); assert.equal(sf.s, 200, 'restored: legacy F token valid');
    assert.equal(se.j.me.name, '老甲'); assert.equal(se.j.partner.name, '老乙');
    assert.equal(se.j.me.location, null); assert.equal(se.j.partner.location, null);
    assert.equal(sf.j.partner.name, '老甲');
    // DB 回检：dirB 位置列仍为空、token_hash 完整
    const leak = q(join(dirB, 'together.db'), `SELECT COUNT(*) AS n FROM members WHERE lat IS NOT NULL OR lng IS NOT NULL OR accuracy IS NOT NULL
      OR address IS NOT NULL OR loc_ts IS NOT NULL OR updated_at IS NOT NULL`)[0].n;
    assert.equal(leak, 0);
    assert.equal(q(join(dirB, 'together.db'), 'SELECT COUNT(*) AS n FROM sessions WHERE ua IS NOT NULL')[0].n, 0, 'restored snapshot carries no session UA');
    assert.equal(q(join(dirB, 'together.db'), 'SELECT COUNT(*) AS n FROM sessions')[0].n, 2, 'restored snapshot keeps 2 sessions (token_hash)');
    ok('restore: account sessions + pairing + legacy tokens + AI/sharing flags recovered; locations empty (sanitized backup); memory track empty');
  }

  // ── 5) 恢复后：位置重新上报可见；AI 轨迹重新积累；旧账号手机号登录 isNew:false（同一账号）；旧 token 仍有效 ──
  {
    assert.equal((await call('POST', '/location', { lat: 30.5928, lng: 114.3055, address: '武汉市' }, { token: tokA })).s, 200);
    let sb = await call('GET', '/state', { token: tokB });
    assert.equal(sb.j.partner.location.lat, 30.5928, 'after restore: next location upload works -> partner sees position again');
    assert.equal(sb.j.partner.location.address, '武汉市');
    // B 重新上报 2 个点 → A 又能推断（内存窗口重建）
    await call('POST', '/location', { lat: 31.0, lng: 121.0, accuracy: 15 }, { token: tokB });
    await call('POST', '/location', { lat: 31.0001, lng: 121.0, accuracy: 15 }, { token: tokB });
    const sa = await call('GET', '/state', { token: tokA });
    assert.equal(sa.j.inference.available, true, 'AI inference works again after re-posting');
    assert.equal(sa.j.inference.mode, 'stationary');
    // 登录：手机号账号恢复 → isNew:false、同 accountId、paired:true；原 session 仍有效（多 session）
    const re = await login(P_A);
    assert.equal(re.isNew, false, 'restored account: login isNew=false');
    assert.equal(re.accountId, acctA);
    assert.equal(re.paired, true);
    assert.notEqual(re.token, tokA);
    assert.equal((await call('GET', '/state', { token: re.token })).s, 200);
    assert.equal((await call('GET', '/state', { token: tokA })).s, 200, 'old restored session still valid');
    ok('after restore: location re-posted & visible; AI track rebuilt; phone login isNew=false same account; old session still valid');
  }

  // ── 6) 解除配对（账号）：双方回未配对、账号保留；legacy 另一对不受影响；之后可重新配对 ──
  {
    assert.equal((await call('POST', '/unpair', {}, { token: tokA })).s, 200);
    const sa = await call('GET', '/state', { token: tokA });
    const sb = await call('GET', '/state', { token: tokB });
    assert.equal(sa.s, 200); assert.equal(sa.j.paired, false);
    assert.equal(sb.s, 200); assert.equal(sb.j.paired, false); assert.equal(sb.j.couple, null);
    assert.equal((await call('GET', '/auth/me', { token: tokA })).j.paired, false);
    assert.equal((await call('GET', '/state', { token: L_E })).s, 200, 'other (legacy) couple unaffected by account unpair');
    // 可重新配对
    const cr = await call('POST', '/pair/create', { name: '甲' }, { token: tokA });
    assert.equal(cr.s, 200);
    assert.equal((await call('POST', '/pair/join', { code: cr.j.coupleCode, name: '乙' }, { token: tokB })).s, 200);
    assert.equal((await call('GET', '/state', { token: tokA })).j.partner.name, '乙');
    ok('after restore: account unpair works (paired:false, accounts kept, legacy couple unaffected); can re-pair');
  }

  // ── 7) 导出失败语义：源库缺失 exit 2；损坏源库非 0 且不留半成品 ──
  {
    const miss = await runExport(join(dirA, 'no-such.db'), join(dirSnap, 'miss.db'));
    assert.equal(miss.code, 2, 'missing source -> exit 2');
    assert.equal(existsSync(join(dirSnap, 'miss.db')), false);
    const corrupt = join(dirSnap, 'corrupt.db');
    writeFileSync(corrupt, 'this is not a sqlite database', { mode: 0o600 });
    const outBad = join(dirSnap, 'bad-out.db');
    const bad = await runExport(corrupt, outBad);
    assert.notEqual(bad.code, 0, 'corrupt source -> non-zero exit');
    assert.equal(existsSync(outBad), false, 'failed export must not leave a partial snapshot');
    ok('export failure: missing source exit 2; corrupt source non-zero & no partial snapshot left');
  }

  console.log(`\nALL PASS (${passed} restore checks)`);
} catch (e) {
  console.error('\nFAIL:', e && e.stack || e);
  process.exitCode = 1;
} finally {
  await stopServer(srv);
  for (const d of [dirA, dirB, dirSnap]) { try { rmSync(d, { recursive: true, force: true }); } catch {} }
}
