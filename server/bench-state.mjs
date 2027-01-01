// /state 压力/写放大微基准（0.3.0 SQLite 版；本地临时端口+临时数据目录，不触碰生产）
// 说明：0.2.2 时代用 state.json 全量写盘；0.3.0 改为 SQLite 单行 UPDATE（WAL），本基准改写为观察 DB/WAL 变化：
// 场景：100 对已配对（200 名 legacy 成员，预置 state.json → 启动迁移）+ 1500 个 pending；模拟 App 每 4s 轮询 /state：
//   A) pending 1500 次轮询 → 应 0 次 DB 写（pending 不 touch；legacy token 无 session 行）
//   B) joined 200 名成员第 1 轮轮询 → 每人只 touch 一次（30s 节流）→ 200 次单行 UPDATE（WAL 增长）
//   C) joined 200 名成员第 2 轮（30s 内）→ 应 0 次 DB 写（节流生效；WAL 大小/mtime 不变）
// 用 together.db 与 together.db-wal 的 size/mtime 变化判断是否发生写盘（-shm 只读访问可能变，不计）。
// 注：账号 session 的 /state 轮询会刷新 sessions.last_used_at（每次使用滚动续期）；本基准用 legacy token 测成员写放大。
// 用法：node server/bench-state.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVER = join(HERE, 'server.mjs');
const PORT = 3601 + Math.floor(Math.random() * 300);
const BASE = `http://127.0.0.1:${PORT}`;
const N_JOINED = 100;
const N_PENDING = 1500;
const CONC = 20;
const sha = (s) => createHash('sha256').update(s).digest('hex');
const hexTok = (i, kind) => String(i).padStart(6, '0') + kind + '0'.repeat(57); // 64 hex；kind 取 '1'/'2'/'3'（token 需为 hex）

const dir = mkdtempSync(join(tmpdir(), 'together-bench-'));
const now = Date.now();
const OLD = now - 100_000; // 100s 前：>30s（首次轮询会 touch）且 <30 天（不会被启动 GC 清掉）；touch 后 lastSeenAt 会变成 ~now
const couples = {};
const joinedToks = [];
const pendingToks = [];
for (let i = 0; i < N_JOINED; i++) {
  const a = hexTok(i, '1'), b = hexTok(i, '2');
  // 每名成员用独立 X-Real-IP（真实场景每人一个 IP）——避免本机单 IP 读限流 240/min 干扰压测
  joinedToks.push({ t: a, ip: `10.0.${Math.floor(i / 200)}.${(i % 200) * 2 + 1}` }, { t: b, ip: `10.0.${Math.floor(i / 200)}.${(i % 200) * 2 + 2}` });
  couples['cj' + i] = {
    id: 'cj' + i, code: 'J' + String(i).padStart(5, '0'), createdAt: now - 86400_000, codeExpiresAt: now - 86400_000, joinedAt: now - 3600_000,
    members: [
      { memberId: 'mja' + i, role: 'a', deviceId: 'bench-dev-a-' + i, name: '甲' + i, tokenHash: sha(a), joinedAt: now - 3600_000, sharing: true, lastSeenAt: OLD, location: { lat: 30.5 + i * 0.001, lng: 114.3, accuracy: 10, address: '', ts: now - 1000 } },
      { memberId: 'mjb' + i, role: 'b', deviceId: 'bench-dev-b-' + i, name: '乙' + i, tokenHash: sha(b), joinedAt: now - 3600_000, sharing: true, lastSeenAt: OLD, location: { lat: 30.6 + i * 0.001, lng: 114.32, accuracy: 10, address: '', ts: now - 1000 } },
    ],
  };
}
for (let i = 0; i < N_PENDING; i++) {
  const p = hexTok(i, '3');
  pendingToks.push({ t: p, ip: `10.1.${Math.floor(i / 250)}.${(i % 250) + 1}` });
  couples['cp' + i] = {
    id: 'cp' + i, code: 'P' + String(i).padStart(5, '0'), createdAt: now - 1000, codeExpiresAt: now + 86400_000, joinedAt: null,
    members: [{ memberId: 'mp' + i, role: 'a', deviceId: 'bench-pend-' + i, name: '待' + i, tokenHash: sha(p), joinedAt: now - 1000, sharing: false, lastSeenAt: OLD, location: null }],
  };
}
// 0.3.0：预置 legacy state.json → 启动一次性迁移进 together.db（legacy token 保持有效）
writeFileSync(join(dir, 'state.json'), JSON.stringify({ version: 1, couples }), { mode: 0o600 });

