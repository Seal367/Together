#!/usr/bin/env node
// 在一起后端自测（0.3.0：账号登录 + SQLite + 账号/legacy 认证；零依赖；node together/server/test.mjs）。
// 起临时端口 + 临时数据目录的服务（test 短信模式），按真实调用顺序跑完整登录/配对/位置/共享/解除流程，
// 保留 0.2.2 原断言意图（默认不共享、暂停清位置、在途定位不翻回、fail-closed、限流、413、并发等）。
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { SYNTHETIC_TEST_PHONES } from './sms.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = 3199;
const BASE = `http://127.0.0.1:${PORT}/together/api`;
const DATA_DIR = mkdtempSync(join(tmpdir(), 'together-test-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
function ok(name) { passed++; console.log(`  ok  ${name}`); }

async function call(method, path, { token, body, headers } = {}) {
  const h = { ...(headers || {}) };
  if (token) h.authorization = `Bearer ${token}`;
  if (body !== undefined) h['content-type'] = 'application/json';
  const res = await fetch(BASE + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null;
  try { json = await res.json(); } catch {}
  return { status: res.status, json };
}
const get = (path, token, headers) => call('GET', path, { token, headers });
const post = (path, body, { token, headers } = {}) => call('POST', path, { token, body, headers });

function dbRows(sql, ...params) {
  const db = new DatabaseSync(join(DATA_DIR, 'together.db'));
  try {
    db.exec('PRAGMA busy_timeout = 3000');
    return db.prepare(sql).all(...params);
  } finally {
    try { db.close(); } catch {}
  }
}

const child = spawn(process.execPath, [join(HERE, 'server.mjs')], {
  // 测试：短信冷却设 0 便于同号多次登录；每 IP pending 上限放宽（本文件会从同一 IP 建很多 pending 来测限流）；
  // B1 门禁：test 模式必须 显式不安全开关 + 合成号白名单（138000000xx）；本文件只用合成号 13800000001..05。
  env: {
    ...process.env, TOGETHER_PORT: String(PORT), TOGETHER_DATA_DIR: DATA_DIR,
    TOGETHER_SMS_PROVIDER: 'test', TOGETHER_ALLOW_INSECURE_TEST: '1', TOGETHER_SMS_TEST_ALLOWLIST: SYNTHETIC_TEST_PHONES,
    TOGETHER_SMS_COOLDOWN_MS: '0', TOGETHER_MAX_PENDING_PER_IP: '100',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
child.stdout.on('data', (d) => { serverLog += d; });
child.stderr.on('data', (d) => { serverLog += d; });

async function waitUp() {
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(BASE + '/health'); if (r.ok) return; } catch {}
    await sleep(100);
  }
  throw new Error('server did not start: ' + serverLog);
}
/** test 模式注册/登录账号（返回 accountToken；测试专用） */
async function login(phone) {
  const sc = await post('/auth/send-code', { phone });
  assert.equal(sc.status, 200, 'send-code ' + sc.status);
  const vr = await post('/auth/verify', { phone, code: sc.json.devCode });
  assert.equal(vr.status, 200, 'verify ' + vr.status);
  return { token: vr.json.accountToken, accountId: vr.json.accountId };
}

let codeA, codeA2, tokA, tokB, tokC, tokD, tokE, acctA, acctB, acctC;
const P_A = '13800000001', P_B = '13800000002', P_C = '13800000003', P_D = '13800000004', P_E = '13800000005';

try {
  await waitUp();

  // 1) health（0.3.0：storage sqlite / sms test）
  {
    const r = await get('/health');
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true); assert.equal(r.json.service, 'together');
    assert.equal(r.json.version, '0.3.0');
    assert.equal(r.json.storage, 'sqlite');
    assert.equal(r.json.sms, 'test');
    assert.equal(existsSync(join(DATA_DIR, 'together.db')), true, 'sqlite db file created');
    ok('health (0.3.0, storage=sqlite, sms=test)');
  }

  // 2) 未鉴权 / 未知接口
  {
    assert.equal((await get('/state')).status, 401);
    assert.equal((await get('/nope')).status, 401); // 需鉴权路由先 401 —— 未知路径也应 401
    assert.equal((await post('/nope', undefined, { token: 'deadbeef'.repeat(8) })).status, 401);
    assert.equal((await get('/state', 'deadbeef'.repeat(8))).status, 401);
    assert.equal((await get('/auth/me')).status, 401);
    ok('401 on missing/unknown token');
  }

  // 2b) 登录（test 模式：send-code -> devCode -> verify；账号 session 作为凭据）
  {
    acctA = await login(P_A); tokA = acctA.token;
    acctB = await login(P_B); tokB = acctB.token;
    acctC = await login(P_C); tokC = acctC.token;
    tokD = (await login(P_D)).token;
    tokE = (await login(P_E)).token;
    assert.match(tokA, /^[a-f0-9]{64}$/);
    assert.match(acctA.accountId, /^u_[a-f0-9]{16}$/);
    const me = await get('/auth/me', tokA);
    assert.equal(me.status, 200);
    assert.equal(me.json.ok, true);
    assert.equal(me.json.accountId, acctA.accountId);
    assert.equal(me.json.phoneMasked, '138****0001');
    assert.equal(me.json.paired, false);
    // 账号/会话只存哈希：DB 里没有明文 token、没有明文验证码
    const s = dbRows('SELECT token_hash FROM sessions');
    assert.equal(s.length, 5);
    assert.ok(s.every((r) => /^[a-f0-9]{64}$/.test(r.token_hash)));
    assert.ok(!s.some((r) => r.token_hash === tokA), 'raw accountToken must not be stored');
    ok('login: accountToken 64-hex; /auth/me ok; only hashes stored');
  }

  // 3) A 创建配对（需账号 session；不再返回 memberToken）
  {
    const r = await post('/pair/create', { deviceId: 'device-aaaa-1111', name: '小明' }, { token: tokA });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.match(r.json.coupleCode, /^[A-HJ-NP-Z2-9]{6}$/);
    assert.equal(r.json.role, 'a'); assert.equal(r.json.joined, false);
    assert.equal(r.json.memberToken, undefined, 'account auth: no memberToken returned');
    assert.ok(r.json.expiresAt > Date.now());
    codeA = r.json.coupleCode;
    const c = dbRows('SELECT * FROM couples WHERE code = ?', codeA);
    assert.equal(c.length, 1);
    assert.equal(c[0].joined_at, null);
    const m = dbRows('SELECT * FROM members WHERE couple_id = ?', c[0].id);
    assert.equal(m.length, 1);
    assert.equal(m[0].account_id, acctA.accountId);
    assert.equal(m[0].token_kind, 'account');
    assert.equal(m[0].token_hash, null);
    assert.equal(m[0].sharing, 0);
    ok('pair/create by account returns 6-char code + no memberToken (DB: account member, token_hash NULL)');
  }

  // 4) A 尚未配对时的 state（pending）
  {
    const r = await get('/state', tokA);
    assert.equal(r.status, 200);
    assert.equal(r.json.couple.pending, true);
    assert.equal(r.json.partner, null);
    assert.equal(r.json.me.name, '小明');
    assert.equal(r.json.me.sharing, false); // 默认不共享：等本人打开开关（RL-2/R-04）
    assert.equal(r.json.me.phoneMasked, '138****0001');
    assert.equal(r.json.inference, null);
    ok('state pending (partner null, me.phoneMasked)');
  }

  // 5) create 重试（同账号）→ 同 code；不重复建对；账号 token 仍有效
  {
    const r = await post('/pair/create', { name: '小明' }, { token: tokA });
    assert.equal(r.status, 200);
    assert.equal(r.json.coupleCode, codeA);
    assert.equal(r.json.role, 'a'); assert.equal(r.json.joined, false);
    assert.equal((await get('/state', tokA)).status, 200, 'account token stays valid');
    assert.equal(dbRows('SELECT id FROM couples WHERE code = ?', codeA).length, 1, 'no duplicate couple');
    assert.equal(dbRows('SELECT id FROM members WHERE account_id = ?', acctA.accountId).length, 1, 'no duplicate member');
    ok('create retry idempotent-ish (same code, same single pending; account token stable)');
  }

  // 6) 自己加入自己的码 → self_join
  {
    const r = await post('/pair/join', { code: codeA }, { token: tokA });
    assert.equal(r.status, 400); assert.equal(r.json.error, 'self_join');
    ok('self join rejected');
  }

  // 7) 错误配对码 / 非法格式；deviceId 兼容忽略
  {
    const r1 = await post('/pair/join', { code: 'ZZZZZZ' }, { token: tokC });
    assert.equal(r1.status, 404); assert.equal(r1.json.error, 'invalid_code');
    const r2 = await post('/pair/join', { code: 'abc' }, { token: tokC });
    assert.equal(r2.status, 400); assert.equal(r2.json.error, 'bad_code');
    ok('bad code / invalid format rejected (404 invalid_code / 400 bad_code)');
  }

  // 8) B 用配对码加入（规范化大小写/空格；deviceId 兼容忽略）
  {
    const r = await post('/pair/join', { code: ` ${codeA.toLowerCase()} `, deviceId: 'x', name: '小红' }, { token: tokB });
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true);
    assert.equal(r.json.role, 'b'); assert.equal(r.json.joined, true);
    assert.equal(r.json.partnerName, '小明');
    assert.equal(r.json.coupleCode, codeA);
    assert.equal(r.json.memberToken, undefined, 'account auth: no memberToken returned');
    const c = dbRows('SELECT * FROM couples WHERE code = ?', codeA)[0];
    assert.ok(c.joined_at > 0);
    const ms = dbRows('SELECT account_id, token_kind, token_hash FROM members WHERE couple_id = ?', c.id);
    assert.equal(ms.length, 2);
    assert.ok(ms.every((m) => m.token_kind === 'account' && m.token_hash === null && m.account_id));
    ok('pair/join normalizes code, ignores deviceId, returns partner name; both members account-kind');
  }

  // 9) 已用过的码再被第三人用 → code_used
  {
    const r = await post('/pair/join', { code: codeA }, { token: tokE });
    assert.equal(r.status, 409); assert.equal(r.json.error, 'code_used');
    ok('used code rejected');
  }

  // 10) B 加入后双方 state
  {
    const ra = await get('/state', tokA);
    assert.equal(ra.status, 200); assert.equal(ra.json.couple.pending, false);
    assert.equal(ra.json.partner.name, '小红'); assert.equal(ra.json.partner.sharing, false); // 默认不共享（RL-2/R-04）
    assert.equal(ra.json.partner.online, true); assert.equal(ra.json.partner.location, null);
    assert.equal(ra.json.me.phoneMasked, '138****0001');
    const rb = await get('/state', tokB);
    assert.equal(rb.json.partner.name, '小明'); assert.equal(rb.json.me.name, '小红');
    assert.equal(rb.json.me.phoneMasked, '138****0002');
    const meA = await get('/auth/me', tokA);
    assert.equal(meA.json.paired, true);
    ok('state after join (both sides; account tokens stay valid; phoneMasked)');
  }

  // 11) 默认不共享（RL-2/R-04）：新成员 sharing=false（创建者与加入者都是）；未开共享时 /location 不入库；显式开共享后才可见
  {
    let r = await get('/state', tokB);
    assert.equal(r.json.partner.sharing, false, 'creator must default to not sharing');
    assert.equal(r.json.partner.location, null);
    r = await get('/state', tokA);
    assert.equal(r.json.partner.sharing, false, 'joiner must default to not sharing');
    assert.equal(r.json.partner.location, null);
    // 未开共享时上报位置：不保存、不翻回 sharing（只刷新 lastSeen）
    r = await post('/location', { lat: 30.5928, lng: 114.3055, accuracy: 25, address: '湖北省武汉市武昌区' }, { token: tokA });
    assert.equal(r.status, 200); assert.equal(r.json.sharing, false);
    r = await get('/state', tokB);
    assert.equal(r.json.partner.location, null);
    // 本人打开共享（App 的开关）→ 再上报 → B 能看到；地址/精度保留（不采集电量）
    r = await post('/share', { sharing: true }, { token: tokA });
    assert.equal(r.status, 200); assert.equal(r.json.sharing, true);
    r = await post('/location', { lat: 30.5928, lng: 114.3055, accuracy: 25, address: '湖北省武汉市武昌区' }, { token: tokA });
    assert.equal(r.status, 200); assert.equal(r.json.sharing, true);
    r = await get('/state', tokB);
    const p = r.json.partner;
    assert.equal(p.location.lat, 30.5928); assert.equal(p.location.lng, 114.3055);
    assert.equal(p.location.address, '湖北省武汉市武昌区'); assert.equal(p.location.accuracy, 25);
    assert.equal(p.location.battery, undefined, 'battery must not be collected/returned');
    assert.ok(p.updatedAt > 0);
    assert.equal(p.online, true);
    ok('location upload -> partner sees coordinates/address (no battery)');
  }

  // 12) 非法经纬度
  {
    assert.equal((await post('/location', { lat: 91, lng: 0 }, { token: tokA })).status, 400);
    assert.equal((await post('/location', { lat: 'abc', lng: 0 }, { token: tokA })).status, 400);
    assert.equal((await post('/location', {}, { token: tokA })).status, 400);
    ok('invalid coordinates rejected');
  }

  // 13) A 暂停共享 → 位置被清除；B 看不到坐标、updatedAt 为空、仍在线
  {
    let r = await post('/share', { sharing: false }, { token: tokA });
    assert.equal(r.status, 200); assert.equal(r.json.sharing, false);
    r = await get('/state', tokB);
    assert.equal(r.json.partner.sharing, false);
    assert.equal(r.json.partner.location, null);
    assert.equal(r.json.partner.updatedAt, null, 'paused partner must not expose old updatedAt');
    assert.equal(r.json.partner.online, true);
    assert.ok(r.json.partner.lastSeenAt > 0);
    const ra = await get('/state', tokA);
    assert.equal(ra.json.me.sharing, false);
    assert.equal(ra.json.me.location, null);
    // DB 里位置列也清空（暂停 = 不留旧坐标）
    const row = dbRows("SELECT lat, lng, address, loc_ts FROM members WHERE account_id = ?", acctA.accountId)[0];
    assert.equal(row.lat, null); assert.equal(row.lng, null); assert.equal(row.loc_ts, null);
    ok('pause clears location (DB + API); partner sees paused/no coords/no updatedAt');
  }

  // 14) 暂停期间「在途」的 /location 不得把 sharing 翻回 true、也不得保存；恢复走 /share 且不暴露旧坐标
  {
    const late = await post('/location', { lat: 30.593, lng: 114.306, accuracy: 10 }, { token: tokA });
    assert.equal(late.status, 200);
    assert.equal(late.json.sharing, false, 'paused member must stay paused after in-flight location');
    let rb = await get('/state', tokB);
    assert.equal(rb.json.partner.sharing, false, 'partner must still see paused');
    assert.equal(rb.json.partner.location, null, 'paused partner must not expose coordinates');
    assert.equal(rb.json.partner.updatedAt, null);
    // 恢复共享：POST /share {sharing:true}；旧/暂停期坐标不得冒出来
    const sh = await post('/share', { sharing: true }, { token: tokA });
    assert.equal(sh.status, 200); assert.equal(sh.json.sharing, true);
    rb = await get('/state', tokB);
    assert.equal(rb.json.partner.sharing, true);
    assert.equal(rb.json.partner.location, null, 'resume must not expose pre-pause/old coordinates');
    assert.equal(rb.json.partner.updatedAt, null);
    // 恢复后第一条新位置上报 → 才可见
    const fresh = await post('/location', { lat: 30.593, lng: 114.306, accuracy: 10 }, { token: tokA });
    assert.equal(fresh.status, 200);
    rb = await get('/state', tokB);
    assert.equal(rb.json.partner.location.lat, 30.593);
    ok('in-flight location cannot un-pause; resume via /share; no stale coords exposed');
  }

  // 15) B 打开共享并上报位置，A 看到
  {
    const sh = await post('/share', { sharing: true }, { token: tokB });
    assert.equal(sh.status, 200); assert.equal(sh.json.sharing, true);
    const r = await post('/location', { lat: 30.6, lng: 114.31, accuracy: 30 }, { token: tokB });
    assert.equal(r.status, 200);
    const ra = await get('/state', tokA);
    assert.equal(ra.json.partner.location.lat, 30.6);
    assert.equal(ra.json.partner.name, '小红');
    ok('B location -> A sees');
  }

  // 16) 并发上报不丢数据
  {
    const all = await Promise.all(Array.from({ length: 20 }, (_, i) => post('/location', { lat: 30.5 + i * 0.001, lng: 114.3, accuracy: 20 }, { token: tokA })));
    assert.ok(all.every((x) => x.status === 200));
    const rb = await get('/state', tokB);
    assert.ok(typeof rb.json.partner.location.lat === 'number');
    ok('20 concurrent location posts all 200');
  }

  // 16b) 输入 fail-closed（M9）：/share 必须显式 boolean；坐标必须是 JSON number
  {
    assert.equal((await post('/share', {}, { token: tokA })).status, 400);
    assert.equal((await post('/share', { sharing: 'false' }, { token: tokA })).status, 400);
    assert.equal((await post('/location', { lat: null, lng: null }, { token: tokA })).status, 400);
    assert.equal((await post('/location', { lat: '', lng: '' }, { token: tokA })).status, 400);
    assert.equal((await post('/location', { lat: '30.5', lng: '114.3' }, { token: tokA })).status, 400);
    // 失败的 /share {} 不得改变共享状态（仍为 true；坐标仍是并发上报的最后一组）
    const rb = await get('/state', tokB);
    assert.equal(rb.json.partner.sharing, true);
    assert.ok(rb.json.partner.location && rb.json.partner.location.lat >= 30.5 && rb.json.partner.location.lat <= 30.52);
    ok('fail-closed input validation (/share boolean; coordinates strict numbers)');
  }

  // 17) 跨配对：已配对账号不能再 join 别人的码、不能再 create；自己 pending 码不能自加入
  {
    const rc = await post('/pair/create', { name: '路人' }, { token: tokC });
    assert.equal(rc.status, 200);
    assert.equal(rc.json.joined, false);
    const r = await post('/pair/join', { code: rc.json.coupleCode }, { token: tokB });
    assert.equal(r.status, 409); assert.equal(r.json.error, 'already_paired');
    const r2 = await post('/pair/join', { code: rc.json.coupleCode }, { token: tokA });
    assert.equal(r2.status, 409); assert.equal(r2.json.error, 'already_paired');
    const r3 = await post('/pair/create', { name: '小明' }, { token: tokA });
    assert.equal(r3.status, 409); assert.equal(r3.json.error, 'already_paired');
    const r4 = await post('/pair/join', { code: rc.json.coupleCode }, { token: tokC });
    assert.equal(r4.status, 400); assert.equal(r4.json.error, 'self_join');
    ok('already-paired account cannot join another code or create; pending self-join rejected');
  }

  // 18) 解除配对 → 配对删除、双方回未配对（账号/session 保留）；之后可重新创建/加入
  {
    const r = await post('/unpair', {}, { token: tokA });
    assert.equal(r.status, 200); assert.equal(r.json.unpaired, true);
    // 账号 token 仍有效，但 /state = paired:false（0.3.0：账号保留、变未配对）
    const sa = await get('/state', tokA);
    assert.equal(sa.status, 200);
    assert.equal(sa.json.paired, false);
    assert.equal(sa.json.couple, null);
    assert.equal(sa.json.partner, null);
    assert.equal(sa.json.me.phoneMasked, '138****0001');
    const sb = await get('/state', tokB);
    assert.equal(sb.status, 200);
    assert.equal(sb.json.paired, false);
    assert.equal((await get('/auth/me', tokA)).json.paired, false);
    assert.equal((await get('/auth/me', tokB)).json.paired, false);
    // 未配对账号的成员操作 → 409 not_paired
    assert.equal((await post('/share', { sharing: true }, { token: tokA })).status, 409);
    assert.equal((await post('/location', { lat: 30.5, lng: 114.3 }, { token: tokA })).status, 409);
    assert.equal((await post('/analysis', { on: true }, { token: tokA })).status, 409);
    assert.equal((await post('/unpair', {}, { token: tokA })).status, 409);
    // 配对数据确实从 DB 删除（C 的 pending 对不受影响）
    assert.equal(dbRows('SELECT id FROM couples WHERE code = ?', codeA).length, 0);
    assert.equal(dbRows('SELECT id FROM members WHERE account_id IN (?, ?)', acctA.accountId, acctB.accountId).length, 0);
    assert.equal(dbRows('SELECT id FROM accounts WHERE id IN (?, ?)', acctA.accountId, acctB.accountId).length, 2, 'accounts retained on unpair');
    // 之后同账号可重新创建
    const again = await post('/pair/create', { name: '小明' }, { token: tokA });
    assert.equal(again.status, 200); assert.equal(again.json.joined, false);
    assert.notEqual(again.json.coupleCode, codeA);
    codeA2 = again.json.coupleCode;
    ok('unpair deletes couple/members; accounts+session retained -> paired:false; 409 not_paired; can pair again');
  }

  // 18b) /pair/join 丢响应重试（H3）：已加入成员用同 code 重试 → 幂等成功、不新增成员；第三人仍 409
  {
    const j1 = await post('/pair/join', { code: codeA2, name: '小红' }, { token: tokB });
    assert.equal(j1.status, 200);
    assert.equal(j1.json.role, 'b'); assert.equal(j1.json.partnerName, '小明');
    // 响应丢了：同账号同 code 重试 → 认回自己、幂等成功、成员数仍为 2
    const j2 = await post('/pair/join', { code: codeA2, name: '小红' }, { token: tokB });
    assert.equal(j2.status, 200);
    assert.equal(j2.json.role, 'b'); assert.equal(j2.json.partnerName, '小明');
    const c = dbRows('SELECT id FROM couples WHERE code = ?', codeA2)[0];
    assert.equal(dbRows('SELECT id FROM members WHERE couple_id = ?', c.id).length, 2, 'join retry must not add a third member');
    assert.equal((await get('/state', tokB)).json.partner.name, '小明');
    // 第三人（不同账号）仍不能借旧码加入
    const j3 = await post('/pair/join', { code: codeA2 }, { token: tokD });
    assert.equal(j3.status, 409); assert.equal(j3.json.error, 'code_used');
    ok('join retry after lost response is idempotent (no duplicate member); third account still code_used');
  }

  // 19) 429 限流（/pair/create 独立桶 30/min；同账号重试也计数 → 触发 429）
  {
    let got = 0;
    for (let i = 0; i < 80; i++) {
      const r = await post('/pair/create', { name: '路人' }, { token: tokC });
      if (r.status === 429) { got++; break; }
    }
    assert.ok(got >= 1, 'expected 429 from create rate bucket');
    ok('rate limit kicks in (create bucket)');
  }

  // 20) 大 body → 413（换一个 IP 桶，避免受步骤 19 的 create 限流影响）
  {
    const big = 'x'.repeat(40000);
    const r = await post('/pair/create', { name: big }, { token: tokA, headers: { 'x-real-ip': '10.9.9.9' } });
    assert.ok([413, 400].includes(r.status), 'status=' + r.status);
    assert.equal(r.status, 413, 'oversized body should be 413');
    ok('oversized body rejected (413)');
  }

  console.log(`\nALL PASS (${passed} checks)`);
} catch (e) {
  console.error('\nFAIL:', e.message);
  console.error('--- server log ---\n' + serverLog.slice(-2000));
  process.exitCode = 1;
} finally {
  child.kill('SIGTERM');
  await sleep(300);
  try { rmSync(DATA_DIR, { recursive: true, force: true }); } catch {}
}
