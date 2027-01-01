#!/usr/bin/env node
// 0.3.0 认证/账号/迁移/短信适配器测试（test-auth.mjs；零依赖；node server/test-auth.mjs）。
// 覆盖（契约 docs/API-0.3.0.md + Lead 补充的 test 白名单）：
//   auth-core   send-code→devCode→verify 新/老账号、错码/过期/5 次作废/单次使用/新码覆盖旧码、多 session、logout、
//               未配对 /state + 409 not_paired、/pair/* 需账号、错误码、配对/位置/AI 开关、注销 delete（解除配对+删账号+对方回未配对）
//   allowlist   TOGETHER_SMS_TEST_ALLOWLIST：白名单内放行、白名单外 403 sms_not_open、不泄露完整手机号/验证码日志
//   short-ttl   验证码过期、会话 30 天滚动（短 TTL 模拟：使用即续期、闲置到期 401）
//   rl-*        限流：同号 60s 冷却、同号 10/天、同 IP 30/h、全局 300/h、verify 同号 10/10min & 同 IP 30/10min、delete 5/h
//   migration   预置 legacy state.json → 启动导入 DB（DEMO77 等保留 token_hash/位置/昵称/共享/AI）→ 旧 token 兼容读写 →
//               legacyToken 绑定（未绑定→绑定并撤销旧 token；已绑定/无效/账号已有 member→忽略）→ 双方登录后仍同一对 →
//               账号/legacy 解除、注销；state.json → state.json.migrated-0.3.0
//   http-sms    http 适配器（本地 mock：头/body 模板/{min}、json:code==0 成功判定、业务失败/HTTP 失败/超时 → 502 sms_failed、不泄密日志）
//   gate        B1/B2 发布门禁：默认 none（/health.sms="none"、send-code 503 sms_not_configured、无 devCode）；
//               test fail-fast（缺 ALLOW_INSECURE_TEST / 缺白名单 / 非合成号 → exit 1）；http 启动校验（缺 URL / 非回环 http /
//               缺/空/过短/占位 pepper → exit 1，不打印值）；合法 http 启动 + 不可达 → 502 sms_failed
//   （B4：auth-core 断言未配对 4 端点 409 且服务日志无 TypeError；B8：auth-core 断言 inference.text 新词且无旧词）
// 用法：node server/test-auth.mjs（临时端口 + 临时目录；不触碰生产/真实数据）
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';
import { SYNTHETIC_TEST_PHONES } from './sms.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = join(HERE, 'server.mjs');
const sha = (s) => createHash('sha256').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now();
const wrongOf = (code) => (code === '000000' ? '111111' : '000000');
// 测试用合法 pepper（≥16 字符、非占位；http 模式启动校验用）
const TEST_PEPPER = 'test-pepper-0123456789abcdef';

let passed = 0;
const ok = (msg) => { passed++; console.log('  ok  ' + msg); };

// 起子进程时剥掉父 shell 可能导出的 TOGETHER_*，避免测试受外部 env 干扰
function baseEnv() {
  const out = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith('TOGETHER_')) out[k] = v;
  return out;
}

/**
 * 启动预期失败的进程（B1/B2 fail-fast 门禁）：等待退出，返回 {code, stderr}；超时未退出则杀掉并返回 code='timeout'。
 */
