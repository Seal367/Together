// 在一起（Together）0.3.0 · SQLite 存储层（node:sqlite，零 npm 依赖）
//
// 真相源：docs/API-0.3.0.md §3。表：accounts / sessions / sms_codes / couples / members（+ meta）。
//  - 账号/会话/验证码/配对/成员（含最新位置、共享、AI 开关）全部在 SQLite；不再写 state.json。
//  - 验证码/会话/旧 token 只存哈希（sha256 / hex）；不存明文验证码，不存明文 token。
//  - 位置：只存 members 最新一条（lat/lng/accuracy/address/loc_ts）；历史轨迹仍在 server.mjs 内存。
//  - 迁移：启动时若 DB 无配对数据且 state.json 存在 → 导入 couples+members（legacy：account_id=NULL，
//    保留 token_hash / 昵称 / 共享 / 位置 / AI 开关），原文件改名为 state.json.migrated-0.3.0 只读保留。
//  - Node 22 的 node:sqlite 仍是 experimental：启动会打一行 ExperimentalWarning（可接受；见 README-0.3.0.md）。
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';

export const SCHEMA_VERSION = 1;
export const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去掉 I O 0 1 等易混字符
export const CODE_LEN = 6;

/** sha256 hex（token / 验证码都只存这个） */
export const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');
/** 随机 id：u_ / c_ / m_ + 16 hex */
export const newId = (prefix) => `${prefix}_${randomBytes(8).toString('hex')}`;
/** 6 位配对码（32 字母表，约 30 bit；与 0.2.2 相同） */
export function randomCoupleCode() {
  let code = '';
  for (let i = 0; i < CODE_LEN; i++) code += CODE_ALPHABET[randomBytes(1)[0] % CODE_ALPHABET.length];
  return code;
}

// 契约 §3 的最小字段 + 少量索引/约束（一个账号至多一个 member；token_hash 唯一）。
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  phone TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_login_at INTEGER,
  status TEXT NOT NULL DEFAULT 'active'
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ua TEXT
);
CREATE TABLE IF NOT EXISTS sms_codes (
  phone TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  ip TEXT
);
CREATE TABLE IF NOT EXISTS couples (
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  code_expires_at INTEGER,
  created_at INTEGER NOT NULL,
  joined_at INTEGER
);
CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  couple_id TEXT NOT NULL,
  role TEXT NOT NULL,
  account_id TEXT,
  device_id TEXT,
  name TEXT NOT NULL,
  sharing INTEGER NOT NULL DEFAULT 0,
  last_seen_at INTEGER,
  updated_at INTEGER,
  lat REAL,
  lng REAL,
  accuracy INTEGER,
  address TEXT,
  loc_ts INTEGER,
  analysis_on INTEGER NOT NULL DEFAULT 0,
  analysis_allow INTEGER NOT NULL DEFAULT 0,
  token_hash TEXT,
  token_kind TEXT NOT NULL DEFAULT 'legacy',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_accounts_phone ON accounts(phone);
