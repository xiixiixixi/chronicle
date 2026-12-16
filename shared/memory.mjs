// shared/memory.mjs — Chronicle 长期记忆层（通用 phase-2 记忆合并：摘要→ durable 记忆）
//
// 背景：只有 10min/6h 摘要时，模型看到的是"窗口级动作流水"，写不出跨天延续的任务线。
// 本模块维护三个文件（都在 <home> 根目录，便于备份/迁移）：
//   · memory_summary.md   紧凑摘要（≤6KB，摘要 prompt 直接加载）：在推进的事、记得的事索引；由代码渲染，模型不整篇重写
//   · MEMORY.md           durable 任务组日志（任务线/结果/证据/偏好/经验；旧任务只增改、不删除）
//   · memory_pending.json 记账：哪份 6 小时回顾已整理过（文件名 → 指纹）+ 上次整理时间
//   「关于你」不在这里：本人怎么判断、纠正过什么，由 shared/atoms.mjs 的偏好信号算出来（views/you.json）。
//
// 数据流：
//   summaries/6h-*.md（6 小时回顾，证据；按时间先后、每批最多一天）
//     → buildConsolidationPrompt（在推进的事 + 记得的事清单 + 这批回顾）
//     → LLM（由 summarize.mjs 注入 callLLM，本模块不依赖配置/网络）
//     → parseConsolidationOutput
//     → 任务并进 MEMORY.md、渲染 memory_summary.md → 原子写，记账
//
// 设计约束：
//   · 只把 6 小时回顾交给整理器。完成凭证在本地按引用核对，不把原始输入交给整理器。
//   · 积压从最早的回顾开始整理，一份不跳；整理过的回顾被重写（指纹变了）会再整理一次。
//   · 只写有证据的 durable 事实；一条任务弧优先于逐窗口动作。
//   · 所有写操作原子（临时文件 + rename），失败不留半成品。
//   · 本模块不做网络调用：consolidateMemory 需要调用方注入 llm({system,prompt,maxTokens})。
//   · 纯读函数（listRecentSummaries / memoryContextForPrompt）可被摘要器直接调用。

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { bucketInfo, chronicleHome, listSegments, parseSegmentTs, readSegmentEvents } from './segments.mjs';
import { stampSegmentDataFile } from './compression.mjs';
import { typedTextOf } from './input-evidence.mjs';
import { extractJson, stripReasoning } from './model-config.mjs';
import { decryptText } from './sync-crypto.mjs';
import { youContextForPrompt, deriveLedger, clusterSignals, eligibleSignal, listAtoms, loadPrinciples } from './atoms.mjs';
import { acquireLease, leaseHolder, sharedSummaries, shortDevice } from './sync.mjs';

/** memory_summary.md 的硬上限（字节）：超过就按行截断，避免 prompt 被画像撑爆。 */
export const MEMORY_SUMMARY_MAX_BYTES = 6144;
/** 记忆协议版本（v2：任务组 + scope/applies_to/keywords/failures；v3：只读 6h 回顾、按文件记账、任务带 since）。 */
export const MEMORY_VERSION = 3;
/** 单次整理最多读几份 6 小时回顾（4 份 = 一天）。 */
export const CONSOLIDATION_BATCH_LIMIT = 4;
/** 记忆的输入：6 小时回顾文件名。 */
const MEMORY_SOURCE_RE = /^6h-\d{4}-\d{2}-\d{2}T\d{2}\.md$/;
/** 记账的键：本机的回顾用文件名；别的设备推来的前面带设备短名（设备短名/文件名）。 */
const MEMORY_SOURCE_KEY_RE = /^(?:[\w-]+\/)?6h-\d{4}-\d{2}-\d{2}T\d{2}\.md$/;
/** 6 小时回顾的时长。 */
const SOURCE_WINDOW_MS = 6 * 3600_000;
/** applies_to 的长度上限：它只用来判断记忆是否适用，不该越并越长。 */
const APPLIES_TO_MAX_CHARS = 160;
/** 在推进的事最多列 10 件（最近有进展的在前）。 */
const ONGOING_LIMIT = 10;
const DAY_MS = 86_400_000;

const SUMMARY_FILES = Object.freeze({
  summary: 'memory_summary.md',
  memory: 'MEMORY.md',
  pending: 'memory_pending.json',
});

/** 记忆文件路径（都在 home 根目录）。 */
export function memoryPaths(home = chronicleHome()) {
  const root = home;
  return {
    root,
    summary: path.join(root, SUMMARY_FILES.summary),
    memory: path.join(root, SUMMARY_FILES.memory),
    pending: path.join(root, SUMMARY_FILES.pending),
  };
}

// ---------- 通用读写 ----------

function readText(file) {
  try { return readFileSync(file, 'utf8'); } catch { return ''; }
}

function atomicWriteText(file, text) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
  writeFileSync(tmp, text, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmp, file);
}

function emptyPending() {
  return { version: MEMORY_VERSION, consumed: {}, lastConsolidatedAt: null };
}

/** 容错归一化记账：坏 JSON/坏字段一律回落到空账本，绝不因记忆文件损坏而中断摘要。 */
function normalizePending(raw) {
  const base = emptyPending();
  if (!raw || typeof raw !== 'object') return base;
  const consumed = {};
  if (raw.consumed && typeof raw.consumed === 'object' && !Array.isArray(raw.consumed)) {
    for (const [file, fp] of Object.entries(raw.consumed)) {
      if (MEMORY_SOURCE_KEY_RE.test(file) && typeof fp === 'string' && fp) consumed[file] = fp;
    }
  }
  return {
    version: MEMORY_VERSION,
    consumed,
    lastConsolidatedAt: typeof raw.lastConsolidatedAt === 'string' ? raw.lastConsolidatedAt : null,
  };
}

/**
 * 读记忆三件套（缺文件/坏文件都不抛异常）。
 * @returns {{paths:object, summary:string, memoryMd:string, pending:object, hasSummary:boolean, hasMemory:boolean}}
 */
export function loadMemory(home = chronicleHome()) {
  const paths = memoryPaths(home);
  const summary = readText(paths.summary);
  const memoryMd = readText(paths.memory);
  let pending = emptyPending();
  const rawPending = readText(paths.pending);
  if (rawPending) {
    try {
      const raw = JSON.parse(rawPending);
      pending = normalizePending(raw);
      // v2 账本是指纹数组：换算成「文件 → 指纹」，已整理过的回顾不再重复整理。
      if (Array.isArray(raw?.consumed)) {
        const legacy = new Set(raw.consumed);
        for (const src of listMemorySources(home)) {
          if (legacy.has(src.fingerprint)) pending.consumed[src.filename] = src.fingerprint;
        }
      }
    } catch { pending = emptyPending(); }
  }
  return { paths, summary, memoryMd, pending, hasSummary: summary.trim().length > 0, hasMemory: memoryMd.trim().length > 0 };
}

/** 保存记忆三件套中指定的部分（undefined 的字段不动；原子写）。 */
export function saveMemory(home = chronicleHome(), { summary, memoryMd, pending } = {}) {
  const paths = memoryPaths(home);
  const written = [];
  if (typeof summary === 'string') { atomicWriteText(paths.summary, summary); written.push(paths.summary); }
  if (typeof memoryMd === 'string') { atomicWriteText(paths.memory, memoryMd); written.push(paths.memory); }
  if (pending && typeof pending === 'object') {
    atomicWriteText(paths.pending, `${JSON.stringify(normalizePending(pending), null, 2)}\n`);
    written.push(paths.pending);
  }
  return { written };
}

// ---------- 摘要读取（证据层） ----------

/** 容错解析摘要 frontmatter（值可能是 JSON 字面量或裸字符串/数组）。 */
function parseSummaryDoc(text) {
  const str = String(text ?? '');
  const out = { frontmatter: {}, body: str };
  const parseFmLines = (lines) => {
    const fm = {};
    for (const line of lines) {
      const i = line.indexOf(':');
      if (i <= 0) continue;
      const key = line.slice(0, i).trim();
      const raw = line.slice(i + 1).trim();
      if (!key) continue;
      let value = raw;
      if (raw.startsWith('[') || raw.startsWith('{') || raw.startsWith('"')) {
        try { value = JSON.parse(raw); } catch { value = raw; }
      }
      fm[key] = value;
    }
    return fm;
  };
  const closed = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(str);
  if (closed) {
    out.frontmatter = parseFmLines(closed[1].split(/\r?\n/));
    out.body = str.slice(closed[0].length);
    return out;
  }
  // 容错：缺少结束线时，把开头连续的 `key: value` 行当元数据，正文从第一行非元数据开始
  const lines = str.split(/\r?\n/);
  if (lines[0] && lines[0].trim() === '---') {
    const fmLines = [];
    let i = 1;
    for (; i < lines.length; i += 1) {
      if (/^[\w.-]+\s*:/.test(lines[i])) fmLines.push(lines[i]);
      else break;
    }
    out.frontmatter = parseFmLines(fmLines);
    out.body = lines.slice(i).join('\n');
  }
  return out;
}

function segmentDayKey(segment) {
  const str = String(segment ?? '');
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})\.(\d{3})Z$/.exec(str);
  if (m) return `${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`;
  const d = new Date(str);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}

