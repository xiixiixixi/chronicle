// shared/rhythm.mjs — 节奏：人什么时候在亲手操作、多久被聊天拉走一次
//
// 两层：
//   · computeRhythm(events, opts)：纯计算，不读文件、不调模型、不写任何东西。
//   · rhythmForHome(home, opts)：只读聚合 —— 读 <home>/config.json 的聊天名单，遍历窗口内
//     的段取事件，交给 computeRhythm；模块级缓存 10 分钟，refresh=true 强制重算。
//
// 口径：
//   · 只数「明确的手动输入」（STRICT_INPUT_TYPES）。scroll / selection / focus-change /
//     window-change / app-switch / ax-* / presence 空闲时也会自己触发，一律不算。
//   · 有效操作分钟：出现过至少一条严格输入事件的分钟（按分钟去重）。
//   · 应用占比：同一分钟内有输入的不同应用均分这一分钟，完全没有应用名的分钟保留为未归属。
//   · 连续块：相邻两条输入事件间隔 ≤ 5 分钟且同一个本地日才连在一起，超过就断开；
//     块的分钟数 = 块内有效操作分钟数，所以各块之和 = activeMinutes，deepShare 不会超过 1。
//   · 不碰聊天的块：整块没有任何聊天类 app 的输入事件。
//   · 切进聊天：一条聊天类输入，它的前一条输入（10 分钟内）不在聊天类 app 里 → 记一次；
//     连续在聊天里输入只算一次。
//   · 时区：宿主本地时间（Date 的 getter）；事件毫秒优先 tsMs，缺失用 Date.parse(ts)。

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { chronicleHome, listSegments, parseSegmentTs, readSegmentEvents } from './segments.mjs';
import { deviceId } from './atoms.mjs';

/** 明确的手动输入类型；空闲时也会自己触发的（scroll / selection / focus-change / window-change / app-switch / ax-* / presence）不算。 */
export const STRICT_INPUT_TYPES = ['click', 'shortcut', 'text-input', 'submit', 'drag', 'context-menu'];
/** 默认聊天类 app 名单（配置数据，可被 config.json 的 rhythm.chatApps 覆盖）。 */
export const DEFAULT_CHAT_APPS = ['微信', '钉钉', 'QQ'];

const STRICT_INPUT_SET = new Set(STRICT_INPUT_TYPES);
const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const DEFAULT_DAYS = 14;
/** 相邻两条输入事件间隔不超过它（且同一本地日）算同一个连续块。 */
const BLOCK_GAP_MS = 5 * MINUTE_MS;
/** 聊天输入的前一条输入在它之内、且不在聊天里，才记一次「切进聊天」。 */
const CHAT_SWITCH_WINDOW_MS = 10 * MINUTE_MS;
/** 不碰聊天且分钟数达到它的块算深度块。 */
const DEEP_BLOCK_MINUTES = 25;
/** rhythmForHome 结果缓存有效期。 */
const CACHE_TTL_MS = 10 * MINUTE_MS;

const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const roundTo = (n, digits) => {
  const k = 10 ** digits;
  return Math.round(n * k) / k;
};

/** 窗口天数：正有限数才算，否则回默认 14。 */
function daysOf(days) {
  const n = Number(days);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_DAYS;
}

/** 窗口右端（毫秒）：数字或 Date，都不行用当前时间。 */
function nowOf(now) {
  if (now instanceof Date) return Number.isNaN(now.getTime()) ? Date.now() : now.getTime();
  return Number.isFinite(now) ? now : Date.now();
}

/** 事件毫秒：优先 tsMs，缺失或不是数字用 Date.parse(ts)，都不行返回 null。 */
function eventMs(e) {
  if (Number.isFinite(e.tsMs)) return e.tsMs;
  const t = Date.parse(e.ts);
  return Number.isNaN(t) ? null : t;
}

/** 聊天名单归一：只留非空字符串并去重；一个都不剩（或根本不是数组）用默认。 */
function chatAppsOf(list) {
  const out = [];
  if (Array.isArray(list)) {
    for (const item of list) {
      if (typeof item !== 'string') continue;
      const name = item.trim();
      if (name && !out.includes(name)) out.push(name);
    }
  }
  return out.length ? out : [...DEFAULT_CHAT_APPS];
}

/** 读 <home>/config.json 的 rhythm.chatApps（坏文件 / 缺键 → 默认名单）。 */
function chatAppsForHome(home) {
  let raw = null;
  try { raw = JSON.parse(readFileSync(path.join(home, 'config.json'), 'utf8')); } catch { raw = null; }
  const rhythm = raw && typeof raw === 'object' ? raw.rhythm : null;
  return chatAppsOf(rhythm && typeof rhythm === 'object' ? rhythm.chatApps : null);
}

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