const child = spawn(process.execPath, [SERVER], {
  // 本基准只用 legacy token 读 /state，不发短信 → provider=none（默认值；显式写清）
  env: { ...process.env, TOGETHER_PORT: String(PORT), TOGETHER_HOST: '127.0.0.1', TOGETHER_DATA_DIR: dir, TOGETHER_ACTIVE_TOUCH_MS: '30000', TOGETHER_SMS_PROVIDER: 'none' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
child.stdout.on('data', (d) => { log += d; });
child.stderr.on('data', (d) => { log += d; });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const fstat = (p) => { try { const s = statSync(p); return { size: s.size, mtimeMs: Math.round(s.mtimeMs) }; } catch { return null; } };
// 只观察主库 + WAL（读请求可能改 -shm，不计为写盘）；size/mtime 任一变化即视为发生了写
const dbState = () => JSON.stringify([fstat(join(dir, 'together.db')), fstat(join(dir, 'together.db-wal'))]);
function dbCount(sql, ...params) {
  const db = new DatabaseSync(join(dir, 'together.db'));
  try {
    db.exec('PRAGMA busy_timeout = 3000');
    return db.prepare(sql).get(...params).n;
  } finally { try { db.close(); } catch {} }
}
async function waitUp() {
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(BASE + '/health'); if (r.ok) return; } catch {}
    await sleep(100);
  }
  throw new Error('server did not start: ' + log.slice(-1200));
}
async function pollMany(tokens) {
  const lat = [];
  let i = 0;
  async function worker() {
    while (i < tokens.length) {
      const { t, ip } = tokens[i++];
      const t0 = performance.now();
      const r = await fetch(BASE + '/api/state', { headers: { authorization: 'Bearer ' + t, 'x-real-ip': ip } });
      if (r.status !== 200) throw new Error('unexpected status ' + r.status);
      await r.arrayBuffer();
      lat.push(performance.now() - t0);
    }
  }
  await Promise.all(Array.from({ length: CONC }, worker));
  lat.sort((a, b) => a - b);
  const pct = (p) => lat[Math.min(lat.length - 1, Math.floor(lat.length * p))];
  return { n: lat.length, p50: +pct(0.5).toFixed(1), p95: +pct(0.95).toFixed(1), max: +lat[lat.length - 1].toFixed(1) };
}
const openTouched = () => {
  const cutoff = now - 50_000; // 初始 OLD=now-100s；被 touch 后 ≈ now
  const j = dbCount('SELECT COUNT(*) AS n FROM members m JOIN couples c ON c.id = m.couple_id WHERE c.joined_at IS NOT NULL AND m.last_seen_at > ?', cutoff);
  const p = dbCount('SELECT COUNT(*) AS n FROM members m JOIN couples c ON c.id = m.couple_id WHERE c.joined_at IS NULL AND m.last_seen_at > ?', cutoff);
  return { jTouched: j, pTouched: p };
};

try {
  await waitUp();
  const dbKB = (fstat(join(dir, 'together.db'))?.size || 0) / 1024;
  const walKB = (fstat(join(dir, 'together.db-wal'))?.size || 0) / 1024;
  console.log(`data: ${N_JOINED} joined couples (${N_JOINED * 2} legacy members) + ${N_PENDING} pending (migrated to together.db: ${dbKB.toFixed(0)} KB, WAL ${walKB.toFixed(0)} KB); concurrency ${CONC}`);
  const out = { dbKB: +dbKB.toFixed(0) };

  // A) pending 轮询 → 期望 0 次 DB 写
  let before = dbState();
  out.pendingPoll = await pollMany(pendingToks);
  await sleep(100);
  let after = dbState();
  out.pendingWrites = before === after ? 0 : 1;
  let t = openTouched();
  out.pendingTouched = t.pTouched;
  console.log(`A pending polls: ${out.pendingPoll.n} req, p50=${out.pendingPoll.p50}ms p95=${out.pendingPoll.p95}ms max=${out.pendingPoll.max}ms; dbWrites=${out.pendingWrites}; pending touched=${t.pTouched}`);

  // B) joined 第 1 轮 → 每人 touch 一次（30s 节流；单行 UPDATE）→ 期望 200 次 touch、DB 有写
  before = dbState();
  out.joinedR1 = await pollMany(joinedToks);
  await sleep(150);
  after = dbState();
  out.joinedR1Wrote = before !== after;
  t = openTouched();
  out.joinedTouchedR1 = t.jTouched;
  const walAfterR1 = (fstat(join(dir, 'together.db-wal'))?.size || 0) / 1024;
  console.log(`B joined round1: ${out.joinedR1.n} req, p50=${out.joinedR1.p50}ms p95=${out.joinedR1.p95}ms max=${out.joinedR1.max}ms; wrote=${out.joinedR1Wrote} (WAL ${walAfterR1.toFixed(0)} KB); joined touched=${t.jTouched}/${N_JOINED * 2}; pending touched=${t.pTouched}`);

  // C) joined 第 2 轮（30s 内）→ 期望 0 次 DB 写（节流）
  before = dbState();
  out.joinedR2 = await pollMany(joinedToks);
  await sleep(100);
  after = dbState();
  out.joinedR2Wrote = before !== after;
  t = openTouched();
  out.joinedTouchedR2 = t.jTouched;
  console.log(`C joined round2 (within 30s): ${out.joinedR2.n} req, p50=${out.joinedR2.p50}ms p95=${out.joinedR2.p95}ms max=${out.joinedR2.max}ms; wrote=${out.joinedR2Wrote}; joined touched=${t.jTouched}; pending touched=${t.pTouched}`);

  console.log('\nRESULT ' + JSON.stringify(out));
  const pass = out.pendingWrites === 0 && out.pendingTouched === 0
    && out.joinedR1Wrote === true && out.joinedTouchedR1 === N_JOINED * 2
    && out.joinedR2Wrote === false && out.joinedTouchedR2 === N_JOINED * 2;
  console.log(pass
    ? 'PASS: pending polls 0 db writes; joined touched once (30s throttle, single-row UPDATE); second round 0 writes'
    : 'CHECK: see numbers above');
  if (!pass) process.exitCode = 1;
} catch (e) {
  console.error('FAIL:', e && e.stack || e);
  console.error('server log:', log.slice(-1200));
  process.exitCode = 1;
} finally {
  child.kill('SIGTERM');
  await sleep(300);
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}