/** 摘要正文里最有信息量的一行（跳过标题/列表符号），用于「最近摘要」提示。 */
export function summaryGist(item) {
  const body = String(item?.body ?? '');
  const desc = typeof item?.description === 'string' ? item.description.trim() : '';
  if (desc) return desc;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.replace(/^[\s>#*-]+/, '').replace(/\*\*/g, '').trim();
    if (!line || line.length < 4) continue;
    if (/^(活动摘要|做了什么|进展与结果|卡点或未完成|相关上下文|证据|其他|在做什么)/.test(line)) continue;
    return line;
  }
  return '';
}

/**
 * 最近的 10min/6h 摘要（按段/桶时间倒序，其次 mtime）。
 * @param {string} home
 * @param {{limit?:number, sinceHours?:number, now?:number|Date, kinds?:string[]}} opts
 */
export function listRecentSummaries(home = chronicleHome(), { limit = 12, sinceHours = 48, now = Date.now(), kinds = ['10min', '6h'], before } = {}) {
  const dir = path.join(home, 'summaries');
  if (!existsSync(dir)) return [];
  const nowMs = now instanceof Date ? now.getTime() : Number(now) || Date.now();
  const minMtime = sinceHours > 0 ? nowMs - sinceHours * 3600_000 : 0;
  const out = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.md') || name.startsWith('_') || name.includes('.tmp-')) continue;
    const file = path.join(dir, name);
    let st;
    try { st = statSync(file); } catch { continue; }
    if (!st.isFile()) continue;
    if (sinceHours > 0 && st.mtimeMs < minMtime) continue;
    let text = '';
    try { text = readFileSync(file, 'utf8'); } catch { continue; }
    const doc = parseSummaryDoc(text);
    const type = typeof doc.frontmatter.type === 'string' ? doc.frontmatter.type : (name.startsWith('6h-') ? '6h' : '10min');
    if (!kinds.includes(type)) continue;
    const segment = typeof doc.frontmatter.segment === 'string' ? doc.frontmatter.segment : '';
    if (before != null) {
      const start = parseSegmentTs(segment)?.getTime();
      const end = start + (type === '6h' ? 360 : 10) * 60_000;
      if (!Number.isFinite(start) || end > Number(before) || start < minMtime) continue;
    }
    out.push({
      filename: name,
      filePath: file,
      title: typeof doc.frontmatter.title === 'string' && doc.frontmatter.title ? doc.frontmatter.title : segment || name,
      description: typeof doc.frontmatter.description === 'string' ? doc.frontmatter.description : '',
      type,
      segment,
      segmentTime: segmentDayKey(segment),
      promptVersion: doc.frontmatter.promptVersion !== undefined ? String(doc.frontmatter.promptVersion) : '',
      applications: Array.isArray(doc.frontmatter.applications) ? doc.frontmatter.applications : [],
      mtimeMs: st.mtimeMs,
      bytes: st.size,
      body: doc.body.trim(),
    });
  }
  out.sort((a, b) => {
    if (a.segmentTime && b.segmentTime && a.segmentTime !== b.segmentTime) return b.segmentTime.localeCompare(a.segmentTime);
    return b.mtimeMs - a.mtimeMs;
  });
  return out.slice(0, Math.max(1, limit));
}

/** 摘要消费指纹：文件名 + mtime + 字节数（内容被重写会变，可再次消费）。 */
export function summaryFingerprint(item) {
  const src = `${item?.filename ?? ''}|${Math.round(Number(item?.mtimeMs) || 0)}|${Number(item?.bytes) || String(item?.body ?? '').length}`;
  return createHash('sha256').update(src).digest('hex').slice(0, 20);
}

/** 记忆的输入：全部 6 小时回顾（只 stat 不读内容），按时间先后。别的设备推到共享目录的回顾也算，记账的键带上设备。 */
function listMemorySources(home) {
  const dir = path.join(home, 'summaries');
  let names = [];
  try { names = readdirSync(dir); } catch { names = []; }
  const out = [];
  for (const name of names.filter((n) => MEMORY_SOURCE_RE.test(n)).sort()) {
    const filePath = path.join(dir, name);
    let st;
    try { st = statSync(filePath); } catch { continue; }
    if (!st.isFile()) continue;
    const src = { key: name, filename: name, filePath, mtimeMs: st.mtimeMs, bytes: st.size };
    out.push({ ...src, fingerprint: summaryFingerprint(src) });
  }
  // 多设备：别的电脑的 6 小时回顾出现在共享目录里，就是一份还没整理的证据；晚到的自然会被整理进去
  for (const item of sharedSummaries(home)) {
    if (!MEMORY_SOURCE_RE.test(item.filename)) continue;
    const src = { ...item, key: `${shortDevice(item.device)}/${item.filename}`, filename: `${item.device}/${item.filename}` };
    out.push({ ...item, key: src.key, filename: item.filename, fingerprint: summaryFingerprint(src) });
  }
  return out.sort((a, b) => String(a.filename).localeCompare(String(b.filename)));
}

const sourceKey = (src) => src.key || src.filename;

function unconsumedSources(home, pending) {
  const candidates = listMemorySources(home).filter(src => pending.consumed[sourceKey(src)] !== src.fingerprint);
  if (!candidates.some(src => src.key === src.filename)) return candidates;
  // 旧版可能已写出缺段回顾。只核对本机仍保留的非空段，不拿本机的时段要求其他设备。
  const expected = new Map();
  for (const s of listSegments(home)) {
    if (s.open || !(s.eventCount > 0)) continue;
    const start = parseSegmentTs(s.segment);
    if (!start) continue;
    const name = `6h-${bucketInfo(start).key}.md`;
    if (!expected.has(name)) expected.set(name, []);
    expected.get(name).push(s.segment);
  }
  return candidates.filter(src => {
    if (src.key !== src.filename || !expected.has(src.filename)) return true;
    let declared;
    try { declared = parseSummaryDoc(readFileSync(src.filePath, 'utf8')).frontmatter.segments; }
    catch { return false; }
    return expected.get(src.filename).every(segment =>
      (!Array.isArray(declared) || declared.includes(segment)) &&
      existsSync(path.join(home, 'summaries', `10min-${segment}.md`)));
  });
}

/** 还没整理进记忆的 6 小时回顾（按时间先后：积压时从最早的开始，一份不跳）。 */
export function findUnconsumedSummaries(home = chronicleHome(), { limit = CONSOLIDATION_BATCH_LIMIT } = {}) {
  const out = [];
  for (const src of unconsumedSources(home, loadMemory(home).pending)) {
    if (out.length >= Math.max(1, limit)) break;
    let text = '';
    // 别的设备推来的回顾在共享目录里是密文；本机的是明文，原样返回
    try { text = decryptText(readFileSync(src.filePath, 'utf8')); } catch { continue; }
    const doc = parseSummaryDoc(text);
    const fm = doc.frontmatter;
    const segment = typeof fm.segment === 'string' ? fm.segment : '';
    out.push({
      ...src,
      type: '6h',
      segment,
      segmentTime: segmentDayKey(segment),
      title: typeof fm.title === 'string' && fm.title ? fm.title : src.filename,
      description: typeof fm.description === 'string' ? fm.description : '',
      promptVersion: fm.promptVersion !== undefined ? String(fm.promptVersion) : '',
      applications: Array.isArray(fm.applications) ? fm.applications : [],
      presence: typeof fm.presence === 'string' ? fm.presence : '',
      body: doc.body.trim(),
    });
  }
  return out;
}

/** 还没整理进记忆的 6 小时回顾数量（补跑盘点、状态页用；与 findUnconsumedSummaries 同一口径）。 */
export function countUnconsumedSummaries(home = chronicleHome()) {
  return unconsumedSources(home, loadMemory(home).pending).length;
}

// ---------- 提示词片段 ----------

function truncateAt(text, maxChars, marker = '…') {
  const str = String(text ?? '');
  const budget = Math.max(50, Number(maxChars) || 0);
  if (str.length <= budget) return str;
  return `${str.slice(0, budget)}${marker}`;
}

/** 最近摘要 → 提示词块（每条标题 + 要点，受字符预算约束）。 */
export function renderRecentSummaries(summaries, { maxChars = 2500, perSummaryChars = 420 } = {}) {
  const lines = [];
  let used = 0;
  for (const item of summaries || []) {
    const when = item.segmentTime ? item.segmentTime.slice(11, 16) : '';
    const gist = summaryGist(item);
    const line = `- [${when || '?'} ${item.type || '10min'}] ${item.title || item.filename}：${truncateAt(gist, perSummaryChars)}`;
    if (used + line.length + 1 > maxChars) break;
    lines.push(line);
    used += line.length + 1;
  }
  return lines.join('\n');
}

/**
 * 给摘要 prompt 的「相关记忆 + 最近摘要」上下文。
 * 没有任何记忆/摘要时返回明确的「无历史记忆」标记（不假装有记忆）。
 * @returns {string} 已按 maxChars 截断
 */
export function memoryContextForPrompt(home = chronicleHome(), { maxChars = 3000, recentLimit = 5, sinceHours = 72, now, before } = {}) {
  let atoms = [];
  try { atoms = listAtoms(home); } catch { /* 记录不可用时不猜测本人表态。 */ }
  if (before != null) atoms = atoms.filter(a => a.tsMs < Number(before) && Date.parse(a.extractedAt) < Number(before));
  // 进度与判断是覆盖更新的视图。重算旧时段时若已无当时的版本，就不采用今天的版本。
  const available = name => {
    if (before == null) return true;
    try { return statSync(path.join(home, name)).mtimeMs <= Number(before); }
    catch (err) { return err.code === 'ENOENT'; }
  };
  const { summary, groups } = available('memory_summary.md') && available('MEMORY.md')
    ? memoryProgressView(home, { verdicts: taskVerdicts(home, { atoms }) }) : { summary: '', groups: [] };
  const budget = Math.max(300, Number(maxChars) || 3000);
  // 「你」放最前：它改变下一次怎么写；任务摘要和最近摘要是背景证据，排在后面
  let you = '';
  try { if (available('views/you.json')) you = youContextForPrompt(home, { maxChars: Math.floor(budget * 0.3), atoms }); } catch { you = ''; }
  const recent = recentLimit > 0 ? listRecentSummaries(home, { limit: recentLimit, sinceHours, now, before }) : [];
  if (!summary.trim() && !groups.length && !recent.length && !you) {
    return '无历史记忆（这是本机第一次为这类活动建立记忆；不要编造历史任务）。';
  }
  const parts = [];
  if (you) parts.push(`### 你（怎么判断、纠正过什么；写东西和提建议时照着做）\n${you}`);
  if (summary.trim()) {
    parts.push(`### 长期记忆摘要（memory_summary.md）\n${truncateAt(summary.trim(), Math.floor(budget * 0.5))}`);
  } else if (groups.length) {
    parts.push(`### 记忆库节选（MEMORY.md）\n${truncateAt(renderMemoryDocument(groups).trim(), Math.floor(budget * 0.5))}`);
  }
  if (recent.length) {
    const recentText = renderRecentSummaries(recent, { maxChars: Math.max(200, Math.floor(budget * 0.3)) });
    if (recentText) parts.push(`### 最近摘要（证据，按时间倒序）\n${recentText}`);
  }
  return truncateAt(parts.join('\n\n'), budget);
}

