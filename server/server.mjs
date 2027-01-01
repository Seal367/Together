#!/usr/bin/env node
// 在一起（Together）后端 0.3.0 —— 零依赖 Node HTTP 服务（Node >= 22.5；node:sqlite；服务器 Node 22）。
//
// 契约：docs/API-0.3.0.md（强制手机号验证码登录 + SQLite + 旧配对保留迁移 + 可插拔短信）。
// API 前缀：/together/api/*（生产 nginx 反代到本服务 /api/*）或 /api/*（本机直连）。
// 存储：SQLite <TOGETHER_DB>（默认 <data>/together.db；表/读写/迁移/GC 见 db.mjs）；不再写 state.json。
// 认证：Authorization: Bearer <token>，两类：
//   - accountToken（登录后，64-hex；sessions.token_hash=sha256(token)；30 天滚动有效）→ 账号 → 当前 member
//   - legacyToken（0.1.2/0.2.2 旧 member token；members.token_hash=sha256(token)；仅未绑定账号的 member）
//   解析顺序：sessions → 账号 → member；否则 members.token_hash（legacy）→ member。
// 端点：
//   GET  /health                                  -> {ok, service, version:"0.3.0", storage:"sqlite", sms, time}
//   POST /auth/send-code   {phone}                 -> {ok, ttlSec, devCode?}（devCode 仅 test 模式）；
//                                                      none 模式(默认) → 503 sms_not_configured；test 白名单外 → 403 sms_not_open
//   POST /auth/verify      {phone, code, legacyToken?} -> {ok, accountToken, accountId, isNew, boundLegacy, paired, pair?, phoneMasked}
//   GET  /auth/me          (Bearer account)        -> {ok, accountId, phoneMasked, createdAt, lastLoginAt, paired}
//   POST /auth/logout      (Bearer account)        -> {ok}（仅撤销当前 session；legacy/无效 token no-op 200）
//   POST /auth/delete      (Bearer account)        -> {ok}（解除配对 + 删账号/sessions/手机号/轨迹）
//   POST /pair/create      (Bearer account) {name?}          -> {ok, coupleCode, role:"a", joined:false, expiresAt}
//   POST /pair/join        (Bearer account) {code, name?}    -> {ok, coupleCode, role:"b", joined:true, partnerName}
//   POST /share            (Bearer account|legacy) {sharing}
//   POST /location         (Bearer) {lat,lng,accuracy?,address?} | {sharing:false}
//   POST /analysis         (Bearer) {on?, allow?}   （AI 行程分析双开关；内存轨迹 ≤3h/24 点，不落盘）
//   GET  /state            (Bearer account|legacy)  -> 0.2.2 结构；未配对账号 -> {ok:true, paired:false, ...}
//   POST /unpair           (Bearer account|legacy)  -> {ok:true, unpaired:true}
//
// 环境变量（详见 server/README-0.3.0.md）：
//   TOGETHER_PORT(3101) TOGETHER_HOST(127.0.0.1) TOGETHER_DATA_DIR(<server>/data)
//   TOGETHER_DB(<data>/together.db) TOGETHER_STATE(<data>/state.json)
//   TOGETHER_CODE_TTL_H(24) TOGETHER_GC_IDLE_DAYS(30)
//   TOGETHER_SMS_PROVIDER(none[默认]|test|http)：none → send-code 503 sms_not_configured；test → 仅本地合成号
//     138000000xx（必须同时 TOGETHER_ALLOW_INSECURE_TEST=1 + 非空 TOGETHER_SMS_TEST_ALLOWLIST，否则启动 exit 1）；
//     http → 生产真实短信（必须 URL https + TOGETHER_SMS_PEPPER ≥16 字符非占位，否则启动 exit 1）...
// 日志红线：不打印验证码明文（test 模式的 devCode 仅在响应里）、token 明文、手机号全文（用 138****5678）、短信密钥。
import http from 'node:http';
import { randomBytes, randomInt, createHash, timingSafeEqual } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store, sha256, newId, randomCoupleCode, CODE_LEN, migrateStateFile } from './db.mjs';
import { createSms, normalizePhone, isValidPhone, maskPhone } from './sms.mjs';
import { TRACK_MAX_POINTS, TRACK_WINDOW_MS, inferTrack } from './infer.mjs';

const VERSION = '0.3.0';
const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const now = () => Date.now();

function numEnv(name, def, min = 0) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    console.error(`[together] invalid env ${name}; using default`);
    return def;
  }
  return Math.max(min, n);
}

const PORT = numEnv('TOGETHER_PORT', 3101, 1);
const HOST = process.env.TOGETHER_HOST || '127.0.0.1';
const DATA_DIR = process.env.TOGETHER_DATA_DIR || join(SERVER_DIR, 'data');
const DB_FILE = process.env.TOGETHER_DB || join(DATA_DIR, 'together.db');
const STATE_FILE = process.env.TOGETHER_STATE || join(DATA_DIR, 'state.json');
const MIGRATED_FILE = `${STATE_FILE}.migrated-0.3.0`;
const CODE_TTL_MS = Math.max(1, numEnv('TOGETHER_CODE_TTL_H', 24)) * 3600 * 1000;
const IDLE_GC_MS = Math.max(1, numEnv('TOGETHER_GC_IDLE_DAYS', 30)) * 24 * 3600 * 1000;
const ONLINE_WINDOW_MS = 90 * 1000;
const MAX_BODY = 16 * 1024;
// 未加入的 pending 配对上限：满了**驱逐最老的 pending** 给新配对腾位（绝不驱逐已配对 couple；评审 N1）
const MAX_PENDING = 2000;
const MAX_COUPLES = 20000; // 硬上限（含已配对）；正常远达不到
const PENDING_WARN = 1500;
let lastPendingWarnAt = 0;
let lastEvictWarnAt = 0;
// 每 IP 未加入 pending 上限（默认 10；进程内计数，重启清零）
const MAX_PENDING_PER_IP = Math.max(1, numEnv('TOGETHER_MAX_PENDING_PER_IP', 10));
// 失联/卸载成员的最后位置：超过该时长不再向对方展示（数据在 30 天 GC 或解除时删除）
const STALE_LOCATION_MS = Math.max(1, numEnv('TOGETHER_STALE_LOCATION_H', 168)) * 3600 * 1000;
// 已鉴权读（/state 轮询）也计入「活跃/在线」，节流写入（DB 单行 UPDATE；30s 一次）
const ACTIVE_TOUCH_MS = numEnv('TOGETHER_ACTIVE_TOUCH_MS', 30_000);
// 会话：30 天滚动有效（每次使用刷新 last_used_at/expires_at）；测试可调小
const SESSION_TTL_MS = Math.max(50, numEnv('TOGETHER_SESSION_TTL_MS', 30 * 24 * 3600 * 1000));
// 验证码：TTL 300s（契约）；测试可调小
const SMS_CODE_TTL_MS = Math.max(30, numEnv('TOGETHER_SMS_CODE_TTL_MS', 300_000));
const SMS_PEPPER = String(process.env.TOGETHER_SMS_PEPPER || '');
// 认证限流（内存桶；env 可调，测试用小值）
const SMS_COOLDOWN_MS = numEnv('TOGETHER_SMS_COOLDOWN_MS', 60_000);
const SMS_MAX_PER_PHONE_DAY = Math.max(1, numEnv('TOGETHER_SMS_MAX_PER_PHONE_DAY', 10));
const SMS_MAX_PER_IP_HOUR = Math.max(1, numEnv('TOGETHER_SMS_MAX_PER_IP_HOUR', 30));
const SMS_MAX_GLOBAL_HOUR = Math.max(1, numEnv('TOGETHER_SMS_MAX_GLOBAL_HOUR', 300));
const VERIFY_MAX_PER_PHONE_10MIN = Math.max(1, numEnv('TOGETHER_VERIFY_MAX_PER_PHONE_10MIN', 10));
const VERIFY_MAX_PER_IP_10MIN = Math.max(1, numEnv('TOGETHER_VERIFY_MAX_PER_IP_10MIN', 30));
const DELETE_MAX_PER_HOUR = Math.max(1, numEnv('TOGETHER_DELETE_MAX_PER_HOUR', 5));
const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
const TEN_MIN_MS = 10 * 60 * 1000;

