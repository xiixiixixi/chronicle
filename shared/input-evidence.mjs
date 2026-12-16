// 只接受同一段、同一次实际输入中出现的引文。旧记录在读取时复核，不改写原始数据。
import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import path from 'node:path';
import { stampSegmentDataFile } from './compression.mjs';
import { readSegmentEvents } from './segments.mjs';

export const TYPED_COMPOSED_MAX_CHARS = 600;
const terminal = /^(?:com\.apple\.Terminal|com\.googlecode\.iterm2|com\.mitchellh\.ghostty|dev\.warp\.Warp-Stable|org\.alacritty|net\.kovidgoyal\.kitty|Terminal|终端|iTerm2?|Ghostty|Warp|Alacritty|kitty)$/i;
const clean = (s) => typeof s === 'string' ? s.trim() : '';

/** 优先输入法合成结果。终端整屏、超过两行或过长的输入框快照不作为合成结果。 */
export function typedTextOf(data) {
  const d = data || {};
  const text = clean(d.text_composed);
  if (text && !terminal.test(d.bundleId) && !terminal.test(d.appName) && text.split(/\r\n?|\n/).length <= 2) {
    const composed = text.replace(/\s+/gu, ' ');
    if (composed.length <= TYPED_COMPOSED_MAX_CHARS) return composed;
  }
  return clean(d.text) || clean(d.value) || clean(d.input) || clean(d.content);
}

const flat = (s) => clean(s).normalize('NFC').replace(/\s+/gu, '');
const boundaries = new Set(['submit', 'shortcut', 'click', 'drag', 'context-menu', 'app-switch', 'window-change', 'focus-change']);

// 明示的单次范围即使被模型从引文中删去也保留。带“这次也要”的重申仍可与其他日子的依据互证。
function temporaryText(value) {
  const text = flat(value);
  if (/(?:仅限|只限|只在|仅在|仅|只)(?:(?:这|本|当)(?:一?[次页版轮天周]|前[页版]|个任务)|今天|第\d+页)|仅此一次|临时|暂时|先别|先不要/.test(text)) return true;
  return /(?:这一?|(?<!版)本)(?:次|回|版|页|轮|周)|今天|这一天|这个版本/.test(text)
    && !/(?:这次|本次)[^，。！？；]{0,10}(?:也要|照例|仍然要)/.test(text);
}

export function isTemporarySignal(atom) {
  return Boolean(atom?.temporary || temporaryText(atom?.text));
}

/** 自称或泛称不能据此确认往来对象。只匹配完整称呼，保留“小林老师”“客户甲”等可区分的名字。 */
export function isGenericCounterparty(value) {
  const name = flat(value).normalize('NFKC').toLowerCase().replace(/[\p{P}\p{S}]/gu, '');
  return !name || /^(?:我|我们|我自己|咱们?|自己|本人|本人自己|用户|我方|你|您|你们|他|她|他们|她们|大家|别人|对方|对方本人|某人|某某|有人|同事|同学|老师|客户|领导|老板|朋友|助手|系统|未知|不详|未指定|未知对象|ai|agent|assistant|user|i|me|my|we|us|our|ours|mine|myself|ourselves|you|unknown)$/i.test(name);
}

const automatic = a => /^(?:10min-|backfill:)/.test(a.source);
const needsCheck = a => automatic(a) && ['signal', 'decide', 'person', 'promise'].includes(a.type);
const counterpart = a => a.type === 'person' ? a.detail?.name : a.detail?.who;
const unclearName = a => ['person', 'promise'].includes(a.type) && isGenericCounterparty(counterpart(a));
const canonical = s => clean(s).normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ');

// 英文称呼按词界核对，防止把 planning 中的 ann 当作联系人。
function containsName(sentence, name) {
  const at = sentence.indexOf(name);
  if (at < 0 || !name) return false;
  const word = c => /[a-z\d_]/.test(c || '');
  return !(word(name[0]) && word(sentence[at - 1])) && !(word(name.at(-1)) && word(sentence[at + name.length]));
}

// 职务须与称呼在同一分句直接相连。仅出现人名、提问、否定或旁人的职务都不采信。
function supportsRole(clause, name, role) {
  if (!role || !containsName(clause, name) || /[?]|谁|吗|是否|不是|并非|不再|没有|未担任/.test(clause)) return false;
  const text = flat(clause);
  return ['是', '担任', '作为', '是项目'].some(link => text.includes(name + link + role))
    || ['', '是', ':', '由'].some(link => text.includes(role + link + name));
}