// ---------- consolidation（记忆合并） ----------

const CONSOLIDATION_OUTPUT_SPEC = '{"ongoing_tasks":[{"title":"事情名（大白话，16 字内，不用窗口标题或英文代号）","status":"partial|blocked","progress":"最近进展一句","next":"一句马上能做的事","waiting":"等别人|等材料|等自己（在等谁；没有就空）"}],"memory_sections":[{"task_group":"任务组（同一任务线复用同一名称；不同目标换组）","scope":"一句话：这组记忆何时适用","applies_to":"一句话：在哪个项目/目录/场景下用得上（可空）","title":"任务名称","date":"YYYY-MM-DD","outcome":"success|partial|blocked|unknown|mixed","waiting":"等别人|等材料|等自己（可空）","done_evidence":"本人明确说哪件事已完成的整句原话（如「月报已经完成了」）；没有就空","keywords":["可检索关键词"],"evidence":"证据（摘要文件名/时间/关键控件/URL）","references":["摘要文件名"],"preferences":["这次任务的具体要求"],"learnings":["这件事上学到的"],"failures":["失败/卡点及下次如何避免"]}]}';

const pad2 = (n) => String(n).padStart(2, '0');
const localDate = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const localHm = (d) => `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;

/** 6h-YYYY-MM-DDTHH.md（UTC 桶）→ 起止时间；不是 6 小时回顾返回 null。 */
function sourceWindow(filename) {
  const m = /^6h-(\d{4})-(\d{2})-(\d{2})T(\d{2})\.md$/.exec(String(filename ?? ''));
  if (!m) return null;
  const start = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4])));
  return { start, end: new Date(start.getTime() + SOURCE_WINDOW_MS) };
}

/** 回顾覆盖的本地时间段：「2026-11-30 20:00–次日 02:00」。 */
function sourceWindowLabel(filename) {
  const w = sourceWindow(filename);
  if (!w) return '';
  const nextDay = localDate(w.end) !== localDate(w.start) ? '次日 ' : '';
  return `${localDate(w.start)} ${localHm(w.start)}–${nextDay}${localHm(w.end)}`;
}

/** 6 小时回顾算哪一天（本地）：时段起点往前推 3 小时，凌晨开始的时段算前一天。 */
function sourceDay(filename) {
  const w = sourceWindow(filename);
  return w ? localDate(new Date(w.start.getTime() - 3 * 3600_000)) : '';
}


const WAITING_CHECK = '等待对象待核对';

/** 在等谁 → 一句话（写进进展里）；没有就空。 */
function waitingText(waiting) {
  if (waiting === WAITING_CHECK) return WAITING_CHECK + '。';
  if (waiting === '等别人') return '在等别人。';
  if (waiting === '等材料') return '在等材料。';
  if (waiting === '等自己') return '等自己动手。';
  return '';
}

/** 一件还没做完的事 → 「**事情名（partial）**：进展。在等谁。下一步：…」（记忆页和今天页按这个格式读）。 */
function ongoingLine(task) {
  const progress = task.progress ? task.progress.replace(/[。.；;，,\s]*$/, '。') : '';
  const next = task.next ? `下一步：${task.next}` : '';
  const desc = `${progress}${waitingText(task.waiting)}${next}`;
  return `**${task.title}（${task.status}）**${desc ? `：${desc}` : ''}`;
}

/** 只看清单和自动生成的索引。记住行号，核对后仍保留旧版摘要的其他内容和格式。 */
function summaryItems(lines) {
  const ongoing = [];
  const index = [];
  let section;
  for (const [i, raw] of lines.entries()) {
    const line = raw.trim();
    const head = /^#{1,3}\s+(.+)$/.exec(line);
    if (head) {
      section = /ongoing|在推进|进行中|在做/i.test(head[1]) ? ongoing : head[1] === '记得的事（索引）' ? index : null;
      continue;
    }
    const item = section && /^[-*+]\s+(.+)$/.exec(line);
    if (item) section.push({ i, line: item[1].trim() });
  }
  return { ongoing, index };
}

function ongoingLinesFrom(summaryMarkdown) {
  return summaryItems(String(summaryMarkdown ?? '').split('\n')).ongoing.map(item => item.line);
}

/**
 * memory_summary.md：在推进的事 → 记得的事索引。由代码渲染（模型只给条目）。
 * 在推进的事放最前：它只存在这个文件里（下一批整理的底稿），超长截断只会截掉后面能从别的文件重算的部分。
 * 「关于你」不在这里渲染：它由原子算出来，见 shared/atoms.mjs。
 */
export function renderMemorySummary({ ongoing = [], memoryMd = '' } = {}) {
  const parts = [];
  if (ongoing.length) parts.push(`## 在推进的事\n${ongoing.map((line) => `- ${line}`).join('\n')}`);
  const index = renderMemoryIndex(memoryMd);
  if (index) parts.push(`## 记得的事（索引）\n${index}`);
  return parts.join('\n\n');
}

/** 组里最近有进展的那件事（同日取后写入的）。 */
export function latestTask(group) {
  let best = null;
  for (const task of group?.tasks || []) if (!best || String(task.date || '') >= String(best.date || '')) best = task;
  return best;
}

/** 任务组按最近进展排序（最近的在前；同一天的，后写入的在前）。 */
export function groupsByRecency(groups) {
  const last = (g) => String(latestTask(g)?.date || '');
  return [...(groups || [])].reverse().sort((a, b) => last(b).localeCompare(last(a)));
}

/** 给整理器看的「记得的事」：最近有进展的任务（原样标题，便于沿用）+ 更早的任务组名。 */
function renderKnownTasks(markdown, { maxTasks = 40, maxGroups = 60 } = {}) {
  const groups = parseMemoryDocument(markdown);
  const rows = [];
  for (const group of groups) for (const task of group.tasks || []) rows.push({ group, task });
  rows.sort((a, b) => String(b.task.date || '').localeCompare(String(a.task.date || '')));
  const picked = rows.slice(0, maxTasks);
  const lines = picked.map(({ group, task }) => {
    const span = task.since && task.date && task.since !== task.date ? `${task.since} → ${task.date}` : (task.date || '日期不详');
    const outcome = task.outcome && task.outcome !== 'unknown' ? `${task.outcome}；` : '';
    return `- [${group.title}] ${task.title}（${outcome}${span}）`;
  });
  const shown = new Set(picked.map((r) => r.group));
  const rest = groupsByRecency(groups).filter((g) => !shown.has(g) && g.title).slice(0, maxGroups).map((g) => g.title);
  if (rest.length) lines.push(`- 更早的任务组：${rest.join('、')}`);
  return lines.join('\n');
}

/**
 * 构造记忆整理提示词（system + user）。
 * 输入是按时间先后的几份 6 小时回顾；整理器只补充和更新，旧记忆原样保留。
 * 只管「事」（在推进的事 + 记得的事）；本人怎么判断、纠正过什么由 shared/atoms.mjs 从偏好信号算，不在这里写。
 * @param {{ongoing?:string[], memoryMd?:string, summaries?:object[]} input
 *   ongoing：上次整理时还没做完的事（memory_summary.md 里的条目原文）
 */
