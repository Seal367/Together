// 在一起 0.2.0 · 服务端行程推测（0.2.0 对外叫「AI 行程分析」；0.3.0 起对外统一叫「行程推测」，
// inference.text 用新词：推测 TA 的行程 / 允许 TA 推测我；B8 复核整改）
//
// 设计（隐私优先）：
//  - 输入只是「最近 ≤3 小时、最多 24 个定位点」的内存轨迹（server.mjs 的 tracks Map）：
//    不落盘、不进 state.json / 备份 / 快照；进程重启即清；暂停共享、关闭「允许 TA 分析我」、解除配对即清。
//  - 双方对等开关：「分析 TA」（analysisOn，默认关）+「允许 TA 分析我」（analysisAllow，默认关）；
//    只有 查看方 analysisOn && 被查看方 analysisAllow && 被查看方共享中 才计算并返回。
//  - 当前为**规则+统计推断**（速度/位移/停留/精度），不是生成式大模型；输出仅供参考，
//    不用于安全/紧急判断，也不做「去哪/在干什么」的意图猜测（只给移动或停留提示）。
//  - 纯函数模块，便于 test-infer.mjs 直接做确定性测试。
export const TRACK_MAX_POINTS = 24;
export const TRACK_WINDOW_MS = 3 * 3600 * 1000; // 内存窗口 ≤ 3 小时
// 至少 2 分钟跨度才推断（测试可用 TOGETHER_TRACK_MIN_SPAN_MS=0 覆盖；生产默认 2 分钟）
export const TRACK_MIN_SPAN_MS = Math.max(0, Number(process.env.TOGETHER_TRACK_MIN_SPAN_MS ?? 2 * 60 * 1000));
export const RECENT_WINDOW_MS = 15 * 60 * 1000; // 用最近 15 分钟算速度/位移
export const STALE_INFER_MS = 20 * 60 * 1000; // 最近一个点超过 20 分钟 → 数据太旧

const R = 6371.0088;
export function haversineKm(a, b) {
  const toR = Math.PI / 180;
  const dLat = (b.lat - a.lat) * toR;
  const dLng = (b.lng - a.lng) * toR;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * toR) * Math.cos(b.lat * toR) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}
const round1 = (n) => Math.round(n * 10) / 10;
const round2 = (n) => Math.round(n * 100) / 100;

const MODE_LABEL = { walking: '步行', cycling: '骑行', driving: '驾车', riding: '乘车' };

/**
 * @param {Array<{t:number,lat:number,lng:number,accuracy?:number|null}>} points 内存轨迹
 * @param {number} t 当前时间（ms）
 * @returns {{available:boolean, reason?:string, text?:string, mode?:string, speedKmh?:number, movedKm?:number, windowMin?:number, stationaryMin?:number, hint?:string, updatedAt?:number, points?:number}}
 */
