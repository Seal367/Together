// 在一起（Together）0.3.0 · 可插拔短信适配器（none / test / http；零 npm 依赖）
//
// 契约：docs/API-0.3.0.md §4（0.3.0 复核整改 B1/B2 后：默认 none，test 需显式不安全开关 + 合成号白名单）。
//  - TOGETHER_SMS_PROVIDER：`none`（**默认**；未配置短信：server 的 /auth/send-code 返回 503 sms_not_configured，
//      /health.sms="none"，不发送短信、不返回 devCode）| `test`（**仅本地/受控调试**）| `http`（真实短信接口，生产必须）。
//  - test（fail-closed 门禁，缺一不可，否则启动 exit 1）：
//      ① TOGETHER_ALLOW_INSECURE_TEST=1（显式不安全开关）；② TOGETHER_SMS_TEST_ALLOWLIST 非空，且**只能**是本地
//      合成号 `138000000xx`（正则 ^138000000\d{2}$；真实手机号一律拒绝启动——test 模式下 devCode 随响应返回给
//      发码请求者，白名单内号码可被任何人登录，绝不可放真实号）。
//      白名单外 → server 返回 403 {"error":"sms_not_open"}；白名单内返回 devCode；启动 WARN（server.mjs 打）。
//  - http：TOGETHER_SMS_URL（必填；https；仅本机回环允许 http 供本地 mock 测试）、TOGETHER_SMS_METHOD（默认 POST）、
//      TOGETHER_SMS_HEADERS（JSON 对象）、TOGETHER_SMS_BODY（模板，占位 {phone} {code} {min}）、
//      TOGETHER_SMS_OK（成功判定，默认 HTTP 2xx；支持 `json:code==0` / `body.code==0` / `http:<status>`）、
//      TOGETHER_SMS_OK_JSON（如 `code=0` 或 `code=0,data.status=success`，与 OK 二选一）、TOGETHER_SMS_TIMEOUT_MS（默认 8000）。
//      （TOGETHER_SMS_PEPPER 的 http 强校验在 server.mjs 启动段：非空 ≥16 字符且非占位，否则 exit 1。）
//  - 失败统一抛 SmsError（server 对外 502 sms_failed）；日志/异常**不包含**手机号全文、验证码、请求头/密钥/URL 查询串。
import { createHash } from 'node:crypto';

export const PHONE_RE = /^1[3-9]\d{9}$/;
export const normalizePhone = (v) => String(v == null ? '' : v).replace(/\s+/g, '');
export const isValidPhone = (p) => PHONE_RE.test(p);
/** 日志/展示用脱敏：138****5678（只有 11 位手机号才脱敏；否则 '***'） */
export function maskPhone(p) {
  const s = String(p || '');
  return /^1[3-9]\d{9}$/.test(s) ? `${s.slice(0, 3)}****${s.slice(7)}` : '***';
}

export class SmsError extends Error {
  constructor(reason, httpStatus) {
    super('sms_failed');
    this.name = 'SmsError';
    this.code = 'sms_failed';
    this.reason = reason || 'error';
    if (httpStatus != null) this.httpStatus = httpStatus;
  }
}

/** 渲染 {phone}/{code}/{min} 模板（仅这三个占位；其余原样保留，避免误替换） */
export function renderTemplate(tpl, vars) {
  return String(tpl || '').replace(/\{(phone|code|min)\}/g, (_, k) => String(vars[k]));
}