export function buildConsolidationPrompt({ ongoing = [], memoryMd = '', summaries = [], verdicts = [] } = {}) {
  const system = [
    '你是本地活动记录器（Chronicle）的「记忆整理器」。输入是：上次整理时还没做完的事、记得的事清单（MEMORY.md 里的任务；都可能是空），以及按时间先后排列的几份 6 小时回顾（作为证据）。',
    '你的唯一任务：把这批回顾里的事并进长期记忆。记忆是累积的：以前记得的事要一直记得，这批回顾只负责补充和更新；不要写成活动流水。',
    '规则：',
    '1. 只写有证据的内容；一条任务弧（想完成什么 → 做到哪 → 结果/卡点）优先于逐窗口动作。不要保留"点击了/切换了某窗口"这类动作明细，除非它直接解释任务结果或卡点。',
    '2. 证据（evidence 字段）引用回顾文件名、时间段、窗口标题、控件名或 URL；无法确认的不写，禁止编造。references 只填真实存在的摘要文件名（输入里的 6h-*.md，或回顾正文里出现的 10min-*.md）。',
    '3. ongoing_tasks 是「现在」还没做完、值得跟进的事，输出完整清单：以上次整理时还没做完的事为底，用这批回顾更新，做完了的去掉，只留最近 7 天出现过的事；最近有进展的在前，最多 10 件。只列要花一段时间、有明确目标的工作；一次性的小操作（导出数据、发个文件、找一条消息）不列。title 用大白话（16 字内），不用窗口标题或英文代号；progress 一句最近进展、next 一句马上能做的事，各 30 字左右。',
    '4. 明确卡住（报错、等别人、做不下去）是 blocked；还在反复修改、或记录里还没看到结果的是 partial，不算卡住。只有本人明确说过哪件事做完了（完整原话写进 done_evidence，摘要文件名写进 references），或「本人在镜子里表过的态」里有这件事的早做完了，才能写 success；拿不到这两种证据就写 partial，不写 success。每件事写 waiting：等别人 / 等材料 / 等自己。清单与档案里同一件事沿用相同标题和等待对象，拿不准就留空。failures 写"发生了什么 + 下次如何避免"，没有就留空数组。',
    '5. 绝不复述敏感值（密码、令牌、验证码、API Key）；若证据里出现，只抽象描述，不照抄。',
    '6. memory_sections 只写这批回顾里有新进展的事；没出现在这批回顾里的旧事不要输出，它们会原样保留。同一件事原样沿用「记得的事」里的任务组名（task_group）和标题（title），不要换说法；只有目标确实不同才新开任务。date 写这件事在这批回顾里最后有进展的那天（看回顾的日期），不是今天。',
    '7. task_group 是检索/分组主键。scope 和 applies_to 各一句话，说明适用的项目、任务和时间边界。keywords 用 3-8 个可检索的词。有明确项目名称或仓库名时，把原名作为独立关键词保留。仅有应用名、技术名或通用目录名时不推测项目，不编造 cwd 或个人路径。',
    '8. preferences/learnings/failures 各最多 3 条，合并同义表述。preferences 只写这次任务明确的要求，不推断本人的长期偏好。只写这件事以后真用得上的具体做法（某个工具的坑、某个流程的顺序、要记住的目录或入口），不写「要核对、要验收、要有证据才算完成」这类空泛的检查要求。',
    '9. 写给本人看：ongoing_tasks、title、preferences、learnings、failures 用大白话，像同事帮你记的笔记——新任务的 title 用「动词 + 对象」说清是哪件事（例如"重做 Chronicle 时间线页面"），省略主语、不写"用户"，不用"任务线、任务弧、未观察到、partial、闭环、落地、落盘"这类词；中文和英文、数字之间加一个空格；evidence 给 AI 回溯用，可以保留原始字符串。',
    `10. 只输出 JSON：${CONSOLIDATION_OUTPUT_SPEC}`,
  ].join('\n');

  const parts = [];
  const ends = summaries.map((item) => sourceWindow(item.filename)?.end).filter(Boolean);
  if (ends.length) {
    const asOf = new Date(Math.max(...ends.map((d) => d.getTime())));
    parts.push('## 现在');
    parts.push(`${localDate(asOf)} ${localHm(asOf)}（这批回顾的结束时间；以它判断「最近 7 天」）`);
  }
  parts.push('## 上次整理时还没做完的事');
  parts.push(ongoing.length ? ongoing.map((line) => `- ${line}`).join('\n') : '（无）');
  if (verdicts.length) {
    parts.push('## 本人在镜子里表过的态（不做了、早做完了不再列进 ongoing_tasks，还做的继续跟进）');
    parts.push(verdicts.map((line) => `- ${line}`).join('\n'));
  }
  parts.push('## 记得的事（按最近进展排序；同一件事原样沿用这里的任务组名和标题）');
  parts.push(memoryMd.trim() ? (renderKnownTasks(memoryMd) || '（无）') : '（无）');
  parts.push('## 这批 6 小时回顾（按时间先后；正文是证据）');
  if (!summaries.length) {
    parts.push('（无）');
  } else {
    for (const item of summaries) {
      const window = sourceWindowLabel(item.filename);
      const from = item.device ? `[设备 ${shortDevice(item.device)}] ` : '';
      parts.push(`### ${from}${item.filename}${window ? `（${window}）` : ''}`);
      // 「引用」小节是本机文件路径清单，对记忆没用
      const body = String(item.body || item.description || '').replace(/\n#{2,3}\s*引用[\s\S]*$/, '').trim();
      parts.push(truncateAt(body, 4000) || '（空正文）');
    }
  }
  parts.push('## 输出');
  parts.push(`只输出 JSON，字段：${CONSOLIDATION_OUTPUT_SPEC}；ongoing_tasks 最多 ${ONGOING_LIMIT} 件，memory_sections 最多 8 条（只写这批回顾里有新进展的事）。`);
  return { system, user: parts.join('\n\n') };
}

/**
 * 解析 consolidation 输出（容忍 <think>、```json 围栏、前后解释文字）。
 * ongoing 为 null 表示模型没给这一项（沿用上次的清单）；给了空数组表示都做完了。
 * @returns {{ongoing:object[]|null, sections:object[]}}
 */
export function parseConsolidationOutput(raw) {
  const cleaned = stripReasoning(String(raw ?? '')).trim();
  const obj = extractJson(cleaned);
  if (!obj || typeof obj !== 'object') {
    throw new Error('记忆合并输出不是可解析的 JSON');
  }
  if (!Array.isArray(obj.ongoing_tasks) && !Array.isArray(obj.memory_sections)) {
    throw new Error('记忆合并输出缺少 ongoing_tasks / memory_sections');
  }
  const str = (v) => (typeof v === 'string' ? v.trim() : '');
  const ongoing = Array.isArray(obj.ongoing_tasks) ? obj.ongoing_tasks.flatMap((t) => {
    const title = str(t?.title);
    const status = str(t?.status).toLowerCase();
    // 做完的事不算「在推进」
    if (!title || /^(success|done|已?完成)$/.test(status)) return [];
    return [{ title, status: isBlocked(status) ? 'blocked' : 'partial', progress: str(t.progress), next: str(t.next).replace(/^下一步[:：]\s*/, ''), waiting: normalizeWaiting(t.waiting) }];
  }).slice(0, ONGOING_LIMIT) : null;
  const sections = [];
  for (const s of Array.isArray(obj.memory_sections) ? obj.memory_sections : []) {
    if (!s || typeof s !== 'object') continue;
    const title = str(s.title);
    if (!title) continue;
    const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()) : []);
    sections.push({
      title,
      task_group: str(s.task_group) || title,
      scope: str(s.scope),
      applies_to: str(s.applies_to),
      date: str(s.date),
      outcome: ['success', 'partial', 'blocked', 'unknown', 'mixed'].includes(s.outcome) ? s.outcome : 'unknown',
      keywords: list(s.keywords),
      waiting: normalizeWaiting(s.waiting),
      doneEvidence: str(s.done_evidence),
      evidence: str(s.evidence),
      references: list(s.references),
      preferences: list(s.preferences),
      learnings: list(s.learnings),
      failures: list(s.failures),
    });
  }
  return { ongoing, sections: sections.slice(0, 8) };
}

// ---------- MEMORY.md：任务组解析 / 渲染 / 合并 ----------

const MEMORY_OUTCOMES = new Set(['success', 'partial', 'blocked', 'unknown', 'mixed']);

/** 标题归一化：去空白/标点、小写，用于 task_group 与任务标题匹配。 */
function normKey(value) {
  return String(value ?? '').toLowerCase().replace(/\s+/g, '')
    .replace(/[，。、；：""''（）()/·,.:;!?\-—_]+/g, '');
}

function titleBigrams(value) {
  const key = normKey(value);
  if (key.length < 2) return new Set(key ? [key] : []);
  const set = new Set();
  for (let i = 0; i < key.length - 1; i += 1) set.add(key.slice(i, i + 2));
  return set;
}

/** 中文标题相似度（字符 bigram Jaccard）：用于同一任务组的任务线更新匹配。 */
export function titleSimilarity(a, b) {
  const A = titleBigrams(a);
  const B = titleBigrams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter += 1;
  return inter / (A.size + B.size - inter);
}

function splitListValue(value, sep) {
  const parts = String(value ?? '').split(sep).map((x) => x.trim()).filter(Boolean);
  return [...new Set(parts)];
}

function splitSemi(value) { return splitListValue(value, /[；;]/); }
function splitKeywords(value) { return splitListValue(value, /[、,，;；]/); }

function uniqueList(list, cap = 12) {
  return [...new Set((list || []).filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim()))].slice(-cap);
}

/** 偏好/经验/失败：去掉措辞几乎相同的重复项（相似度 >= 0.82）。 */
function uniqueTextList(list, cap = 8) {
  const out = [];
  for (const raw of list || []) {
    const item = typeof raw === 'string' ? raw.trim() : '';
    if (!item) continue;
    const key = normKey(item);
    if (!key) continue;
    if (out.some((prev) => normKey(prev) === key || titleSimilarity(prev, item) >= 0.82)) continue;
    out.push(item);
  }
  return out.slice(-cap);
}

function normalizeOutcome(value) {
  const s = String(value ?? '').toLowerCase().trim();
  if (!s) return '';
  if (MEMORY_OUTCOMES.has(s)) return s;
  if (s.includes('success')) return 'success';
  if (s.includes('partial') || s.includes('mixed')) return s.includes('mixed') ? 'mixed' : 'partial';
  if (s.includes('block')) return 'blocked';
  return s;
}

/** 在等谁：只认三种明确对象，以及系统发现冲突后留下的待核对标记。 */
function normalizeWaiting(value) {
  const s = String(value ?? '').trim();
  return ['等别人', '等材料', '等自己', WAITING_CHECK].includes(s) ? s : '';
}

function isBlocked(status) {
  return /^(?:blocked|block|卡住了?|被?阻塞|受阻)$/i.test(status);
}

/** 等待与完成依据只描述当前状态。历史档案如果缺少完成依据，保留原状态，不补写证据。 */
function cleanTaskState(task) {
  if (task.outcome === 'success' || task.dropped) task.waiting = '';
  if (task.outcome !== 'success') task.doneEvidence = '';
  return task;
}

/** 新快照允许清空等待和完成依据；只补充关键词等信息时不覆盖既有状态。 */
function updateTaskState(task, next) {
  if (next.outcome) {
    task.outcome = next.outcome;
    task.waiting = next.waiting || '';
    task.doneEvidence = next.doneEvidence || '';
  } else if (next.waiting) task.waiting = next.waiting;
  if (next.dropped) task.dropped = next.dropped;
  cleanTaskState(task);
}

/**
 * 本人在镜子里对事表过的态：标题 → done（早做完了）/ drop（不做了）/ keep（还做）。
 * @returns {Map<string,string>}
 */
export function taskVerdicts(home, { atoms = null } = {}) {
  const out = new Map();
  try { atoms ??= listAtoms(home); } catch { return out; }
  for (const a of atoms) {
    // 本人点选表态时，memoryFeedback 同时写入本人标记和专用来源。模型提取的事实不能替人表态。
    if (a.type !== 'fact' || a.by !== 'user' || typeof a.source !== 'string' || !a.source.startsWith('task:')) continue;
    if (a.about?.kind === 'task' && a.about.name && ['done', 'drop', 'keep'].includes(a.detail?.verdict)) {
      out.set(normKey(a.about.name), a.detail.verdict);
    }
  }
  return out;
}