// ---------- 纯计算 ----------

/** 分到千分位，尾差优先补给余数大的项，避免多个应用分别四舍五入后相加超过总数。 */
function roundShares(values) {
  const units = values.map((n) => Math.floor(n * 1000));
  const total = Math.round(values.reduce((sum, n) => sum + n, 0) * 1000);
  const extra = total - units.reduce((sum, n) => sum + n, 0);
  const remainders = values.map((n, i) => ({ i, rest: n * 1000 - units[i] }));
  for (const { i } of remainders.sort((a, b) => b.rest - a.rest).slice(0, extra)) units[i]++;
  return units.map((n) => n / 1000);
}

function appShares(appsByMinute, activeMinutes) {
  const totals = new Map();
  for (const names of appsByMinute.values()) {
    for (const name of names) totals.set(name, (totals.get(name) || 0) + 1 / names.size);
  }
  const top = [...totals].sort(([a, ma], [b, mb]) => mb - ma || byText(a, b)).slice(0, 8);
  const minutes = roundShares(top.map(([, n]) => n));
  const shares = roundShares(top.map(([, n]) => n / activeMinutes));
  return top.map(([app], i) => ({ app, minutes: minutes[i], share: shares[i] }));
}

/**
 * 近 N 天的操作节奏（纯函数：只统计 tsMs 落在 [now - days 天, now] 内的严格输入事件，时区为宿主本地时间）。
 * @param {Array<{type:string, ts?:string, tsMs?:number, data?:{appName?:string}}>} events 事件数组（顺序不限）
 * @param {{days?:number, now?:number, chatApps?:string[]}} [opts] 窗口天数 / 窗口右端毫秒 / 聊天类 app 名单
 */
export function computeRhythm(events, { days = 14, now = Date.now(), chatApps = DEFAULT_CHAT_APPS } = {}) {
  const windowDays = daysOf(days);
  const nowMs = nowOf(now);
  const apps = chatAppsOf(chatApps);
  const chatSet = new Set(apps);
  const fromMs = nowMs - windowDays * DAY_MS;

  // 窗口内的严格输入事件（顺序不限：可能来自多个段、新→旧），统一按时间升序
  const dayNames = new Map(); // 本地日期序号 → 'YYYY-MM-DD'
  const dayOf = (d) => {
    const key = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY_MS;
    let name = dayNames.get(key);
    if (name === undefined) {
      name = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      dayNames.set(key, name);
    }
    return name;
  };
  const inputs = [];
  if (Array.isArray(events)) {
    for (const e of events) {
      if (!e || !STRICT_INPUT_SET.has(e.type)) continue;
      const ms = eventMs(e);
      if (ms === null || ms < fromMs || ms > nowMs) continue;
      const app = typeof e.data?.appName === 'string' ? e.data.appName.trim() : '';
      const d = new Date(ms);
      inputs.push({ ms, app, chat: chatSet.has(app), minute: Math.floor(ms / MINUTE_MS), hour: d.getHours(), day: dayOf(d) });
    }
  }
  inputs.sort((a, b) => a.ms - b.ms);

  const hourMinutes = Array.from({ length: 24 }, () => new Set()); // 各本地小时的有效操作分钟
  const appsByMinute = new Map(); // 每个有效分钟中，实际有操作的不同应用
  const chatFreeLongest = new Map(); // 'YYYY-MM-DD' → 当天最长一段「不碰聊天」的跨度分钟数（有活动的日子都在，哪怕 0）
  let activeMinutes = 0;
  let deepBlocks = 0;
  let deepMinutes = 0;
  let chatSwitches = 0;
  let prev = null; // 上一条输入事件
  let block = null; // 当前连续块 { day, minutes:Set }：相邻输入间隔 ≤ 5 分钟且同一本地日（同一分钟的事件间隔 < 5 分钟，必在同一块）
  let free = null; // 当前「不碰聊天」的一段 { day, minutes:Set, startMs, endMs }：两条聊天输入之间的连续非聊天输入

  const closeBlock = () => {
    if (block) activeMinutes += block.minutes.size;
    block = null;
  };
  const closeFree = () => {
    if (!free) return;
    // 「一段不碰聊天的整块时间」按从第一条到最后一条非聊天输入的跨度算（中间 ≤ 5 分钟的空当也算在这段里）；
    // 占比按这段里真正有操作的分钟算（只数非聊天的分钟），所以各段之和不超过有效操作时间
    const span = Math.floor((free.endMs - free.startMs) / MINUTE_MS) + 1;
    if (span > chatFreeLongest.get(free.day)) chatFreeLongest.set(free.day, span);
    if (span >= DEEP_BLOCK_MINUTES) {
      deepBlocks += 1;
      deepMinutes += free.minutes.size;
    }
    free = null;
  };

  for (const cur of inputs) {
    const broken = prev && (cur.ms - prev.ms > BLOCK_GAP_MS || cur.day !== prev.day);
    if (prev) {
      if (cur.chat && !prev.chat && cur.ms - prev.ms <= CHAT_SWITCH_WINDOW_MS) chatSwitches += 1;
    }
    if (broken) { closeBlock(); closeFree(); }
    if (!block) {
      block = { day: cur.day, minutes: new Set() };
      if (!chatFreeLongest.has(cur.day)) chatFreeLongest.set(cur.day, 0);
    }
    block.minutes.add(cur.minute);
    hourMinutes[cur.hour].add(cur.minute);
    if (cur.app) {
      if (!appsByMinute.has(cur.minute)) appsByMinute.set(cur.minute, new Set());
      appsByMinute.get(cur.minute).add(cur.app);
    }
    // 聊天输入把「不碰聊天」的一段截断：之前那段收尾，聊天之后再开新的
    if (cur.chat) closeFree();
    else {
      if (!free) free = { day: cur.day, minutes: new Set(), startMs: cur.ms, endMs: cur.ms };
      free.minutes.add(cur.minute);
      free.endMs = cur.ms;
    }
    prev = cur;
  }
  closeBlock();
  closeFree();

  const hourHistogram = hourMinutes.map((set) => set.size);
  const chatFreeLongestPerDay = [...chatFreeLongest].map(([day, minutes]) => ({ day, minutes })).sort((a, b) => byText(a.day, b.day));
  const activeDays = chatFreeLongestPerDay.length;
  const activeHours = activeMinutes / 60;
  const inCore = (m) => m * 100 >= activeMinutes; // 「操作分钟 ≥ 总量 1%」（整数比较，避开浮点误差）
  const peakHours = [...hourHistogram.keys()]
    .filter((h) => hourHistogram[h] > 0)
    .sort((a, b) => hourHistogram[b] - hourHistogram[a] || a - b)
    .slice(0, 3);

  return {
    windowDays,
    activeDays,
    activeMinutes,
    activeHoursPerDay: activeDays ? roundTo(activeHours / activeDays, 2) : 0,
    startHour: activeMinutes ? hourHistogram.findIndex(inCore) : null,
    endHour: activeMinutes ? hourHistogram.findLastIndex(inCore) : null,
    peakHours,
    hourHistogram,
    chatSwitchPerHour: activeMinutes ? roundTo(chatSwitches / activeHours, 2) : 0,
    chatFreeLongestPerDay,
    chatFreeMedian: activeDays ? roundTo(median(chatFreeLongestPerDay.map((d) => d.minutes)), 1) : 0,
    deepBlockMinutes: DEEP_BLOCK_MINUTES,
    deepBlocks,
    deepShare: activeMinutes ? roundTo(deepMinutes / activeMinutes, 2) : 0,
    appShare: appShares(appsByMinute, activeMinutes),
    chatApps: apps,
  };
}