// 只供本人回看。单次输入与选项重合四个连续汉字或一个完整长词，仍不能证明已拍板。
function relatedDecision(a, inputs) {
  const text = canonical(a.detail?.chosen || a.text);
  const han = [...text.matchAll(/(?=(\p{Script=Han}{4}))/gu)].map(m => m[1]);
  const words = (text.match(/[a-z\d_]+/g) || []).filter(w => /^[a-z]{5,}$/.test(w));
  if (!han.length && !words.length) return null;
  let nearest = null;
  for (const input of inputs) {
    if (input.ocr || !input.sentences.some(s => han.some(h => s.includes(h)) || words.some(w => containsName(s, w)))) continue;
    if (!nearest || Math.abs(input.ms - a.tsMs) < Math.abs(nearest.ms - a.tsMs)) nearest = { ms: input.ms, relatedInput: true };
  }
  return nearest;
}

function supportsPromise(d, sentence, name) {
  // 事项、对象、方向必须一致。“已答应”仍是约定，不能据此销账。
  if (/还没|尚未|未完成|没有|转述|转告|督促|委托|询问|催促|提醒|(?<!申)请|让|(?:不|没)(?:会|承诺|答应|负责|再|给|发|交付)/.test(sentence)) return false;
  // 模型附加的具体日期也必须能在同一分句核对。相对日期留给本人核实。
  if (d.due) {
    const dates = [...sentence.matchAll(/(?<!\d)(\d{4})[-年/.](\d{1,2})[-月/.](\d{1,2})(?!\d)/g)];
    if (dates.length !== 1 || dates[0].slice(1).map(x => x.padStart(2, '0')).join('-') !== d.due) return false;
  }
  // 事项须在句尾，称呼和事项之间仅可有时间、直接承诺动作与明确的收件人。
  let claim = flat(canonical(d.what));
  const body = flat(sentence).replace(/[。!;]$/, '');
  if (d.direction === 'owed') claim = claim.replace(/^给(?!我|出)/, '给我');
  if (claim.length < 2 || !body.endsWith(claim)) return false;
  const lead = body.slice(0, -claim.length).replace(/今天|明天|后天|在?\d{4}年\d{1,2}月\d{1,2}日/g, '');
  const who = flat(name);
  const action = lead.startsWith(who) ? lead.slice(who.length) : '';
  const mine = lead.endsWith(who) && /^我(?:们)?(?:答应|承诺|会|已(?:经)?)(?:给|帮|替)?$/.test(lead.slice(0, -who.length))
    || /^,我(?:们)?(?:会|来|答应|承诺|负责|已(?:经)?)(?:给[你您])?$/.test(action);
  const theirs = /^(?:,[你您])?(?:答应|承诺|会|负责|说好|已(?:经)?)(?:给我|帮我)?$/.test(action);
  if (d.direction === 'owe' ? !mine : !theirs) return false;
  return d.status !== 'done' || /已(?:经)?(?:发|交|收|给|做|办|提供|完成)|完成了|发了|收到了|交付了/.test(sentence);
}

const uncertain = /\?|(?:吗|么|呢|吧)[。!;]?$|是否|能否|要不要|能不能|可不可以|考虑一下|建议|假如|如果|可能|怎么|如何/;
const decisionAction = /采用|使用|改用|选用|选择|选定|我(?:们)?选|就用|就选|决定|确定|拍板|敲定|定为|改成|换成|定下|按.+执行/;

// 仅允许一句话开头用逗号隔开的直接称呼，例如“小罗，我会交付设计稿”。
// 不把普通分句拼接起来，不能用别人的称呼或另一个事项的完成动作补全一条承诺。
function directAddress(a, sentence) {
  if (uncertain.test(sentence)) return '';
  const [name, phrase, more] = sentence.split(',', 3);
  if (!phrase || more !== undefined || name.trim() !== canonical(counterpart(a))) return '';
  const direct = phrase.trim().replace(/[。!;]$/, '');
  // 只接受明确主语和动作紧接事项原文，不能把“我会督促别人交付”认成“我会交付”。
  const claim = canonical(a.type === 'person' ? a.detail.topic : a.detail.what);
  if (!claim || !direct.endsWith(claim)) return '';
  const prefix = flat(direct.slice(0, -claim.length));
  if (!/^(?:我(?:们)?(?:会|来|答应|承诺|负责|已(?:经)?)|[你您](?:答应|承诺))(?:今天|明天|后天|在\d{4}年\d{1,2}月\d{1,2}日)?(?:给[你您我])?$/.test(prefix)) return '';
  return name.trim() + ',' + direct;
}