/** 表态只记了标题，没有组名。清单或档案里重名时无法判断是指哪一件。 */
function unambiguousVerdicts(verdicts, ...lists) {
  if (!verdicts?.size) return new Map();
  const usable = new Map(verdicts);
  for (const list of lists) {
    const seen = new Set();
    for (const { title } of list) {
      const key = normKey(title);
      if (seen.has(key)) usable.delete(key);
      seen.add(key);
    }
  }
  return usable;
}

/** 把镜子里表过的态落到一件事上：早做完了 → success + 做完的证据；不做了 → 标 dropped。不改没有表过态的事。 */
function applyVerdict(task, verdicts) {
  if (!(verdicts instanceof Map) || !verdicts.size) return task;
  const verdict = verdicts.get(normKey(task.title));
  if ((verdict === 'keep' || verdict === 'drop') && task.outcome === 'success') task.outcome = 'partial';
  if (verdict === 'keep' || verdict === 'done') task.dropped = '';
  if (verdict === 'done') {
    task.outcome = 'success';
    if (!task.doneEvidence) task.doneEvidence = '镜子：早做完了';
  } else if (verdict === 'drop' && !task.dropped) {
    task.dropped = '镜子：不做了';
  }
  return cleanTaskState(task);
}

function splitTaskHeading(heading) {
  const s = String(heading ?? '').trim().replace(/^Task\s+\d+\s*[:：]\s*/i, '');
  const m = /^(.*?)[,，]\s*(success|partial|blocked|unknown|mixed)\s*$/i.exec(s);
  if (m) return { title: m[1].trim(), outcome: normalizeOutcome(m[2]) };
  return { title: s, outcome: '' };
}

function emptyTask() {
  return {
    title: '', outcome: '', since: '', date: '', evidence: '', task_group: '',
    waiting: '', doneEvidence: '', dropped: '',
    keywords: [], references: [], preferences: [], learnings: [], failures: [], lines: [],
  };
}

function emptyGroup(title = '') {
  return { title, scope: '', appliesTo: '', fields: [], tasks: [] };
}

function normalizeSectionTask(section) {
  const doneEvidence = String(section?.doneEvidence ?? section?.done_evidence ?? '').trim();
  // 「做完」要可信：没有本人说做完的原话（或镜子里的「早做完了」）就写 success 的，降为 partial
  const raw = normalizeOutcome(section?.outcome);
  const outcome = raw === 'success' && !doneEvidence ? 'partial' : raw;
  return cleanTaskState({
    title: String(section?.title ?? '').trim(),
    outcome,
    waiting: normalizeWaiting(section?.waiting),
    doneEvidence,
    dropped: String(section?.dropped ?? '').trim(),
    since: String(section?.since || section?.date || '').trim(),
    date: String(section?.date ?? '').trim(),
    evidence: String(section?.evidence ?? '').trim(),
    task_group: String(section?.task_group ?? '').trim(),
    keywords: uniqueList(section?.keywords, 12),
    references: uniqueList(section?.references, 8),
    preferences: uniqueTextList(section?.preferences, 6),
    learnings: uniqueTextList(section?.learnings, 6),
    failures: uniqueTextList(section?.failures, 4),
    lines: [],
  });
}

/** 旧版（v1，无 # Task Group）按 - task_group 归组：同一组视为同一任务线的连续快照。 */
function regroupLegacy(groups) {
  const out = [];
  const byKey = new Map();
  for (const g of groups) {
    for (const t of g.tasks) {
      const name = String(t.task_group || t.title || '').trim();
      if (!name) continue;
      const key = normKey(name);
      let target = byKey.get(key);
      if (!target) {
        target = emptyGroup(name);
        byKey.set(key, target);
        out.push(target);
      }
      if (!target.tasks.length) { target.tasks.push(t); continue; }
      const into = target.tasks[0];
      const first = [into.since || into.date, t.since || t.date].filter(Boolean).sort()[0];
      if (first) into.since = first;
      if (t.date && (!into.date || t.date >= into.date)) {
        into.title = t.title || into.title;
        into.date = t.date;
        updateTaskState(into, t);
      }
      if (t.evidence) into.evidence = t.evidence;
      into.references = uniqueList([...into.references, ...t.references], 8);
      into.keywords = uniqueList([...into.keywords, ...t.keywords], 12);
      into.preferences = uniqueTextList([...into.preferences, ...t.preferences], 6);
      into.learnings = uniqueTextList([...into.learnings, ...t.learnings], 6);
      into.failures = uniqueTextList([...into.failures, ...t.failures], 4);
    }
  }
  return out;
}

/**
 * 解析 MEMORY.md（兼容 v1 扁平节与 v2 任务组格式）。
 * v2：`# Task Group: X` → `## Task N: 标题, outcome` → `- field: value`。
 * v1：`## 标题` → `- task_group: X` → `- date/outcome/evidence/preferences/learnings`。
 */
export function parseMemoryDocument(markdown = '') {
  const groups = [];
  let group = null;
  let task = null;
  let sawGroupHeading = false;
  const pushGroup = (title) => {
    group = emptyGroup(String(title ?? '').trim());
    groups.push(group);
    task = null;
  };
  for (const raw of String(markdown ?? '').split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '');
    const trimmed = line.trim();
    if (!trimmed) continue;
    const groupHead = /^#\s+Task Group:\s*(.+)$/i.exec(trimmed);
    if (groupHead) {
      sawGroupHeading = true;
      pushGroup(groupHead[1]);
      continue;
    }
    const taskHead = /^##\s+(.+)$/.exec(trimmed);
    if (taskHead) {
      if (!group) pushGroup('');
      const parsed = splitTaskHeading(taskHead[1]);
      task = emptyTask();
      task.title = parsed.title;
      task.outcome = parsed.outcome;
      group.tasks.push(task);
      continue;
    }
    if (!group) continue;
    const plainField = /^(scope|applies_to|appliesTo)\s*[:：]\s*(.*)$/i.exec(trimmed);
    if (plainField) {
      if (task) { task.lines.push(trimmed); continue; }
      const key = plainField[1].toLowerCase();
      if (key === 'scope') group.scope = plainField[2].trim();
      else group.appliesTo = plainField[2].trim();
      continue;
    }
    const field = /^[-*+]\s+([A-Za-z_][\w-]*)\s*[:：]\s*(.*)$/.exec(trimmed);
    if (field) {
      const key = field[1].toLowerCase();
      const value = field[2].trim();
      if (!task) { group.fields.push({ key, value }); continue; }
      switch (key) {
        case 'task_group': task.task_group = value; break;
        case 'outcome': if (!task.outcome) task.outcome = normalizeOutcome(value); break;
        case 'since': task.since = value; break;
        case 'date': task.date = value; break;
        case 'evidence': task.evidence = value; break;
        case 'references': task.references = splitSemi(value); break;
        case 'keywords': task.keywords = splitKeywords(value); break;
        case 'preferences': task.preferences = splitSemi(value); break;
        case 'learnings': task.learnings = splitSemi(value); break;
        case 'failures': task.failures = splitSemi(value); break;
        case 'waiting': task.waiting = normalizeWaiting(value); break;
        case 'done_evidence': task.doneEvidence = value; break;
        case 'dropped': task.dropped = value; break;
        default: task.lines.push(`${key}: ${value}`);
      }
      continue;
    }
    const bullet = /^[-*+]\s+(.+)$/.exec(trimmed);
    if (task) task.lines.push(bullet ? bullet[1] : trimmed);
  }
  const result = sawGroupHeading ? groups.filter((g) => g.title || g.tasks.length) : regroupLegacy(groups);
  for (const g of result) for (const t of g.tasks) cleanTaskState(t);
  return result;
}

/** 渲染 MEMORY.md v2：任务组 + 组内 Task N。 */
export function renderMemoryDocument(groups) {
  const blocks = [];
  for (const group of groups || []) {
    if (!group || (!group.title && !group.tasks?.length)) continue;
    const lines = [`# Task Group: ${group.title || '未命名任务组'}`, ''];
    if (group.scope) lines.push(`scope: ${group.scope}`);
    if (group.appliesTo) lines.push(`applies_to: ${group.appliesTo}`);
    for (const f of group.fields || []) lines.push(`- ${f.key}: ${f.value}`);
    if (group.scope || group.appliesTo || group.fields?.length) lines.push('');
    let n = 0;
    for (const task of group.tasks || []) {
      n += 1;
      const outcome = task.outcome && task.outcome !== 'unknown' ? `, ${task.outcome}` : '';
      lines.push(`## Task ${n}: ${task.title}${outcome}`, '');
      if (task.since && task.since !== task.date) lines.push(`- since: ${task.since}`);
      if (task.date) lines.push(`- date: ${task.date}`);
      if (task.keywords?.length) lines.push(`- keywords: ${task.keywords.join('、')}`);
      if (task.evidence) lines.push(`- evidence: ${task.evidence}`);
      if (task.references?.length) lines.push(`- references: ${task.references.join('；')}`);
      if (task.preferences?.length) lines.push(`- preferences: ${task.preferences.join('；')}`);
      if (task.learnings?.length) lines.push(`- learnings: ${task.learnings.join('；')}`);
      if (task.failures?.length) lines.push(`- failures: ${task.failures.join('；')}`);
      if (task.waiting) lines.push(`- waiting: ${task.waiting}`);
      if (task.doneEvidence) lines.push(`- done_evidence: ${task.doneEvidence}`);
      if (task.dropped) lines.push(`- dropped: ${task.dropped}`);
      for (const line of task.lines || []) lines.push(`- ${line}`);
      lines.push('');
    }
    blocks.push(lines.join('\n').trim());
  }
  return blocks.length ? `${blocks.join('\n\n')}\n` : '';
}

/** 把一条 memory_section 渲染成 MEMORY.md 里的任务组节。 */
export function renderMemorySection(section) {
  const task = normalizeSectionTask(section);
  const group = {
    title: String(section?.task_group || section?.title || '').trim(),
    scope: String(section?.scope ?? '').trim(),
    appliesTo: String(section?.applies_to ?? '').trim(),
    fields: [], tasks: [task],
  };
  return renderMemoryDocument([group]).trim();
}

