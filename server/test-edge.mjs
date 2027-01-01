// 边界/回归测试（test-edge.mjs，0.3.0 SQLite 版）：不依赖时间旅行——用「预置 legacy state.json → 启动迁移」或 test 模式注册账号，
// 验证 0.2.2 语义在 0.3.0 下保持：
//   B1  超量时只清 pending，已配对活跃 couple 绝不被驱逐；pending 满了驱逐最老 pending 给新用户腾位
//   M2  失联/卸载成员超过 7 天的位置不再向对方展示
//   M1  /state 轮询也算活跃（在线/30 天口径一致）
//   GC  30 天不活跃 couple 清理（31 天清 / 29 天留）；pending 过期 24h 后清（25h 清 / 23h 留）
//   R4  每 IP pending 上限（账号登录后的 /pair/create；429 too_many_pending；join/unpair 释放名额）
//   R5  pending 成员轮询 /state 不 touch last_seen_at（不写放大）
//   AI  0.2.0 AI 行程分析：默认关、双方对等、清窗口、原因码、校验（legacy token 兼容）
// 用法：node server/test-edge.mjs（临时端口 + 临时目录；不触碰生产/真实数据）
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { SYNTHETIC_TEST_PHONES } from './sms.mjs';
import { inferTrack } from './infer.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = join(HERE, 'server.mjs');
const sha = (s) => createHash('sha256').update(s).digest('hex');
const now = Date.now();
let passed = 0;
const ok = (msg) => { passed++; console.log('  ok  ' + msg); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function member(role, deviceId, name, token, extra = {}) {
  return {
    memberId: 'm-' + role + '-' + deviceId.slice(-4), role, deviceId, name,
    tokenHash: sha(token), joinedAt: now - 8 * 86400_000,
    sharing: true, lastSeenAt: now, location: null, ...extra,
  };
}
function couple(id, code, members, extra = {}) {
  return { id, code, createdAt: now - 9 * 86400_000, codeExpiresAt: now - 8 * 86400_000, joinedAt: now - 8 * 86400_000, members, ...extra };
}

/** 直接读 DB 做断言（临时库；与服务同目录；只读查询） */
function dbQuery(dir, sql, ...params) {
  const db = new DatabaseSync(join(dir, 'together.db'));
  try {
    db.exec('PRAGMA busy_timeout = 3000');
    return db.prepare(sql).all(...params);
  } finally {
    try { db.close(); } catch {}
  }
}
function dbGet(dir, sql, ...params) {
  const rows = dbQuery(dir, sql, ...params);
  return rows[0];
}
const dbRows = dbQuery;

async function withServer(tag, state, env, fn) {
  const dir = mkdtempSync(join(tmpdir(), `together-edge-${tag}-`));
  writeFileSync(join(dir, 'state.json'), JSON.stringify(state), { mode: 0o600 });
  const port = 3211 + Math.floor(Math.random() * 500);
  const child = spawn(process.execPath, [SERVER], {
    // B1 门禁：test 模式必须显式不安全开关 + 合成号白名单（138000000xx）；本文件只注册合成号
    env: { ...process.env, TOGETHER_PORT: String(port), TOGETHER_HOST: '127.0.0.1', TOGETHER_DATA_DIR: dir, TOGETHER_SMS_PROVIDER: 'test', TOGETHER_ALLOW_INSECURE_TEST: '1', TOGETHER_SMS_TEST_ALLOWLIST: SYNTHETIC_TEST_PHONES, TOGETHER_SMS_COOLDOWN_MS: '0', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  const base = `http://127.0.0.1:${port}`;
  try {
    let up = false;
    for (let i = 0; i < 80; i++) {
      try { const r = await fetch(base + '/health'); if (r.ok) { up = true; break; } } catch {}
      await sleep(100);
    }
    if (!up) throw new Error('server did not start: ' + log.slice(-1500));
    await fn({ base, dir, log: () => log });
  } finally {
    child.kill('SIGTERM');
    await sleep(300);
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}
const req = async (base, method, path, { token, body, ip } = {}) => {
  const headers = {};
  if (token) headers.authorization = 'Bearer ' + token;
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (ip) headers['x-real-ip'] = ip;
  const r = await fetch(base + '/api' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let j = null; try { j = await r.json(); } catch {}
  return { status: r.status, json: j };
};
const get = (base, path, token, ip) => req(base, 'GET', path, { token, ip });
const post = (base, path, body, { token, ip } = {}) => req(base, 'POST', path, { token, body: body || {}, ip });

/** test 模式注册/登录一个账号，返回 accountToken（测试专用：devCode 仅本地 test 模式返回） */
async function register(base, phone, ip) {
  const sc = await post(base, '/auth/send-code', { phone }, { ip });
  assert.equal(sc.status, 200, 'send-code status=' + sc.status);
  const vr = await post(base, '/auth/verify', { phone, code: sc.json.devCode }, { ip });
  assert.equal(vr.status, 200, 'verify status=' + vr.status);
  return { token: vr.json.accountToken, accountId: vr.json.accountId };
}

try {
  // ---------- B1：超量保护只清 pending（legacy 迁移数据 + 新账号创建）----------
  {
    const tokA = 'a'.repeat(64), tokB = 'b'.repeat(64);
    const couples = {};
    couples['c0'] = couple('c0', 'AAAAAA', [
      member('a', 'device-b1-a-001', '甲', tokA),
      member('b', 'device-b1-b-002', '乙', tokB),
    ], { createdAt: now - 100 * 86400_000 });
    for (let i = 1; i <= 5000; i++) {
      const cid = 'c' + i;
      couples[cid] = {
        id: cid, code: 'P' + String(i).padStart(5, '0'),
        createdAt: now - (5001 - i) * 1000, // c1 最老 … c5000 最新（都未过期）
        codeExpiresAt: now + 86400_000, joinedAt: null,
        members: [{ memberId: 'm-p-' + i, role: 'a', deviceId: 'device-pend-' + String(i).padStart(4, '0'), name: 'x', tokenHash: sha('p' + i), joinedAt: now - 3600_000, sharing: true, lastSeenAt: now - 3600_000, location: null }],
      };
    }
    await withServer('b1', { version: 1, couples }, {}, async ({ base, dir }) => {
      // 启动迁移 + GC 后：c0 必须还在；旧 pending 被清到 MAX_PENDING=2000；新 pending 保留
      const has = (id) => !!dbGet(dir, 'SELECT id FROM couples WHERE id = ?', id);
      const pendingCount = () => dbGet(dir, "SELECT COUNT(*) AS n FROM couples WHERE joined_at IS NULL").n;
      assert.equal(has('c0'), true, 'joined active couple c0 must survive over-cap GC');
      assert.equal(has('c1'), false, 'oldest pending evicted');
      assert.equal(has('c3000'), false, 'older pending evicted');
      assert.equal(has('c3001'), true, 'newer pending kept');
      assert.equal(has('c5000'), true, 'newest pending kept');
      assert.equal(pendingCount(), 2000, 'pending trimmed to MAX_PENDING');
      // 活跃配对双方 legacy token 仍有效（没被 GC/超量驱逐）
      assert.equal((await get(base, '/state', tokA)).status, 200);
      const rb = await get(base, '/state', tokB);
      assert.equal(rb.status, 200);
      assert.equal(rb.json.partner.name, '甲');
      // pending 满（2000）时新账号新建：**驱逐最老 pending** 腾位 → 新用户仍可创建（评审 N1；不再 503 卡新用户）
      const acct = await register(base, '13800000001');
      const cr = await post(base, '/pair/create', { name: '新' }, { token: acct.token });
      assert.equal(cr.status, 200, 'new user can still create when pending is full (evict oldest pending): ' + cr.status);
      assert.equal(cr.json.joined, false);
      assert.equal(has('c3001'), false, 'oldest remaining pending evicted to make room');
      assert.equal(has('c5000'), true, 'newer pending kept');
      assert.equal(has('c0'), true, 'joined active couple untouched');
      assert.equal(pendingCount(), 2000, 'pending stays at MAX_PENDING');
      assert.equal((await get(base, '/state', tokA)).status, 200);
      ok('B1: over-cap GC evicts only pending; joined active couple + legacy tokens survive; pending-full create evicts oldest pending (no lockout)');
    });
  }

  // ---------- M2：失联/卸载 >7 天的位置不再向对方展示 ----------
  {
    const tokA = 'c'.repeat(64), tokB = 'd'.repeat(64);
    const old = now - 8 * 86400_000;
    const st8 = { version: 1, couples: { cJ: couple('cJ', 'BBBBBB', [
      member('a', 'device-m2-a-001', '甲', tokA, { sharing: true, lastSeenAt: old, location: { lat: 30.5, lng: 114.3, accuracy: 5, address: '旧地址', ts: old } }),
      member('b', 'device-m2-b-002', '乙', tokB, { sharing: true, lastSeenAt: now, location: { lat: 31.0, lng: 121.0, accuracy: 10, address: '上海', ts: now } }),
    ], { joinedAt: now - 8 * 86400_000 }) } };
    await withServer('m2', st8, {}, async ({ base }) => {
      const rb = await get(base, '/state', tokB);
      assert.equal(rb.status, 200);
      assert.equal(rb.json.partner.sharing, true, 'still sharing (not paused)');
      assert.equal(rb.json.partner.location, null, 'stale (>7d) location hidden from partner');
      assert.equal(rb.json.partner.updatedAt, null, 'stale updatedAt hidden');
      assert.equal(rb.json.partner.online, false, 'stale member offline');
      const ra = await get(base, '/state', tokA);
      assert.equal(ra.status, 200);
      assert.equal(ra.json.partner.location.lat, 31.0, 'fresh partner B location visible to A');
      ok('M2: location older than 7 days is not exposed to partner (stale hidden, fresh still visible)');
    });
  }

  // ---------- M1：/state 轮询计入活跃（在线口径） ----------
  {
    const tokA = 'e'.repeat(64), tokB = 'f'.repeat(64);
    const old = now - 100_000; // 100s 前
    const stM1 = { version: 1, couples: { cM: couple('cM', 'CCCCCC', [
      member('a', 'device-m1-a-001', '甲', tokA, { sharing: false, lastSeenAt: old, location: null }),
      member('b', 'device-m1-b-002', '乙', tokB, { sharing: true, lastSeenAt: now, location: { lat: 31, lng: 121, accuracy: 5, address: '', ts: now } }),
    ], { joinedAt: now - 3600_000 }) } };
    await withServer('m1', stM1, { TOGETHER_ACTIVE_TOUCH_MS: '0' }, async ({ base }) => {
      let rb = await get(base, '/state', tokB);
      assert.equal(rb.json.partner.online, false, 'before: A inactive -> offline');
      assert.equal(rb.json.partner.sharing, false);
      assert.equal(rb.json.partner.location, null, 'paused A: no location');
      // A 打开 App（轮询 /state）→ 计入活跃；B 再看：A 在线
      assert.equal((await get(base, '/state', tokA)).status, 200);
      rb = await get(base, '/state', tokB);
      assert.equal(rb.json.partner.online, true, 'after A polls /state -> online (read counts as activity)');
      assert.equal(rb.json.partner.location, null, 'still paused: no coordinates');
      ok('M1: GET /state counts as activity (online), paused still hides coordinates');
    });
  }

  // ---------- GC：30 天不活跃 couple / pending 过期 24h 清理（启动时执行） ----------
  {
    const tIdle = '7'.repeat(64), tFresh = '6'.repeat(64), tPendOld = '5'.repeat(64), tPendNew = '3'.repeat(64);
    const d31 = now - 31 * 86400_000, d29 = now - 29 * 86400_000;
    const stG = {
      version: 1,
      couples: {
        cIdle: couple('cIdle', 'IDLE22', [
          member('a', 'device-gc-a-001', '旧甲', tIdle, { sharing: true, lastSeenAt: d31, location: null }),
          member('b', 'device-gc-b-002', '旧乙', '7b'.repeat(32), { sharing: true, lastSeenAt: d31, location: null }),
        ], { joinedAt: d31 }),
        cFresh: couple('cFresh', 'FRESH2', [
          member('a', 'device-gc-a-003', '新甲', tFresh, { sharing: false, lastSeenAt: d29, location: null }),
          member('b', 'device-gc-b-004', '新乙', '6b'.repeat(32), { sharing: false, lastSeenAt: d29, location: null }),
        ], { joinedAt: d29 }),
        cPendOld: {
          id: 'cPendOld', code: 'POLD22', createdAt: now - 48 * 3600_000, codeExpiresAt: now - 25 * 3600_000, joinedAt: null,
          members: [{ memberId: 'm-gc-pold', role: 'a', deviceId: 'device-gc-po-001', name: '过期待配', tokenHash: sha(tPendOld), joinedAt: now - 48 * 3600_000, sharing: false, lastSeenAt: now - 48 * 3600_000, location: null }],
        },
        cPendNew: {
          id: 'cPendNew', code: 'PNEW22', createdAt: now - 46 * 3600_000, codeExpiresAt: now - 23 * 3600_000, joinedAt: null,
          members: [{ memberId: 'm-gc-pnew', role: 'a', deviceId: 'device-gc-pn-001', name: '未过期待配', tokenHash: sha(tPendNew), joinedAt: now - 46 * 3600_000, sharing: false, lastSeenAt: now - 46 * 3600_000, location: null }],
        },
      },
    };
    await withServer('gc', stG, {}, async ({ base, dir }) => {
      const has = (id) => !!dbGet(dir, 'SELECT id FROM couples WHERE id = ?', id);
      // 30 天不活跃：31 天被清、29 天保留；member 行一并删除
      assert.equal(has('cIdle'), false, '31-day idle couple cleared by startup GC');
      assert.equal(dbRows(dir, "SELECT id FROM members WHERE couple_id = 'cIdle'").length, 0, 'idle couple members removed');
      assert.equal(has('cFresh'), true, '29-day idle couple kept');
      assert.equal(dbRows(dir, "SELECT id FROM members WHERE couple_id = 'cFresh'").length, 2);
      // pending 过期 24h 后清：25h 前过期被清、23h 前过期保留
      assert.equal(has('cPendOld'), false, 'pending expired 25h ago cleared');
      assert.equal(has('cPendNew'), true, 'pending expired 23h ago kept');
      // token 语义：被清 couple 的 legacy token 401；保留的可用
      assert.equal((await get(base, '/state', tIdle)).status, 401, 'idle-cleared legacy token -> 401');
      assert.equal((await get(base, '/state', tFresh)).status, 200, 'fresh couple token still valid');
      assert.equal((await get(base, '/state', tPendOld)).status, 401, 'expired-pending token -> 401');
      const pn = await get(base, '/state', tPendNew);
      assert.equal(pn.status, 200); assert.equal(pn.json.couple.pending, true);
      ok('GC: 30-day idle couple cleared (31d gone / 29d kept); pending expired >24h cleared (25h gone / 23h kept); tokens follow');
    });
  }

  // ---------- R4：每 IP pending 上限（账号登录后的 /pair/create；TOGETHER_MAX_PENDING_PER_IP=3） ----------
  {
    await withServer('r4', { version: 1, couples: {} }, { TOGETHER_MAX_PENDING_PER_IP: '3' }, async ({ base }) => {
      const accts = [];
      for (let i = 1; i <= 8; i++) accts.push(await register(base, '1380000000' + i)); // 账号 1..8（合成号 13800000001..08）
      const createFrom = async (ip, acct, name) => {
        const r = await post(base, '/pair/create', { name }, { token: acct.token, ip });
        return { s: r.status, j: r.json };
      };
      const r1 = await createFrom('7.7.7.7', accts[0], '甲');
      const r2 = await createFrom('7.7.7.7', accts[1], '乙');
      const r3 = await createFrom('7.7.7.7', accts[2], '丙');
      assert.equal(r1.s, 200); assert.equal(r2.s, 200); assert.equal(r3.s, 200);
      const r4 = await createFrom('7.7.7.7', accts[3], '丁');
      assert.equal(r4.s, 429, '4th pending from same IP must be capped: ' + r4.s);
      assert.equal(r4.j.error, 'too_many_pending');
      // 其它 IP 不受影响
      assert.equal((await createFrom('8.8.8.8', accts[4], '戊')).s, 200);
      // 加入成功（pending → joined）→ 释放该 IP 名额 → 同 IP 可再建
      assert.equal((await post(base, '/pair/join', { code: r1.j.coupleCode, name: '己' }, { token: accts[5].token, ip: '9.9.9.9' })).status, 200);
      const r5 = await createFrom('7.7.7.7', accts[3], '庚');
      assert.equal(r5.s, 200, 'slot freed after join: ' + r5.s);
      // 再次满（r2,r3,r5 = 3）→ 又被拦
      const r6 = await createFrom('7.7.7.7', accts[6], '辛');
      assert.equal(r6.s, 429); assert.equal(r6.j.error, 'too_many_pending');
      // 取消 pending（/unpair）→ 也释放名额
      const un = await post(base, '/unpair', {}, { token: accts[1].token });
      assert.equal(un.status, 200);
      const r7 = await createFrom('7.7.7.7', accts[6], '壬');
      assert.equal(r7.s, 200, 'slot freed after unpair: ' + r7.s);
      ok('R4: per-IP pending cap (429 too_many_pending) for account create; other IPs unaffected; join/unpair frees slots');
    });
  }

  // ---------- R5：pending 成员轮询 /state 不 touch last_seen_at（无写放大） ----------
  {
    const tokP = '1'.repeat(64);
    const old = now - 100_000;
    const stP = {
      version: 1,
      couples: {
        cP: {
          id: 'cP', code: 'DDDDDD', createdAt: old, codeExpiresAt: now + 86400_000, joinedAt: null,
          members: [{ memberId: 'm-r5-p', role: 'a', deviceId: 'device-r5-pend', name: '待配对', tokenHash: sha(tokP), joinedAt: old, sharing: false, lastSeenAt: old, location: null }],
        },
      },
    };
    await withServer('r5', stP, { TOGETHER_ACTIVE_TOUCH_MS: '0' }, async ({ base, dir }) => {
      const r = await get(base, '/state', tokP);
      assert.equal(r.status, 200);
      assert.equal(r.json.couple.pending, true);
      assert.equal(r.json.partner, null);
      const row = dbGet(dir, "SELECT last_seen_at FROM members WHERE id = 'm-r5-p'");
      assert.equal(row.last_seen_at, old, 'pending poll must not touch last_seen_at');
      ok('R5: pending member polling /state does not touch last_seen_at (no write amplification on pending)');
    });
  }

  // ---------- 0.2.0 AI 行程分析：默认关、双方对等、清窗口、原因码、校验（legacy 兼容 + 账号 pending 校验） ----------
  {
    const tokA = '4'.repeat(64), tokB = '5'.repeat(64);
    const stAI = {
      version: 1,
      couples: {
        cAI: couple('cAI', 'AIAAAA', [
          member('a', 'device-ai-a-001', '甲', tokA, { sharing: true }),
          member('b', 'device-ai-b-002', '乙', tokB, { sharing: true }),
        ]),
      },
    };
    await withServer('ai', stAI, { TOGETHER_TRACK_MIN_SPAN_MS: '0' }, async ({ base }) => {
      const api = async (method, path, token, body) => {
        const h = {};
        if (token) h.authorization = 'Bearer ' + token;
        if (body !== undefined) h['content-type'] = 'application/json';
        const r = await fetch(base + '/api' + path, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
        let j = null; try { j = await r.json(); } catch {}
        return { status: r.status, json: j };
      };
      // 默认：都关 → A 看 B：self_off；双方 flag 均 false
      let s = await get(base, '/state', tokA);
      assert.equal(s.json.me.analysisOn, false);
      assert.equal(s.json.me.analysisAllow, false);
      assert.equal(s.json.partner.analysisOn, false);
      assert.equal(s.json.partner.analysisAllow, false);
      assert.equal(s.json.inference.reason, 'self_off');
      // B8（复核整改）：inference.text 用 0.3.0 新词「推测」；旧词「AI 行程/推断/分析我」不再出现
      assert.equal(s.json.inference.text, '还没打开『推测 TA 的行程』');
      // A 开「分析 TA」→ B 未允许 → partner_not_allowing
      let r = await api('POST', '/analysis', tokA, { on: true });
      assert.equal(r.status, 200); assert.equal(r.json.analysisOn, true); assert.equal(r.json.analysisAllow, false);
      let inf = (await get(base, '/state', tokA)).json.inference;
      assert.equal(inf.reason, 'partner_not_allowing');
      assert.equal(inf.text, 'TA 还没允许被推测（需要 TA 在设置里打开『允许 TA 推测我』）');
      // B 允许被分析 → 窗口还空 → insufficient
      r = await api('POST', '/analysis', tokB, { allow: true });
      assert.equal(r.status, 200); assert.equal(r.json.analysisAllow, true);
      inf = (await get(base, '/state', tokA)).json.inference;
      assert.equal(inf.reason, 'insufficient');
      assert.equal(inf.text, '定位点还不够，暂时推测不了（至少需要 2 个定位点）'); // 窗口为空（B 还没上报）
      // B 上报 2 个位置（allow=true → 进内存窗口）→ 可推断（原地 → stationary）
      await api('POST', '/location', tokB, { lat: 30.5, lng: 114.3, accuracy: 8 });
      await api('POST', '/location', tokB, { lat: 30.5001, lng: 114.3, accuracy: 8 });
      s = await get(base, '/state', tokA);
      assert.equal(s.json.inference.available, true, JSON.stringify(s.json.inference));
      assert.equal(s.json.inference.mode, 'stationary');
      assert.ok(s.json.inference.text && s.json.inference.text.length > 0);
      assert.ok(!/AI 行程|推断|分析 TA|允许 TA 分析我/.test(s.json.inference.text), 'B8 old wording in available text: ' + s.json.inference.text);
      // 反向：B 未开「分析 TA」→ self_off
      assert.equal((await get(base, '/state', tokB)).json.inference.reason, 'self_off');
      // B 关「允许被分析」→ partner_not_allowing，且窗口被清（再允许后 → insufficient）
      await api('POST', '/analysis', tokB, { allow: false });
      assert.equal((await get(base, '/state', tokA)).json.inference.reason, 'partner_not_allowing');
      await api('POST', '/analysis', tokB, { allow: true });
      assert.equal((await get(base, '/state', tokA)).json.inference.reason, 'insufficient', 'window must be cleared when allow off');
      // 再上报 → available；B 暂停共享 → partner_not_sharing 且窗口清
      await api('POST', '/location', tokB, { lat: 30.5, lng: 114.3, accuracy: 8 });
      await api('POST', '/location', tokB, { lat: 30.5001, lng: 114.3, accuracy: 8 });
      assert.equal((await get(base, '/state', tokA)).json.inference.available, true);
      await api('POST', '/share', tokB, { sharing: false });
      inf = (await get(base, '/state', tokA)).json.inference;
      assert.equal(inf.reason, 'partner_not_sharing');
      assert.equal(inf.text, 'TA 现在没在共享位置，暂时推测不了');
      await api('POST', '/share', tokB, { sharing: true });
      assert.equal((await get(base, '/state', tokA)).json.inference.reason, 'insufficient', 'window must be cleared when paused');
      // B8：infer.mjs 自身的 insufficient（不足 2 点 / 跨度 <2 分钟）与 stale 文案（新词，无旧词）
      const tNow = Date.now();
      assert.equal(inferTrack([], tNow).text, '定位点还不够，暂时推测不了（至少需要 2 个定位点）');
      assert.equal(inferTrack([{ t: tNow, lat: 30.5, lng: 114.3 }], tNow + 1000).text, '定位点还不够，暂时推测不了（至少需要 2 个定位点）');
      const shortSpan = inferTrack([{ t: tNow, lat: 30.5, lng: 114.3 }, { t: tNow + 30_000, lat: 30.5005, lng: 114.3 }], tNow + 31_000);
      assert.equal(shortSpan.reason, 'insufficient');
      assert.equal(shortSpan.text, '定位点还不够，暂时推测不了（至少需要 2 分钟的记录）');
      const stale = inferTrack([{ t: tNow - 3600_000, lat: 30.5, lng: 114.3 }, { t: tNow - 3500_000, lat: 30.5001, lng: 114.3 }], tNow);
      assert.equal(stale.reason, 'stale');
      assert.equal(stale.text, 'TA 的位置太久没更新了，暂时推测不了');
      for (const tx of [shortSpan.text, stale.text]) assert.ok(!/AI 行程|推断|分析 TA|允许 TA 分析我/.test(tx), 'B8 old wording: ' + tx);
      // 参数校验 / 鉴权 / pending 不可设置（0.3.0：pending 用账号 session 创建）
      assert.equal((await api('POST', '/analysis', tokA, {})).status, 400);
      assert.equal((await api('POST', '/analysis', tokA, { on: 'yes' })).status, 400);
      assert.equal((await api('POST', '/analysis', tokA, { allow: 1 })).status, 400);
      assert.equal((await api('POST', '/analysis', null, { on: true })).status, 401);
      const pendAcct = await register(base, '13800000021');
      const p = await api('POST', '/pair/create', pendAcct.token, { name: '待配对' });
      assert.equal(p.status, 200);
      assert.equal((await api('POST', '/analysis', pendAcct.token, { on: true })).status, 409);
      assert.equal((await api('POST', '/share', pendAcct.token, { sharing: true })).status, 200, 'pending member can still set sharing (0.2.2 semantics)');
      ok('AI: default off; self_off/partner_not_allowing/partner_not_sharing/insufficient; window cleared on allow-off & pause; validation');
    });
  }

  console.log(`\nALL PASS (${passed} edge checks)`);
} catch (e) {
  console.error('\nFAIL:', e && e.stack || e);
  process.exitCode = 1;
}