// ───────────────────────────── 启动：短信 / DB / 迁移 ─────────────────────────────
let sms;
try {
  sms = createSms(process.env);
} catch (e) {
  console.error(`[together] SMS config error: ${e.message}`);
  process.exit(1);
}
// B2（复核整改）：http 模式启动强校验 pepper —— 非空、≥16 字符、且不是模板占位；否则拒绝启动（不打印值）。
// 未设 pepper 时验证码哈希 = sha256(code:phone:) 仅 6 位熵，DB 泄露可离线爆破；占位符同理。
if (sms.provider === 'http') {
  if (!SMS_PEPPER || SMS_PEPPER.length < 16 || /^REPLACE_WITH/i.test(SMS_PEPPER)) {
    console.error('[together] SMS config error: TOGETHER_SMS_PEPPER must be set to a random value (>=16 chars, not the example placeholder) when TOGETHER_SMS_PROVIDER=http');
    process.exit(1);
  }
}
if (String(process.env.TOGETHER_ALLOW_INSECURE_TEST || '').trim() === '1' && sms.provider !== 'test') {
  console.warn(`[together] WARN TOGETHER_ALLOW_INSECURE_TEST=1 is ignored when TOGETHER_SMS_PROVIDER=${sms.provider} (only meaningful for test)`);
}
let store;
try {
  store = new Store(DB_FILE);
} catch (e) {
  console.error(`[together] DB open error: ${e.message}`);
  process.exit(1);
}
{
  const mig = migrateStateFile(store, { statePath: STATE_FILE, migratedPath: MIGRATED_FILE, now: now(), log: (m) => console.warn(`[together] ${m}`) });
  if (mig.imported) {
    console.log(`[together] state.json migrated -> DB: couples=${mig.couples} members=${mig.members} (legacy; account_id=NULL); original -> ${mig.renamedTo || 'kept'}`);
  }
}

// ───────────────────────────── 内存态（轨迹 / 限流 / pending 计数） ─────────────────────────────
/** token 未落盘：tracks 仅内存（AI 行程分析窗口；不落盘/不进备份/重启即清） */
const tracks = new Map(); // memberId -> [{t,lat,lng,accuracy}]
function clearTrack(memberId) { tracks.delete(memberId); }
function trackOf(memberId) { return tracks.get(memberId) || []; }
function pushTrack(memberId, loc) {
  const arr = (tracks.get(memberId) || []).filter((p) => now() - p.t <= TRACK_WINDOW_MS);
  arr.push({ t: loc.ts, lat: loc.lat, lng: loc.lng, accuracy: loc.accuracy ?? null });
  while (arr.length > TRACK_MAX_POINTS) arr.shift();
  tracks.set(memberId, arr);
}

/** ip -> {count, resetAt}（通用路由限流，沿用 0.2.2 桶） */
const rate = new Map();
/** R4 pending 计数（仅本进程生命周期内；coupleId -> ip；ip -> 该 IP 当前 pending 数） */
const pendingByIp = new Map();
const ipPendingCount = new Map();
function untrackPending(coupleId) {
  const ip = pendingByIp.get(coupleId);
  if (!ip) return;
  pendingByIp.delete(coupleId);
  const n = (ipPendingCount.get(ip) || 0) - 1;
  if (n <= 0) ipPendingCount.delete(ip); else ipPendingCount.set(ip, n);
}

/** 认证限流桶（内存；重启清零；键为手机号/IP，日志不打印） */
const rlPhoneCooldown = new Map(); // phone -> lastSendAt
const rlPhoneDay = new Map(); // phone -> {count, resetAt}
const rlIpHour = new Map(); // ip -> {count, resetAt}
let rlGlobalHour = { count: 0, resetAt: 0 };
const rlVerifyPhone = new Map(); // phone -> {count, resetAt}
const rlVerifyIp = new Map(); // ip -> {count, resetAt}
const rlDelete = new Map(); // ip -> {count, resetAt}

// ───────────────────────────── 小工具 ─────────────────────────────
function newCode() {
  return randomCoupleCode();
}
function normalizeCode(input) {
  return String(input || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}
function safeEqualStr(a, b) {
  const A = Buffer.from(String(a), 'utf8');
  const B = Buffer.from(String(b), 'utf8');
  return A.length === B.length && timingSafeEqual(A, B);
}
function genSmsCode() {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}
function smsCodeHash(code, phone) {
  return sha256(`${code}:${phone}:${SMS_PEPPER}`);
}
function cleanUa(req) {
  return String(req.headers['user-agent'] || '').replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 120);
}

// ───────────────────────────── 状态变更（couple 删除统一出口） ─────────────────────────────
/** 删 couple + 双方 member；释放 pending 名额；清双方内存轨迹。返回被删 member 行。 */
function removeCouple(coupleId) {
  untrackPending(coupleId);
  const members = store.deleteCouple(coupleId);
  for (const m of members) clearTrack(m.id);
  return members;
}