/** 同一件事：标题相同，或足够相近（模型偶尔改几个字）。对不上就新开一条，绝不拿新进展覆盖别的事。 */
function findTaskForSection(group, section) {
  const tasks = group?.tasks || [];
  const key = normKey(section.title);
  const exact = tasks.find((t) => normKey(t.title) === key);
  if (exact) return exact;
  let best = null;
  let bestScore = 0;
  for (const t of tasks) {
    const score = titleSimilarity(section.title, t.title);
    if (score > bestScore) { best = t; bestScore = score; }
  }
  return bestScore >= 0.5 ? best : null;
}

/**
 * 同一件事有了新进展：标题不变（检索和沿用都靠它），since 取最早、date 取最新；
 * 比现有记录更早的证据只补空缺，不改写状态。
 */
function updateTaskFromSection(task, section) {
  const firstSeen = [task.since || task.date, section.since || section.date].filter(Boolean).sort()[0] || '';
  const newer = !task.date || (section.date && section.date >= task.date);
  if (!task.title && section.title) task.title = section.title;
  if (newer) {
    if (section.date) task.date = section.date;
    updateTaskState(task, section);
    if (section.evidence) task.evidence = section.evidence;
  } else {
    if (!task.outcome && section.outcome) updateTaskState(task, section);
    if (!task.evidence && section.evidence) task.evidence = section.evidence;
  }
  task.since = firstSeen;
  task.references = uniqueList([...task.references, ...section.references], 8);
  task.keywords = uniqueList([...task.keywords, ...section.keywords], 12);
  task.preferences = uniqueTextList([...task.preferences, ...section.preferences], 6);
  task.learnings = uniqueTextList([...task.learnings, ...section.learnings], 6);
  task.failures = uniqueTextList([...task.failures, ...section.failures], 4);
}

/**
 * 清理近似重复的任务组：组名相似（>=0.6）且存在同标题/近似标题任务时合并为一组。
 * 只用于写路径（合并/迁移），读路径保持原始结构。
 */
export function mergeDuplicateGroups(groups) {
  const out = [];
  for (const group of groups || []) {
    let target = out.find((g) => normKey(g.title) === normKey(group.title));
    if (!target) {
      target = out.find((g) => titleSimilarity(g.title, group.title) >= 0.6
        && (group.tasks || []).some((t) => (g.tasks || []).some((u) =>
          normKey(u.title) === normKey(t.title) || titleSimilarity(u.title, t.title) >= 0.5)));
    }
    if (!target) { out.push(group); continue; }
    if (!target.scope && group.scope) target.scope = group.scope;
    if (!target.appliesTo && group.appliesTo) target.appliesTo = group.appliesTo;
    for (const task of group.tasks || []) {
      const existing = (target.tasks || []).find((u) =>
        normKey(u.title) === normKey(task.title) || titleSimilarity(u.title, task.title) >= 0.5);
      if (existing) updateTaskFromSection(existing, task);
      else target.tasks.push(task);
    }
  }
  return out;
}

/** 写回前统一收敛长度上限（applies_to 160 字 / 偏好 6 / 经验 6 / 失败 4 / 关键词 12 / 引用 8）。 */
function normalizeGroups(groups) {
  for (const group of groups || []) {
    group.appliesTo = truncateAt(String(group.appliesTo ?? '').trim(), APPLIES_TO_MAX_CHARS);
    for (const task of group.tasks || []) {
      task.keywords = uniqueList(task.keywords, 12);
      task.references = uniqueList(task.references, 8);
      task.preferences = uniqueTextList(task.preferences, 6);
      task.learnings = uniqueTextList(task.learnings, 6);
      task.failures = uniqueTextList(task.failures, 4);
    }
  }
  return groups;
}

/** 解析 → 合并近似重复组 → 收敛数组上限 → 渲染（用于迁移/清理）。 */
export function normalizeMemoryDocument(markdown) {
  return renderMemoryDocument(normalizeGroups(mergeDuplicateGroups(parseMemoryDocument(markdown))));
}

/**
 * 把新节并入旧 MEMORY.md：按 task_group 分组；同一件事更新（标题不变、since 记最早），
 * 对不上的新开一条。旧任务永不删除，也不会被别的事覆盖。旧 v1 文件会在这里迁移为 v2。
 * @returns {{memoryMd:string, added:number, updated:number, skipped:number}}
 */
export function mergeMemorySections(existingMd, sections, { verdicts = new Map() } = {}) {
  const list = Array.isArray(sections) ? sections : [];
  const old = String(existingMd ?? '');
  const hasVerdicts = verdicts instanceof Map && verdicts.size > 0;
  if (!list.length && !hasVerdicts) return { memoryMd: old, added: 0, updated: 0, skipped: 0 };
  const oldGroups = parseMemoryDocument(old);
  const safe = unambiguousVerdicts(verdicts, oldGroups.flatMap(g => g.tasks), list.filter(Boolean));
  const groups = mergeDuplicateGroups(oldGroups);
  let added = 0;
  let updated = 0;
  let skipped = 0;
  for (const section of list) {
    if (!section || typeof section !== 'object') { skipped += 1; continue; }
    const name = String(section.task_group || section.title || '').trim();
    const title = String(section.title || '').trim();
    if (!name || !title) { skipped += 1; continue; }
    let group = groups.find((g) => normKey(g.title) === normKey(name));
    if (!group) {
      // 组名略有漂移但任务标题对得上 → 归入旧组，不再新建近似任务组。
      group = groups.find((g) => titleSimilarity(g.title, name) >= 0.6
        && (g.tasks || []).some((t) => normKey(t.title) === normKey(title) || titleSimilarity(t.title, title) >= 0.5));
    }
    if (!group) {
      group = emptyGroup(name);
      groups.push(group);
    }
    // 模型的通用描述不能覆盖原有的明确目录，迟到的旧回顾也不能改掉较新的适用范围。
    const latest = latestTask(group)?.date;
    const current = !latest || (section.date && section.date >= latest);
    const updateScope = (old, incoming) => {
      if (!incoming || (old && !current) || /(?:^|\s)cwd=\/|^\//.test(old)) return old;
      return String(incoming).trim();
    };
    group.scope = updateScope(group.scope, section.scope);
    group.appliesTo = updateScope(group.appliesTo, section.applies_to);
    const task = findTaskForSection(group, section);
    const normalized = normalizeSectionTask(section);
    if (task) {
      updateTaskFromSection(task, normalized);
      updated += 1;
    } else {
      group.tasks.push(normalized);
      added += 1;
    }
  }
  // 本人在镜子里表过的态落到已有的事上（不用等模型再整理到这件事）
  if (safe.size) {
    const tasks = groups.flatMap(g => g.tasks);
    const usable = unambiguousVerdicts(safe, tasks);
    for (const t of tasks) applyVerdict(t, usable);
  }
  return { memoryMd: renderMemoryDocument(normalizeGroups(groups)), added, updated, skipped };
}

/** 紧凑检索索引（memory_summary.md 的「记得的事（索引）」）：最近有进展的任务组 → 最近那件事/结果/关键词。 */
export function renderMemoryIndex(markdown, { maxGroups = 10, maxKeywords = 4 } = {}) {
  const lines = [];
  for (const group of groupsByRecency(parseMemoryDocument(markdown))) {
    const task = latestTask(group);
    if (!task) continue;
    const kw = (task.keywords || []).slice(0, maxKeywords).join('、');
    const outcome = task.outcome && task.outcome !== 'unknown' ? `（${task.outcome}）` : '';
    lines.push(`- ${group.title}：${task.title}${outcome}${kw ? ` [${kw}]` : ''}`);
  }
  return lines.slice(0, maxGroups).join('\n');
}

/** 按关键词检索 MEMORY.md（group/task 任一字段命中即返回；空 query 返回全部组）。 */
export function searchMemoryGroups(markdown, query, { limit = 8 } = {}) {
  const groups = Array.isArray(markdown) ? markdown : parseMemoryDocument(markdown);
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return groups.slice(0, Math.max(1, limit));
  const hits = [];
  for (const group of groups) {
    for (const task of group.tasks || []) {
      const hay = [
        group.title, group.scope, group.appliesTo,
        task.title, task.outcome, task.date, task.evidence,
        ...task.keywords, ...task.references, ...task.preferences, ...task.learnings, ...task.failures,
      ].join('\n').toLowerCase();
      if (!hay.includes(q)) continue;
      hits.push({ group, task });
      if (hits.length >= Math.max(1, limit)) return hits;
    }
  }
  return hits;
}

/** memory_summary.md 按字节上限截断（按行边界，避免切坏 markdown/UTF-8 语义）。 */
export function clampMemorySummary(markdown, maxBytes = MEMORY_SUMMARY_MAX_BYTES) {
  const text = String(markdown ?? '').trim();
  if (!text) return '';
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return `${text}\n`;
  const marker = '\n\n…（memory_summary 超长已截断；完整任务日志见 MEMORY.md）\n';
  const budget = Math.max(200, maxBytes - Buffer.byteLength(marker, 'utf8'));
  const lines = text.split(/\r?\n/);
  let out = '';
  for (const line of lines) {
    if (Buffer.byteLength(`${out}${line}\n`, 'utf8') > budget) break;
    out += `${line}\n`;
  }
  return `${out.trimEnd()}${marker}`;
}

/** 记忆整理锁：守护补跑、6h 摘要后的整理、手动 --consolidate 可能同时跑；同一时间只许一个改记忆，否则后写的会吞掉先写的。 */
const LOCK_FILE = 'memory.lock';
const LOCK_MAX_AGE_MS = 60 * 60_000;

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
}

/** 拿到锁返回释放函数；别人正拿着返回 null。持锁进程已退出或锁超过 1 小时视为残留，直接接管。 */
function acquireMemoryLock(home) {
  const file = path.join(home, LOCK_FILE);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      mkdirSync(home, { recursive: true });
      writeFileSync(file, `${process.pid}\n`, { flag: 'wx', mode: 0o600 });
      return () => { try { unlinkSync(file); } catch { /* 已被清理 */ } };
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
    }
    let stale = true;
    try {
      const pid = Number.parseInt(readFileSync(file, 'utf8'), 10);
      stale = !pidAlive(pid) || Date.now() - statSync(file).mtimeMs > LOCK_MAX_AGE_MS;
    } catch { stale = true; }
    if (!stale) return null;
    try { unlinkSync(file); } catch { /* 别人刚接管 */ }
  }
  return null;
}

