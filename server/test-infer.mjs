// AI 行程推断（server/infer.mjs）确定性单元测试 —— 不依赖服务器/网络/等待。
// 用法：node server/test-infer.mjs
import assert from 'node:assert/strict';
import { inferTrack, haversineKm, TRACK_WINDOW_MS } from './infer.mjs';

let passed = 0;
const ok = (msg) => { passed++; console.log('  ok  ' + msg); };
const sha = null; // unused

// 时间基准：2026-12-28 是周一（CST）。08:30 CST = 00:30 UTC。
const MON_0830 = Date.UTC(2026, 11, 28, 0, 30, 0);
const MON_1500 = Date.UTC(2026, 11, 28, 7, 0, 0);
const M_PER_DEG_LAT = 111320;

/** 生成沿纬度直线匀速移动的点：speedKmh，每 stepS 秒一个，共 n 个；起点 (30.5, 114.3)，t0 为第一个点时间 */
function straight(t0, speedKmh, stepS, n, jitterM = 0) {
  const mPerStep = (speedKmh * 1000 / 3600) * stepS;
  const pts = [];
  for (let i = 0; i < n; i++) {
    const j = jitterM ? ((i % 2 === 0 ? 1 : -1) * jitterM) / M_PER_DEG_LAT : 0;
    pts.push({ t: t0 + i * stepS * 1000, lat: 30.5 + (i * mPerStep) / M_PER_DEG_LAT + j, lng: 114.3, accuracy: 8 });
  }
  return pts;
}