// 允许直接改写常见动词。只能在同一次输入的同一句中核对，不能靠碰巧相同的关键词或时间认领。
function supportsClaim(a, sentence) {
  const d = a.detail || {};
  const name = canonical(counterpart(a));
  if (a.type !== 'decide' && !containsName(sentence, name)) return false;
  if (a.type === 'person') return true;
  if (uncertain.test(sentence)) return false;
  const decision = a.type === 'decide';
  const simplify = text => flat(text).replace(/(?:采用|使用|改用|选用)/g, '用')
    .replace(/(?:我(?:们)?)?(?:决定|确定|选择)(?:了)?/g, '');
  let source = sentence;
  if (decision) {
    if (/推荐|(?:选|用).{1,80}还是|或|之前|前提|先确认|再确认|转述|(?:说|表示|提到|问|称)[,:]/.test(flat(sentence))) return false;
    if (/介绍|优缺点|利弊|评估|分析|讨论|比较|对比|备选|考虑|未定|待定|否决|放弃|暂缓|拒绝|还没|不要|别用|别选|取消|不确定|不选|不采用|不用|不再|不决定|未决定|不使用|(?:他|她|对方|客户|领导)(?:说|决定|选择)/.test(sentence)) return false;
    // 名词可能出现在其他选项里。只核对同一分句中明确选择动作之后的内容。
    const chosen = simplify(canonical(d.chosen || a.text));
    if (!sentence.split(',').some(clause => {
      const start = clause.search(decisionAction);
      if (start < 0 || !/^(?:我(?:们)?|那(?:么)?|就|最终|最后|正式|现在|直接|已经|这次|本次|先|还是)*$/.test(flat(clause.slice(0, start)))) return false;
      const selected = simplify(clause.slice(start));
      const at = selected.indexOf(chosen);
      // 不能从“用方案乙替代方案甲”里反向认领方案甲。
      const end = at >= 0 && /^(?:执行)?[。!;]?$/.test(selected.slice(at + chosen.length));
      return (end && /^(?:(?:我(?:们)?)?选|就选|选定|(?:就)?用|拍板|敲定|定为|改成|换成|定下|按|:)?$/.test(selected.slice(0, at)))
        || (simplify(clause).replace(/[。!;]$/, '') === chosen && decisionAction.test(chosen));
    })) return false;
  } else {
    if (!supportsPromise(d, sentence, name)) return false;
    source = sentence.replace(name, '').replace(/给[我你他她]/g, '给');
  }
  const claim = simplify(canonical(decision ? d.chosen || a.text : d.what));
  const body = simplify(source);
  const idx = body.indexOf(claim);
  if (idx < 0 || claim.length < 2) return false;
  return !/(?:不|别|没|未|不要|不会|不能|不想|不用|拒绝|放弃|取消|暂缓|禁止|否决|不再|没答应|不答应)$/.test(body.slice(0, idx));
}

// “不要先给结论”不能被截成“先给结论”。保留完整否定句本身，允许后文另有独立正向表述。
function hasIntactQuote(text, quote) {
  for (let i = text.indexOf(quote); i >= 0; i = text.indexOf(quote, i + 1)) {
    if (!/(?:不|别|没|未|不要|不能|不想|不用|无需|不准|不许|不应该|避免|禁止|拒绝|千万别|别再|不要再)$/.test(text.slice(0, i))) return true;
  }
  return false;
}