// ---------- 多设备：注意力轨 ----------

const dayKeyOf = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const minuteOfDay = (ms) => {
  const d = new Date(ms);
  return d.getHours() * 60 + d.getMinutes();
};

/**
 * 注意力轨摘要：按本地日统计每分钟的输入次数、各 app 的输入次数，不带任何内容。
 * 推到共享目录（加密），别的电脑拿它算「同一分钟是哪台在用」。
 * @returns {Record<string, {minutes:Array<[number,number]>, apps:Record<string,Array<[number,number]>>}>}
 */
export function activityDigest(events) {
  const days = new Map();
  for (const e of Array.isArray(events) ? events : []) {
    if (!e || !STRICT_INPUT_SET.has(e.type)) continue;
    const ms = eventMs(e);
    if (ms === null) continue;
    const day = dayKeyOf(ms);
    const minute = minuteOfDay(ms);
    if (!days.has(day)) days.set(day, { minutes: new Map(), apps: new Map() });
    const d = days.get(day);
    d.minutes.set(minute, (d.minutes.get(minute) || 0) + 1);
    const app = typeof e.data?.appName === 'string' ? e.data.appName.trim() : '';
    if (app) {
      if (!d.apps.has(app)) d.apps.set(app, new Map());
      const a = d.apps.get(app);
      a.set(minute, (a.get(minute) || 0) + 1);
    }
  }
  const out = {};
  const byMinute = (a, b) => a[0] - b[0];
  for (const [day, d] of days) {
    out[day] = { minutes: [...d.minutes].sort(byMinute), apps: Object.fromEntries([...d.apps].map(([app, m]) => [app, [...m].sort(byMinute)])) };
  }
  return out;
}