// ───────────────────────────── GC（30 天不活跃 / pending 过期 / 超量只清 pending / 过期 sessions+sms_codes） ─────────────────────────────
function gc() {
  const t = now();
  try {
    for (const c of store.expiredPendingCouples(t - 24 * 3600 * 1000)) removeCouple(c.id);
    for (const c of store.idleJoinedCouples(t - IDLE_GC_MS)) removeCouple(c.id);
    // 超量保护：**只清未加入的 pending**（最老的先清）；已配对的活跃 couple 永不因超量被驱逐（评审 B1）
    let pending = store.pendingCouplesOldestFirst();
    if (pending.length > MAX_PENDING) {
      for (const c of pending.slice(0, pending.length - MAX_PENDING)) removeCouple(c.id);
    }
    const total = store.countCouples();
    if (total > MAX_COUPLES) {
      pending = store.pendingCouplesOldestFirst();
      for (const c of pending.slice(0, total - MAX_COUPLES)) removeCouple(c.id);
    }
    store.gcExpiredSessions(t);
    store.gcExpiredSmsCodes(t);
  } catch (e) {
    console.error(`[together] gc error: ${e.message}`);
  }
  // 限流桶清理
  for (const [ip, b] of rate) if (b.resetAt <= t) rate.delete(ip);
  for (const map of [rlPhoneDay, rlIpHour, rlVerifyPhone, rlVerifyIp, rlDelete]) {
    for (const [k, b] of map) if (b.resetAt <= t) map.delete(k);
  }
  for (const [k, ts] of rlPhoneCooldown) if (t - ts >= SMS_COOLDOWN_MS) rlPhoneCooldown.delete(k);
  if (rlGlobalHour.resetAt <= t) rlGlobalHour = { count: 0, resetAt: 0 };
}

