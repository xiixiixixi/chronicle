// shared/sync.mjs — 多设备：不同步会被修改的文件，只同步写完就不再改的事实；视图本机重算
//
// 配置（<home>/config.json）："sync": { "dir": "<共享目录>" }——填了目录就启用（比如 iCloud 云盘里的一个文件夹）。
// 共享目录布局（每台电脑只写自己的 devices/<设备ID>/，别的电脑只读，文件名冲突从根上不会发生）：
//   devices/<设备ID>/atoms/YYYY-MM-DD.jsonl     本机抽出的记忆原子（只追加）
//   devices/<设备ID>/summaries/*.md             本机的 10min / 6h 摘要（写完不改；被重算时整份覆盖）
//   devices/<设备ID>/watermark.json             本机数据交到哪了（给人和状态页看）
//   leases/<名字>.json                          谁正在整理（软锁：过期自动失效；撞锁只是多花一次模型调用，不丢数据）
// 不同步：segments/（原始事件留在采集它的电脑上）、index/（本机 SQLite）、views/（本机重算）。
// 晚到的数据不用特殊处理：别的电脑的 6 小时回顾出现在共享目录里，就是一份还没整理的来源，按指纹自然被整理进去。
//
// 设计约束：
//   · 本模块不做网络调用；共享目录由系统（iCloud / 同步盘）负责传输，这里只读写文件。
//   · 所有写入都是临时文件 + rename；只写自己的设备目录和租约文件。
//   · 读路径容错：共享目录不存在、文件被系统换成占位文件（读不到）都当作没有，不抛异常。

import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { deviceId, syncDir } from './atoms.mjs';
import { listSegments, readSegmentEvents } from './segments.mjs';
import { decryptText, digestHeader, digestOf, encryptText, syncKey } from './sync-crypto.mjs';
import { activityDigest } from './rhythm.mjs';

/** 租约默认有效期：整理一批记忆 / 一次「怎么判断」用不了这么久。 */
export const LEASE_TTL_MS = 10 * 60_000;
const SUMMARY_RE = /^(10min|6h)-[\w.-]+\.md$/;
const ATOM_FILE_RE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;
const DAY_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.json$/;
/** 注意力轨摘要往回导出多少天（节奏看近 14 天）。 */
export const ACTIVITY_DAYS = 14;

const readJson = (file) => {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
};

export const shortDevice = (id) => String(id || '').replace(/^local$/, 'local').slice(0, 8);

/** 共享目录里的文件 → 明文（是密文就解密；读不到 / 解不开返回 null）。 */
function readSharedText(file) {
  try { return decryptText(readFileSync(file, 'utf8')); } catch { return null; }
}

/** 把本机文件加密后放进共享目录：那边这份头里的摘要已经是这个内容就不动；否则临时文件 + rename。@returns {'copied'|'same'} */
function pushEncrypted(src, dest, key) {
  const plain = readFileSync(src, 'utf8');
  const digest = digestOf(plain);
  try { if (digestHeader(readFileSync(dest, 'utf8')) === digest) return 'same'; } catch { /* 那边还没有 */ }
  mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.tmp`;
  writeFileSync(tmp, encryptText(plain, key), { mode: 0o600 });
  renameSync(tmp, dest);
  return 'copied';
}
/** 把一段文本加密后写到共享目录（内容没变不动）。@returns {'copied'|'same'|'failed'} */
function pushSharedText(dest, plain, key) {
  const digest = digestOf(plain);
  try { if (digestHeader(readFileSync(dest, 'utf8')) === digest) return 'same'; } catch { /* 那边还没有 */ }
  try {
    mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.${process.pid}.tmp`;
    writeFileSync(tmp, encryptText(plain, key), { mode: 0o600 });
    renameSync(tmp, dest);
    return 'copied';
  } catch { return 'failed'; }
}