/**
 * 合并各台的输入，只留注意力轨：某一分钟里有本人输入的那台就是你当时在用的，另一台算后台；
 * 两台在同一分钟都有输入，输入多的那台算，一样多按设备 ID 排序小的算。
 * 本机传原始事件（先压成和别的设备一样的摘要），别的设备传摘要；所有设备走同一条路、同一个排序，
 * 所以哪台算出来的都一模一样。@returns 给 computeRhythm 用的事件数组（有注意力的「分钟 × app」最多 3 条）
 */
export function mergeAttention(events, digests = [], { self = '' } = {}) {
  const local = activityDigest(events);
  const all = [{ device: self, days: local }];
  for (const d of Array.isArray(digests) ? digests : []) {
    if (!d || !d.day || !d.device || d.device === self) continue;
    all.push({ device: String(d.device), days: { [String(d.day)]: { minutes: Array.isArray(d.minutes) ? d.minutes : [], apps: d.apps && typeof d.apps === 'object' ? d.apps : {} } } });
  }
  const perMinute = new Map(); // '日|分钟' → [[设备, 次数]]
  for (const { device, days } of all) {
    for (const [day, d] of Object.entries(days)) {
      for (const [minute, count] of d.minutes) {
        const key = `${day}|${minute}`;
        if (!perMinute.has(key)) perMinute.set(key, []);
        perMinute.get(key).push([device, Number(count) || 0]);
      }
    }
  }
  const owner = new Map();
  for (const [key, list] of perMinute) {
    list.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    owner.set(key, list[0][0]);
  }
  const out = [];
  for (const { device, days } of all) {
    for (const [day, d] of Object.entries(days)) {
      const [y, mo, da] = day.split('-').map(Number);
      const base = new Date(y, mo - 1, da).getTime();
      const withApp = new Set();
      for (const [app, minutes] of Object.entries(d.apps)) {
        for (const [minute, count] of Array.isArray(minutes) ? minutes : []) {
          if (owner.get(`${day}|${minute}`) !== device) continue;
          withApp.add(minute);
          for (let i = 0; i < Math.min(3, Number(count) || 1); i += 1) out.push({ type: 'click', tsMs: base + Number(minute) * MINUTE_MS, data: { appName: app } });
        }
      }
      for (const [minute] of d.minutes) {
        if (withApp.has(minute) || owner.get(`${day}|${minute}`) !== device) continue;
        out.push({ type: 'click', tsMs: base + Number(minute) * MINUTE_MS, data: {} });
      }
    }
  }
  return out.sort((a, b) => a.tsMs - b.tsMs || String(a.data?.appName || '').localeCompare(String(b.data?.appName || '')));
}

// ---------- 只读聚合 ----------

/** rhythmForHome 结果缓存：`home|days|chatApps` → { at, result }。 */
const rhythmCache = new Map();

/**
 * 近 N 天的操作节奏（只读：读 config.json 的聊天名单与窗口内的段，不创建、不写入任何文件；10 分钟缓存，refresh=true 重算）。
 * @param {string} home 数据根目录
 * @param {{days?:number, now?:number, refresh?:boolean, digests?:object[]}} [opts] 窗口天数 / 窗口右端毫秒 / 跳过缓存 / 别的设备的注意力轨摘要（shared/sync.mjs sharedActivity）
 */
export function rhythmForHome(home = chronicleHome(), { days = 14, now = Date.now(), refresh = false, digests = [] } = {}) {
  const hasOthers = Array.isArray(digests) && digests.length > 0;
  const selfId = hasOthers ? deviceId(home, { create: false }) : '';
  const key = hasOthers ? '' : `${home}|${daysOf(days)}|${chatAppsForHome(home).join(',')}`;
  const windowDays = daysOf(days);
  const chatApps = chatAppsForHome(home);
  if (!refresh) {
    const hit = rhythmCache.get(key);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.result;
  }

  const nowMs = nowOf(now);
  const fromMs = nowMs - windowDays * DAY_MS;
  const inputs = [];
  for (const seg of listSegments(home)) {
    const start = parseSegmentTs(seg.segment);
    if (!start || start.getTime() < fromMs || start.getTime() > nowMs) continue;
    const data = readSegmentEvents(home, seg.segment);
    if (!data || !Array.isArray(data.events)) continue;
    // 只留严格输入事件（整窗口的事件量很大，非输入事件不必进内存）
    for (const e of data.events) if (e && STRICT_INPUT_SET.has(e.type)) inputs.push(e);
  }
  const merged = hasOthers ? mergeAttention(inputs, digests, { self: selfId }) : inputs;
  const result = computeRhythm(merged, { days: windowDays, now: nowMs, chatApps });
  if (!hasOthers) rhythmCache.set(key, { at: Date.now(), result });
  return result;
}