function trimValue(v) {
  if (typeof v === 'string') {
    const s = v.trim();
    if ((s.startsWith('"') && s.endsWith('"') && s.length >= 2) || (s.startsWith("'") && s.endsWith("'") && s.length >= 2)) return s.slice(1, -1);
    return s;
  }
  return String(v);
}
function getPath(obj, path) {
  let cur = obj;
  for (const part of String(path).split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined;
    if (!(part in cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}
function parsePairs(text) {
  const pairs = [];
  for (const raw of String(text || '').split(/,|&&/)) {
    const s = raw.trim();
    if (!s) continue;
    const m = /^([^=]+?)\s*={1,2}\s*(.*)$/.exec(s);
    if (!m) throw new Error('invalid ok rule (expect path=value)');
    const path = m[1].trim();
    if (!path) throw new Error('invalid ok rule (empty path)');
    pairs.push({ path, expected: trimValue(m[2]) });
  }
  if (!pairs.length) throw new Error('empty ok rule');
  return pairs;
}
/**
 * 解析成功判定：
 *  - 未配置 → {type:'http'}（HTTP 2xx 为成功）
 *  - TOGETHER_SMS_OK_JSON 优先：`code=0` / `code=0,data.status=success`
 *  - TOGETHER_SMS_OK：`http` / `2xx` / `status:200` / `json:code==0` / `body.code==0`
 */
export function parseOkRule(env) {
  const okJson = String(env.TOGETHER_SMS_OK_JSON || '').trim();
  if (okJson) return { type: 'json', pairs: parsePairs(okJson) };
  const raw = String(env.TOGETHER_SMS_OK || '').trim();
  if (!raw || raw === 'http' || raw === '2xx' || raw === 'default') return { type: 'http' };
  let s = raw;
  if (/^(json|body)\s*[:.]\s*/i.test(s)) {
    s = s.replace(/^(json|body)\s*[:.]\s*/i, '');
    return { type: 'json', pairs: parsePairs(s) };
  }
  const sm = /^(?:https?|status)\s*[:=]\s*(\d{3})$/i.exec(s);
  if (sm) return { type: 'status', status: Number(sm[1]) };
  throw new Error('invalid TOGETHER_SMS_OK (expect http | json:path==value | status:NNN)');
}

function checkOk(rule, status, json) {
  if (rule.type === 'http') return status >= 200 && status < 300;
  if (rule.type === 'status') return status === rule.status;
  if (rule.type === 'json') {
    if (json === undefined) return false;
    return rule.pairs.every(({ path, expected }) => {
      const actual = getPath(json, path);
      if (actual === undefined || actual === null) return false;
      if (typeof actual === 'object') return false;
      return String(actual) === expected;
    });
  }
  return false;
}

function isLoopbackHost(hostname) {
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]';
}

/** test 模式白名单只允许本地合成号 138000000xx（00–99）；真实手机号一律拒绝启动（B1 fail-closed） */
export const TEST_PHONE_RE = /^138000000\d{2}$/;
/** 本地合成号全量白名单（测试/本地 E2E 用；生产不可用） */
export const SYNTHETIC_TEST_PHONES = Array.from({ length: 100 }, (_, i) => `138000000${String(i).padStart(2, '0')}`).join(',');

/**
 * @param {Record<string,string|undefined>} env
 * @returns {{provider:'none'|'test'|'http', allowlist:Set<string>|null, isAllowed:(phone:string)=>boolean, describe:()=>object, sendCode:(args:{phone:string,code:string,ttlSec:number})=>Promise<{ok:true}>}}
 */
export function createSms(env = process.env) {
  const providerRaw = String(env.TOGETHER_SMS_PROVIDER || 'none').trim().toLowerCase();
  if (providerRaw !== 'none' && providerRaw !== 'test' && providerRaw !== 'http') {
    throw new Error('invalid TOGETHER_SMS_PROVIDER (expect none|test|http)');
  }
  const provider = providerRaw;

  // test 模式 fail-closed（B1）：必须同时显式允许不安全测试 + 非空合成号白名单；否则拒绝启动。
  // 白名单只接受本地合成号 138000000xx；真实号/任意号在 test 下可被 devCode 接管，绝不接受。
  let allowlist = null;
  if (provider === 'test') {
    const insecureFlag = String(env.TOGETHER_ALLOW_INSECURE_TEST || '').trim() === '1';
    if (!insecureFlag) {
      throw new Error('TOGETHER_SMS_PROVIDER=test requires TOGETHER_ALLOW_INSECURE_TEST=1 (local/controlled tests only; production must use http)');
    }
    const allowRaw = String(env.TOGETHER_SMS_TEST_ALLOWLIST || '').trim();
    if (!allowRaw) {
      throw new Error('TOGETHER_SMS_PROVIDER=test requires a non-empty TOGETHER_SMS_TEST_ALLOWLIST (synthetic 138000000xx numbers only; never real numbers)');
    }
    allowlist = new Set();
    for (const part of allowRaw.split(',')) {
      const p = normalizePhone(part);
      if (!p) continue;
      if (!TEST_PHONE_RE.test(p)) {
        throw new Error('TOGETHER_SMS_TEST_ALLOWLIST entries must be synthetic local test numbers 138000000xx (real phone numbers are not allowed in test mode)');
      }
      allowlist.add(p);
    }
    if (!allowlist.size) {
      throw new Error('TOGETHER_SMS_TEST_ALLOWLIST is empty (synthetic 138000000xx numbers required)');
    }
  }
  // 仅 test 模式有白名单语义（fail-closed：无白名单=不允许任何号码）；none/http 不限制（none 在 server 层直接 503）。
  const isAllowed = (phone) => (provider !== 'test' ? true : !allowlist ? false : allowlist.has(normalizePhone(phone)));

  let http = null;
  if (provider === 'http') {
    const urlRaw = String(env.TOGETHER_SMS_URL || '').trim();
    if (!urlRaw) throw new Error('TOGETHER_SMS_URL is required when TOGETHER_SMS_PROVIDER=http');
    let u;
    try { u = new URL(urlRaw); } catch { throw new Error('invalid TOGETHER_SMS_URL'); }
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLoopbackHost(u.hostname))) {
      throw new Error('TOGETHER_SMS_URL must be https (plain http only allowed for loopback in local tests)');
    }
    const method = String(env.TOGETHER_SMS_METHOD || 'POST').trim().toUpperCase();
    if (!/^[A-Z]+$/.test(method)) throw new Error('invalid TOGETHER_SMS_METHOD');
    let headers = {};
    if (env.TOGETHER_SMS_HEADERS && String(env.TOGETHER_SMS_HEADERS).trim()) {
      let h;
      try { h = JSON.parse(env.TOGETHER_SMS_HEADERS); } catch { throw new Error('invalid TOGETHER_SMS_HEADERS (expect JSON object)'); }
      if (!h || typeof h !== 'object' || Array.isArray(h)) throw new Error('invalid TOGETHER_SMS_HEADERS (expect JSON object)');
      for (const [k, v] of Object.entries(h)) headers[String(k)] = String(v);
    }
    const bodyTemplate = String(env.TOGETHER_SMS_BODY || '');
    const timeoutRaw = Number(env.TOGETHER_SMS_TIMEOUT_MS);
    const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? Math.min(30000, Math.max(100, timeoutRaw)) : 8000;
    const okRule = parseOkRule(env);
    http = { url: u, method, headers, bodyTemplate, timeoutMs, okRule };
  }

  async function sendHttp({ phone, code, ttlSec }) {
    const min = Math.max(1, Math.round(Number(ttlSec || 300) / 60));
    const vars = { phone, code: String(code), min };
    const rendered = http.bodyTemplate ? renderTemplate(http.bodyTemplate, vars) : '';
    const headers = { ...http.headers };
    let url = http.url.toString();
    let body;
    if (http.method === 'GET' || http.method === 'HEAD') {
      if (rendered) {
        const u = new URL(http.url.toString());
        u.search = u.search ? `${u.search.slice(1)}&${rendered}` : rendered;
        url = u.toString();
      }
    } else {
      body = rendered;
      const hasCt = Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');
      if (body && !hasCt) {
        const t = body.trim();
        headers['content-type'] = t.startsWith('{') || t.startsWith('[') ? 'application/json' : 'application/x-www-form-urlencoded';
      }
    }
    let res;
    try {
      res = await fetch(url, { method: http.method, headers, body, signal: AbortSignal.timeout(http.timeoutMs) });
    } catch (e) {
      const name = String(e?.name || '');
      if (name === 'TimeoutError' || name === 'AbortError') throw new SmsError('timeout');
      throw new SmsError('network');
    }
    let text = '';
    try { text = await res.text(); } catch {}
    let json;
    if (text) { try { json = JSON.parse(text); } catch {} }
    const ok = checkOk(http.okRule, res.status, json);
    if (!ok) throw new SmsError('bad_response', res.status);
    return { ok: true };
  }

  return {
    provider,
    allowlist,
    isAllowed,
    describe() {
      return { provider, allowlist: allowlist ? allowlist.size : null, ...(http ? { okRule: http.okRule.type, timeoutMs: http.timeoutMs } : {}) };
    },
    async sendCode({ phone, code, ttlSec }) {
      if (provider === 'none') throw new SmsError('not_configured'); // server 层已先返回 503 sms_not_configured
      if (provider === 'test') return { ok: true };
      return sendHttp({ phone, code, ttlSec });
    },
  };
}

// 独立运行自检（不读取真实密钥、不打印密钥）：`node sms.mjs` 仅打印当前配置摘要（不打印 URL/头/模板）
if (process.argv[1] && process.argv[1].endsWith('sms.mjs')) {
  try {
    const s = createSms(process.env);
    console.log(JSON.stringify(s.describe()));
  } catch (e) {
    console.error(`sms config error: ${e.message}`);
    process.exit(1);
  }
}

// 供测试/调用方复用的验证码哈希（与 server 约定一致：sha256(code + ':' + phone + ':' + pepper)）
export const codeHash = (code, phone, pepper = '') => createHash('sha256').update(`${code}:${phone}:${pepper}`).digest('hex');