/** 允许空格和换行差异，不拼接不同输入，不接受截断匹配、控件旧值或屏幕文字。 */
function matchInputs(atoms, events) {
  const inputs = [];
  let draft = null;
  for (const e of events || []) {
    if (boundaries.has(e?.type)) draft = null;
    if (e?.type !== 'text-input' || !clean(e.data?.text)) continue;
    const ms = Number.isFinite(e.tsMs) ? e.tsMs : Date.parse(e.ts);
    if (!Number.isFinite(new Date(ms).getTime())) continue;
    const d = e.data;
    const raw = flat(d.text);
    const text = typedTextOf(d);
    // 合成文本是整个输入框的快照。只按了一两个键，不能据此认领原来就有的一整段文字。
    // 同一草稿可能被空闲落盘拆成多段拼音，按同窗口连续输入累计；切换或提交即清零。
    const key = JSON.stringify([d.bundleId, d.appName, d.windowTitle, d.target?.role, d.target?.title]);
    if (!draft || draft.key !== key || ms < draft.ms || ms - draft.ms > 30_000) draft = { key, count: 0 };
    draft.ms = ms;
    if (!d.ocr) draft.count += raw.length;
    const valid = !d.ocr && flat(text).length > draft.count ? d.text : text;
    const normalized = canonical(valid);
    const sentences = normalized.split(/(?<=[。!;?])/);
    // 先排除整句疑问或假设，再切分人物、事项，避免逗号隔开的“对吗”被丢掉。
    const clauses = sentences.filter(s => !uncertain.test(s.trim())).flatMap(s => s.split(','));
    // 对同一次输入整体判断反悔、转折或重复选择，不能先切句再分别认领互相冲突的片段。
    const revised = /[,。!;].{0,12}(?:但|不过|后来|改|换成|反悔|撤回|取消|作废|不算|不是|并非)/.test(normalized);
    const reselected = clauses.filter(s => decisionAction.test(s)).length > 1;
    inputs.push({ ms, text: flat(valid), sentences, clauses, revised, reselected, ocr: !!d.ocr });
  }
  return atoms.map((a) => {
    if (!needsCheck(a) || a.detail?.denies?.length || unclearName(a)) return null;
    const signal = a.type === 'signal';
    if (!signal && a.detail?.ocr) return null;
    const q = flat(a.text);
    if (!q) return null;
    let best = null;
    for (const input of inputs) {
      // 仅认字匹配的条目必须事先已降级，不能作为本人偏好的依据。
      if (input.ocr && !(signal && a.detail?.ocr)) continue;
      if (a.type === 'decide' && (input.revised || input.reselected)) continue;
      if (a.type === 'promise' && input.revised) continue;
      // 一件事的“完成”不能被另一分句中已办完的事情代替。
      const clauses = a.type === 'promise' || a.type === 'person'
        ? input.clauses.concat(input.sentences.map(s => directAddress(a, s)).filter(Boolean)) : input.clauses;
      const pieces = a.type === 'promise' ? clauses : input.sentences;
      if (signal ? !hasIntactQuote(input.text, q) : !pieces.some(s => supportsClaim(a, s))) continue;
      const topic = a.type === 'person' && canonical(a.detail?.topic);
      const topicVerified = Boolean(topic && clauses.some(s =>
        containsName(s, canonical(a.detail.name)) && hasIntactQuote(s, topic)));
      const roleVerified = a.type === 'person' && input.clauses.some(s =>
        supportsRole(s, canonical(a.detail.name), canonical(a.detail.role)));
      const score = Number(topicVerified) + Number(roleVerified);
      if (best === null || score > best.score ||
        (score === best.score && Math.abs(input.ms - a.tsMs) < Math.abs(best.ms - a.tsMs))) {
        const temporary = signal && input.text.split(/[。！？!?；;]/).some(s => s.includes(q) && temporaryText(s));
        best = { ms: input.ms, temporary, topicVerified, roleVerified, score };
      }
    }
    return best || (a.type === 'decide' ? relatedDecision(a, inputs) : null);
  });
}

function withEvidence(atom, { ms, temporary, relatedInput, topicVerified, roleVerified }) {
  const { unconfirmed, reviewReason, relatedInput: previousRelated, ...original } = atom;
  const result = {
    ...original,
    // 指回记录中的实际输入时刻，不用模型估计的时间定位证据。保留原编号以便历史否认继续生效。
    tsMs: ms,
    t: new Date(ms).toISOString(),
    evidence: [atom.evidence[0].replace(/@\d+$/, '@' + ms)],
    inputVerified: !atom.detail?.ocr,
    ...(atom.type !== 'signal' ? { by: 'user', basis: 'inferred' } : {}),
    ...(atom.type === 'person' ? { topicVerified, roleVerified } : {}),
    ...(temporary ? { temporary: true } : {}),
  };
  if (!relatedInput) return result;
  return { ...pending(result), relatedInput: true, reviewReason: '同段输入提到相关内容，尚不能确认已做出决定' };
}