export function inferTrack(points, t) {
  let pts = (points || [])
    .filter((p) => p && Number.isFinite(p.t) && p.t <= t && Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180 && Number.isFinite(p.lat) && Number.isFinite(p.lng) && t - p.t <= TRACK_WINDOW_MS)
    .sort((a, b) => a.t - b.t);
  // Only use a continuous run of fixes. Never bridge a GPS outage.
  const uncertain = { available: false, reason: 'uncertain', text: '定位不稳定，等位置更准确再看。' };
  const poor = p => p.accuracy != null && (!Number.isFinite(p.accuracy) || p.accuracy < 0 || p.accuracy > 80);
  if (pts.length && poor(pts.at(-1))) return uncertain;
  pts = pts.filter((p, i, a) => !poor(p) && p.t !== a[i + 1]?.t);
  for (let i = pts.length - 1; i > 0; i--) {
    if (pts[i].t - pts[i - 1].t > 5 * 60_000) {
      pts = pts.slice(i);
      break;
    }
  }
  if (pts.length < 2) {
    return { available: false, reason: 'insufficient', text: '定位点还不够，暂时推测不了（至少需要 2 个定位点）' };
  }
  const last = pts[pts.length - 1];
  if (t - last.t > STALE_INFER_MS) {
    return { available: false, reason: 'stale', text: 'TA 的位置太久没更新了，暂时推测不了' };
  }
  if (last.t - pts[0].t < TRACK_MIN_SPAN_MS) {
    return { available: false, reason: 'insufficient', text: '定位点还不够，暂时推测不了（至少需要 2 分钟的记录）' };
  }

  const noise = (a, b) => Math.max(15, (a.accuracy ?? 0) + (b.accuracy ?? 0));
  const metres = (a, b) => haversineKm(a, b) * 1000;
  const jump = (a, b) => metres(a, b) > noise(a, b) + (b.t - a.t) * 0.1;
  // A single fix far outside a tight cluster is not evidence of a round trip.
  pts = pts.filter((p, i, a) => {
    if (!i || i === a.length - 1) return true;
    const prev = a[i - 1], next = a[i + 1];
    const returns = metres(prev, next) <= noise(prev, next) &&
      next.t - prev.t <= 120_000 && metres(prev, p) > Math.max(100, noise(prev, p) * 2);
    return !returns && !(jump(prev, p) && jump(p, next) && !jump(prev, next));
  });
  const recent = pts.filter(p => last.t - p.t <= RECENT_WINDOW_MS);
  if (recent.length < 2 || recent.some((p, i) => i &&
    (jump(recent[i - 1], p) || p.t - recent[i - 1].t > 300_000))) return uncertain;
  // Wait for corroboration before reporting a sudden departure from rest.
  if (recent.length >= 4) {
    const prev = recent.at(-2);
    if (recent.slice(-4, -1).every(p => metres(prev, p) <= noise(prev, p)) &&
        last.t - prev.t <= 60_000 && metres(prev, last) > Math.max(100, 2 * noise(prev, last))) return uncertain;
  }
  const rFirst = recent[0];
  const recentMin = Math.max(1, Math.round((last.t - rFirst.t) / 60000));
  const hours = Math.max((last.t - rFirst.t) / 3600000, 1 / 3600);
  const netKm = haversineKm(rFirst, last);

  // 路径长度 & 最大分段速度（忽略 <15m 的抖动段）
  let pathKm = 0;
  let maxSegSpeed = 0;
  for (let i = 1; i < recent.length; i++) {
    const d = haversineKm(recent[i - 1], recent[i]);
    if (d * 1000 >= noise(recent[i - 1], recent[i])) {
      pathKm += d;
      const dtH = (recent[i].t - recent[i - 1].t) / 3600000;
      if (dtH > 0.0005) maxSegSpeed = Math.max(maxSegSpeed, d / dtH);
    }
  }
  const netSpeed = netKm / hours;
  const pathSpeed = pathKm / hours;

  const spread = Math.max(...recent.map(p => haversineKm(p, last) * 1000));
  const moving = netKm * 1000 > Math.max(100, noise(rFirst, last)) ||
    (spread > 150 && maxSegSpeed > 12 && pathKm >= 0.3);
  if (!moving && spread > 100) return uncertain;
  if (!moving) {
    // 停留时长：从末尾往前找最后一个离当前位置 >100m 的点
    let stayFrom = pts[0].t;
    for (let i = pts.length - 1; i >= 0; i--) {
      if (haversineKm(pts[i], last) * 1000 > 100) {
        stayFrom = pts[i + 1].t;
        break;
      }
    }
    const stationaryMin = Math.max(1, Math.round((last.t - stayFrom) / 60000));
    // F-3（safety 0.2.0 复核）：不写「办事」等意图猜测——只说「停留」
    const hint = stationaryMin >= 20 ? '可能在某地停留' : '暂时停留';
    return {
      available: true,
      mode: 'stationary',
      speedKmh: 0,
      movedKm: round2(netKm),
      windowMin: recentMin,
      stationaryMin,
      hint,
      text: `近 ${stationaryMin} 分钟，位置变化不大。`,
      updatedAt: last.t,
      points: pts.length,
    };
  }

  // 运动速度：直线速度与「路径速度×0.6」取大（环形路线用路径兜底，打折抵消抖动）
  const eff = Math.max(netSpeed, pathSpeed * 0.6);
  let mode;
  if (eff < 7) mode = 'walking';
  else if (eff < 20) mode = 'cycling';
  else if (eff < 70) mode = 'driving';
  else mode = 'riding';
  const hint = '根据位置变化估算';
  const label = MODE_LABEL[mode];
  return {
    available: true,
    mode,
    speedKmh: round1(eff),
    movedKm: round2(netKm),
    windowMin: recentMin,
    hint,
    text: `近 ${recentMin} 分钟，${eff >= 20 ? '移动较快' : '速度接近' + label}，约 ${round1(eff)} 公里/小时。`,
    updatedAt: last.t,
    points: pts.length,
  };
}