function expectStartupFail(tag, env) {
  return new Promise((resolve) => {
    const dir = mkdtempSync(join(tmpdir(), `together-auth-fail-${tag}-`));
    const port = 3311 + Math.floor(Math.random() * 700);
    const child = spawn(process.execPath, [SERVER], {
      env: { ...baseEnv(), TOGETHER_PORT: String(port), TOGETHER_HOST: '127.0.0.1', TOGETHER_DATA_DIR: dir, TOGETHER_SMS_PROVIDER: 'none', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 6000);
    child.on('exit', (code) => {
      clearTimeout(timer);
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
      resolve({ code, stderr: err, stdout: out });
    });
  });
}

// ───────────────────────────── 测试工具 ─────────────────────────────
async function withServer(tag, opts, fn) {
  const { state, env = {}, rawEnv } = opts || {};
  const dir = mkdtempSync(join(tmpdir(), `together-auth-${tag}-`));
  if (state) writeFileSync(join(dir, 'state.json'), JSON.stringify(state), { mode: 0o600 });
  const port = 3311 + Math.floor(Math.random() * 700);
  // 默认：test 模式 + 显式不安全开关 + 合成号全量白名单（B1 门禁）；rawEnv 用于测 none / http / fail-fast 场景
  const childEnv = rawEnv !== undefined
    ? { ...baseEnv(), TOGETHER_PORT: String(port), TOGETHER_HOST: '127.0.0.1', TOGETHER_DATA_DIR: dir, ...rawEnv }
    : { ...baseEnv(), TOGETHER_PORT: String(port), TOGETHER_HOST: '127.0.0.1', TOGETHER_DATA_DIR: dir, TOGETHER_SMS_PROVIDER: 'test', TOGETHER_ALLOW_INSECURE_TEST: '1', TOGETHER_SMS_TEST_ALLOWLIST: SYNTHETIC_TEST_PHONES, ...env };
  const child = spawn(process.execPath, [SERVER], {
    env: childEnv,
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
    await fn({ base, dir, port, log: () => log });
  } finally {
    child.kill('SIGTERM');
    await sleep(300);
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
}

function dbRows(dir, sql, ...params) {
  const db = new DatabaseSync(join(dir, 'together.db'));
  try {
    db.exec('PRAGMA busy_timeout = 3000');
    return db.prepare(sql).all(...params);
  } finally {
    try { db.close(); } catch {}
  }
}
const dbGet = (dir, sql, ...params) => dbRows(dir, sql, ...params)[0];

const api = async (base, method, path, { token, body, ip } = {}) => {
  const headers = {};
  if (token) headers.authorization = 'Bearer ' + token;
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (ip) headers['x-real-ip'] = ip;
  const r = await fetch(base + '/api' + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  let json = null; try { json = await r.json(); } catch {}
  return { status: r.status, json, retryAfter: r.headers.get('retry-after') };
};
const get = (base, path, token, ip) => api(base, 'GET', path, { token, ip });
const post = (base, path, body, { token, ip } = {}) => api(base, 'POST', path, { token, body: body || {}, ip });

async function sendCode(base, phone, opts = {}) {
  const r = await post(base, '/auth/send-code', { phone }, opts);
  return r;
}
async function verify(base, phone, code, opts = {}) {
  return post(base, '/auth/verify', { phone, code, ...(opts.legacyToken ? { legacyToken: opts.legacyToken } : {}) }, opts);
}
/** 走完整 test 模式登录；返回 { token, accountId, isNew, boundLegacy, paired, pair, res } */
async function login(base, phone, opts = {}) {
  const sc = await sendCode(base, phone, opts);
  assert.equal(sc.status, 200, `send-code status=${sc.status} body=${JSON.stringify(sc.json)}`);
  assert.match(String(sc.json.devCode || ''), /^\d{6}$/, 'test mode must return devCode');
  const vr = await verify(base, phone, sc.json.devCode, opts);
  assert.equal(vr.status, 200, `verify status=${vr.status} body=${JSON.stringify(vr.json)}`);
  return { token: vr.json.accountToken, accountId: vr.json.accountId, isNew: vr.json.isNew, boundLegacy: vr.json.boundLegacy, paired: vr.json.paired, pair: vr.json.pair, res: vr.json };
}

const PHONE_RE = /^1[3-9]\d{9}$/;
try {

  // ═════════════════════════ A. auth-core：登录/账号/配对/错误码/注销 ═════════════════════════
  {
    const env = { TOGETHER_SMS_COOLDOWN_MS: '0', TOGETHER_TRACK_MIN_SPAN_MS: '0' };
    await withServer('core', { env }, async ({ base, dir, log }) => {
      const A = '13800000001', B = '13800000002', C = '13800000003', E = '13800000005', F = '13800000006', U = '13800000099';

      // health
      let h = await get(base, '/health');
      assert.equal(h.status, 200);
      assert.equal(h.json.version, '0.3.0'); assert.equal(h.json.storage, 'sqlite'); assert.equal(h.json.sms, 'test');

      // 手机号校验（400 bad_phone；不消耗发码）
      for (const bad of ['', '12345', '23800000001', '1380000000a', '138000000011', '+8613800000001']) {
        const r = await sendCode(base, bad);
        assert.equal(r.status, 400, `bad phone ${JSON.stringify(bad)} -> ${r.status}`);
        assert.equal(r.json.error, 'bad_phone');
      }

      // send-code：统一 200 + devCode（test 模式）；不泄露是否已注册（新号先发、注册后再发形状一致）
      const scA = await sendCode(base, A);
      assert.equal(scA.status, 200);
      assert.equal(scA.json.ok, true); assert.equal(scA.json.ttlSec, 300);
      assert.match(scA.json.devCode, /^\d{6}$/);
      const devA = scA.json.devCode;

      // 错码 → 400 bad_code；无验证码的手机号 → 同 400 bad_code（统一，不区分）
      let r = await verify(base, A, wrongOf(devA));
      assert.equal(r.status, 400); assert.equal(r.json.error, 'bad_code');
      r = await verify(base, U, '123456');
      assert.equal(r.status, 400); assert.equal(r.json.error, 'bad_code');

      // 正确码 → 新账号
      let v = await verify(base, A, devA);
      assert.equal(v.status, 200);
      assert.equal(v.json.ok, true);
      assert.equal(v.json.isNew, true);
      assert.match(v.json.accountToken, /^[a-f0-9]{64}$/);
      assert.match(v.json.accountId, /^u_[a-f0-9]{16}$/);
      assert.equal(v.json.boundLegacy, false);
      assert.equal(v.json.paired, false);
      assert.equal(v.json.pair, null);
      assert.equal(v.json.phoneMasked, '138****0001');
      const acctA = v.json.accountId;
      let tokA = v.json.accountToken;
      // DB：验证码已消费（单次使用）；session 只存哈希；accounts 存手机号
      assert.equal(dbRows(dir, 'SELECT phone FROM sms_codes WHERE phone = ?', A).length, 0, 'code consumed on success');
      const sess = dbRows(dir, 'SELECT token_hash FROM sessions WHERE account_id = ?', acctA);
      assert.equal(sess.length, 1);
      assert.equal(sess[0].token_hash, sha(tokA));
      assert.notEqual(sess[0].token_hash, tokA, 'raw token must not be stored');
      // /auth/me
      let me = await get(base, '/auth/me', tokA);
      assert.equal(me.status, 200);
      assert.equal(me.json.accountId, acctA);
      assert.equal(me.json.phoneMasked, '138****0001');
      assert.equal(me.json.paired, false);
      assert.ok(me.json.createdAt > 0 && me.json.lastLoginAt > 0);

      // 未配对 /state + 409 not_paired + 401
      let st = await get(base, '/state', tokA);
      assert.equal(st.status, 200);
      assert.equal(st.json.ok, true); assert.equal(st.json.paired, false);
      assert.equal(st.json.couple, null); assert.equal(st.json.partner, null); assert.equal(st.json.inference, null);
      assert.equal(st.json.me.phoneMasked, '138****0001');
      assert.ok(st.json.serverTime > 0);
      for (const [m, p, b] of [['POST', '/share', { sharing: true }], ['POST', '/location', { lat: 30.5, lng: 114.3 }], ['POST', '/analysis', { on: true }], ['POST', '/unpair', {}]]) {
        const rr = await post(base, p, b, { token: tokA });
        assert.equal(rr.status, 409, `${p} unpaired -> ${rr.status}`);
        assert.equal(rr.json.error, 'not_paired');
      }
      // B4（复核整改）：未配对 4 端点必须短路（旧 needMember 失效会继续进 handler 抛 TypeError 栈；HTTP 仍 409）
      assert.ok(!log().includes('TypeError'), 'unpaired /share|/location|/analysis|/unpair must short-circuit cleanly (no TypeError in server log)');
      assert.equal((await post(base, '/pair/create', { name: 'x' })).status, 401, 'pair/create without token -> 401');
      assert.equal((await post(base, '/pair/create', { name: 'x' }, { token: 'ab'.repeat(32) })).status, 401, 'pair/create with unknown legacy-like token -> 401');
      ok('auth-core: phone validation, send-code/verify (new account), single-use code, /auth/me, unpaired state + 409 not_paired');

      // 配对：A 创建（deviceId 非法也忽略）；重试同码；未配对 state
      const cr = await post(base, '/pair/create', { name: '小明', deviceId: 'not-valid-device' }, { token: tokA });
      assert.equal(cr.status, 200, 'create ' + JSON.stringify(cr.json));
      assert.equal(cr.json.ok, true);
      assert.match(cr.json.coupleCode, /^[A-HJ-NP-Z2-9]{6}$/);
      assert.equal(cr.json.role, 'a'); assert.equal(cr.json.joined, false);
      assert.ok(cr.json.expiresAt > now());
      assert.equal(cr.json.memberToken, undefined);
      const codeA = cr.json.coupleCode;
      const cr2 = await post(base, '/pair/create', { name: '小明' }, { token: tokA });
      assert.equal(cr2.status, 200); assert.equal(cr2.json.coupleCode, codeA);
      st = await get(base, '/state', tokA);
      assert.equal(st.json.couple.pending, true); assert.equal(st.json.partner, null);
      assert.equal(st.json.me.name, '小明'); assert.equal(st.json.me.sharing, false);
      assert.equal(st.json.me.phoneMasked, '138****0001');
      // 自加入 / 错误码
      r = await post(base, '/pair/join', { code: codeA }, { token: tokA });
      assert.equal(r.status, 400); assert.equal(r.json.error, 'self_join');
      // C 注册后试错码
      const acctC = await login(base, C);
      const tokC = acctC.token;
      r = await post(base, '/pair/join', { code: 'ZZZZZZ' }, { token: tokC });
      assert.equal(r.status, 404); assert.equal(r.json.error, 'invalid_code');
      r = await post(base, '/pair/join', { code: 'abc' }, { token: tokC });
      assert.equal(r.status, 400); assert.equal(r.json.error, 'bad_code');
      // B 注册并加入（规范化大小写/空格）
      const acctB = await login(base, B);
      let tokB = acctB.token;
      r = await post(base, '/pair/join', { code: ` ${codeA.toLowerCase()} `, name: '小红' }, { token: tokB });
      assert.equal(r.status, 200, 'join ' + JSON.stringify(r.json));
      assert.equal(r.json.coupleCode, codeA); assert.equal(r.json.role, 'b'); assert.equal(r.json.joined, true);
      assert.equal(r.json.partnerName, '小明'); assert.equal(r.json.memberToken, undefined);
      assert.equal((await get(base, '/auth/me', tokA)).json.paired, true);
      assert.equal((await get(base, '/auth/me', tokB)).json.paired, true);
      st = await get(base, '/state', tokA);
      assert.equal(st.json.couple.pending, false);
      assert.equal(st.json.partner.name, '小红'); assert.equal(st.json.partner.sharing, false);
      assert.equal(st.json.partner.online, true); assert.equal(st.json.partner.location, null);
      st = await get(base, '/state', tokB);
      assert.equal(st.json.partner.name, '小明'); assert.equal(st.json.me.name, '小红'); assert.equal(st.json.me.phoneMasked, '138****0002');
      // 已加入成员重试 join：幂等、不新增成员
      r = await post(base, '/pair/join', { code: codeA, name: '小红' }, { token: tokB });
      assert.equal(r.status, 200); assert.equal(r.json.role, 'b'); assert.equal(r.json.partnerName, '小明');
      const cid = dbGet(dir, 'SELECT id FROM couples WHERE code = ?', codeA).id;
      assert.equal(dbRows(dir, 'SELECT id FROM members WHERE couple_id = ?', cid).length, 2, 'join retry must not add member');
      // 第三人用已用码 → code_used
      const acctE = await login(base, E);
      r = await post(base, '/pair/join', { code: codeA }, { token: acctE.token });
      assert.equal(r.status, 409); assert.equal(r.json.error, 'code_used');
      // 已配对不能再 create / 不能 join 别的码；pending 自加入
      r = await post(base, '/pair/create', { name: 'x' }, { token: tokA });
      assert.equal(r.status, 409); assert.equal(r.json.error, 'already_paired');
      r = await post(base, '/pair/create', { name: 'x' }, { token: tokB });
      assert.equal(r.status, 409); assert.equal(r.json.error, 'already_paired');
      r = await post(base, '/pair/create', { name: '路人' }, { token: tokC });
      assert.equal(r.status, 200);
      assert.equal(r.json.joined, false);
      const codeC = r.json.coupleCode;
      r = await post(base, '/pair/join', { code: codeC }, { token: tokA });
      assert.equal(r.status, 409); assert.equal(r.json.error, 'already_paired');
      r = await post(base, '/pair/join', { code: codeC }, { token: tokB });
      assert.equal(r.status, 409); assert.equal(r.json.error, 'already_paired');
      r = await post(base, '/pair/join', { code: codeC }, { token: tokC });
      assert.equal(r.status, 400); assert.equal(r.json.error, 'self_join');
      ok('auth-core: pair/create|join (account sessions), self_join/invalid_code/bad_code/code_used/already_paired, join retry idempotent');

      // 共享/位置/暂停/恢复/AI 双开关（0.2.2 语义，账号认证）
      r = await post(base, '/share', { sharing: true }, { token: tokA });
      assert.equal(r.status, 200); assert.equal(r.json.sharing, true);
      r = await post(base, '/location', { lat: 30.5928, lng: 114.3055, accuracy: 25, address: '湖北省武汉市武昌区' }, { token: tokA });
      assert.equal(r.status, 200); assert.equal(r.json.sharing, true);
      st = await get(base, '/state', tokB);
      const p = st.json.partner;
      assert.equal(p.location.lat, 30.5928); assert.equal(p.location.lng, 114.3055);
      assert.equal(p.location.address, '湖北省武汉市武昌区'); assert.equal(p.location.accuracy, 25);
      assert.equal(p.location.battery, undefined); assert.ok(p.updatedAt > 0); assert.equal(p.online, true);
      // 暂停清位置
      r = await post(base, '/location', { sharing: false }, { token: tokA });
      assert.equal(r.status, 200); assert.equal(r.json.sharing, false);
      st = await get(base, '/state', tokB);
      assert.equal(st.json.partner.sharing, false); assert.equal(st.json.partner.location, null); assert.equal(st.json.partner.updatedAt, null);
      // 在途位置不翻回
      r = await post(base, '/location', { lat: 30.593, lng: 114.306, accuracy: 10 }, { token: tokA });
      assert.equal(r.status, 200); assert.equal(r.json.sharing, false);
      // 恢复不暴露旧坐标；新位置才可见
      assert.equal((await post(base, '/share', { sharing: true }, { token: tokA })).status, 200);
      st = await get(base, '/state', tokB);
      assert.equal(st.json.partner.sharing, true); assert.equal(st.json.partner.location, null);
      await post(base, '/location', { lat: 30.593, lng: 114.306, accuracy: 10 }, { token: tokA });
      assert.equal((await get(base, '/state', tokB)).json.partner.location.lat, 30.593);
      // 校验
      assert.equal((await post(base, '/location', { lat: 91, lng: 0 }, { token: tokA })).status, 400);
      assert.equal((await post(base, '/location', { lat: '30.5', lng: '114.3' }, { token: tokA })).status, 400);
      assert.equal((await post(base, '/location', {}, { token: tokA })).status, 400);
      assert.equal((await post(base, '/share', {}, { token: tokA })).status, 400);
      assert.equal((await post(base, '/share', { sharing: 'false' }, { token: tokA })).status, 400);
      // AI 双开关 + 原因码 + B8 新文案（0.3.0「推测」新词；不得再出现「AI 行程分析/分析我/推断」）
      const oldWord = /AI 行程|推断|分析 TA|允许 TA 分析我/;
      r = await post(base, '/analysis', { on: true }, { token: tokA });
      assert.equal(r.status, 200); assert.equal(r.json.analysisOn, true); assert.equal(r.json.analysisAllow, false);
      let inf = (await get(base, '/state', tokA)).json.inference;
      assert.equal(inf.reason, 'partner_not_allowing');
      assert.ok(inf.text.includes('还没允许被推测') && inf.text.includes('允许 TA 推测我'), 'B8 new wording: ' + inf.text);
      assert.ok(!oldWord.test(inf.text), 'B8: old wording must be gone: ' + inf.text);
      r = await post(base, '/analysis', { allow: true }, { token: tokB });
      assert.equal(r.status, 200); assert.equal(r.json.analysisAllow, true);
      inf = (await get(base, '/state', tokA)).json.inference;
      assert.equal(inf.reason, 'partner_not_sharing', 'B not sharing yet');
      assert.equal(inf.text, 'TA 现在没在共享位置，暂时推测不了');
      await post(base, '/share', { sharing: true }, { token: tokB });
      inf = (await get(base, '/state', tokA)).json.inference;
      assert.equal(inf.reason, 'insufficient');
      assert.equal(inf.text, '定位点还不够，暂时推测不了（至少需要 2 个定位点）'); // 窗口为空（B 还没上报）
      await post(base, '/location', { lat: 30.5, lng: 114.3, accuracy: 8 }, { token: tokB });
      await post(base, '/location', { lat: 30.5001, lng: 114.3, accuracy: 8 }, { token: tokB });
      inf = (await get(base, '/state', tokA)).json.inference;
      assert.equal(inf.available, true, JSON.stringify(inf)); assert.equal(inf.mode, 'stationary');
      assert.ok(!oldWord.test(inf.text), 'B8: old wording must be gone: ' + inf.text);
      inf = (await get(base, '/state', tokB)).json.inference;
      assert.equal(inf.reason, 'self_off');
      assert.equal(inf.text, '还没打开『推测 TA 的行程』');
      await post(base, '/analysis', { on: false }, { token: tokA });
      inf = (await get(base, '/state', tokA)).json.inference;
      assert.equal(inf.reason, 'self_off');
      assert.equal(inf.text, '还没打开『推测 TA 的行程』');
      for (const bad of [{}, { on: 'yes' }, { allow: 1 }]) {
        const rr = await post(base, '/analysis', bad, { token: tokA });
        assert.equal(rr.status, 400, 'analysis ' + JSON.stringify(bad));
      }
      ok('auth-core: share/location/pause/resume/validation + AI toggles & reason codes + B8 new wording (推测新词, 无旧词)');

      // 多 session / logout（仅撤销当前 session）
      const A2 = await login(base, A);
      assert.equal(A2.isNew, false); assert.equal(A2.accountId, acctA);
      assert.notEqual(A2.token, tokA);
      assert.equal((await get(base, '/auth/me', tokA)).status, 200, 'old session still valid');
      assert.equal((await get(base, '/auth/me', A2.token)).status, 200);
      r = await post(base, '/auth/logout', {}, { token: A2.token });
      assert.equal(r.status, 200); assert.equal(r.json.ok, true);
      assert.equal((await get(base, '/state', A2.token)).status, 401, 'logged-out session revoked');
      assert.equal((await get(base, '/state', tokA)).status, 200, 'other session unaffected by logout');
      // legacy/无效 token 调 logout → 200 no-op；无 token → 401
      assert.equal((await post(base, '/auth/logout', {}, { token: 'cd'.repeat(32) })).json.ok, true);
      assert.equal((await post(base, '/auth/logout', {})).status, 401);
      r = await post(base, '/auth/logout', {}, { token: tokA });
      assert.equal(r.status, 200);
      assert.equal((await get(base, '/state', tokA)).status, 401);
      const A3 = await login(base, A);
      assert.equal(A3.isNew, false); assert.equal(A3.accountId, acctA);
      tokA = A3.token;
      ok('auth-core: multi-session, logout revokes only current session, legacy/invalid logout no-op, re-login isNew=false');

      // 单次使用 + 新码覆盖旧码
      const C2 = await login(base, C);
      assert.equal(C2.isNew, false); assert.equal(C2.accountId, acctC.accountId);
      assert.notEqual(C2.accountId, acctA.accountId);
      // 单次使用：刚才的码再用一次 → bad_code
      const lastC = await sendCode(base, C);
      const c1 = lastC.json.devCode;
      const CC = await verify(base, C, c1);
      assert.equal(CC.status, 200);
      const reuse = await verify(base, C, c1);
      assert.equal(reuse.status, 400); assert.equal(reuse.json.error, 'bad_code');
      // 新码覆盖旧码：发两次，旧码失效，新码可用
      const oldC = (await sendCode(base, C)).json.devCode;
      const newC = (await sendCode(base, C)).json.devCode;
      assert.notEqual(oldC, newC);
      assert.equal((await verify(base, C, oldC)).status, 400, 'old code invalidated by newer code');
      assert.equal((await verify(base, C, newC)).status, 200, 'new code works');
      ok('auth-core: single-use code; new code overwrites old code');

      // 错 5 次作废
      const Fsc = await sendCode(base, F);
      const fdev = Fsc.json.devCode;
      const fwrong = wrongOf(fdev);
      for (let i = 0; i < 5; i++) {
        const rr = await verify(base, F, fwrong);
        assert.equal(rr.status, 400, `wrong attempt ${i + 1} -> ${rr.status}`);
        assert.equal(rr.json.error, 'bad_code');
      }
      assert.equal(dbRows(dir, 'SELECT phone FROM sms_codes WHERE phone = ?', F).length, 0, 'code row invalidated after 5 wrong attempts');
      assert.equal((await verify(base, F, fdev)).status, 400, 'correct code rejected after 5 wrong attempts (invalidated)');
      // 重新发码可正常注册
      const F2 = await login(base, F);
      assert.equal(F2.isNew, true);
      ok('auth-core: 5 wrong attempts invalidate code; fresh code registers normally');

      // 注销账号：解除配对 + 删账号/sessions/手机号/轨迹；对方（账号）保留、回未配对
      r = await post(base, '/auth/delete', {}, { token: tokA });
      assert.equal(r.status, 200); assert.equal(r.json.ok, true);
      assert.equal((await get(base, '/auth/me', tokA)).status, 401, 'deleted account token -> 401');
      assert.equal((await get(base, '/state', tokA)).status, 401);
      st = await get(base, '/state', tokB);
      assert.equal(st.status, 200);
      assert.equal(st.json.paired, false); assert.equal(st.json.couple, null); assert.equal(st.json.partner, null);
      assert.equal(st.json.me.phoneMasked, '138****0002');
      assert.equal((await get(base, '/auth/me', tokB)).json.paired, false);
      // DB：couple/members 删、账号删、sessions 删；B 的账号保留；C 的 pending 对不受影响
      assert.equal(dbRows(dir, 'SELECT id FROM couples WHERE code = ?', codeA).length, 0);
      assert.equal(dbRows(dir, 'SELECT id FROM members WHERE account_id = ?', acctA).length, 0);
      assert.equal(dbRows(dir, 'SELECT id FROM accounts WHERE id = ?', acctA).length, 0);
      assert.equal(dbRows(dir, 'SELECT token_hash FROM sessions WHERE account_id = ?', acctA).length, 0);
      assert.equal(dbRows(dir, 'SELECT id FROM accounts WHERE id = ?', acctB.accountId).length, 1, 'partner account retained');
      assert.equal(dbRows(dir, 'SELECT id FROM members WHERE account_id = ?', acctB.accountId).length, 0, 'partner member removed');
      assert.equal(dbRows(dir, 'SELECT id FROM couples WHERE code = ?', codeC).length, 1, 'unrelated pending couple untouched');
      assert.equal(dbRows(dir, 'SELECT phone FROM accounts WHERE phone = ?', A).length, 0, 'phone deleted with account');
      // 对方可重新配对
      r = await post(base, '/pair/create', { name: '小红' }, { token: tokB });
      assert.equal(r.status, 200); assert.equal(r.json.joined, false);
      // A 重新注册 → 新账号（isNew:true、新 accountId、未配对）
      const Anew = await login(base, A);
      assert.equal(Anew.isNew, true);
      assert.notEqual(Anew.accountId, acctA);
      assert.equal(Anew.paired, false);
      assert.equal((await get(base, '/state', Anew.token)).json.paired, false);
      // 未配对账号也能注销（无 member）
      r = await post(base, '/auth/delete', {}, { token: Anew.token });
      assert.equal(r.status, 200);
      assert.equal((await get(base, '/auth/me', Anew.token)).status, 401);
      assert.equal(dbRows(dir, 'SELECT id FROM accounts WHERE id = ?', Anew.accountId).length, 0);
      ok('auth-core: /auth/delete unpairs + deletes account/sessions/phone; partner account retained & unpaired; re-register new account; unpaired delete ok');

      // 日志卫生：无完整手机号、无明文 token/验证码
      const lg = log();
      for (const ph of [A, B, C, E, F, U]) assert.ok(!lg.includes(ph), `server log must not contain full phone ${ph}`);
      for (const t of [tokA, tokB, tokC, acctE.token]) assert.ok(!lg.includes(t), 'server log must not contain raw token');
      assert.ok(lg.includes('138****0001'), 'logs should mask phone');
      ok('auth-core: log hygiene (no full phone numbers / raw tokens in server log)');
    });
  }

  // ═════════════════════════ B. test 模式白名单（TOGETHER_SMS_TEST_ALLOWLIST） ═════════════════════════
  {
    // 白名单只接受本地合成号 138000000xx；P3 是白名单外的普通号（非合成号，仅用于验证 403，不进入白名单）
    const env = { TOGETHER_SMS_COOLDOWN_MS: '0', TOGETHER_SMS_TEST_ALLOWLIST: '13800000001, 13800000002' };
    await withServer('allow', { env }, async ({ base, log }) => {
      const P1 = '13800000001', P2 = '13800000002', P3 = '13900000002';
      assert.equal((await sendCode(base, '123')).status, 400, 'bad phone still 400 before allowlist');
      const sc1 = await sendCode(base, P1);
      assert.equal(sc1.status, 200, 'allowlisted phone can send');
      assert.match(sc1.json.devCode, /^\d{6}$/);
      // 手机号去空格后仍命中白名单（契约 §0：去空格）；新码覆盖旧码 → 以最新码验证
      const scSpaced = await sendCode(base, ' 138 0000 0001 ');
      assert.equal(scSpaced.status, 200, 'spaces stripped -> same allowlisted phone accepted');
      assert.match(scSpaced.json.devCode, /^\d{6}$/);
      const sc2 = await sendCode(base, P2);
      assert.equal(sc2.status, 200, 'second allowlisted phone can send');
      const sc3 = await sendCode(base, P3);
      assert.equal(sc3.status, 403, 'non-allowlisted phone -> 403');
      assert.equal(sc3.json.error, 'sms_not_open');
      assert.ok(typeof sc3.json.message === 'string' && sc3.json.message.length > 0);
      // 非白名单 verify 也不能通过（无码可验）；白名单内正常登录
      assert.equal((await verify(base, P3, '123456')).status, 400);
      const v1 = await verify(base, P1, scSpaced.json.devCode);
      assert.equal(v1.status, 200); assert.equal(v1.json.isNew, true);
      const v2 = await verify(base, P2, sc2.json.devCode);
      assert.equal(v2.status, 200); assert.equal(v2.json.isNew, true);
      // 白名单外重复请求仍 403（不是 429；不耗限流桶）
      assert.equal((await sendCode(base, P3)).status, 403);
      // 白名单内再次发码（冷却 0）仍 200
      assert.equal((await sendCode(base, P1)).status, 200);
      // 日志：不打印完整手机号、不打印验证码；启动 WARN + allowlist 计数
      const lg = log();
      for (const ph of [P1, P2, P3]) assert.ok(!lg.includes(ph), `log must not contain full phone ${ph}`);
      assert.ok(!lg.includes(scSpaced.json.devCode), 'log must not contain devCode');
      assert.ok(!lg.includes(sc2.json.devCode), 'log must not contain devCode');
      assert.ok(lg.includes('WARN') && lg.includes('allowlist: 2'), 'startup WARN + allowlist count logged');
      ok('allowlist: allowlisted phones (with spaces stripped) get devCode; non-allowlisted -> 403 sms_not_open (before verify/limits); log clean');
    });
  }

  // ═════════════════════════ C. 验证码过期 + 会话滚动/过期（短 TTL 模拟） ═════════════════════════
  {
    const env = { TOGETHER_SMS_COOLDOWN_MS: '0', TOGETHER_SMS_CODE_TTL_MS: '250', TOGETHER_SESSION_TTL_MS: '1200' };
    await withServer('ttl', { env }, async ({ base }) => {
      const P = '13800000031';
      const sc = await sendCode(base, P);
      assert.equal(sc.status, 200);
      await sleep(360);
      const exp = await verify(base, P, sc.json.devCode);
      assert.equal(exp.status, 400, 'expired code -> 400');
      assert.equal(exp.json.error, 'bad_code');
      // 重新发码，正常登录
      const sc2 = await sendCode(base, P);
      assert.equal(sc2.status, 200);
      const v = await verify(base, P, sc2.json.devCode);
      assert.equal(v.status, 200);
      const tok = v.json.accountToken;
      assert.equal((await get(base, '/auth/me', tok)).status, 200, 'fresh session valid');
      // 会话滚动：使用即续期（TTL=1200ms；700ms 使用 → 续到 ~1900；1400ms 再用 → 续到 ~2600）
      await sleep(700);
      assert.equal((await get(base, '/auth/me', tok)).status, 200, 'session still valid at ~700ms (touch renews)');
      await sleep(700);
      assert.equal((await get(base, '/auth/me', tok)).status, 200, 'rolling session survives past original TTL (~1400ms)');
      // 闲置超过 TTL → 401
      await sleep(1700);
      assert.equal((await get(base, '/auth/me', tok)).status, 401, 'idle session expires -> 401');
      assert.equal((await get(base, '/state', tok)).status, 401);
      ok('ttl: expired code -> bad_code; session rolling renewal on use; idle session expires -> 401');
    });
  }

  // ═════════════════════════ D. 限流（env 小值） ═════════════════════════
  {
    // D1 同号 60s 冷却
    await withServer('rl-cd', { env: { TOGETHER_SMS_COOLDOWN_MS: '60000', TOGETHER_SMS_MAX_PER_PHONE_DAY: '100', TOGETHER_SMS_MAX_PER_IP_HOUR: '100', TOGETHER_SMS_MAX_GLOBAL_HOUR: '100' } }, async ({ base }) => {
      assert.equal((await sendCode(base, '13800000041')).status, 200);
      const r = await sendCode(base, '13800000041');
      assert.equal(r.status, 429); assert.equal(r.json.error, 'too_many_requests');
      assert.ok(r.json.retryAfterSec >= 1 && r.json.retryAfterSec <= 60, 'retryAfterSec=' + r.json.retryAfterSec);
      assert.equal(r.retryAfter, String(r.json.retryAfterSec), 'Retry-After header matches');
      assert.equal((await sendCode(base, '13800000042')).status, 200, 'other phone unaffected by cooldown');
      ok('rate-limit: same-phone 60s cooldown -> 429 too_many_requests + retryAfterSec/Retry-After; other phone ok');
    });
    // D2 同号 10 次/天
    await withServer('rl-phone', { env: { TOGETHER_SMS_COOLDOWN_MS: '0', TOGETHER_SMS_MAX_PER_PHONE_DAY: '2', TOGETHER_SMS_MAX_PER_IP_HOUR: '100', TOGETHER_SMS_MAX_GLOBAL_HOUR: '100' } }, async ({ base }) => {
      assert.equal((await sendCode(base, '13800000043')).status, 200);
      assert.equal((await sendCode(base, '13800000043')).status, 200);
      const r = await sendCode(base, '13800000043');
      assert.equal(r.status, 429); assert.equal(r.json.error, 'too_many_requests');
      assert.ok(r.json.retryAfterSec >= 1 && r.json.retryAfterSec <= 86400, 'retryAfterSec=' + r.json.retryAfterSec);
      assert.equal((await sendCode(base, '13800000044')).status, 200, 'other phone unaffected by per-phone/day cap');
      ok('rate-limit: per-phone/day cap -> 429 (retryAfterSec <= 86400); other phone ok');
    });
    // D3 同 IP 30 次/小时
    await withServer('rl-ip', { env: { TOGETHER_SMS_COOLDOWN_MS: '0', TOGETHER_SMS_MAX_PER_PHONE_DAY: '100', TOGETHER_SMS_MAX_PER_IP_HOUR: '2', TOGETHER_SMS_MAX_GLOBAL_HOUR: '100' } }, async ({ base }) => {
      assert.equal((await sendCode(base, '13800000045', { ip: '10.0.0.1' })).status, 200);
      assert.equal((await sendCode(base, '13800000046', { ip: '10.0.0.1' })).status, 200);
      const r = await sendCode(base, '13800000047', { ip: '10.0.0.1' });
      assert.equal(r.status, 429); assert.equal(r.json.error, 'too_many_requests');
      assert.ok(r.json.retryAfterSec >= 1 && r.json.retryAfterSec <= 3600, 'retryAfterSec=' + r.json.retryAfterSec);
      assert.equal((await sendCode(base, '13800000048', { ip: '10.0.0.2' })).status, 200, 'other IP unaffected by per-IP/hour cap');
      ok('rate-limit: per-IP/hour cap -> 429; other IP ok');
    });
    // D4 全局 300 次/小时
    await withServer('rl-global', { env: { TOGETHER_SMS_COOLDOWN_MS: '0', TOGETHER_SMS_MAX_PER_PHONE_DAY: '100', TOGETHER_SMS_MAX_PER_IP_HOUR: '100', TOGETHER_SMS_MAX_GLOBAL_HOUR: '2' } }, async ({ base }) => {
      assert.equal((await sendCode(base, '13800000051', { ip: '10.1.0.1' })).status, 200);
      assert.equal((await sendCode(base, '13800000052', { ip: '10.1.0.2' })).status, 200);
      const r = await sendCode(base, '13800000053', { ip: '10.1.0.3' });
      assert.equal(r.status, 429); assert.equal(r.json.error, 'too_many_requests');
      assert.ok(r.json.retryAfterSec >= 1 && r.json.retryAfterSec <= 3600, 'retryAfterSec=' + r.json.retryAfterSec);
      ok('rate-limit: global/hour cap -> 429 even from fresh IP (retryAfterSec <= 3600)');
    });
    // D5 verify：同号 10 次/10 分钟、同 IP 30 次/10 分钟
    await withServer('rl-verify', { env: { TOGETHER_SMS_COOLDOWN_MS: '0', TOGETHER_SMS_MAX_PER_PHONE_DAY: '100', TOGETHER_SMS_MAX_PER_IP_HOUR: '100', TOGETHER_SMS_MAX_GLOBAL_HOUR: '100', TOGETHER_VERIFY_MAX_PER_PHONE_10MIN: '2', TOGETHER_VERIFY_MAX_PER_IP_10MIN: '3' } }, async ({ base }) => {
      const P1 = '13800000061', P2 = '13800000062', P3 = '13800000063', P4 = '13800000064';
      const sc = await sendCode(base, P1);
      assert.equal(sc.status, 200);
      const w = wrongOf(sc.json.devCode);
      // 同号：2 次尝试后第 3 次（即便码正确）也被限流
      assert.equal((await verify(base, P1, w, { ip: '20.0.0.1' })).status, 400);
      assert.equal((await verify(base, P1, w, { ip: '20.0.0.1' })).status, 400);
      const rp = await verify(base, P1, sc.json.devCode, { ip: '20.0.0.1' });
      assert.equal(rp.status, 429, 'per-phone verify cap -> 429 even with correct code');
      assert.equal(rp.json.error, 'too_many_requests');
      assert.ok(rp.json.retryAfterSec >= 1 && rp.json.retryAfterSec <= 600, 'retryAfterSec=' + rp.json.retryAfterSec);
      // 同 IP：20.0.0.2 上 P2 两次（400）+ P3 第一次（400，IP 计数到 3）+ P3 第二次（429）
      assert.equal((await verify(base, P2, '123456', { ip: '20.0.0.2' })).status, 400);
      assert.equal((await verify(base, P2, '123456', { ip: '20.0.0.2' })).status, 400);
      assert.equal((await verify(base, P3, '123456', { ip: '20.0.0.2' })).status, 400);
      const ri = await verify(base, P3, '123456', { ip: '20.0.0.2' });
      assert.equal(ri.status, 429, 'per-IP verify cap -> 429');
      assert.equal(ri.json.error, 'too_many_requests');
      assert.ok(ri.json.retryAfterSec >= 1 && ri.json.retryAfterSec <= 600, 'retryAfterSec=' + ri.json.retryAfterSec);
      // 其它 IP 不受影响
      assert.equal((await verify(base, P4, '123456', { ip: '20.0.0.3' })).status, 400, 'other IP unaffected by verify IP cap');
      ok('rate-limit: verify per-phone 2/10min (429 even with correct code) + per-IP 3/10min; other IP ok');
    });
    // D6 delete 5 次/小时
    await withServer('rl-del', { env: { TOGETHER_SMS_COOLDOWN_MS: '0' } }, async ({ base }) => {
      const acct = await login(base, '13800000071');
      const IPD = '10.9.9.9';
      const r1 = await post(base, '/auth/delete', {}, { token: acct.token, ip: IPD });
      assert.equal(r1.status, 200);
      for (let i = 2; i <= 5; i++) {
        const rr = await post(base, '/auth/delete', {}, { token: acct.token, ip: IPD });
        assert.equal(rr.status, 401, `delete attempt ${i} (token already dead) -> 401, got ${rr.status}`);
      }
      const r6 = await post(base, '/auth/delete', {}, { token: acct.token, ip: IPD });
      assert.equal(r6.status, 429, '6th delete in an hour from same IP -> 429');
      assert.equal(r6.json.error, 'too_many_requests');
      assert.ok(r6.json.retryAfterSec >= 1 && r6.json.retryAfterSec <= 3600, 'retryAfterSec=' + r6.json.retryAfterSec);
      // 其它 IP 不受影响（坏 token 仍 401 而非 429）
      assert.equal((await post(base, '/auth/delete', {}, { token: acct.token, ip: '10.9.9.10' })).status, 401);
      ok('rate-limit: /auth/delete 5/hour per IP -> 429 on 6th; other IP unaffected');
    });
  }

  // ═════════════════════════ E. 迁移 + legacy 兼容 + 绑定/撤销 ═════════════════════════
  {
    const L_A = 'a1'.repeat(32), L_B = 'b2'.repeat(32), L_E = 'e5'.repeat(32), L_F = 'f6'.repeat(32), L_G = '97'.repeat(32);
    const t0 = now();
    const oldLocTs = t0 - 5000;
    const state = {
      version: 1,
      couples: {
        cOld: {
          id: 'cOld', code: 'DEMO77', createdAt: t0 - 5 * 86400e3, codeExpiresAt: t0 - 4 * 86400e3, joinedAt: t0 - 5 * 86400e3,
          members: [
            { memberId: 'm-old-a', role: 'a', deviceId: 'device-old-a-0001', name: '小明', tokenHash: sha(L_A), joinedAt: t0 - 5 * 86400e3, sharing: true, lastSeenAt: oldLocTs, location: { lat: 30.5928, lng: 114.3055, accuracy: 12, address: '湖北省武汉市武昌区', ts: oldLocTs }, analysisOn: true, analysisAllow: true },
            { memberId: 'm-old-b', role: 'b', deviceId: 'device-old-b-0002', name: '小红', tokenHash: sha(L_B), joinedAt: t0 - 5 * 86400e3, sharing: true, lastSeenAt: oldLocTs, location: { lat: 30.6, lng: 114.31, accuracy: 20, address: '', ts: oldLocTs }, analysisOn: false, analysisAllow: true },
          ],
        },
        cOther: {
          id: 'cOther', code: 'EFGHJK', createdAt: t0 - 4 * 86400e3, codeExpiresAt: t0 - 3 * 86400e3, joinedAt: t0 - 4 * 86400e3,
          members: [
            { memberId: 'm-old-e', role: 'a', deviceId: 'device-old-e-0003', name: '阿甲', tokenHash: sha(L_E), joinedAt: t0 - 4 * 86400e3, sharing: false, lastSeenAt: t0 - 3000, location: null, analysisOn: false, analysisAllow: false },
            { memberId: 'm-old-f', role: 'b', deviceId: 'device-old-f-0004', name: '阿乙', tokenHash: sha(L_F), joinedAt: t0 - 4 * 86400e3, sharing: false, lastSeenAt: t0 - 3000, location: null, analysisOn: false, analysisAllow: false },
          ],
        },
        cPend: {
          id: 'cPend', code: 'PEND23', createdAt: t0 - 3600e3, codeExpiresAt: t0 + 86400e3, joinedAt: null,
          members: [{ memberId: 'm-old-g', role: 'a', deviceId: 'device-old-g-0005', name: '等待', tokenHash: sha(L_G), joinedAt: t0 - 3600e3, sharing: false, lastSeenAt: t0 - 3600e3, location: null }],
        },
      },
    };
    const env = { TOGETHER_SMS_COOLDOWN_MS: '0', TOGETHER_TRACK_MIN_SPAN_MS: '0', TOGETHER_ACTIVE_TOUCH_MS: '0' };
    await withServer('mig', { state, env }, async ({ base, dir }) => {
      const X = '13800000011', Y = '13800000012', Z = '13800000013', W = '13800000014';

      // 迁移完成：state.json → state.json.migrated-0.3.0；DB 导入 3 对 / 5 成员；legacy token_hash/位置/开关保留
      assert.equal(existsSync(join(dir, 'state.json')), false, 'state.json renamed after migration');
      assert.equal(existsSync(join(dir, 'state.json.migrated-0.3.0')), true, 'migrated backup kept');
      const migJson = JSON.parse(readFileSync(join(dir, 'state.json.migrated-0.3.0'), 'utf8'));
      assert.equal(Object.keys(migJson.couples).length, 3, 'migrated file keeps original couples (read-only backup)');
      assert.equal(dbRows(dir, 'SELECT id FROM couples').length, 3);
      assert.equal(dbRows(dir, 'SELECT id FROM members').length, 5);
      const mA = dbGet(dir, "SELECT * FROM members WHERE id = 'm-old-a'");
      assert.equal(mA.account_id, null); assert.equal(mA.token_kind, 'legacy');
      assert.equal(mA.token_hash, sha(L_A), 'legacy token hash preserved');
      assert.equal(mA.lat, 30.5928); assert.equal(mA.lng, 114.3055); assert.equal(mA.address, '湖北省武汉市武昌区'); assert.equal(mA.loc_ts, oldLocTs);
      assert.equal(mA.analysis_on, 1); assert.equal(mA.analysis_allow, 1);
      const mB = dbGet(dir, "SELECT * FROM members WHERE id = 'm-old-b'");
      assert.equal(mB.analysis_on, 0); assert.equal(mB.analysis_allow, 1);
      const h = await get(base, '/health');
      assert.equal(h.json.version, '0.3.0'); assert.equal(h.json.storage, 'sqlite');
      ok('migration: state.json -> DB (3 couples/5 legacy members: token_hash, location, flags preserved); original renamed state.json.migrated-0.3.0');

      // 旧 0.2.2 legacy token 继续可用（读/写/位置/AI/原因码）
      let st = await get(base, '/state', L_A);
      assert.equal(st.status, 200, 'legacy A token works after migration');
      assert.equal(st.json.me.name, '小明'); assert.equal(st.json.me.sharing, true);
      assert.equal(st.json.me.phoneMasked, undefined, 'legacy member has no phoneMasked');
      assert.equal(st.json.me.location.lat, 30.5928); assert.equal(st.json.me.location.address, '湖北省武汉市武昌区');
      assert.equal(st.json.me.analysisOn, true); assert.equal(st.json.me.analysisAllow, true);
      assert.equal(st.json.partner.name, '小红'); assert.equal(st.json.partner.location.lat, 30.6);
      assert.equal(st.json.partner.analysisOn, false); assert.equal(st.json.partner.analysisAllow, true);
      assert.equal(st.json.partner.online, true);
      // legacy 写：暂停/恢复/位置/AI
      assert.equal((await post(base, '/share', { sharing: false }, { token: L_A })).status, 200);
      let sb = await get(base, '/state', L_B);
      assert.equal(sb.json.partner.sharing, false); assert.equal(sb.json.partner.location, null);
      assert.equal((await post(base, '/share', { sharing: true }, { token: L_A })).status, 200);
      assert.equal((await post(base, '/location', { lat: 30.593, lng: 114.306, accuracy: 10, address: '武汉' }, { token: L_A })).status, 200);
      sb = await get(base, '/state', L_B);
      assert.equal(sb.json.partner.location.lat, 30.593);
      assert.equal((await post(base, '/analysis', { on: true }, { token: L_A })).status, 200);
      assert.equal((await get(base, '/state', L_A)).json.inference.reason, 'insufficient', 'B track empty after migration (in-memory only)');
      await post(base, '/location', { lat: 30.6, lng: 114.31, accuracy: 8 }, { token: L_B });
      await post(base, '/location', { lat: 30.6001, lng: 114.31, accuracy: 8 }, { token: L_B });
      assert.equal((await get(base, '/state', L_A)).json.inference.available, true, 'legacy AI inference still works');
      // legacy 不能做账号专属操作
      assert.equal((await get(base, '/auth/me', L_A)).status, 401, 'legacy /auth/me -> 401');
      assert.equal((await post(base, '/auth/logout', {}, { token: L_A })).status, 200, 'legacy logout no-op 200');
      assert.equal((await post(base, '/auth/delete', {}, { token: L_A })).status, 401, 'legacy /auth/delete -> 401');
      assert.equal((await post(base, '/pair/create', { name: 'x' }, { token: L_A })).status, 401, 'legacy /pair/create -> 401 (need account session)');
      assert.equal((await post(base, '/pair/join', { code: 'EFGHJK' }, { token: L_A })).status, 401, 'legacy /pair/join -> 401 (need account session)');
      // legacy pending：/state pending；/analysis 409；legacy /unpair 可用（旧语义）
      let sg = await get(base, '/state', L_G);
      assert.equal(sg.status, 200);
      assert.equal(sg.json.couple.pending, true); assert.equal(sg.json.partner, null); assert.equal(sg.json.me.name, '等待');
      assert.equal((await post(base, '/analysis', { on: true }, { token: L_G })).status, 409);
      assert.equal((await post(base, '/unpair', {}, { token: L_G })).status, 200);
      assert.equal((await get(base, '/state', L_G)).status, 401, 'legacy pending token invalid after unpair');
      assert.equal(dbRows(dir, "SELECT id FROM couples WHERE id = 'cPend'").length, 0);
      ok('migration: legacy tokens read/write/location/AI work; legacy /pair/* & account-only endpoints 401; legacy pending; legacy unpair');

      // legacyToken 绑定（A 先登录）：绑定 + 撤销旧 token + 保留配对/位置/昵称/共享/AI
      const Xr = await login(base, X, { legacyToken: L_A });
      assert.equal(Xr.boundLegacy, true); assert.equal(Xr.paired, true); assert.equal(Xr.isNew, true);
      assert.equal(Xr.pair.code, 'DEMO77'); assert.equal(Xr.pair.pending, false);
      assert.equal(Xr.res.phoneMasked, '138****0011');
      const tokX = Xr.token;
      assert.equal((await get(base, '/state', L_A)).status, 401, 'old legacy A token revoked after binding');
      const mA2 = dbGet(dir, "SELECT * FROM members WHERE id = 'm-old-a'");
      assert.equal(mA2.account_id, Xr.accountId); assert.equal(mA2.token_hash, null); assert.equal(mA2.token_kind, 'account');
      st = await get(base, '/state', tokX);
      assert.equal(st.status, 200);
      assert.equal(st.json.me.name, '小明'); assert.equal(st.json.me.phoneMasked, '138****0011');
      assert.equal(st.json.me.location.lat, 30.593, 'location preserved through binding');
      assert.equal(st.json.couple.code, 'DEMO77');
      assert.equal(st.json.partner.name, '小红'); assert.equal(st.json.partner.analysisOn, false); assert.equal(st.json.partner.analysisAllow, true);
      assert.equal(st.json.partner.location.lat, 30.6001);
      assert.equal((await get(base, '/auth/me', tokX)).json.paired, true);
      // 对方 B（仍是 legacy）继续可用，并看到绑定后的 A（昵称/位置/AI 开关保留）
      sb = await get(base, '/state', L_B);
      assert.equal(sb.status, 200);
      assert.equal(sb.json.partner.name, '小明'); assert.equal(sb.json.partner.analysisOn, true); assert.equal(sb.json.partner.analysisAllow, true);
      assert.equal(sb.json.partner.location.lat, 30.593);
      assert.equal(sb.json.partner.sharing, true);
      ok('migration: legacyToken bind (A) -> boundLegacy/paired true, old token revoked, pairing/location/AI preserved, legacy partner still works & sees A');

      // 双方都登录（B 也绑定）→ 同一对；旧 token 均失效
      const Yr = await login(base, Y, { legacyToken: L_B });
      assert.equal(Yr.boundLegacy, true); assert.equal(Yr.paired, true); assert.equal(Yr.isNew, true);
      assert.equal(Yr.pair.code, 'DEMO77');
      const tokY = Yr.token;
      assert.equal((await get(base, '/state', L_B)).status, 401);
      const stY = await get(base, '/state', tokY);
      assert.equal(stY.status, 200);
      assert.equal(stY.json.partner.name, '小明'); assert.equal(stY.json.me.name, '小红');
      assert.equal(stY.json.me.phoneMasked, '138****0012');
      assert.equal(stY.json.partner.location.lat, 30.593);
      assert.equal(stY.json.me.location.lat, 30.6001);
      const stX = await get(base, '/state', tokX);
      assert.equal(stX.json.partner.name, '小红'); assert.equal(stX.json.me.phoneMasked, '138****0011');
      const cOldMembers = dbRows(dir, "SELECT account_id, token_hash, token_kind FROM members WHERE couple_id = 'cOld'");
      assert.equal(cOldMembers.length, 2);
      assert.ok(cOldMembers.every((m) => m.account_id && m.token_hash === null && m.token_kind === 'account'));
      ok('migration: both partners logged in -> same couple, both account-kind, both legacy tokens revoked; phoneMasked on both');

      // 忽略 legacy 的三种情况：无效 token；已撤销 token；账号已有 member
      const Zr = await login(base, Z, { legacyToken: 'f'.repeat(64) });
      assert.equal(Zr.boundLegacy, false); assert.equal(Zr.paired, false); assert.equal(Zr.isNew, true);
      const Z2 = await login(base, Z, { legacyToken: L_A }); // L_A 已撤销 → 无效 → 忽略
      assert.equal(Z2.boundLegacy, false); assert.equal(Z2.isNew, false); assert.equal(Z2.accountId, Zr.accountId); assert.equal(Z2.paired, false);
      // X 已配对：再登录时带有效未绑定 legacyToken（L_E）→ 忽略（不抢别人的配对；L_E 仍有效）
      const X2 = await login(base, X, { legacyToken: L_E });
      assert.equal(X2.boundLegacy, false, 'account already has member -> legacyToken ignored');
      assert.equal(X2.isNew, false); assert.equal(X2.accountId, Xr.accountId); assert.equal(X2.paired, true);
      assert.equal((await get(base, '/state', L_E)).status, 200, 'L_E untouched (still valid)');
      assert.equal(dbGet(dir, "SELECT account_id FROM members WHERE id = 'm-old-e'").account_id, null);
      // 全新账号 W 带 L_E 登录 → 绑定到另一对（EFGHJK）；对方 F 仍是 legacy
      const Wr = await login(base, W, { legacyToken: L_E });
      assert.equal(Wr.boundLegacy, true); assert.equal(Wr.paired, true); assert.equal(Wr.isNew, true);
      assert.equal(Wr.pair.code, 'EFGHJK');
      const tokW = Wr.token;
      assert.equal((await get(base, '/state', L_E)).status, 401);
      const stF = await get(base, '/state', L_F);
      assert.equal(stF.status, 200); assert.equal(stF.json.partner.name, '阿甲');
      const stW = await get(base, '/state', tokW);
      assert.equal(stW.json.partner.name, '阿乙'); assert.equal(stW.json.me.name, '阿甲');
      ok('migration: ignored legacyToken (invalid / revoked / account already has member -> no hijack, L_E stays valid); fresh account binds other couple');

      // 账号–账号解除：双方回未配对、账号/会话保留；可重新配对
      assert.equal((await post(base, '/unpair', {}, { token: tokX })).status, 200);
      for (const [who, tk] of [['X', tokX], ['Y', tokY]]) {
        const s = await get(base, '/state', tk);
        assert.equal(s.status, 200); assert.equal(s.json.paired, false); assert.equal(s.json.couple, null); assert.equal(s.json.partner, null);
        assert.equal((await get(base, '/auth/me', tk)).json.paired, false);
        assert.ok(s.json.me.phoneMasked, who + ' account retained with phoneMasked');
      }
      assert.equal(dbRows(dir, "SELECT id FROM couples WHERE id = 'cOld'").length, 0);
      assert.equal(dbRows(dir, "SELECT id FROM members WHERE couple_id = 'cOld'").length, 0);
      // 重新配对（双方账号，新 code）
      const crX = await post(base, '/pair/create', { name: '小明' }, { token: tokX });
      assert.equal(crX.status, 200); assert.equal(crX.json.joined, false);
      const jY = await post(base, '/pair/join', { code: crX.json.coupleCode, name: '小红' }, { token: tokY });
      assert.equal(jY.status, 200); assert.equal(jY.json.partnerName, '小明');
      assert.equal((await get(base, '/state', tokX)).json.partner.name, '小红');
      ok('migration: account-account unpair removes couple/members, keeps accounts+sessions -> paired:false; both can re-pair');

      // 注销（账号 W，对方 F 是 legacy）→ 删配对；对方 legacy token 失效；账号删除
      assert.equal((await post(base, '/auth/delete', {}, { token: tokW })).status, 200);
      assert.equal((await get(base, '/state', L_F)).status, 401, 'legacy partner token invalid after account delete');
      assert.equal((await get(base, '/auth/me', tokW)).status, 401);
      assert.equal(dbRows(dir, "SELECT id FROM couples WHERE id = 'cOther'").length, 0);
      assert.equal(dbRows(dir, "SELECT id FROM members WHERE account_id = ?", Wr.accountId).length, 0);
      assert.equal(dbRows(dir, 'SELECT id FROM accounts WHERE id = ?', Wr.accountId).length, 0);
      ok('migration: /auth/delete with legacy partner -> pair removed, legacy partner token 401, account gone');
    });
  }

  // ═════════════════════════ E2. legacy pending 成员绑定 → 仍未配对(pending) → 同码创建 → 对方加入 ═════════════════════════
  {
    const L_G = '97'.repeat(32);
    const t0 = now();
    const state = {
      version: 1,
      couples: {
        cPend: {
          id: 'cPend', code: 'PEND01', createdAt: t0 - 3600e3, codeExpiresAt: t0 + 86400e3, joinedAt: null,
          members: [{ memberId: 'm-g', role: 'a', deviceId: 'device-g-0001', name: '等待者', tokenHash: sha(L_G), joinedAt: t0 - 3600e3, sharing: false, lastSeenAt: t0 - 3600e3, location: null }],
        },
      },
    };
    await withServer('pendbind', { state, env: { TOGETHER_SMS_COOLDOWN_MS: '0' } }, async ({ base }) => {
      const P1 = '13800000091', P2 = '13800000092';
      const v = await login(base, P1, { legacyToken: L_G });
      assert.equal(v.boundLegacy, true); assert.equal(v.paired, false, 'pending legacy member bind -> not paired yet');
      assert.deepEqual(v.pair, { code: 'PEND01', pending: true });
      assert.equal((await get(base, '/state', L_G)).status, 401, 'old legacy token revoked after binding');
      const st = await get(base, '/state', v.token);
      assert.equal(st.json.couple.pending, true); assert.equal(st.json.partner, null);
      assert.equal(st.json.me.name, '等待者'); assert.equal(st.json.me.phoneMasked, '138****0091');
      // 登录后 /pair/create：复用原 pending 码（不新建）
      const cr = await post(base, '/pair/create', { name: '等待者' }, { token: v.token });
      assert.equal(cr.status, 200); assert.equal(cr.json.coupleCode, 'PEND01'); assert.equal(cr.json.joined, false);
      // 对方（新账号）加入 → 同一对
      const j2 = await login(base, P2);
      const jn = await post(base, '/pair/join', { code: 'PEND01', name: '加入者' }, { token: j2.token });
      assert.equal(jn.status, 200, 'join after creator bound: ' + JSON.stringify(jn.json));
      assert.equal(jn.json.role, 'b'); assert.equal(jn.json.partnerName, '等待者');
      const sa = await get(base, '/state', v.token);
      assert.equal(sa.json.couple.pending, false); assert.equal(sa.json.partner.name, '加入者');
      assert.equal((await get(base, '/auth/me', v.token)).json.paired, true);
      ok('migration: legacy pending member bound -> paired:false + pair.pending; create reuses same code; partner joins -> same couple');
    });
  }

  // ═════════════════════════ F. http 短信适配器（本地 mock；模板/头/成功判定/失败/超时/日志） ═════════════════════════
  {
    const mockPort = 3401 + Math.floor(Math.random() * 100);
    let mode = 'ok';
    let last = null;
    const mock = createServer((req, res) => {
      res.on('error', () => {});
      req.on('error', () => {});
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', async () => {
        const body = Buffer.concat(chunks).toString('utf8');
        last = { method: req.method, url: req.url, headers: req.headers, body };
        if (mode === 'slow') { await sleep(900); }
        try {
          if (!res.writableEnded) {
            if (mode === 'fail') { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"code":9}'); return; }
            if (mode === 'jsonfail') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"code":1,"msg":"rejected"}'); return; }
            res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"code":0,"msg":"ok"}');
          }
        } catch {}
      });
    });
    await new Promise((r) => mock.listen(mockPort, '127.0.0.1', r));
    try {
      const env = {
        TOGETHER_SMS_PROVIDER: 'http',
        TOGETHER_SMS_PEPPER: TEST_PEPPER, // B2：http 必须非空 ≥16 字符非占位
        TOGETHER_SMS_URL: `http://127.0.0.1:${mockPort}/send`,
        TOGETHER_SMS_HEADERS: JSON.stringify({ 'X-Api-Key': 'test-key-123', 'Content-Type': 'application/json' }),
        TOGETHER_SMS_BODY: JSON.stringify({ mobile: '{phone}', content: '【在一起】验证码 {code}，{min} 分钟内有效' }),
        TOGETHER_SMS_OK: 'json:code==0',
        TOGETHER_SMS_TIMEOUT_MS: '300',
        TOGETHER_SMS_COOLDOWN_MS: '0',
        TOGETHER_SMS_MAX_PER_PHONE_DAY: '100', TOGETHER_SMS_MAX_PER_IP_HOUR: '100', TOGETHER_SMS_MAX_GLOBAL_HOUR: '100',
      };
      await withServer('http', { env }, async ({ base, log }) => {
        const P = '13800000021';
        const h = await get(base, '/health');
        assert.equal(h.json.sms, 'http', '/health.sms must report http');
        // 正常发码：不返回 devCode；mock 收到正确方法/头/模板（{phone}/{code}/{min}=5）
        const sc = await sendCode(base, P);
        assert.equal(sc.status, 200, JSON.stringify(sc.json));
        assert.equal(sc.json.ok, true); assert.equal(sc.json.ttlSec, 300);
        assert.equal(sc.json.devCode, undefined, 'http mode must NOT return devCode');
        assert.equal(last.method, 'POST');
        assert.equal(last.url, '/send');
        assert.equal(last.headers['x-api-key'], 'test-key-123');
        const sent = JSON.parse(last.body);
        assert.equal(sent.mobile, P);
        const m = /验证码 (\d{6})，5 分钟内有效/.exec(sent.content);
        assert.ok(m, 'body template rendered with code + min: ' + sent.content);
        const code = m[1];
        // 用真实收到的码 verify 成功；错码 400
        assert.equal((await verify(base, P, wrongOf(code))).status, 400);
        const v = await verify(base, P, code);
        assert.equal(v.status, 200); assert.equal(v.json.isNew, true);
        // 业务失败（HTTP 200 但 code=1，json:code==0 判失败）→ 502 sms_failed
        mode = 'jsonfail';
        let r = await sendCode(base, P);
        assert.equal(r.status, 502, 'business failure -> 502'); assert.equal(r.json.error, 'sms_failed');
        // HTTP 500 → 502 sms_failed
        mode = 'fail';
        r = await sendCode(base, P);
        assert.equal(r.status, 502); assert.equal(r.json.error, 'sms_failed');
        // 超时（mock 900ms > 超时 300ms）→ 502 sms_failed
        mode = 'slow';
        const tStart = now();
        r = await sendCode(base, P);
        const elapsed = now() - tStart;
        assert.equal(r.status, 502, 'timeout -> 502'); assert.equal(r.json.error, 'sms_failed');
        assert.ok(elapsed < 800, `timeout should fire ~300ms, elapsed=${elapsed}ms`);
        // 恢复正常：可再次发码（失败不破坏后续）
        mode = 'ok';
        r = await sendCode(base, P);
        assert.equal(r.status, 200);
        // 日志：不含完整手机号、验证码、密钥、鉴权头；含脱敏失败原因
        const lg = log();
        assert.ok(!lg.includes(P), 'log must not contain full phone');
        assert.ok(!lg.includes('test-key-123'), 'log must not contain sms key');
        assert.ok(!lg.includes('X-Api-Key') && !lg.includes('Authorization'), 'log must not contain auth headers');
        assert.ok(!lg.includes(code), 'log must not contain sms code');
        assert.ok(lg.includes('sms failed'), 'failure logged (sanitized)');
        assert.ok(lg.includes('138****0021'), 'masked phone in logs');
        ok('http-sms: template/headers/method/{min}, no devCode, json ok rule, business/HTTP/timeout failures -> 502 sms_failed, sanitized logs');
      });
    } finally {
      try { mock.closeAllConnections?.(); } catch {}
      await new Promise((r) => { try { mock.close(r); } catch { r(); } });
    }
  }

  // ═════════════════════════ G. 发布门禁（B1/B2）：none 默认 / test fail-fast / http 配置校验 ═════════════════════════
  {
    // G1 默认（不设 provider）→ none：/health.sms="none"；send-code 503 sms_not_configured；无 devCode；不落验证码
    await withServer('none', { rawEnv: {} }, async ({ base, dir, log }) => {
      const h = await get(base, '/health');
      assert.equal(h.status, 200);
      assert.equal(h.json.sms, 'none', '/health.sms must be "none" when provider unset');
      assert.equal(h.json.version, '0.3.0');
      const P = '13800000051';
      const sc = await sendCode(base, P);
      assert.equal(sc.status, 503, 'none mode send-code -> 503');
      assert.equal(sc.json.ok, false);
      assert.equal(sc.json.error, 'sms_not_configured');
      assert.ok(typeof sc.json.message === 'string' && sc.json.message.includes('短信服务还没开通'), 'message: ' + sc.json.message);
      assert.equal(sc.json.devCode, undefined, 'none mode must never return devCode');
      assert.equal((await verify(base, P, '123456')).status, 400, 'verify with no code -> 400 bad_code');
      assert.equal(dbRows(dir, 'SELECT COUNT(*) AS n FROM sms_codes')[0].n, 0, 'none mode must not store sms_codes');
      assert.equal(dbRows(dir, 'SELECT COUNT(*) AS n FROM sessions')[0].n, 0);
      const lg = log();
      assert.ok(lg.includes('provider=none') && lg.includes('WARN'), 'none mode WARN logged');
      assert.ok(!lg.includes(P), 'log must not contain full phone');
      assert.ok(!lg.includes('devCode'), 'none mode log must not mention/emit devCode');
      ok('gate: default provider=none -> /health.sms="none"; send-code 503 sms_not_configured; no devCode, no sms_codes stored, log clean');
    });
    // G1b：只设 TOGETHER_ALLOW_INSECURE_TEST=1（不设 provider）不能开启 test → 仍 none
    await withServer('none-flag', { rawEnv: { TOGETHER_ALLOW_INSECURE_TEST: '1' } }, async ({ base, log }) => {
      const h = await get(base, '/health');
      assert.equal(h.json.sms, 'none', 'ALLOW_INSECURE_TEST alone must not enable test');
      assert.equal((await sendCode(base, '13800000052')).status, 503);
      assert.ok(log().includes('TOGETHER_ALLOW_INSECURE_TEST=1 is ignored'), 'flag ignored WARN logged');
      ok('gate: TOGETHER_ALLOW_INSECURE_TEST=1 alone keeps provider=none (cannot enable test without provider=test)');
    });
    // G2 test fail-fast：缺 flag / 缺白名单 / 非合成号 → exit 1
    {
      const cases = [
        ['test-no-flag', { TOGETHER_SMS_PROVIDER: 'test', TOGETHER_SMS_TEST_ALLOWLIST: '13800000001' }, 'TOGETHER_ALLOW_INSECURE_TEST'],
        ['test-no-flag2', { TOGETHER_SMS_PROVIDER: 'test' }, 'TOGETHER_ALLOW_INSECURE_TEST'],
        ['test-no-allowlist', { TOGETHER_SMS_PROVIDER: 'test', TOGETHER_ALLOW_INSECURE_TEST: '1' }, 'TOGETHER_SMS_TEST_ALLOWLIST'],
        ['test-real-phone', { TOGETHER_SMS_PROVIDER: 'test', TOGETHER_ALLOW_INSECURE_TEST: '1', TOGETHER_SMS_TEST_ALLOWLIST: '13800138000' }, '138000000xx'],
        ['bad-provider', { TOGETHER_SMS_PROVIDER: 'bogus' }, 'invalid TOGETHER_SMS_PROVIDER'],
      ];
      for (const [tag, env, re] of cases) {
        const r = await expectStartupFail(tag, env);
        assert.notEqual(r.code, 0, `${tag}: expected non-zero exit, got ${r.code}`);
        assert.notEqual(r.code, 'timeout', `${tag}: process should exit fast, not hang`);
        assert.ok(r.stderr.includes(re), `${tag}: stderr should mention ${re}; got: ${String(r.stderr).slice(0, 220)}`);
      }
      ok('gate: test mode fail-fast (missing flag / missing allowlist / non-synthetic number -> exit 1; bad provider -> exit 1)');
    }
    // G3 http 配置校验：缺 URL / 非回环 http / 缺 pepper / 过短 / 占位 → exit 1；不打印 pepper 值
    {
      const URL = 'https://sms.example.com/send';
      const cases = [
        ['http-no-url', { TOGETHER_SMS_PROVIDER: 'http', TOGETHER_SMS_PEPPER: TEST_PEPPER }, 'TOGETHER_SMS_URL'],
        ['http-plain-http', { TOGETHER_SMS_PROVIDER: 'http', TOGETHER_SMS_URL: 'http://sms.example.com/send', TOGETHER_SMS_PEPPER: TEST_PEPPER }, 'https'],
        ['http-no-pepper', { TOGETHER_SMS_PROVIDER: 'http', TOGETHER_SMS_URL: URL }, 'TOGETHER_SMS_PEPPER'],
        ['http-empty-pepper', { TOGETHER_SMS_PROVIDER: 'http', TOGETHER_SMS_URL: URL, TOGETHER_SMS_PEPPER: '   ' }, 'TOGETHER_SMS_PEPPER'],
        ['http-short-pepper', { TOGETHER_SMS_PROVIDER: 'http', TOGETHER_SMS_URL: URL, TOGETHER_SMS_PEPPER: 'short-pepper' }, 'TOGETHER_SMS_PEPPER'],
        ['http-placeholder-pepper', { TOGETHER_SMS_PROVIDER: 'http', TOGETHER_SMS_URL: URL, TOGETHER_SMS_PEPPER: 'REPLACE_WITH_RANDOM_HEX_32_BYTES' }, 'TOGETHER_SMS_PEPPER'],
      ];
      for (const [tag, env, re] of cases) {
        const r = await expectStartupFail(tag, env);
        assert.notEqual(r.code, 0, `${tag}: expected non-zero exit, got ${r.code}`);
        assert.notEqual(r.code, 'timeout', `${tag}: process should exit fast`);
        assert.ok(r.stderr.includes(re), `${tag}: stderr should mention ${re}; got: ${String(r.stderr).slice(0, 220)}`);
        // 不打印 pepper 值（含占位/过短示例）
        const p = env.TOGETHER_SMS_PEPPER;
        if (p && p.trim() && p !== 'REPLACE_WITH_RANDOM_HEX_32_BYTES') assert.ok(!r.stderr.includes(p), `${tag}: must not print pepper value`);
      }
      ok('gate: http startup validation (missing URL / non-loopback http / missing|empty|short|placeholder pepper -> exit 1; values never printed)');
    }
    // G4 http 合法配置可启动（回环 URL + 合法 pepper；不可达 → 连接失败 502 sms_failed、无 devCode）
    {
      await withServer('http-start', {
        rawEnv: { TOGETHER_SMS_PROVIDER: 'http', TOGETHER_SMS_URL: 'http://127.0.0.1:9/send', TOGETHER_SMS_PEPPER: TEST_PEPPER, TOGETHER_SMS_COOLDOWN_MS: '0' },
      }, async ({ base, log }) => {
        const h = await get(base, '/health');
        assert.equal(h.status, 200); assert.equal(h.json.sms, 'http'); assert.equal(h.json.version, '0.3.0');
        const r = await sendCode(base, '13800000053');
        assert.equal(r.status, 502, 'unreachable http sms -> 502 sms_failed'); assert.equal(r.json.error, 'sms_failed');
        assert.equal(r.json.devCode, undefined, 'http mode never returns devCode');
        const lg = log();
        assert.ok(!lg.includes('13800000053'), 'no full phone in log');
        assert.ok(lg.includes('sms failed'), 'failure logged sanitized');
        ok('gate: valid http config starts (URL+pepper ok); unreachable provider -> 502 sms_failed, no devCode, log clean');
      });
    }
  }

  console.log(`\nALL PASS (${passed} auth checks)`);
} catch (e) {
  console.error('\nFAIL:', e && e.stack || e);
  process.exitCode = 1;
}