function pending(a) {
  const reviewReason = unclearName(a) ? '称呼无法确定具体对象' : '未找到能支持这条记录的同段本人输入';
  const { relatedInput, ...original } = a;
  return { ...original, by: 'observed', basis: 'inferred', inputVerified: false, unconfirmed: true, reviewReason,
    ...(a.type === 'person' ? { topicVerified: false, roleVerified: false } : {}) };
}

const evidencePath = /^segments\/(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z)\/events\.jsonl@\d+$/;
function sourceSegment(a) {
  const anchor = a.evidence?.[0];
  const segment = typeof anchor === 'string' && evidencePath.exec(anchor)?.[1];
  return segment && (a.source === '10min-' + segment + '.md' || a.source === 'backfill:' + segment) ? segment : null;
}

/** 生成和回填共用。输入为已经归一化、已处理认字标记的原子。 */
export function verifyExtractedSignals(atoms, events) {
  const matches = matchInputs(atoms, events);
  return atoms.flatMap((atom, i) => {
    if (!needsCheck(atom)) return [atom];
    if (matches[i] && sourceSegment(atom)) return [withEvidence(atom, matches[i])];
    return atom.type === 'signal' ? [] : [pending(atom)];
  });
}

// 只在进程内缓存文件指纹、查询摘要和匹配时刻，绝不缓存输入文字。内容变化或压缩后重新读取。
const cache = new Map();
const MAX_CACHED_SEGMENTS = 4096;
function matchesForSegment(home, segment, atoms) {
  const dir = path.join(home, 'segments', segment);
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return [];
  const stamp = stampSegmentDataFile(dir, 'events.jsonl');
  if (stamp === 'events.jsonl:-') return [];
  const key = createHash('sha256').update(JSON.stringify(atoms.map(a => [a.type, a.text, a.tsMs, a.detail]))).digest('hex');
  const entry = cache.get(dir);
  if (entry?.stamp === stamp && entry.key === key) return entry.matches;
  const matches = matchInputs(atoms, readSegmentEvents(home, segment)?.events);
  if (cache.size >= MAX_CACHED_SEGMENTS) cache.delete(cache.keys().next().value);
  cache.set(dir, { stamp, key, matches });
  return matches;
}

/** 同一来源只读一次。历史偏好无法核验时不采信，决定、承诺和称呼另列待核对，原文件不改。 */
export function filterVerifiedSignals(home, atoms, localDevice = null) {
  const grouped = new Map();
  const keep = new Map();
  const local = new Set(['local', localDevice]);
  const other = new Set();
  for (const a of atoms) {
    if (!needsCheck(a)) {
      keep.set(a, a);
      continue;
    }
    if (a.type !== 'signal') keep.set(a, pending(a));
    const segment = sourceSegment(a);
    if (!segment || a.detail?.denies?.length || unclearName(a)) continue;
    // 设备标识重新生成过时，旧设备目录仍在本机。它的证据也必须从本机复核。
    if (localDevice && !local.has(a.device) && !other.has(a.device)) {
      if (!/^[\w-]+$/.test(a.device)) continue;
      try {
        const dir = path.join(home, 'devices', a.device, 'atoms');
        if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) local.add(a.device);
        else other.add(a.device);
      } catch { continue; }
    }
    // 同步只传原子，不传事件。其他设备只使用在来源端写入前已核验的信号。
    if (other.has(a.device)) {
      if (a.inputVerified === true && !a.detail?.ocr && !a.unconfirmed && a.by === 'user') {
        keep.set(a, a.type === 'person' ? { ...a, topicVerified: a.topicVerified === true, roleVerified: a.roleVerified === true } : a);
      }
      continue;
    }
    if (!grouped.has(segment)) grouped.set(segment, []);
    grouped.get(segment).push(a);
  }
  for (const [segment, group] of grouped) {
    let matches;
    try { matches = matchesForSegment(home, segment, group); } catch { continue; }
    group.forEach((a, i) => {
      if (matches[i]) keep.set(a, withEvidence(a, matches[i]));
    });
  }
  return atoms.filter(a => keep.has(a)).map(a => keep.get(a));
}