/**
 * 记忆整理一批：取最早的几份未整理 6 小时回顾 → LLM → 原子写 memory_summary.md / MEMORY.md → 记账。
 * 一次只整理一批（默认 4 份 = 一天）；积压由调用方循环调用，直到 remaining 为 0。
 * 整批都是空闲时段（presence=unattended）时不调模型，直接记账。别的进程正在整理时返回 skipped:'busy'。
 * @param {string} home
 * @param {{llm?:Function, now?:Date|number, dryRun?:boolean, limit?:number, log?:Function}} opts
 *   llm({system,prompt,maxTokens}) → Promise<{content,usage}>（由 summarize.mjs 注入 callLLM，本模块不做网络）
 * @returns {Promise<{ok:boolean, consumed:number, remaining?:number, added?:number, updated?:number, skipped?:string|number, error?:string, sections?:number, memorySummaryBytes?:number, usage?:object|null}>}
 */
export async function consolidateMemory(home = chronicleHome(), opts = {}) {
  const release = opts.dryRun ? () => {} : acquireMemoryLock(home);
  if (!release) return { ok: true, consumed: 0, remaining: countUnconsumedSummaries(home), skipped: 'busy', sections: 0 };
  // 多设备：共享目录里还有一台电脑在整理时不动（软锁，过期自动失效；撞上只是多花一次模型调用）
  const releaseShared = opts.dryRun ? undefined : acquireLease(home, 'consolidate', { now: opts.now });
  if (releaseShared === null) {
    release();
    return { ok: true, consumed: 0, remaining: countUnconsumedSummaries(home), skipped: 'busy', sections: 0 };
  }
  try {
    return await consolidateBatch(home, opts);
  } finally {
    releaseShared?.();
    release();
  }
}

async function consolidateBatch(home, { llm, now = new Date(), dryRun = false, limit = CONSOLIDATION_BATCH_LIMIT, log = () => {} } = {}) {
  const mem = loadMemory(home);
  const nowDate = now instanceof Date ? now : new Date(now);
  const candidates = findUnconsumedSummaries(home, { limit });
  if (!candidates.length) {
    return { ok: true, consumed: 0, remaining: 0, skipped: 'no-new-summaries', sections: 0, memorySummaryBytes: Buffer.byteLength(mem.summary, 'utf8') };
  }
  const markConsumed = () => {
    const consumed = { ...mem.pending.consumed };
    for (const item of candidates) consumed[sourceKey(item)] = item.fingerprint;
    saveMemory(home, { pending: { consumed, lastConsolidatedAt: nowDate.toISOString() } });
    return countUnconsumedSummaries(home);
  };
  const evidence = candidates.filter((item) => item.presence !== 'unattended');
  if (!evidence.length) {
    if (dryRun) return { ok: true, dryRun: true, consumed: candidates.length, skipped: 'idle', sections: 0 };
    const remaining = markConsumed();
    log(`记忆整理：${candidates.length} 份回顾都是空闲时段，跳过模型；还剩 ${remaining} 份`);
    return { ok: true, consumed: candidates.length, remaining, skipped: 'idle', sections: 0, memorySummaryBytes: Buffer.byteLength(mem.summary, 'utf8') };
  }
  if (typeof llm !== 'function') {
    return { ok: false, consumed: 0, skipped: 'llm-missing', error: 'consolidateMemory 需要注入 llm({system,prompt,maxTokens}) 回调' };
  }
  const verdicts = unambiguousVerdicts(taskVerdicts(home), ongoingLinesFrom(mem.summary).map(ongoingHeading),
    parseMemoryDocument(mem.memoryMd).flatMap(g => g.tasks));
  const previous = memoryProgressView(home, { ...mem, verdicts });
  const previousOngoing = ongoingLinesFrom(previous.summary);
  const verdictLines = [...verdicts].map(([title, v]) => `${title}：${v === 'done' ? '早做完了' : v === 'drop' ? '不做了' : '还做'}`);
  const { system, user } = buildConsolidationPrompt({ ongoing: previousOngoing, memoryMd: renderMemoryDocument(previous.groups), summaries: evidence, verdicts: verdictLines });
  let content = '';
  let usage = null;
  let parsed = null;
  let lastError = '';
  // 输出是 JSON；被 maxTokens 截断或夹带说明时重试一次（只在解析失败时发生）。
  for (let attempt = 0; attempt < 2 && !parsed; attempt += 1) {
    try {
      const res = await llm({ system, prompt: user, maxTokens: 6000 });
      content = typeof res?.content === 'string' ? res.content : '';
      usage = res?.usage ?? usage;
    } catch (err) {
      return { ok: false, consumed: 0, skipped: 'llm-error', error: String(err?.message ?? err), code: err?.code ?? 'LLM_ERROR' };
    }
    try {
      parsed = parseConsolidationOutput(content);
    } catch (err) {
      lastError = String(err?.message ?? err);
    }
  }
  if (!parsed) {
    return { ok: false, consumed: 0, skipped: 'bad-output', error: `${lastError}（模型输出 ${content.length} 字符）` };
  }
  // 只约束这次新写的内容。历史记录在读取时核对，不能用展示稿覆盖原档案。
  const verified = completionVerifier(home);
  for (const section of parsed.sections) {
    if (section.outcome === 'success' && !verified(section)) section.outcome = 'partial';
  }
  reconcileWaiting(parsed.ongoing || [], uniqueTitles(parsed.sections));
  const usable = unambiguousVerdicts(verdicts, parsed.ongoing || [], parsed.sections);
  const merged = mergeMemorySections(mem.memoryMd, parsed.sections, { verdicts: usable });
  const ongoing = parsed.ongoing ? parsed.ongoing.map(ongoingLine) : previousOngoing;
  const summary = renderMemorySummary({ ongoing, memoryMd: merged.memoryMd });
  const nextSummary = clampMemorySummary(memoryProgressView(home, { summary, memoryMd: merged.memoryMd, verdicts: usable }).summary);
  if (dryRun) {
    return {
      ok: true, dryRun: true, consumed: candidates.length, sections: parsed.sections.length,
      memorySummaryBytes: Buffer.byteLength(nextSummary, 'utf8'),
      wouldAdd: merged.added, wouldUpdate: merged.updated, usage,
    };
  }
  saveMemory(home, { summary: nextSummary, memoryMd: merged.memoryMd });
  const remaining = markConsumed();
  const first = candidates[0].filename;
  const last = candidates[candidates.length - 1].filename;
  log(`记忆整理完成：${first === last ? first : `${first} … ${last}`}（${candidates.length} 份回顾），新增 ${merged.added} 件事、更新 ${merged.updated} 件，还剩 ${remaining} 份`);
  return {
    ok: true, consumed: candidates.length, remaining, added: merged.added, updated: merged.updated, skipped: merged.skipped,
    sections: parsed.sections.length,
    memorySummaryBytes: Buffer.byteLength(nextSummary, 'utf8'), usage,
  };
}

// ---------- 统一核对推进清单、长期档案和本人表态 ----------

/** 只读推进清单的标题和状态，不在进展说明里搜“卡住”。兼容旧版不加粗的“分组：标题（状态）”。 */
function ongoingHeading(line) {
  const bold = /^\*\*(.+?)\*\*/.exec(line);
  const header = bold ? bold[1] : line.split(/(?<=[）)])\s*(?:：|:\s|\[)/, 1)[0];
  const match = /^(.+?)[（(]\s*([^（()）]+?)\s*[）)]\s*$/.exec(header);
  if (!match) return {};
  return { title: (bold ? match[1] : match[1].replace(/^[^：:]+(?:：|:\s+)/, '')).trim(), status: match[2] };
}

/** 标题相似、跨组重名或清单有重复项时，不替任何一方猜测等待对象。 */
function uniqueTitles(tasks) {
  const byTitle = new Map();
  for (const task of tasks) {
    if (task.title) byTitle.set(task.title, byTitle.has(task.title) ? null : task);
  }
  return byTitle;
}

function reconcileWaiting(ongoing, history) {
  for (const entry of uniqueTitles(ongoing).values()) {
    if (!entry?.waiting) continue;
    const task = history.get(entry.title);
    if (task?.waiting && task.waiting !== entry.waiting) task.waiting = entry.waiting = WAITING_CHECK;
  }
}

const SEGMENT_NAME = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z$/;
const inputHash = s => createHash('sha256').update(s).digest('hex');
const flatInput = s => s.normalize('NFC').replace(/\s+/gu, '').replace(/[。.!！]$/, '');
const completionCache = new Map();

// 只缓存候选完成句的散列。输入被删除、替换或压缩时，旧结果立即失效。
function completionInputs(home, segment, start) {
  const dir = path.join(home, 'segments', segment);
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null;
  const stamp = stampSegmentDataFile(dir, 'events.jsonl');
  if (stamp === 'events.jsonl:-') return null;
  const cached = completionCache.get(dir);
  if (cached?.stamp === stamp) return cached.hashes;
  const hashes = new Set();
  for (const e of readSegmentEvents(home, segment)?.events || []) {
    const d = e?.data;
    if (e?.type !== 'text-input' || d?.ocr || typeof d?.text !== 'string' || !d.text.trim()) continue;
    const ms = Number.isFinite(e.tsMs) ? e.tsMs : Date.parse(e.ts);
    if (!(ms >= start && ms < start + 600_000)) continue;
    const input = flatInput(typedTextOf(d));
    // 少量按键不能认领整框旧值。只比对整次输入，不能从疑问、否定或转述句中截取肯定片段。
    if (input.length <= 160 && input.length <= flatInput(d.text).length && /已|了$/.test(input)) hashes.add(inputHash(input));
  }
  if (completionCache.size >= 256) completionCache.delete(completionCache.keys().next().value);
  completionCache.set(dir, { stamp, hashes });
  return hashes;
}