/**
 * 把本机的原子和摘要推到共享目录（只写自己的 devices/<设备ID>/）。
 * 内容没变的文件不动；末尾写 watermark.json。sync 未启用时什么都不做。
 * @returns {{skipped?:string, dir?:string, atomsCopied:number, atomsSame:number, summariesCopied:number, summariesSame:number}}
 */
export function exportDevice(home, { now = new Date() } = {}) {
  const dir = syncDir(home);
  if (!dir) return { skipped: 'disabled', atomsCopied: 0, atomsSame: 0, summariesCopied: 0, summariesSame: 0, activityDays: 0 };
  // 共享目录里只放密文；拿不到钥匙（没有钥匙串 / 写不进去）就不同步
  let key;
  try { key = syncKey(); } catch (err) { return { skipped: 'no-key', error: String(err?.message ?? err), atomsCopied: 0, atomsSame: 0, summariesCopied: 0, summariesSame: 0, activityDays: 0 }; }
  const id = deviceId(home);
  const mine = path.join(dir, 'devices', id);
  const out = { dir, atomsCopied: 0, atomsSame: 0, summariesCopied: 0, summariesSame: 0, activityDays: 0 };
  const started = Date.now();
  // 注意力轨：近 ACTIVITY_DAYS 天里，哪一分钟本机有本人的输入（只记分钟和次数，不记内容）。
  // 那边已有、且不比这一天最后一段旧，就不重算
  for (const day of activityDays(home, now)) {
    const file = path.join(mine, 'activity', `${day.day}.json`);
    try {
      const have = readSharedText(file);
      if (have && JSON.parse(have).through >= day.through) continue;
    } catch { /* 没有 / 坏了：重算 */ }
    const digest = activityDigestOf(home, day.day);
    if (!digest) continue;
    if (pushSharedText(file, `${JSON.stringify(digest)}\n`, key) !== 'failed') out.activityDays += 1;
  }
  out.activityMs = Date.now() - started;
  let latestSummary = 0;
  let atomsThrough = '';
  const atomsSrc = path.join(home, 'devices', id, 'atoms');
  let atomFiles = [];
  try { atomFiles = readdirSync(atomsSrc).filter((n) => ATOM_FILE_RE.test(n)).sort(); } catch { atomFiles = []; }
  for (const name of atomFiles) {
    if (pushEncrypted(path.join(atomsSrc, name), path.join(mine, 'atoms', name), key) === 'copied') out.atomsCopied += 1;
    else out.atomsSame += 1;
    atomsThrough = name;
  }
  let summaryFiles = [];
  try { summaryFiles = readdirSync(path.join(home, 'summaries')).filter((n) => SUMMARY_RE.test(n)).sort(); } catch { summaryFiles = []; }
  for (const name of summaryFiles) {
    const src = path.join(home, 'summaries', name);
    if (pushEncrypted(src, path.join(mine, 'summaries', name), key) === 'copied') out.summariesCopied += 1;
    else out.summariesSame += 1;
    try { latestSummary = Math.max(latestSummary, statSync(src).mtimeMs); } catch { /* 忽略 */ }
  }
  // watermark 只在真的推了新东西时重写，免得每轮都在共享目录里制造一次同步
  const watermarkFile = path.join(mine, 'watermark.json');
  const prev = readJson(watermarkFile);
  const watermark = {
    deviceId: id, exportedAt: now.toISOString(),
    atomsThrough: atomsThrough.replace(/\.jsonl$/, ''),
    summariesThrough: latestSummary ? new Date(latestSummary).toISOString() : '',
    atomFiles: atomFiles.length, summaryFiles: summaryFiles.length,
  };
  if (out.atomsCopied || out.summariesCopied || !prev || prev.atomsThrough !== watermark.atomsThrough || prev.summariesThrough !== watermark.summariesThrough) {
    try {
      mkdirSync(mine, { recursive: true });
      const tmp = `${watermarkFile}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(watermark, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, watermarkFile);
    } catch { /* 共享目录暂时写不进去（没挂载 / 没网）：下一轮再推 */ }
  }
  return out;
}

/** 要导出注意力轨的日子：近 ACTIVITY_DAYS 个本地日里本机有段的，带上这一天最后一段的结束时间。 */
function activityDays(home, now) {
  const out = new Map();
  const since = new Date(now.getTime() - ACTIVITY_DAYS * 86_400_000);
  for (const seg of listSegments(home)) {
    const endMs = seg.segmentEnd ? Date.parse(seg.segmentEnd) : (seg.open ? now.getTime() : Date.parse(seg.segmentStart || ''));
    if (!Number.isFinite(endMs) || endMs < since.getTime()) continue;
    const day = localDayOf(endMs);
    if (!out.has(day)) out.set(day, { day, through: '' });
    if (new Date(endMs).toISOString() > out.get(day).through) out.get(day).through = new Date(endMs).toISOString();
  }
  return [...out.values()];
}

function localDayOf(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 某个本地日的注意力轨摘要：{ day, through, minutes: [[分钟序号, 输入次数]], apps: { app: [[分钟, 次数]] } }；这一天没有输入返回 null。 */
function activityDigestOf(home, day) {
  const events = [];
  for (const seg of listSegments(home)) {
    const startMs = seg.segmentStart ? Date.parse(seg.segmentStart) : NaN;
    if (!Number.isFinite(startMs) || localDayOf(startMs) !== day) continue;
    try { events.push(...readSegmentEvents(home, seg.segment).events); } catch { /* 读不了就算了 */ }
  }
  const digest = activityDigest(events);
  return digest[day] ? { day, through: new Date().toISOString(), ...digest[day] } : null;
}

/**
 * 别的设备推到共享目录的注意力轨摘要（只读、解密）：[{device, day, minutes, apps}]。
 * 本机自己的不算（本机有原始事件）。
 */
export function sharedActivity(home) {
  const dir = syncDir(home);
  if (!dir) return [];
  const self = deviceId(home, { create: false });
  const out = [];
  let devices = [];
  try {
    devices = readdirSync(path.join(dir, 'devices'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  } catch { return []; }
  for (const device of devices) {
    if (device === self) continue;
    let names = [];
    try { names = readdirSync(path.join(dir, 'devices', device, 'activity')).filter((n) => DAY_FILE_RE.test(n)).sort(); } catch { continue; }
    for (const name of names) {
      const text = readSharedText(path.join(dir, 'devices', device, 'activity', name));
      if (!text) continue;
      try {
        const d = JSON.parse(text);
        const day = (DAY_FILE_RE.exec(name) || [])[1];
        if (day && d && Array.isArray(d.minutes)) out.push({ device, day, minutes: d.minutes, apps: d.apps && typeof d.apps === 'object' ? d.apps : {} });
      } catch { /* 坏文件跳过 */ }
    }
  }
  return out;
}
/**
 * 旧段（有设备 ID 之前录的）补上设备 ID：已关闭、metadata.json 里没有 deviceId 的段，写成本机的 ID。
 * 这些段本来就是本机录的；正在写的段归采集器，不碰。dryRun 只数不写。
 * @returns {{scanned:number, updated:number, open:number}}
 */
export function backfillSegmentDeviceIds(home, { dryRun = false, log = () => {} } = {}) {
  const out = { scanned: 0, updated: 0, open: 0 };
  let id;
  try { id = deviceId(home, { create: false }); } catch { id = null; }
  if (!id) return out;
  for (const seg of listSegments(home)) {
    out.scanned += 1;
    if (seg.open) { out.open += 1; continue; }
    const file = path.join(seg.path, 'metadata.json');
    let raw;
    try { raw = JSON.parse(readFileSync(file, 'utf8')); } catch { continue; }
    if (!raw || typeof raw !== 'object' || typeof raw.deviceId === 'string') continue;
    if (dryRun) { out.updated += 1; continue; }
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ ...raw, deviceId: id }, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
    out.updated += 1;
  }
  if (out.updated) log(`设备 ID 回填：${out.updated} 个旧段标成本机${dryRun ? '（dryRun，未写）' : ''}`);
  return out;
}


/**
 * 别的设备推到共享目录的摘要（10min / 6h），只读。@returns {{device:string, filename:string, filePath:string, mtimeMs:number, bytes:number}[]}
 */
export function sharedSummaries(home, { excludeSelf = true } = {}) {
  const dir = syncDir(home);
  if (!dir) return [];
  const self = excludeSelf ? deviceId(home, { create: false }) : null;
  const out = [];
  let devices = [];
  try {
    devices = readdirSync(path.join(dir, 'devices'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  } catch { return []; }
  for (const device of devices) {
    if (device === self) continue;
    const sdir = path.join(dir, 'devices', device, 'summaries');
    let names = [];
    try { names = readdirSync(sdir).filter((n) => SUMMARY_RE.test(n)).sort(); } catch { continue; }
    for (const filename of names) {
      const filePath = path.join(sdir, filename);
      try {
        const st = statSync(filePath);
        if (st.isFile() && st.size > 0) out.push({ device, filename, filePath, mtimeMs: st.mtimeMs, bytes: st.size });
      } catch { /* 被系统换成占位文件了：当作没有 */ }
    }
  }
  return out;
}

/** 共享目录里各设备的水位（给状态页 / 记忆页看）：[{deviceId, ...watermark}]，本机的也算。 */
export function sharedWatermarks(home) {
  const dir = syncDir(home);
  if (!dir) return [];
  let devices = [];
  try { devices = readdirSync(path.join(dir, 'devices'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort(); } catch { return []; }
  const out = [];
  for (const device of devices) {
    const w = readJson(path.join(dir, 'devices', device, 'watermark.json'));
    if (w && typeof w === 'object') out.push({ ...w, deviceId: device });
  }
  return out;
}

function leaseFile(home, name) { return path.join(syncDir(home), 'leases', `${name}.json`); }

/** 租约现在被谁持有：别的设备且没过期才返回；本机持有的、过期的、没配同步的都返回 null。 */
export function leaseHolder(home, name, { now = new Date() } = {}) {
  const dir = syncDir(home);
  if (!dir) return null;
  const lease = readJson(leaseFile(home, name));
  if (!lease || typeof lease.deviceId !== 'string') return null;
  if (lease.deviceId === deviceId(home, { create: false })) return null;
  if (Date.parse(lease.expiresAt) <= now.getTime()) return null;
  return { deviceId: lease.deviceId, acquiredAt: lease.acquiredAt, expiresAt: lease.expiresAt };
}

/**
 * 拿租约：别的设备持有且没过期 → 返回 null；否则写上本机的名字，返回释放函数。
 * 没配同步 → 返回 undefined（调用方照旧只管本机的锁）。两个设备同时拿都可能成功——这是软锁，只用来省钱。
 * @returns {(() => void)|null|undefined}
 */
export function acquireLease(home, name, { ttlMs = LEASE_TTL_MS, now = new Date() } = {}) {
  const dir = syncDir(home);
  if (!dir) return undefined;
  if (leaseHolder(home, name, { now })) return null;
  const file = leaseFile(home, name);
  const record = { deviceId: deviceId(home), acquiredAt: now.toISOString(), expiresAt: new Date(now.getTime() + ttlMs).toISOString() };
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  } catch { return undefined; } // 写不进去就当没有共享锁，照常在本机锁下跑
  return () => {
    try {
      const cur = readJson(file);
      if (cur && cur.deviceId === record.deviceId) unlinkSync(file);
    } catch { /* 已经被别人接管或删了 */ }
  };
}