try {
  // 1) 步行 ~5 km/h（周一 08:30 → 不猜通勤）
  {
    const pts = straight(MON_0830, 5, 30, 12); // 5.5 分钟
    const r = inferTrack(pts, pts[pts.length - 1].t + 1000);
    assert.equal(r.available, true);
    assert.equal(r.mode, 'walking', 'walking: ' + JSON.stringify(r));
    assert.ok(r.speedKmh >= 4 && r.speedKmh <= 6, 'speed ~5: ' + r.speedKmh);
    assert.equal(r.hint, '根据位置变化估算');
    assert.ok(r.text.includes('步行') && !r.text.includes('通勤'));
    assert.equal(r.points, 12);
    ok('walking ~5 km/h at Mon 08:30 → mode=walking, no intent guessing');
  }

  // 2) 同一段路 15:00 → 非通勤提示
  {
    const pts = straight(MON_1500, 5, 30, 12);
    const r = inferTrack(pts, pts[pts.length - 1].t + 1000);
    assert.equal(r.mode, 'walking');
    assert.equal(r.hint, '根据位置变化估算');
    ok('walking at 15:00 → neutral hint');
  }

  // 3) 骑行 ~18 km/h
  {
    const pts = straight(MON_1500, 18, 30, 12);
    const r = inferTrack(pts, pts[pts.length - 1].t + 1000);
    assert.equal(r.mode, 'cycling', JSON.stringify(r));
    assert.ok(r.speedKmh >= 16 && r.speedKmh <= 20, 'speed ~18: ' + r.speedKmh);
    ok('cycling ~18 km/h → mode=cycling');
  }

  // 4) 驾车 ~45 km/h
  {
    const pts = straight(MON_1500, 45, 30, 12);
    const r = inferTrack(pts, pts[pts.length - 1].t + 1000);
    assert.equal(r.mode, 'driving', JSON.stringify(r));
    assert.ok(r.speedKmh >= 40 && r.speedKmh <= 50, 'speed ~45: ' + r.speedKmh);
    ok('driving ~45 km/h → mode=driving');
  }

  // 5) 乘车 ~90 km/h
  {
    const pts = straight(MON_1500, 90, 30, 12);
    const r = inferTrack(pts, pts[pts.length - 1].t + 1000);
    assert.equal(r.mode, 'riding', JSON.stringify(r));
    assert.ok(r.speedKmh >= 85 && r.speedKmh <= 95, 'speed ~90: ' + r.speedKmh);
    ok('riding ~90 km/h → mode=riding');
  }

  // 6) 静止/停留（30 分钟原地小抖动 → stationary + 停留提示）
  {
    const t0 = MON_1500;
    const pts = [];
    for (let i = 0; i <= 30; i++) pts.push({ t: t0 + i * 60 * 1000, lat: 30.5 + (i % 2 ? 0.00002 : -0.00002), lng: 114.3, accuracy: 10 });
    const r = inferTrack(pts, pts[pts.length - 1].t + 1000);
    assert.equal(r.available, true);
    assert.equal(r.mode, 'stationary', JSON.stringify(r));
    assert.ok(r.stationaryMin >= 20, 'stationaryMin: ' + r.stationaryMin);
    assert.ok(r.hint.includes('停留'), r.hint);
    assert.equal(r.speedKmh, 0);
    ok('stationary 30min → mode=stationary, stationaryMin=' + r.stationaryMin + ', hint=' + r.hint);
  }

  // 7) 点不足 / 跨度不足 / 过期
  {
    const t0 = MON_1500;
    assert.equal(inferTrack([], t0).reason, 'insufficient');
    assert.equal(inferTrack([{ t: t0, lat: 30.5, lng: 114.3 }], t0 + 1000).reason, 'insufficient');
    // 2 点但跨度 30 秒（<2 分钟）
    const two = [{ t: t0, lat: 30.5, lng: 114.3 }, { t: t0 + 30_000, lat: 30.5005, lng: 114.3 }];
    assert.equal(inferTrack(two, t0 + 31_000).reason, 'insufficient');
    // 过期（最后点 30 分钟前）
    const old = straight(MON_1500, 5, 30, 12);
    assert.equal(inferTrack(old, old[old.length - 1].t + 30 * 60 * 1000).reason, 'stale');
    ok('insufficient / span<2min / stale reasons');
  }

  // 8) 超过 3 小时的点被过滤掉
  {
    const t0 = MON_1500;
    const oldPts = [{ t: t0, lat: 30.5, lng: 114.3 }, { t: t0 + 60_000, lat: 30.501, lng: 114.3 }];
    const r = inferTrack(oldPts, t0 + TRACK_WINDOW_MS + 90 * 60 * 1000); // t0+4.5h：两点都在窗口外
    assert.equal(r.available, false);
    assert.equal(r.reason, 'insufficient');
    // 3 小时内的点保留：t0+4.5h 时 t0+2h 的点仍在窗口
    const near = [{ t: t0 + 2 * 3600 * 1000, lat: 30.5, lng: 114.3 }, { t: t0 + 2 * 3600 * 1000 + 60_000, lat: 30.501, lng: 114.3 }];
    const r2 = inferTrack(near, t0 + 4 * 3600 * 1000); // 最后点 2h 前 → stale（>20 分钟）
    assert.equal(r2.available, false);
    assert.equal(r2.reason, 'stale');
    ok('points older than 3h filtered; stale applies to last point');
  }

  // 9) 非通勤时段 + 周末（周日）不提示通勤
  {
    const SUN = Date.UTC(2026, 11, 27, 0, 30, 0); // 周日 08:30 CST
    const pts = straight(SUN, 5, 30, 12);
    const r = inferTrack(pts, pts[pts.length - 1].t + 1000);
    assert.equal(r.hint, '根据位置变化估算');
    ok('weekend 08:30 → no commute hint');
  }

  // 10) haversine 抽查：纬度 0.001° ≈ 111 m
  {
    const d = haversineKm({ lat: 30.5, lng: 114.3 }, { lat: 30.501, lng: 114.3 });
    assert.ok(d >= 0.110 && d <= 0.113, 'haversine: ' + d);
    ok('haversine: 0.001° lat ≈ ' + (d * 1000).toFixed(0) + ' m');
  }

  const fixes = straight(MON_1500, 5, 30, 12);
  const end = fixes.at(-1).t;
  const change = (i, fields) => fixes.map((p, j) => j === i ? { ...p, ...fields } : p);
  assert.equal(inferTrack(change(11, { accuracy: 200 }), end).reason, 'uncertain');
  ok('poor accuracy at the end');
  assert.equal(inferTrack(change(11, { lat: 35 }), end).reason, 'uncertain');
  ok('implausible final jump');
  assert.equal(inferTrack(change(5, { lat: 35 }), end).mode, 'walking');
  ok('isolated spike between good fixes');
  assert.equal(inferTrack([fixes[0], fixes.at(-1)], end).available, false);
  ok('gap over five minutes');
  assert.equal(inferTrack([...fixes, { ...fixes[0], t: end + 1000 }], end).points, 12);
  ok('future sample ignored');
  const cluster = [0, 0, 0, 0, 500, 0].map((m, i) => ({
    ...fixes[i], lat: 30 + m / M_PER_DEG_LAT,
  }));
  const settled = inferTrack(cluster, cluster.at(-1).t);
  assert.equal(settled.mode, 'stationary');
  assert.equal(settled.stationaryMin, 3);
  ok('500 m return spike does not reset duration or imply cycling');
  assert.equal(inferTrack(cluster.slice(0, -1), cluster.at(-2).t).reason, 'uncertain');
  ok('wait for a second fix after a sudden departure');
  const jitter = fixes.map((p,i) => ({ ...p, lat: 30 + (i % 2) * 0.0005, accuracy: 40 }));
  assert.equal(inferTrack(jitter, end).mode, 'stationary');
  ok('jitter within accuracy radius');
  console.log(`\nALL PASS (${passed} infer checks)`);
} catch (e) {
  console.error('FAIL:', e && e.stack || e);
  process.exit(1);
}