/** 只查本机被直接引用的段。先要求有具体任务名和明确完成原话，避免把同一时段的“搞定了”串到另一件事。 */
function completionVerifier(home) {
  const checked = new Map();
  const sources = new Map();
  function source(name, direct = false) {
    if (!sources.has(name)) {
      if (sources.size >= (direct ? 192 : 128)) return null;
      sources.set(name, null);
      const file = path.join(home, 'summaries', name);
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (stat?.isFile() && stat.size <= 256 * 1024) sources.set(name, parseSummaryDoc(readText(file)));
    }
    return sources.get(name);
  }
  return task => {
    if (!task.doneEvidence || task.doneEvidence.length > 180) return false;
    const quote = flatInput(task.doneEvidence.replace(/^(?:本人(?:说|输入)?[：:]?\s*)?[「“"](.+)[」”"]$/, '$1'));
    const title = flatInput(task.title);
    if (!title) return false;
    const state = quote.startsWith(title) ? quote.slice(title.length) : '';
    const specific = /^(?:我)?(?:已经?|早就)?(?:完成|做完|搞定|上线|提交|交付|发过去|发出|发布|处理完|做好)了?$/.test(state)
      && /已|了$/.test(state);
    if (!specific && !(quote.endsWith(title) && /^我(?:已经?|早就)?(?:完成|做完|搞定|提交|交付|发布)了$/.test(quote.slice(0, -title.length)))) return false;
    const hash = inputHash(quote);
    // 精确的十分钟引用优先，单项最多读取四段，长回顾不能占用为直接引用预留的空间。
    const refs = [...new Set([task.evidence.split(/\s/, 1)[0], ...task.references.slice(-8).reverse()])];
    refs.sort((a, b) => Number(b.startsWith('10min-')) - Number(a.startsWith('10min-')));
    let budget = 4;
    for (const name of refs) {
      const direct = /^10min-(.+)\.md$/.exec(name)?.[1];
      const window = sourceWindow(name);
      if (!(direct && SEGMENT_NAME.test(direct)) && !window) continue;
      try {
        const fm = source(name, Boolean(direct))?.frontmatter;
        if (!fm || (direct && fm.segment !== direct)) continue;
        const segments = direct ? [direct] : fm.segments;
        if (!Array.isArray(segments)) continue;
        for (const segment of segments.slice(0, 36)) {
          if (typeof segment !== 'string' || !SEGMENT_NAME.test(segment)) continue;
          const start = parseSegmentTs(segment).getTime();
          if (!Number.isFinite(start) || (window && !(start >= window.start && start < window.end))) continue;
          // 合并时 references 也会保留旧引用，不能拿上一次的完成来证明这次已完成。
          if (task.date && task.date !== localDate(new Date(start)) && task.date !== sourceDay(name)) continue;
          // 长回顾先用十分钟摘要缩小范围，摘要本身不作完成依据。
          if (segments.length > 3 && !flatInput(source(`10min-${segment}.md`)?.body || '').includes(quote)) continue;
          if (!checked.has(segment)) {
            if (budget <= 0 || checked.size >= (direct ? 48 : 24)) continue;
            budget -= 1;
            checked.set(segment, completionInputs(home, segment, start));
          }
          if (checked.get(segment)?.has(hash)) return true;
        }
      } catch { /* 文件缺失或损坏不能变成完成依据。 */ }
    }
    return false;
  };
}

/** 核对后的展示稿。仅操作新解析的对象，不合并任务组，也不改动任何原文件。 */
export function memoryProgressView(home = chronicleHome(), {
  summary = readText(memoryPaths(home).summary), memoryMd = readText(memoryPaths(home).memory), verdicts = taskVerdicts(home),
} = {}) {
  const groups = parseMemoryDocument(memoryMd);
  const lines = summary.split('\n');
  const { ongoing, index } = summaryItems(lines);
  for (const row of ongoing) row.title = ongoingHeading(row.line).title;
  const tasks = groups.flatMap(g => g.tasks);
  const history = uniqueTitles(tasks);
  const active = uniqueTitles(ongoing);
  verdicts = unambiguousVerdicts(verdicts, tasks, ongoing);
  const verified = completionVerifier(home);
  const indexTasks = new Map();
  for (const group of groups) {
    for (const task of group.tasks) {
      applyVerdict(task, verdicts);
      if (task.outcome !== 'success') continue;
      task.hasCompletionEvidence = verdicts.get(normKey(task.title)) === 'done' || (history.get(task.title) === task && verified(task));
      if (!task.hasCompletionEvidence) {
        task.outcome = 'unknown';
        task.doneEvidence = '';
      }
    }
    const task = latestTask(group);
    if (task) indexTasks.set(group.title + '：' + task.title, task);
  }
  for (const row of ongoing) {
    const task = active.get(row.title) === row ? history.get(row.title) : null;
    if (['drop', 'done'].includes(verdicts.get(normKey(row.title))) || task?.dropped || task?.outcome === 'success') {
      lines[row.i] = null;
      continue;
    }
    // 仅认由 ongoingLine 插在下一步之前的固定句子，不改本人写的进展和下一步。
    const beforeNext = lines[row.i].split(/下一步[:：]/, 1)[0];
    const match = /(?<=[。；;：:])(?:在等别人|在等材料|等自己动手|等待对象待核对)。(?=\s*$)/.exec(beforeNext);
    if (!match) continue;
    row.waiting = ['等别人', '等材料', '等自己', WAITING_CHECK].find(w => waitingText(w) === match[0]);
    row.range = [match.index, match.index + match[0].length];
  }
  reconcileWaiting(ongoing, history);
  for (const row of ongoing) {
    if (row.waiting !== WAITING_CHECK) continue;
    const [from, to] = row.range;
    lines[row.i] = lines[row.i].slice(0, from) + waitingText(row.waiting) + lines[row.i].slice(to);
  }
  for (const row of index) {
    const m = /^(.+?)（(success|blocked|partial|mixed|待核实|已放弃)）(?: \[.*\])?$/.exec(row.line);
    if (!m) continue;
    const task = indexTasks.get(m[1]);
    const state = task?.dropped ? '已放弃' : task?.outcome && task.outcome !== 'unknown' ? task.outcome : '待核实';
    if (task || m[2] === 'success') lines[row.i] = lines[row.i].replace(m[1] + '（' + m[2] + '）', () => m[1] + '（' + state + '）');
  }
  return { summary: lines.filter(line => line !== null).join('\n'), groups };
}

// ---------- 镜子：只报记录能支持的事实，是不是问题由本人判断 ----------

const MIRROR_WAITING_LIMIT = 5;
const MIRROR_REPEAT_LIMIT = 5;
const localDayKey = (ms) => localDate(new Date(ms));
const daysBetween = (fromMs, nowMs) => Math.max(0, Math.floor((nowMs - fromMs) / DAY_MS));

/** 推进清单决定是否仍在卡住。历史只在标题唯一匹配时补充日期、排除已关闭的任务。 */
function currentBlockers({ summary, groups }, verdicts, nowMs) {
  const tasks = groups.flatMap(g => g.tasks);
  const history = uniqueTitles(tasks);
  const ongoing = ongoingLinesFrom(summary).map(ongoingHeading);
  verdicts = unambiguousVerdicts(verdicts, tasks, ongoing);
  const stuck = new Map();
  for (const { title, status } of ongoing) {
    if (!isBlocked(status)) continue;
    const key = normKey(title);
    if (!key || stuck.has(key)) continue;
    const verdict = verdicts.get(key) || null;
    const task = history.get(title);
    if (verdict === 'drop' || verdict === 'done' || task?.outcome === 'success' || task?.dropped) continue;
    const row = { kind: 'stuck', taskTitle: title, text: `「${title}」在推进清单中标为卡住`, verdict };
    const when = task?.date ? Date.parse(`${task.date}T00:00:00`) : NaN;
    if (Number.isFinite(when) && when <= nowMs && localDayKey(when) === task.date) {
      row.days = daysBetween(when, nowMs);
      row.text += `，最近记录于 ${task.date}`;
    }
    stuck.set(key, row);
  }
  return [...stuck.values()].slice(0, ONGOING_LIMIT);
}

/**
 * 镜子（每周照一次）：推进清单里明确卡住的事、等别人的承诺、跨日反复出现的本人纠正。
 * 本人在镜子里表过态的事：不做了 / 早做完了不再列，还做的照列并带上态度。纯读。
 * @returns {Array<{kind:'stuck'|'waiting'|'repeat', text:string, days?:number, taskTitle?:string, verdict?:string|null, atomId?:string, atomIds?:string[], count?:number}>}
 */
export function buildMirror(home = chronicleHome(), { now = new Date(), atoms = null, progress = null } = {}) {
  const list = atoms || listAtoms(home);
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const verdicts = taskVerdicts(home, { atoms: list });
  const stuck = currentBlockers(progress ?? memoryProgressView(home, { verdicts }), verdicts, nowMs);
  const waiting = deriveLedger(list, { now: nowMs }).waitingFor.slice(0, MIRROR_WAITING_LIMIT).map((e) => ({
    kind: 'waiting', text: `等 ${e.who}：${e.what}，已 ${daysBetween(Date.parse(e.since), nowMs)} 天`, days: daysBetween(Date.parse(e.since), nowMs), atomId: e.atomId,
  }));
  const corrections = list.filter((a) => eligibleSignal(a) && a.detail?.kind === 'corrected' && Number.isFinite(a.tsMs));
  const principles = loadPrinciples(home, { atoms: list })?.principles || [];
  // 已有原则引用的依据不再变成新提醒，也不参与未收录纠正的跨日计数。
  const covered = new Set(principles.flatMap(p => p.evidence));
  const repeat = clusterSignals(corrections.filter(a => !covered.has(a.id)))
    .filter((c) => new Set(c.items.map((a) => localDayKey(a.tsMs))).size >= 2)
    .slice(0, MIRROR_REPEAT_LIMIT)
    .map(({ items }) => ({
      kind: 'repeat', text: `同一类纠正出现了 ${items.length} 次：“${items[0].text}”`, count: items.length, atomIds: items.map((a) => a.id),
    }));
  return [...stuck, ...waiting, ...repeat];
}