CREATE INDEX IF NOT EXISTS idx_members_account ON members(account_id);
CREATE INDEX IF NOT EXISTS idx_members_couple ON members(couple_id);
CREATE INDEX IF NOT EXISTS idx_members_token ON members(token_hash);
CREATE INDEX IF NOT EXISTS idx_sessions_account ON sessions(account_id);
CREATE INDEX IF NOT EXISTS idx_couples_code ON couples(code);
CREATE UNIQUE INDEX IF NOT EXISTS uq_members_account ON members(account_id) WHERE account_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_members_token_hash ON members(token_hash) WHERE token_hash IS NOT NULL;
`;

/** 数据层：只做 SQL/事务，不打印任何手机号/验证码/token（调用方日志同样禁止）。 */
export class Store {
  /** @param {string} dbPath */
  constructor(dbPath) {
    this.path = dbPath;
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA busy_timeout = 5000');
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA synchronous = NORMAL');
    this.db.exec(SCHEMA_SQL);
    const ver = this.db.prepare('SELECT value FROM meta WHERE key = ?').get('schema_version');
    if (!ver) this.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?)').run('schema_version', String(SCHEMA_VERSION));
    // DB 文件（含 WAL/SHM）尽量 600（生产 /srv/together/data/together.db 600；Windows 上 chmod 为 no-op 可忽略）
    for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
      try { chmodSync(p, 0o600); } catch {}
    }
  }
  close() { try { this.db.close(); } catch {} }
  /** 事务包装（非嵌套） */
  tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw e;
    }
  }

  // ── accounts ──
  accountByPhone(phone) { return this.db.prepare('SELECT * FROM accounts WHERE phone = ?').get(phone) || null; }
  accountById(id) { return this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) || null; }
  createAccount({ id, phone, now }) {
    this.db.prepare('INSERT INTO accounts(id, phone, created_at, last_login_at, status) VALUES (?,?,?,?,?)').run(id, phone, now, now, 'active');
    return this.accountById(id);
  }
  touchLogin(accountId, now) { this.db.prepare('UPDATE accounts SET last_login_at = ? WHERE id = ?').run(now, accountId); }
  /** 删账号 + 该账号全部 sessions（调用方负责先解除配对/清 sms_codes） */
  deleteAccount(accountId) {
    this.tx(() => {
      this.db.prepare('DELETE FROM sessions WHERE account_id = ?').run(accountId);
      this.db.prepare('DELETE FROM accounts WHERE id = ?').run(accountId);
    });
  }

  // ── sessions ──
  createSession({ tokenHash, accountId, now, ttlMs, ua }) {
    this.db.prepare('INSERT INTO sessions(token_hash, account_id, created_at, last_used_at, expires_at, ua) VALUES (?,?,?,?,?,?)')
      .run(tokenHash, accountId, now, now, now + ttlMs, ua || null);
  }
  sessionByHash(tokenHash) { return this.db.prepare('SELECT * FROM sessions WHERE token_hash = ?').get(tokenHash) || null; }
  touchSession(tokenHash, now, ttlMs) {
    this.db.prepare('UPDATE sessions SET last_used_at = ?, expires_at = ? WHERE token_hash = ?').run(now, now + ttlMs, tokenHash);
  }
  deleteSession(tokenHash) { this.db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash); }
  deleteSessionsForAccount(accountId) { this.db.prepare('DELETE FROM sessions WHERE account_id = ?').run(accountId); }
  gcExpiredSessions(now) { this.db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now); }

  // ── sms_codes（每手机号一行；新码覆盖旧码并重置 attempts） ──
  putSmsCode({ phone, codeHash, expiresAt, now, ip }) {
    this.db.prepare(`INSERT INTO sms_codes(phone, code_hash, expires_at, attempts, created_at, ip) VALUES (?,?,?,0,?,?)
      ON CONFLICT(phone) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at,
        attempts = 0, created_at = excluded.created_at, ip = excluded.ip`)
      .run(phone, codeHash, expiresAt, now, ip || null);
  }
  smsCodeByPhone(phone) { return this.db.prepare('SELECT * FROM sms_codes WHERE phone = ?').get(phone) || null; }
  incSmsAttempts(phone) {
    this.db.prepare('UPDATE sms_codes SET attempts = attempts + 1 WHERE phone = ?').run(phone);
    const row = this.smsCodeByPhone(phone);
    return row ? row.attempts : 0;
  }
  deleteSmsCode(phone) { this.db.prepare('DELETE FROM sms_codes WHERE phone = ?').run(phone); }
  gcExpiredSmsCodes(now) { this.db.prepare('DELETE FROM sms_codes WHERE expires_at <= ?').run(now); }

  // ── couples ──
  coupleById(id) { return this.db.prepare('SELECT * FROM couples WHERE id = ?').get(id) || null; }
  coupleByCode(code) { return this.db.prepare('SELECT * FROM couples WHERE code = ?').get(code) || null; }
  createCouple({ id, code, now, codeExpiresAt }) {
    this.db.prepare('INSERT INTO couples(id, code, code_expires_at, created_at, joined_at) VALUES (?,?,?,?,NULL)').run(id, code, codeExpiresAt, now);
  }
  markCoupleJoined(coupleId, now) { this.db.prepare('UPDATE couples SET joined_at = ? WHERE id = ?').run(now, coupleId); }
  /** 删 couple + 其全部 members；返回被删的 member 行（调用方清内存轨迹/释放 pending 名额） */
  deleteCouple(coupleId) {
    return this.tx(() => {
      const members = this.membersByCouple(coupleId);
      this.db.prepare('DELETE FROM members WHERE couple_id = ?').run(coupleId);
      this.db.prepare('DELETE FROM couples WHERE id = ?').run(coupleId);
      return members;
    });
  }
  membersByCouple(coupleId) {
    return this.db.prepare('SELECT * FROM members WHERE couple_id = ? ORDER BY created_at ASC, id ASC').all(coupleId);
  }
  countCouples() { return this.db.prepare('SELECT COUNT(*) AS n FROM couples').get().n; }
  countMembers() { return this.db.prepare('SELECT COUNT(*) AS n FROM members').get().n; }
  /** 未加入 pending（最老在前）：GC/容量驱逐顺序 */
  pendingCouplesOldestFirst() {
    return this.db.prepare('SELECT id, code, created_at, code_expires_at FROM couples WHERE joined_at IS NULL ORDER BY created_at ASC, id ASC').all();
  }
  /** 过期 pending：code_expires_at 早于 before（0.2.2 语义：过期后 24h 再清） */
  expiredPendingCouples(before) {
    return this.db.prepare('SELECT id FROM couples WHERE joined_at IS NULL AND COALESCE(code_expires_at, 0) < ?').all(before);
  }
  /** 30 天不活跃的已配对 couple：max(members.last_seen_at) 早于 before */
  idleJoinedCouples(before) {
    return this.db.prepare(`SELECT c.id AS id FROM couples c LEFT JOIN members m ON m.couple_id = c.id
      WHERE c.joined_at IS NOT NULL GROUP BY c.id HAVING COALESCE(MAX(m.last_seen_at), 0) < ?`).all(before);
  }

  // ── members ──
  memberById(id) { return this.db.prepare('SELECT * FROM members WHERE id = ?').get(id) || null; }
  memberByAccount(accountId) { return this.db.prepare('SELECT * FROM members WHERE account_id = ? LIMIT 1').get(accountId) || null; }
  /** legacy 认证：只认未绑定账号、token_kind='legacy' 且 token_hash 非空的成员 */
  memberByLegacyTokenHash(hash) {
    return this.db.prepare("SELECT * FROM members WHERE token_hash = ? AND token_kind = 'legacy' AND account_id IS NULL LIMIT 1").get(hash) || null;
  }
  /** 新建成员（默认不共享；位置为空；token_kind：account 成员 token_hash=NULL） */
  createMember({ id, coupleId, role, accountId, deviceId, name, sharing, lastSeenAt, now, tokenHash, tokenKind }) {
    this.db.prepare(`INSERT INTO members(id, couple_id, role, account_id, device_id, name, sharing, last_seen_at, updated_at,
        lat, lng, accuracy, address, loc_ts, analysis_on, analysis_allow, token_hash, token_kind, created_at)
      VALUES (?,?,?,?,?,?,?,?,?,NULL,NULL,NULL,NULL,NULL,0,0,?,?,?)`)
      .run(id, coupleId, role, accountId || null, deviceId || null, name, sharing ? 1 : 0, lastSeenAt ?? now, now,
        tokenHash || null, tokenKind || 'account', now);
    return this.memberById(id);
  }
  deleteMember(id) { this.db.prepare('DELETE FROM members WHERE id = ?').run(id); }
  touchMemberLastSeen(id, now) { this.db.prepare('UPDATE members SET last_seen_at = ? WHERE id = ?').run(now, id); }
  /** 位置写入：sharing=1 + last_seen/updated + 最新位置列（只保留一条，不存历史） */
  setMemberLocation(id, loc) {
    this.db.prepare(`UPDATE members SET sharing = 1, last_seen_at = ?, updated_at = ?, lat = ?, lng = ?, accuracy = ?, address = ?, loc_ts = ? WHERE id = ?`)
      .run(loc.ts, loc.ts, loc.lat, loc.lng, loc.accuracy ?? null, loc.address || '', loc.ts, id);
  }
  /** 暂停共享：sharing=0 + 清位置（恢复前不暴露旧坐标） */
  pauseMember(id, now) {
    this.db.prepare(`UPDATE members SET sharing = 0, last_seen_at = ?, updated_at = ?,
        lat = NULL, lng = NULL, accuracy = NULL, address = NULL, loc_ts = NULL WHERE id = ?`).run(now, now, id);
  }
  /** 开关共享：clearLocation=true 时同时清位置（暂停/从暂停恢复；旧语义） */
  setMemberSharing(id, { sharing, clearLocation, now }) {
    if (clearLocation) {
      this.db.prepare(`UPDATE members SET sharing = ?, last_seen_at = ?, updated_at = ?,
          lat = NULL, lng = NULL, accuracy = NULL, address = NULL, loc_ts = NULL WHERE id = ?`).run(sharing ? 1 : 0, now, now, id);
    } else {
      this.db.prepare('UPDATE members SET sharing = ?, last_seen_at = ?, updated_at = ? WHERE id = ?').run(sharing ? 1 : 0, now, now, id);
    }
  }
  setMemberAnalysis(id, { on, allow }, now) {
    const sets = ['last_seen_at = ?', 'updated_at = ?'];
    const vals = [now, now];
    if (on !== undefined) { sets.push('analysis_on = ?'); vals.push(on ? 1 : 0); }
    if (allow !== undefined) { sets.push('analysis_allow = ?'); vals.push(allow ? 1 : 0); }
    this.db.prepare(`UPDATE members SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
  }
  updateMemberProfile(id, patch = {}) {
    const sets = []; const vals = [];
    if (patch.name !== undefined) { sets.push('name = ?'); vals.push(String(patch.name)); }
    if (patch.deviceId !== undefined) { sets.push('device_id = ?'); vals.push(patch.deviceId == null ? null : String(patch.deviceId)); }
    if (patch.lastSeenAt !== undefined) { sets.push('last_seen_at = ?'); vals.push(patch.lastSeenAt); }
    if (patch.now !== undefined) { sets.push('updated_at = ?'); vals.push(patch.now); }
    if (!sets.length) return;
    this.db.prepare(`UPDATE members SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
  }
  /**
   * 把未绑定 legacy 成员绑定到账号：account_id=账号、token_hash=NULL、token_kind='account'（旧 token 立即失效）。
   * 只对 account_id IS NULL 且 token_kind='legacy' 且 token_hash 非空的成员生效；返回是否绑定成功。
   */
  bindLegacyMember(memberId, accountId, now) {
    const r = this.db.prepare(`UPDATE members SET account_id = ?, token_hash = NULL, token_kind = 'account', updated_at = ?
      WHERE id = ? AND account_id IS NULL AND token_kind = 'legacy' AND token_hash IS NOT NULL`).run(accountId, now, memberId);
    return r.changes === 1;
  }
  /** DB 是否已有配对数据（决定是否导入 state.json） */
  hasPairingData() { return this.countCouples() > 0 || this.countMembers() > 0; }
}

/**
 * 一次性迁移：state.json → DB（couples + members；legacy：account_id=NULL，保留 token_hash/昵称/共享/位置/AI 开关）。
 * 仅当 DB 无配对数据且 state.json 存在时执行；成功后原文件改名 state.json.migrated-0.3.0（只读保留；同名已存在则加时间戳）。
 * 不打印 token/手机号。
 * @returns {{imported:boolean, reason?:string, couples?:number, members?:number, renamedTo?:string|null, codeRenamed?:number}}
 */
export function migrateStateFile(store, { statePath, migratedPath, now = Date.now(), log = () => {} } = {}) {
  if (!statePath || !existsSync(statePath)) return { imported: false, reason: 'no-state-file' };
  if (store.hasPairingData()) return { imported: false, reason: 'db-not-empty' };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(statePath, 'utf8'));
  } catch (e) {
    const corrupt = `${statePath}.corrupt-${now}`;
    try { renameSync(statePath, corrupt); } catch {}
    log(`WARN state.json 读取失败（已改名 ${corrupt}；以空库启动）：${e.message}`);
    return { imported: false, reason: 'corrupt', renamedTo: corrupt };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !parsed.couples || typeof parsed.couples !== 'object' || Array.isArray(parsed.couples)) {
    const corrupt = `${statePath}.corrupt-${now}`;
    try { renameSync(statePath, corrupt); } catch {}
    log(`WARN state.json 结构不是 0.2.x 格式（已改名 ${corrupt}；以空库启动）`);
    return { imported: false, reason: 'bad-shape', renamedTo: corrupt };
  }

  let nCouples = 0, nMembers = 0, codeRenamed = 0, locSkipped = 0;
  const usedCodes = new Set();
  const usedMemberIds = new Set();
  store.tx(() => {
    const insCouple = store.db.prepare('INSERT INTO couples(id, code, code_expires_at, created_at, joined_at) VALUES (?,?,?,?,?)');
    const insMember = store.db.prepare(`INSERT INTO members(id, couple_id, role, account_id, device_id, name, sharing, last_seen_at, updated_at,
        lat, lng, accuracy, address, loc_ts, analysis_on, analysis_allow, token_hash, token_kind, created_at)
      VALUES (?,?,?,NULL,?,?,?,?,?,?,?,?,?,?,?,?,?, 'legacy', ?)`);
    const existingCoupleIds = new Set(store.db.prepare('SELECT id FROM couples').all().map((r) => r.id));
    const existingMemberIds = new Set(store.db.prepare('SELECT id FROM members').all().map((r) => r.id));
    const existingCodes = new Set(store.db.prepare('SELECT code FROM couples').all().map((r) => r.code));
    const nextCode = () => {
      let code = randomCoupleCode();
      for (let i = 0; i < 50 && (existingCodes.has(code) || usedCodes.has(code)); i++) code = randomCoupleCode();
      usedCodes.add(code);
      return code;
    };
    for (const c of Object.values(parsed.couples)) {
      if (!c || typeof c !== 'object') continue;
      let cid = String(c.id || newId('c'));
      if (existingCoupleIds.has(cid)) cid = newId('c');
      existingCoupleIds.add(cid);
      const createdAt = Number.isFinite(Number(c.createdAt)) ? Number(c.createdAt) : now;
      const codeExpiresAt = Number.isFinite(Number(c.codeExpiresAt)) ? Number(c.codeExpiresAt) : 0;
      const joinedAt = c.joinedAt ? (Number.isFinite(Number(c.joinedAt)) ? Number(c.joinedAt) : now) : null;
      let code = String(c.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (!code || existingCodes.has(code) || usedCodes.has(code)) {
        // 0.2.2 只保证 pending 码唯一；老数据 joined 码可能撞车 → 给后者换一个新码（已配对码不再用于加入）
        code = nextCode();
        codeRenamed++;
      } else {
        usedCodes.add(code);
      }
      existingCodes.add(code);
      insCouple.run(cid, code, codeExpiresAt, createdAt, joinedAt);
      nCouples++;
      for (const m of Array.isArray(c.members) ? c.members : []) {
        if (!m || typeof m !== 'object') continue;
        let mid = String(m.memberId || m.id || newId('m'));
        if (existingMemberIds.has(mid)) mid = newId('m');
        existingMemberIds.add(mid); usedMemberIds.add(mid);
        const lastSeenAt = Number.isFinite(Number(m.lastSeenAt)) ? Number(m.lastSeenAt) : null;
        let lat = null, lng = null, accuracy = null, address = null, locTs = null;
        if (m.location && typeof m.location === 'object') {
          const la = Number(m.location.lat), ln = Number(m.location.lng);
          if (Number.isFinite(la) && Number.isFinite(ln) && Number.isFinite(Number(m.location.ts))) {
            lat = la; lng = ln;
            accuracy = Number.isFinite(Number(m.location.accuracy)) ? Math.round(Number(m.location.accuracy)) : null;
            address = typeof m.location.address === 'string' ? m.location.address.slice(0, 80) : '';
            locTs = Number(m.location.ts);
          } else {
            locSkipped++;
          }
        }
        const tokenHash = typeof m.tokenHash === 'string' && /^[a-f0-9]{64}$/.test(m.tokenHash) ? m.tokenHash : null;
        insMember.run(
          mid, cid,
          m.role === 'b' ? 'b' : 'a',
          typeof m.deviceId === 'string' ? m.deviceId : null,
          String(m.name == null ? 'TA' : m.name).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 16) || 'TA',
          m.sharing === false ? 0 : 1,
          lastSeenAt,
          locTs ?? lastSeenAt,
          lat, lng, accuracy, address, locTs,
          m.analysisOn === true ? 1 : 0,
          m.analysisAllow === true ? 1 : 0,
          tokenHash,
          createdAt,
        );
        nMembers++;
      }
    }
  });

  // 原文件改名只读保留（不再写）；同名已存在则加时间戳，避免覆盖旧备份
  let target = migratedPath || `${statePath}.migrated-0.3.0`;
  if (existsSync(target)) target = `${target}.${now}`;
  let renamedTo = target;
  try {
    renameSync(statePath, target);
  } catch (e) {
    renamedTo = null;
    log(`WARN state.json 已导入 DB 但改名失败（原文件保留；下次启动因 DB 非空不会重复导入）：${e.message}`);
  }
  if (locSkipped) log(`WARN state.json 中 ${locSkipped} 个成员位置缺少有效 lat/lng/ts，未导入位置（其余字段保留）`);
  if (codeRenamed) log(`WARN state.json 中 ${codeRenamed} 个配对码与已导入码重复，已重新生成（已配对码不参与加入）`);
  return { imported: true, couples: nCouples, members: nMembers, renamedTo, codeRenamed };
}