// ───────────────────────────── HTTP 工具 ─────────────────────────────
function baseHeaders() {
  return {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type',
  };
}
function send(res, status, body, extra) {
  const data = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(status, { ...baseHeaders(), ...(extra || {}), 'content-length': data.length });
  res.end(data);
}
function fail(res, status, error, message) {
  send(res, status, { ok: false, error, message });
}
/** 429 统一体：{error:"too_many_requests", retryAfterSec} + Retry-After 头 */
function tooMany(res, retryAfterSec) {
  const sec = Math.max(1, Math.ceil(Number(retryAfterSec) || 1));
  send(res, 429, { ok: false, error: 'too_many_requests', retryAfterSec: sec, message: '操作太频繁，请稍后再试' }, { 'retry-after': String(sec) });
}
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooBig = false;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 1024 * 1024) { reject(Object.assign(new Error('body too large'), { status: 413 })); req.destroy(); return; }
      if (size > MAX_BODY) { tooBig = true; return; } // 读掉剩余字节再回 413，避免客户端看到连接被重置
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooBig) return reject(Object.assign(new Error('body too large'), { status: 413 }));
      if (!chunks.length) return resolve({});
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (v && typeof v === 'object' && !Array.isArray(v)) resolve(v);
        else reject(Object.assign(new Error('body must be a JSON object'), { status: 400 }));
      } catch { reject(Object.assign(new Error('invalid JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}
function clientIp(req) {
  // nginx 用 $remote_addr 写 X-Real-IP（客户端伪造不了）；直连时退回 socket 地址。
  const real = String(req.headers['x-real-ip'] || '').trim();
  if (real) return real;
  const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return xff || req.socket.remoteAddress || 'unknown';
}
function checkRate(req, limit = 90, windowMs = 60_000, bucketKey = 'default') {
  const ip = clientIp(req);
  const key = ip + '|' + bucketKey;
  const t = now();
  let b = rate.get(key);
  if (!b || b.resetAt < t) { b = { count: 0, resetAt: t + windowMs }; rate.set(key, b); }
  b.count++;
  return b.count <= limit;
}
/** 限流窗口（peek 不计数；返回 bucket 供 bump） */
function peekWindow(map, key, limit, windowMs, t) {
  let b = map.get(key);
  if (!b || b.resetAt <= t) return { ok: true, bucket: { count: 0, resetAt: t + windowMs } };
  if (b.count >= limit) return { ok: false, retryAfterSec: Math.max(1, Math.ceil((b.resetAt - t) / 1000)) };
  return { ok: true, bucket: b };
}
function bumpWindow(map, key, bucket) { bucket.count++; map.set(key, bucket); }

// 校验
const DEVICE_RE = /^[A-Za-z0-9_-]{8,64}$/;
function cleanDevice(v) {
  const s = String(v || '');
  return DEVICE_RE.test(s) ? s : null;
}
/** 昵称：去控制字符/首尾空白，空→「TA」，≤12 字（契约 §0） */
function cleanName(v) {
  let s = String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!s) s = 'TA';
  if (s.length > 12) s = s.slice(0, 12);
  return s;
}
// 严格数字：只接受 JSON number（null / "" / "30.5" / boolean 一律拒绝，避免落成 0,0 = Null Island）
function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
function cleanLocation(body, t) {
  const lat = num(body.lat), lng = num(body.lng);
  if (lat == null || lng == null) return { error: 'lat/lng 必须是数字' };
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return { error: 'lat/lng 超出范围' };
  const acc = num(body.accuracy);
  let address = '';
  if (typeof body.address === 'string') address = body.address.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 80);
  return {
    value: {
      lat: Math.round(lat * 1e6) / 1e6,
      lng: Math.round(lng * 1e6) / 1e6,
      accuracy: acc != null && acc >= 0 ? Math.min(5000, Math.round(acc)) : null,
      address,
      ts: t,
    },
  };
}

// ───────────────────────────── 认证解析 ─────────────────────────────
function parseBearer(req) {
  const h = String(req.headers['authorization'] || '');
  const m = /^Bearer\s+([A-Fa-f0-9]{32,128})$/.exec(h.trim());
  return m ? m[1] : null;
}
/**
 * 解析 Bearer：
 *  - session 命中 → 账号 → 该账号当前 member（若已配对/有 pending）→ {kind:'account', account, member, couple, partner}
 *  - 否则 members.token_hash 命中未绑定 legacy 成员 → {kind:'legacy', member, couple, partner, account:null}
 *  - 否则 null（401）
 */
function resolveAuth(req) {
  const token = parseBearer(req);
  if (!token) return null;
  const hash = sha256(token);
  const t = now();
  const session = store.sessionByHash(hash);
  if (session) {
    if (session.expires_at <= t) { try { store.deleteSession(hash); } catch {} return null; }
    const account = store.accountById(session.account_id);
    if (!account || account.status !== 'active') { try { store.deleteSession(hash); } catch {} return null; }
    // 每次使用刷新 last_used_at / expires_at（30 天滚动有效）
    try { store.touchSession(hash, t, SESSION_TTL_MS); } catch {}
    let member = store.memberByAccount(account.id);
    let couple = member ? store.coupleById(member.couple_id) : null;
    if (member && !couple) member = null; // 孤儿 member（不应出现）按未配对处理
    const partner = couple ? (store.membersByCouple(couple.id).find((x) => x.id !== member.id) || null) : null;
    return { kind: 'account', account, member: member || null, couple: couple || null, partner };
  }
  const legacy = store.memberByLegacyTokenHash(hash);
  if (legacy) {
    const couple = store.coupleById(legacy.couple_id);
    if (!couple) return null;
    const partner = store.membersByCouple(couple.id).find((x) => x.id !== legacy.id) || null;
    return { kind: 'legacy', account: null, member: legacy, couple, partner };
  }
  return null;
}

// ───────────────────────────── 认证处理 ─────────────────────────────
async function handleSendCode(req, res) {
  const body = await readJson(req);
  const phone = normalizePhone(body.phone);
  if (!isValidPhone(phone)) return fail(res, 400, 'bad_phone', '手机号格式不对，请填 11 位手机号');
  // 默认 none（B1 fail-closed）：短信未配置 → 503 sms_not_configured；不发送、不返回 devCode、不消耗限流桶
  if (sms.provider === 'none') return fail(res, 503, 'sms_not_configured', '短信服务还没开通，先稍后再试');
  const t = now();
  const ip = clientIp(req);
  // test 模式白名单（仅合成号 138000000xx；白名单外 403 sms_not_open，不消耗限流计数）；http 模式不限号码
  if (!sms.isAllowed(phone)) return fail(res, 403, 'sms_not_open', '短信服务暂未开通，请稍后再试');
  // 同号 60s 冷却（冷却期内不发码、不消耗日/时配额）
  const lastSend = rlPhoneCooldown.get(phone) || 0;
  if (SMS_COOLDOWN_MS > 0 && t - lastSend < SMS_COOLDOWN_MS) {
    return tooMany(res, Math.max(1, Math.ceil((SMS_COOLDOWN_MS - (t - lastSend)) / 1000)));
  }
  // 配额：同号/天、同 IP/小时、全局/小时（先全部 peek，全部通过再一起计数；被拦的请求不消耗其他桶）
  const day = peekWindow(rlPhoneDay, phone, SMS_MAX_PER_PHONE_DAY, DAY_MS, t);
  if (!day.ok) return tooMany(res, day.retryAfterSec);
  const ipw = peekWindow(rlIpHour, ip, SMS_MAX_PER_IP_HOUR, HOUR_MS, t);
  if (!ipw.ok) return tooMany(res, ipw.retryAfterSec);
  let glb;
  if (!rlGlobalHour || rlGlobalHour.resetAt <= t) glb = { ok: true, bucket: { count: 0, resetAt: t + HOUR_MS } };
  else if (rlGlobalHour.count >= SMS_MAX_GLOBAL_HOUR) glb = { ok: false, retryAfterSec: Math.max(1, Math.ceil((rlGlobalHour.resetAt - t) / 1000)) };
  else glb = { ok: true, bucket: rlGlobalHour };
  if (!glb.ok) return tooMany(res, glb.retryAfterSec);

  // 先占冷却/配额（并发请求不会都穿过冷却；短信服务失败也不退还，保护服务商）
  rlPhoneCooldown.set(phone, t);
  bumpWindow(rlPhoneDay, phone, day.bucket);
  bumpWindow(rlIpHour, ip, ipw.bucket);
  rlGlobalHour = { count: glb.bucket.count + 1, resetAt: glb.bucket.resetAt };

  const code = genSmsCode();
  const ttlSec = Math.max(1, Math.round(SMS_CODE_TTL_MS / 1000));
  try {
    store.putSmsCode({ phone, codeHash: smsCodeHash(code, phone), expiresAt: t + SMS_CODE_TTL_MS, now: t, ip });
    await sms.sendCode({ phone, code, ttlSec });
  } catch (e) {
    try { store.deleteSmsCode(phone); } catch {}
    console.warn(`[together] sms failed phone=${maskPhone(phone)} reason=${e?.reason || 'error'}${e?.httpStatus ? ' status=' + e.httpStatus : ''}`);
    return fail(res, 502, 'sms_failed', '发送失败，请稍后再试');
  }
  console.log(`[together] auth send-code ok phone=${maskPhone(phone)} provider=${sms.provider}`);
  const out = { ok: true, ttlSec };
  // 仅 test 模式返回 devCode（白名单已在上方校验）；生产必须 http
  if (sms.provider === 'test') out.devCode = code;
  return send(res, 200, out);
}

async function handleVerify(req, res) {
  const body = await readJson(req);
  const phone = normalizePhone(body.phone);
  if (!isValidPhone(phone)) return fail(res, 400, 'bad_phone', '手机号格式不对，请填 11 位手机号');
  const t = now();
  const ip = clientIp(req);
  const vp = peekWindow(rlVerifyPhone, phone, VERIFY_MAX_PER_PHONE_10MIN, TEN_MIN_MS, t);
  if (!vp.ok) return tooMany(res, vp.retryAfterSec);
  const vi = peekWindow(rlVerifyIp, ip, VERIFY_MAX_PER_IP_10MIN, TEN_MIN_MS, t);
  if (!vi.ok) return tooMany(res, vi.retryAfterSec);
  bumpWindow(rlVerifyPhone, phone, vp.bucket);
  bumpWindow(rlVerifyIp, ip, vi.bucket);

  const badCode = () => fail(res, 400, 'bad_code', '验证码不对或已过期，请重新获取');
  const code = String(body.code == null ? '' : body.code).trim();
  const row = store.smsCodeByPhone(phone);
  if (!row) return badCode();
  if (row.expires_at <= t || row.attempts >= 5) {
    try { store.deleteSmsCode(phone); } catch {}
    return badCode();
  }
  const expected = smsCodeHash(code, phone);
  const okCode = /^\d{6}$/.test(code) && safeEqualStr(expected, row.code_hash);
  if (!okCode) {
    let attempts = 0;
    try { attempts = store.incSmsAttempts(phone); } catch {}
    if (attempts >= 5) { try { store.deleteSmsCode(phone); } catch {} } // 错误累计 5 次作废
    return badCode();
  }
  // 单次使用：验证成功即删（并发同码双验只有第一个能到这一步）
  store.deleteSmsCode(phone);

  // 账号：不存在 → 创建（isNew:true）；存在 → 登录（isNew:false）
  let account = store.accountByPhone(phone);
  let isNew = false;
  if (!account) {
    account = store.createAccount({ id: newId('u'), phone, now: t });
    isNew = true;
  } else {
    store.touchLogin(account.id, t);
  }

  // legacyToken 绑定：有效 + 对应未绑定 legacy 成员 + 该账号当前无 member → 绑定并撤销旧 token；否则忽略
  let boundLegacy = false;
  const legacyRaw = typeof body.legacyToken === 'string' ? body.legacyToken.trim() : '';
  if (legacyRaw && /^[A-Fa-f0-9]{32,128}$/.test(legacyRaw)) {
    const existingMember = store.memberByAccount(account.id);
    if (!existingMember) {
      const legacyHit = store.memberByLegacyTokenHash(sha256(legacyRaw));
      if (legacyHit && store.coupleById(legacyHit.couple_id)) {
        try { boundLegacy = store.bindLegacyMember(legacyHit.id, account.id, t); } catch { boundLegacy = false; }
      }
    }
  }

  // 新 session：64-hex token；DB 只存 sha256；30 天滚动
  const accountToken = randomBytes(32).toString('hex');
  store.createSession({ tokenHash: sha256(accountToken), accountId: account.id, now: t, ttlMs: SESSION_TTL_MS, ua: cleanUa(req) });

  const member = store.memberByAccount(account.id);
  const couple = member ? store.coupleById(member.couple_id) : null;
  const paired = !!(member && couple && couple.joined_at);
  const pair = member && couple ? { code: couple.code, pending: !couple.joined_at } : null;
  console.log(`[together] auth verify account=${account.id} new=${isNew ? 1 : 0} boundLegacy=${boundLegacy ? 1 : 0} paired=${paired ? 1 : 0}`);
  return send(res, 200, {
    ok: true, accountToken, accountId: account.id, isNew, boundLegacy, paired,
    pair, // PLAN §3 的兼容字段（契约以 paired 为准；两者都返回）
    phoneMasked: maskPhone(phone),
  });
}

function handleMe(req, res, ctx) {
  if (!ctx || ctx.kind !== 'account' || !ctx.account) return fail(res, 401, 'unauthorized', '登录已失效，请重新登录');
  const account = ctx.account;
  const paired = !!(ctx.member && ctx.couple && ctx.couple.joined_at);
  return send(res, 200, {
    ok: true,
    accountId: account.id,
    phoneMasked: maskPhone(account.phone),
    createdAt: account.created_at,
    lastLoginAt: account.last_login_at ?? null,
    paired,
  });
}

async function handleLogout(req, res) {
  const token = parseBearer(req);
  if (!token) return fail(res, 401, 'unauthorized', '登录已失效，请重新登录');
  // 仅撤销当前 session；legacy / 已撤销 / 无效 token → 200 no-op（契约 §1）
  try { store.deleteSession(sha256(token)); } catch {}
  return send(res, 200, { ok: true });
}

async function handleDelete(req, res, ctx) {
  const account = ctx.account;
  // 解除配对：删 couple + 双方 member（对方账号保留、变未配对；对方 legacy token 随 member 删除而失效）
  const member = store.memberByAccount(account.id);
  if (member) {
    const couple = store.coupleById(member.couple_id);
    if (couple) removeCouple(couple.id);
    else { clearTrack(member.id); store.deleteMember(member.id); }
  }
  // 删账号 + 全部 sessions + 手机号 + 该号验证码；清该号冷却/日配额（允许尽快重新注册）
  store.deleteAccount(account.id);
  try { store.deleteSmsCode(account.phone); } catch {}
  rlPhoneCooldown.delete(account.phone);
  rlPhoneDay.delete(account.phone);
  console.log(`[together] auth delete account=${account.id}`);
  return send(res, 200, { ok: true });
}

// ───────────────────────────── 配对 / 位置 / 状态 ─────────────────────────────
async function handlePairCreate(req, res, ctx) {
  const body = await readJson(req);
  const name = cleanName(body.name);
  const deviceId = cleanDevice(body.deviceId);
  const t = now();
  const accountId = ctx.account.id;

  // 该账号已有的 member：已加入 → 409 already_paired；未加入 pending → 复用同码（幂等重试；过期则换新）
  const existing = store.memberByAccount(accountId);
  if (existing) {
    const couple = store.coupleById(existing.couple_id);
    if (couple && couple.joined_at) {
      return fail(res, 409, 'already_paired', '已经配对过了；要换人请先解除配对');
    }
    if (couple && !couple.joined_at) {
      if (t > (couple.code_expires_at || 0)) {
        removeCouple(couple.id); // 已过期 pending：丢弃后重新创建
      } else {
        const patch = { lastSeenAt: t, now: t };
        if (String(body.name || '').trim()) patch.name = name;
        if (deviceId) patch.deviceId = deviceId;
        store.updateMemberProfile(existing.id, patch);
        return send(res, 200, { ok: true, coupleCode: couple.code, role: existing.role || 'a', joined: false, expiresAt: couple.code_expires_at });
      }
    } else if (!couple) {
      clearTrack(existing.id);
      store.deleteMember(existing.id); // 孤儿 member 兜底
    }
  }

  // R4：每 IP 未加入 pending 上限（默认 10；TOGETHER_MAX_PENDING_PER_IP 可调；加入/取消/驱逐释放名额）
  const ip = clientIp(req);
  if ((ipPendingCount.get(ip) || 0) >= MAX_PENDING_PER_IP) {
    return fail(res, 429, 'too_many_pending', '这个网络创建配对太频繁，请稍后再试');
  }

  // 容量保护（B1 + N1）：绝不驱逐已配对 couple；pending 满时**驱逐最老的 pending** 给新配对腾位；
  // 极端总量满才 503。仅清未加入的 pending。
  let pendingAll = store.pendingCouplesOldestFirst();
  if (pendingAll.length >= PENDING_WARN && t - lastPendingWarnAt > 60_000) {
    lastPendingWarnAt = t;
    console.warn(`[together] WARN pending=${pendingAll.length} (>=${PENDING_WARN}) — possible create flooding; eviction keeps new users able to pair`);
  }
  if (pendingAll.length >= MAX_PENDING) {
    const evictN = pendingAll.length - MAX_PENDING + 1;
    if (t - lastEvictWarnAt > 30_000) {
      lastEvictWarnAt = t;
      console.warn(`[together] create: pending cap — evicting ${evictN} oldest pending to admit a new pair (pending was ${pendingAll.length})`);
    }
    for (const c of pendingAll.slice(0, evictN)) removeCouple(c.id);
  }
  if (store.countCouples() >= MAX_COUPLES) {
    const oldPending = store.pendingCouplesOldestFirst();
    for (const c of oldPending) {
      removeCouple(c.id);
      if (store.countCouples() < MAX_COUPLES) break;
    }
    if (store.countCouples() >= MAX_COUPLES) return fail(res, 503, 'busy', '现在创建配对的人有点多，请稍后再试');
  }

  // 全新配对（code 全库唯一；32 字母表 6 位）
  let code = newCode();
  for (let i = 0; i < 20 && store.coupleByCode(code); i++) code = newCode();
  if (store.coupleByCode(code)) return fail(res, 503, 'busy', '现在创建配对的人有点多，请稍后再试');
  const coupleId = newId('c');
  const memberId = newId('m');
  store.tx(() => {
    store.createCouple({ id: coupleId, code, now: t, codeExpiresAt: t + CODE_TTL_MS });
    store.createMember({
      id: memberId, coupleId, role: 'a', accountId, deviceId, name,
      sharing: false, lastSeenAt: t, now: t, tokenHash: null, tokenKind: 'account',
    });
  });
  pendingByIp.set(coupleId, ip);
  ipPendingCount.set(ip, (ipPendingCount.get(ip) || 0) + 1);
  return send(res, 200, { ok: true, coupleCode: code, role: 'a', joined: false, expiresAt: t + CODE_TTL_MS });
}

async function handlePairJoin(req, res, ctx) {
  const body = await readJson(req);
  const code = normalizeCode(body.code);
  if (code.length !== CODE_LEN) return fail(res, 400, 'bad_code', '配对码是 6 位字母数字，请再核对一下');
  const name = cleanName(body.name);
  const deviceId = cleanDevice(body.deviceId);
  const t = now();
  const accountId = ctx.account.id;

  let myMember = store.memberByAccount(accountId);
  let myCouple = myMember ? store.coupleById(myMember.couple_id) : null;
  if (myMember && !myCouple) { clearTrack(myMember.id); store.deleteMember(myMember.id); myMember = null; }

  // 已加入的账号：同码 = 丢响应重试（幂等成功，不新增成员）；别的码 → 409 already_paired
  if (myMember && myCouple && myCouple.joined_at) {
    if (myCouple.code === code) {
      const patch = { lastSeenAt: t, now: t };
      if (String(body.name || '').trim()) patch.name = name;
      if (deviceId) patch.deviceId = deviceId;
      store.updateMemberProfile(myMember.id, patch);
      const partner = store.membersByCouple(myCouple.id).find((x) => x.id !== myMember.id);
      return send(res, 200, { ok: true, coupleCode: myCouple.code, role: myMember.role, joined: true, partnerName: partner ? partner.name : 'TA' });
    }
    return fail(res, 409, 'already_paired', '已经配对过了；要换人请先解除配对');
  }

  const couple = store.coupleByCode(code);
  if (!couple) return fail(res, 404, 'invalid_code', '配对码不对，请核对后重试');
  if (couple.joined_at) return fail(res, 409, 'code_used', '这个配对码已经被用过了，让对方重新生成一个吧');
  if (t > (couple.code_expires_at || 0)) return fail(res, 404, 'invalid_code', '配对码不对或已过期，请让对方重新生成一个');

  const members = store.membersByCouple(couple.id);
  // 不能和自己配对：自己是该 pending 的成员（创建者/已加入者）
  if (members.some((m) => m.account_id === accountId)) return fail(res, 400, 'self_join', '不能和自己配对哦，请把配对码发给对方');

  // 放弃自己旧的未加入 pending（旧语义），加入新配对
  if (myMember && myCouple) removeCouple(myCouple.id);
  const memberId = newId('m');
  store.tx(() => {
    store.createMember({
      id: memberId, coupleId: couple.id, role: 'b', accountId, deviceId, name,
      sharing: false, lastSeenAt: t, now: t, tokenHash: null, tokenKind: 'account',
    });
    store.markCoupleJoined(couple.id, t);
  });
  untrackPending(couple.id); // R4：加入成功 → 释放该 IP 的 pending 名额
  const creator = members.find((m) => m.role === 'a') || members[0];
  return send(res, 200, { ok: true, coupleCode: couple.code, role: 'b', joined: true, partnerName: creator ? creator.name : 'TA' });
}

async function handleShare(req, res, ctx) {
  const body = await readJson(req);
  if (!ctx.member || !ctx.couple) return fail(res, 409, 'not_paired', '还没有配对，先完成配对'); // B4 防御（路由已短路）
  if (typeof body.sharing !== 'boolean') return fail(res, 400, 'bad_request', 'sharing 必须是 true 或 false');
  const t = now();
  const m = ctx.member;
  const on = body.sharing;
  const wasPaused = !m.sharing;
  // 暂停 → 清位置；从暂停恢复 → 也清位置（等新位置上来，不暴露旧坐标）；0.2.2 语义
  const clear = !on || wasPaused;
  store.setMemberSharing(m.id, { sharing: on, clearLocation: clear, now: t });
  if (clear) clearTrack(m.id);
  return send(res, 200, { ok: true, sharing: on, ts: t });
}

async function handleLocation(req, res, ctx) {
  const body = await readJson(req);
  if (!ctx.member || !ctx.couple) return fail(res, 409, 'not_paired', '还没有配对，先完成配对'); // B4 防御（路由已短路）
  if (body.sharing !== undefined && typeof body.sharing !== 'boolean') {
    return fail(res, 400, 'bad_request', 'sharing 只能是 true 或 false');
  }
  const t = now();
  const m = ctx.member;
  if (body.sharing === false) {
    // 暂停 = 停共享 + 清掉位置（恢复前不暴露旧坐标；/state 的 updatedAt 也随之为空）
    store.pauseMember(m.id, t);
    clearTrack(m.id); // 0.2.0：暂停 → 清空 AI 内存轨迹
    return send(res, 200, { ok: true, sharing: false, ts: t });
  }
  const clean = cleanLocation(body, t);
  if (clean.error) return fail(res, 400, 'bad_location', clean.error);
  // 暂停期间在途的定位上报：不保存、不翻回 sharing，只刷新 lastSeen（防止「暂停后对方仍看到坐标」）
  if (!m.sharing && body.sharing !== true) {
    store.touchMemberLastSeen(m.id, t);
    return send(res, 200, { ok: true, sharing: false, ts: t });
  }
  store.setMemberLocation(m.id, clean.value);
  // 0.2.0 AI 行程分析：仅当本人开启「允许 TA 分析我」时把该点加入内存窗口（不落盘）；否则清空
  if (m.analysis_allow) pushTrack(m.id, clean.value);
  else clearTrack(m.id);
  return send(res, 200, { ok: true, sharing: true, ts: t });
}

/** 成员最新位置（DB 列 → 0.2.2 的 location 结构；loc_ts 为空 = 无位置） */
function memberLocation(m) {
  if (!m || m.loc_ts == null || m.lat == null || m.lng == null) return null;
  return { lat: m.lat, lng: m.lng, accuracy: m.accuracy ?? null, address: m.address || '', ts: m.loc_ts };
}

function handleState(req, res, ctx) {
  const t = now();
  const { member, couple, partner } = ctx;
  const phoneMasked = ctx.kind === 'account' ? maskPhone(ctx.account.phone) : null;

  // 未配对账号（账号无 member）→ 200 {ok:true, paired:false, couple:null, me:{...phoneMasked}, partner:null, ...}
  if (!member || !couple) {
    const me = {
      memberId: null, role: null, name: null, sharing: false, lastSeenAt: null, location: null,
      analysisOn: false, analysisAllow: false, phoneMasked,
    };
    return send(res, 200, { ok: true, paired: false, couple: null, me, partner: null, serverTime: t, inference: null });
  }

  // 已配对成员的已鉴权读（App 每 4s 轮询）也算「活跃/在线」：节流写 last_seen_at（30s 一次；DB 单行 UPDATE）
  // pending 成员的轮询不 touch（pending 的 GC 用 code_expires_at；避免写放大）
  if (couple.joined_at && t - (member.last_seen_at || 0) >= ACTIVE_TOUCH_MS) {
    store.touchMemberLastSeen(member.id, t);
    member.last_seen_at = t;
  }

  const me = {
    memberId: member.id, role: member.role, name: member.name,
    sharing: !!member.sharing,
    lastSeenAt: member.last_seen_at || null,
    location: memberLocation(member),
    // 0.2.0 AI 行程分析开关（默认都关；对等：各自可关「分析 TA」与「允许 TA 分析我」）
    analysisOn: !!member.analysis_on,
    analysisAllow: !!member.analysis_allow,
  };
  if (phoneMasked) me.phoneMasked = phoneMasked;
  const coupleView = {
    code: couple.code, createdAt: couple.created_at, joinedAt: couple.joined_at || null,
    pending: !couple.joined_at,
  };
  let partnerView = null;
  if (partner && couple.joined_at) {
    const sharing = !!partner.sharing;
    const online = t - (partner.last_seen_at || 0) < ONLINE_WINDOW_MS;
    const loc = memberLocation(partner);
    // 只展示「共享中 + 未过期」的位置：暂停/解除后不暴露旧坐标；失联/卸载超过 7 天也不再展示（M2）
    const fresh = !!loc && (t - loc.ts) <= STALE_LOCATION_MS;
    const showLoc = sharing && fresh;
    partnerView = {
      name: partner.name,
      sharing,
      online,
      lastSeenAt: partner.last_seen_at || null,
      updatedAt: showLoc ? loc.ts : null,
      location: showLoc ? {
        lat: loc.lat, lng: loc.lng,
        accuracy: loc.accuracy ?? null,
        address: loc.address || '',
        ts: loc.ts,
      } : null,
      analysisOn: !!partner.analysis_on,
      analysisAllow: !!partner.analysis_allow,
    };
  }
  // 0.2.0 AI 行程分析：只有「我开了分析 TA」+「TA 允许被分析」+「TA 共享中」才返回推断；
  // 否则返回 available:false + reason，便于界面解释（窗口不落盘，见 infer.mjs 注释）。
  let inference = null;
  if (partner && couple.joined_at) {
    // B8（复核整改）：inference.text 旧词「AI 行程分析/分析我/推断」→ 0.3.0 新词「推测 TA 的行程/允许 TA 推测我/暂时推测不了」
    // 引号按 API-0.3.0.md §2（2026-12-31 整改）：『...』（内层引号）
    if (!member.analysis_on) {
      inference = { available: false, reason: 'self_off', text: '还没打开『推测 TA 的行程』' };
    } else if (!partner.analysis_allow) {
      inference = { available: false, reason: 'partner_not_allowing', text: 'TA 还没允许被推测（需要 TA 在设置里打开『允许 TA 推测我』）' };
    } else if (partnerView.sharing !== true) {
      inference = { available: false, reason: 'partner_not_sharing', text: 'TA 现在没在共享位置，暂时推测不了' };
    } else {
      inference = inferTrack(trackOf(partner.id), t);
    }
  }
  return send(res, 200, { ok: true, serverTime: t, me, couple: coupleView, partner: partnerView, inference });
}

// 0.2.0 AI 行程分析开关（默认关；双方对等）：
//   on    = 我是否分析 TA（查看方）
//   allow = 是否允许 TA 分析我（被分析方）——关闭时清空我的内存轨迹窗口
async function handleAnalysis(req, res, ctx) {
  const body = await readJson(req);
  if (!ctx.member || !ctx.couple) return fail(res, 409, 'not_paired', '还没有配对，先完成配对'); // B4 防御（路由已短路）
  const hasOn = body.on !== undefined;
  const hasAllow = body.allow !== undefined;
  if (!hasOn && !hasAllow) return fail(res, 400, 'bad_request', 'on 或 allow 至少传一个');
  if (hasOn && typeof body.on !== 'boolean') return fail(res, 400, 'bad_request', 'on 只能是 true 或 false');
  if (hasAllow && typeof body.allow !== 'boolean') return fail(res, 400, 'bad_request', 'allow 只能是 true 或 false');
  if (!ctx.couple.joined_at) return fail(res, 409, 'not_joined', '配对完成后才能设置');
  const t = now();
  const m = ctx.member;
  const patch = {};
  if (hasOn) patch.on = body.on;
  if (hasAllow) patch.allow = body.allow;
  store.setMemberAnalysis(m.id, patch, t);
  if (hasAllow && !body.allow) clearTrack(m.id); // 关闭「允许被分析」→ 清空内存轨迹
  return send(res, 200, {
    ok: true,
    analysisOn: hasOn ? body.on : !!m.analysis_on,
    analysisAllow: hasAllow ? body.allow : !!m.analysis_allow,
    ts: t,
  });
}

function handleUnpair(req, res, ctx) {
  if (!ctx.member || !ctx.couple) return fail(res, 409, 'not_paired', '还没有配对，先完成配对'); // B4 防御（路由已短路）
  removeCouple(ctx.couple.id);
  return send(res, 200, { ok: true, unpaired: true });
}

// ───────────────────────────── 路由 ─────────────────────────────
function handleHealth(res) {
  send(res, 200, { ok: true, service: 'together', version: VERSION, storage: 'sqlite', sms: sms.provider, time: now() });
}

const API_PREFIXES = ['/together/api', '/api'];
function stripPrefix(pathname) {
  for (const p of API_PREFIXES) {
    if (pathname === p) return '/';
    if (pathname.startsWith(p + '/')) return pathname.slice(p.length);
  }
  return null;
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  if (req.method === 'OPTIONS') { res.writeHead(204, baseHeaders()); return res.end(); }
  if (pathname === '/health' && req.method === 'GET') return handleHealth(res); // 本机/systemd 探活
  const route = stripPrefix(pathname);
  if (route == null) return fail(res, 404, 'not_found', '没有这个接口');
  const t = now();
  const isWrite = req.method === 'POST';

  // 通用限流：写 90/min、读 240/min；/pair/join 25/min（防配对码枚举）；/pair/create 30/min（防灌 pending）；
  // /auth/send-code、/auth/verify 有各自更严的认证限流，另设 120/min 粗桶；/auth/delete 30/min 粗桶。
  const bucket = route === '/pair/join' ? 'join' : route === '/pair/create' ? 'create'
    : route === '/auth/send-code' ? 'sms-send' : route === '/auth/verify' ? 'sms-verify'
      : route === '/auth/delete' ? 'auth-delete' : 'default';
  const limit = route === '/pair/join' ? 25 : route === '/pair/create' ? 30
    : route === '/auth/send-code' ? 120 : route === '/auth/verify' ? 120
      : route === '/auth/delete' ? 30 : isWrite ? 90 : 240;
  if (!checkRate(req, limit, 60_000, bucket)) {
    return fail(res, 429, 'rate_limited', '请求太频繁，请稍后再试');
  }

  if (route === '/health' && req.method === 'GET') return handleHealth(res);

  // ── 无需鉴权 ──
  if (route === '/auth/send-code') {
    if (req.method !== 'POST') return fail(res, 405, 'method_not_allowed', '只支持 POST');
    return handleSendCode(req, res);
  }
  if (route === '/auth/verify') {
    if (req.method !== 'POST') return fail(res, 405, 'method_not_allowed', '只支持 POST');
    return handleVerify(req, res);
  }
  if (route === '/auth/logout') {
    if (req.method !== 'POST') return fail(res, 405, 'method_not_allowed', '只支持 POST');
    return handleLogout(req, res);
  }
  if (route === '/auth/delete') {
    if (req.method !== 'POST') return fail(res, 405, 'method_not_allowed', '只支持 POST');
    const ip = clientIp(req);
    const d = peekWindow(rlDelete, ip, DELETE_MAX_PER_HOUR, HOUR_MS, t);
    if (!d.ok) return tooMany(res, d.retryAfterSec);
    bumpWindow(rlDelete, ip, d.bucket);
    const ctx = resolveAuth(req);
    if (!ctx || ctx.kind !== 'account') return fail(res, 401, 'unauthorized', '登录已失效，请重新登录');
    return handleDelete(req, res, ctx);
  }

  // ── 需要 Bearer（account 或 legacy） ──
  const ctx = resolveAuth(req);
  if (!ctx) return fail(res, 401, 'unauthorized', '登录已失效，请重新登录');

  if (route === '/auth/me') {
    if (req.method !== 'GET') return fail(res, 405, 'method_not_allowed', '只支持 GET');
    return handleMe(req, res, ctx);
  }
  if (route === '/pair/create') {
    if (req.method !== 'POST') return fail(res, 405, 'method_not_allowed', '只支持 POST');
    // 需账号 session；legacy token（0.2.2 旧客户端）→ 401（App 提示升级 0.3.0 并登录）
    if (ctx.kind !== 'account') return fail(res, 401, 'unauthorized', '请升级到 0.3.0 并使用手机号登录');
    return handlePairCreate(req, res, ctx);
  }
  if (route === '/pair/join') {
    if (req.method !== 'POST') return fail(res, 405, 'method_not_allowed', '只支持 POST');
    if (ctx.kind !== 'account') return fail(res, 401, 'unauthorized', '请升级到 0.3.0 并使用手机号登录');
    return handlePairJoin(req, res, ctx);
  }
  // 以下端点：account 无 member（未配对）→ 409 not_paired；legacy 与 account 成员语义沿用 0.2.2。
  // B4（复核整改）：fail() 无返回值，旧写法 `if (no) return no` 恒不成立 → 会继续进 handler 抛 TypeError
  // （HTTP 仍 409 但服务端打 TypeError 栈）。改为显式返回 boolean：true = 已回 409、短路。
  const needMember = () => {
    if (ctx.member && ctx.couple) return false;
    fail(res, 409, 'not_paired', '还没有配对，先完成配对');
    return true;
  };
  if (route === '/location') {
    if (req.method !== 'POST') return fail(res, 405, 'method_not_allowed', '只支持 POST');
    if (needMember()) return;
    return handleLocation(req, res, ctx);
  }
  if (route === '/share') {
    if (req.method !== 'POST') return fail(res, 405, 'method_not_allowed', '只支持 POST');
    if (needMember()) return;
    return handleShare(req, res, ctx);
  }
  if (route === '/analysis') {
    if (req.method !== 'POST') return fail(res, 405, 'method_not_allowed', '只支持 POST');
    if (needMember()) return;
    return handleAnalysis(req, res, ctx);
  }
  if (route === '/state') {
    if (req.method !== 'GET') return fail(res, 405, 'method_not_allowed', '只支持 GET');
    return handleState(req, res, ctx);
  }
  if (route === '/unpair') {
    if (req.method !== 'POST') return fail(res, 405, 'method_not_allowed', '只支持 POST');
    if (needMember()) return;
    return handleUnpair(req, res, ctx);
  }
  return fail(res, 404, 'not_found', '没有这个接口');
}

// ───────────────────────────── 启动 ─────────────────────────────
gc();
const gcTimer = setInterval(gc, 10 * 60 * 1000);
gcTimer.unref?.();

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    const status = e?.status || 500;
    if (status === 413) return fail(res, 413, 'too_large', '请求内容过大');
    if (status === 400) return fail(res, 400, 'bad_request', '请求格式不对');
    // 只记路径（去掉 query），避免任何客户端把敏感参数放 URL 时落日志
    console.error(`[together] ${req.method} ${String(req.url || '').split('?')[0]} -> ${e?.stack || e}`);
    if (!res.headersSent) fail(res, 500, 'internal', '服务开小差了，请稍后再试');
  });
});
server.headersTimeout = 15_000;
server.requestTimeout = 20_000;
server.keepAliveTimeout = 30_000;
server.listen(PORT, HOST, () => {
  console.log(`[together] ${VERSION} listening on http://${HOST}:${PORT} (storage: sqlite, db: ${DB_FILE}, sms: ${sms.provider})`);
  if (sms.provider === 'test') {
    console.warn('[together] WARN sms provider=test: 验证码随响应返回（devCode），仅限本地合成号 138000000xx 调试，绝不可对公开用户开放');
    if (sms.allowlist) console.warn(`[together] sms test allowlist: ${sms.allowlist.size} 个合成号（白名单外 send-code -> 403 sms_not_open）`);
  } else if (sms.provider === 'none') {
    console.warn('[together] WARN sms provider=none: 短信服务未配置；/auth/send-code 返回 503 sms_not_configured（不发送短信、不返回验证码）');
  }
});

function shutdown() {
  try { server.close(() => { try { store.close(); } catch {} process.exit(0); }); } catch { process.exit(0); }
  setTimeout(() => { try { store.close(); } catch {} process.exit(0); }, 1500).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
