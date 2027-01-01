#!/usr/bin/env node
// 在一起 · 高德 SDK 准备脚本（2026-12-30）
//
// 用「地图 + 定位 + 搜索」合包：com.amap.api:3dmap-location-search:11.3.300_loc11.3.300_sea9.8.1
// （高德 maven 产物是「胖 jar」：.so 在 lib/、地图资源在 assets/、类在 com/。AGP 不会把普通
//   jar 里的 .so / assets 打进 APK，所以必须自己拆出来放到 jniLibs/ 与 assets/，类单独打成 jar。）
//
// 产物：
//   app/libs/amap-3dmap-location-search-<ver>.jar   （仅 class）
//   app/src/main/jniLibs/<abi>/*.so                （armeabi-v7a / arm64-v8a）
//   app/src/main/assets/*                          （高德地图资源）
//   third_party/amap/MANIFEST.json                 （来源 URL / sha256 / 清单）
//
// 用法：node together/tools/setup-amap.mjs
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, readdirSync, cpSync, statSync, createReadStream } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);
const VER = '11.3.300_loc11.3.300_sea9.8.1';
const ART = '3dmap-location-search';
const URL = `https://repo1.maven.org/maven2/com/amap/api/${ART}/${VER}/${ART}-${VER}.jar`;
const CACHE_DIR = join(ROOT, 'third_party', 'amap');
const CACHE = join(CACHE_DIR, `${ART}-${VER}.jar`);
// 供应链校验（评审 L3）：固定版本对应固定 sha256；下载/缓存不一致即中止（防止被替换/损坏）。
// 改版本时必须同步更新这里（并与 third_party/amap/MANIFEST.json 对齐）。
const EXPECTED_SHA256 = '93e753d69c98694951f9bfcc6f503719c6a251a191074eff8cb29eb54720c9f2';
const TMP = join(CACHE_DIR, '_extract');
const APP = join(ROOT, 'app');
const JAR_TOOL = 'D:/jdk/jdk17/bin/jar.exe';

function sha256File(p) {
  return new Promise((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(p).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

async function main() {
  mkdirSync(CACHE_DIR, { recursive: true });
  if (!existsSync(CACHE)) {
    console.log(`[amap] downloading ${URL}`);
    const r = await fetch(URL, { signal: AbortSignal.timeout(300000) });
    if (!r.ok) throw new Error(`download failed HTTP ${r.status}`);
    writeFileSync(CACHE, Buffer.from(await r.arrayBuffer()));
  }
  console.log(`[amap] cache: ${CACHE} (${(statSync(CACHE).size / 1048576).toFixed(1)} MB)`);
  const gotSha = await sha256File(CACHE);
  if (gotSha !== EXPECTED_SHA256) {
    throw new Error(`[amap] sha256 mismatch: expected ${EXPECTED_SHA256}, got ${gotSha} — refuse to use (delete cache & re-run if upstream legitimately changed; update EXPECTED_SHA256 + MANIFEST deliberately)`);
  }
  console.log('[amap] sha256 verified (expected)');

  if (existsSync(TMP)) rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });
  execFileSync('tar', ['-xf', CACHE, '-C', TMP], { stdio: 'inherit' });
  for (const d of ['com', 'lib', 'assets']) {
    if (!existsSync(join(TMP, d))) throw new Error(`unexpected jar layout: missing ${d}/`);
  }

  // 1) jniLibs
  const jniDir = join(APP, 'src', 'main', 'jniLibs');
  if (existsSync(jniDir)) rmSync(jniDir, { recursive: true, force: true });
  for (const abi of readdirSync(join(TMP, 'lib'))) {
    const src = join(TMP, 'lib', abi);
    if (!statSync(src).isDirectory()) continue;
    mkdirSync(join(jniDir, abi), { recursive: true });
    for (const f of readdirSync(src)) {
      if (f.endsWith('.so')) cpSync(join(src, f), join(jniDir, abi, f));
    }
  }

  // 2) assets
  const assetsDir = join(APP, 'src', 'main', 'assets');
  if (existsSync(assetsDir)) rmSync(assetsDir, { recursive: true, force: true });
  cpSync(join(TMP, 'assets'), assetsDir, { recursive: true });

  // 3) classes jar（只含 com/）
  const libsDir = join(APP, 'libs');
  mkdirSync(libsDir, { recursive: true });
  for (const f of readdirSync(libsDir)) if (f.startsWith('amap-') && f.endsWith('.jar')) rmSync(join(libsDir, f));
  const outJar = join(libsDir, `amap-${ART}-${VER}.jar`);
  execFileSync(JAR_TOOL, ['cf', outJar, '-C', TMP, 'com'], { stdio: 'inherit' });

  // 4) manifest
  const manifest = {
    artifact: `com.amap.api:${ART}:${VER}`,
    url: URL,
    sha256: await sha256File(CACHE),
    jarSha256: await sha256File(outJar),
    extracted: {
      jniLibs: readdirSync(jniDir).flatMap((abi) => readdirSync(join(jniDir, abi)).map((f) => `${abi}/${f}`)),
      assetsFiles: (() => { let n = 0; const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) walk(join(d, e.name)); else n++; } }; walk(assetsDir); return n; })(),
      classesJar: `app/libs/amap-${ART}-${VER}.jar`,
    },
    note: '高德 SDK 为胖 jar（.so/assets 在 jar 内），由本脚本拆到 jniLibs/assets/classes jar；勿直接 implementation maven 坐标。',
  };
  writeFileSync(join(CACHE_DIR, 'MANIFEST.json'), JSON.stringify(manifest, null, 2));
  rmSync(TMP, { recursive: true, force: true });
  console.log('[amap] done:');
  console.log('  jniLibs:', manifest.extracted.jniLibs.join(', '));
  console.log('  assets files:', manifest.extracted.assetsFiles);
  console.log('  classes jar:', manifest.extracted.classesJar);
}

main().catch((e) => { console.error('[amap] FAILED:', e.message); process.exit(1); });
