/* Chronicle Web UI
 * 三个页面，各讲一件事：时间线（这一天发生了什么）、记忆（它记住了你什么）、设置（它被允许做什么）。
 * 单文件、无依赖、无构建。纯函数挂在 globalThis.ChronicleUI 上供测试；只有在页面里才启动界面。
 */
(function () {
  'use strict';

  /* ================= 1. 纯函数：时间、文字、Markdown、数据整形 ================= */

  const MIN = 60 * 1000;
  const HOUR = 60 * MIN;
  const SIX_HOURS = 6 * HOUR;
  const TEN_MIN = 10 * MIN;
  const WEEKDAYS = ['日', '一', '二', '三', '四', '五', '六'];
  const BUNDLE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/;
  const SEGMENT_RE = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2}(?:\.\d+)?)Z$/;

  const pad2 = (n) => String(n).padStart(2, '0');

  function dateKey(input) {
    const d = input instanceof Date ? input : new Date(input);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }

  function parseDateKey(key) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key ?? ''));
    if (!m) return null;
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    return d.getMonth() === Number(m[2]) - 1 && d.getDate() === Number(m[3]) ? d : null;
  }

  function shiftDateKey(key, delta) {
    const d = parseDateKey(key);
    return dateKey(new Date(d.getFullYear(), d.getMonth(), d.getDate() + delta));
  }

  function dayBounds(key) {
    const d = parseDateKey(key);
    return { start: d.getTime(), end: new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime() };
  }

  function hm(ms) {
    const d = new Date(ms);
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  function hms(ms) {
    return `${hm(ms)}:${pad2(new Date(ms).getSeconds())}`;
  }

  /** 落在午夜的终点显示成 24:00，而不是 00:00 */
  function endLabel(ms) {
    const d = new Date(ms);
    return d.getHours() === 0 && d.getMinutes() === 0 ? '24:00' : hm(ms);
  }

  function fmtDur(ms) {
    const total = Math.round(Math.max(0, Number(ms) || 0) / MIN);
    if (total < 1) return '不到 1 分钟';
    const hours = Math.floor(total / 60);
    const mins = total % 60;
    if (!hours) return `${mins} 分钟`;
    return mins ? `${hours} 小时 ${mins} 分钟` : `${hours} 小时`;
  }

  const fmtCount = (n) => Number(n || 0).toLocaleString('zh-CN');

  function yearPrefix(d, today) {
    return d.getFullYear() !== parseDateKey(today).getFullYear() ? `${d.getFullYear()}年` : '';
  }

  function dayTitle(key, today) {
    if (key === today) return '今天';
    if (key === shiftDateKey(today, -1)) return '昨天';
    const d = parseDateKey(key);
    return `${yearPrefix(d, today)}${d.getMonth() + 1}月${d.getDate()}日`;
  }

  function dayLabel(key, today) {
    const d = parseDateKey(key);
    return `${yearPrefix(d, today)}${d.getMonth() + 1}月${d.getDate()}日 星期${WEEKDAYS[d.getDay()]}`;
  }

  /** 「14:42」「昨天 14:42」「11月11日 14:42」 */
  function whenLabel(ms, today) {
    const key = dateKey(ms);
    return key === today ? hm(ms) : `${dayTitle(key, today)} ${hm(ms)}`;
  }

  function relTime(ms, now) {
    const diff = now - ms;
    if (diff < MIN) return '刚刚';
    if (diff < HOUR) return `${Math.floor(diff / MIN)} 分钟前`;
    return whenLabel(ms, dateKey(now));
  }

  function partOfDay(ms) {
    const hour = new Date(ms).getHours();
    if (hour < 5) return '凌晨';
    if (hour < 8) return '早上';
    if (hour < 11) return '上午';
    if (hour < 13) return '中午';
    if (hour < 18) return '下午';
    return '晚上';
  }

  /** 摘要标题自带「10:33-10:43 」前缀；界面另有时间列，去掉它 */
  function stripTimePrefix(title) {
    return String(title ?? '').replace(/^\s*\d{1,2}:\d{2}\s*[-–—~～至]\s*\d{1,2}:\d{2}\s*/, '').trim();
  }

  /** 段名 2026-11-13T02-33-09.921Z 或 ISO 时间 → 毫秒 */
  function segmentStartMs(name) {
    const m = SEGMENT_RE.exec(String(name ?? ''));
    if (m) return Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`);
    const t = Date.parse(String(name ?? ''));
    return Number.isFinite(t) ? t : null;
  }

  function clip(text, max) {
    const s = String(text ?? '').replace(/\s+/g, ' ').trim();
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  }

  function normTitle(text) {
    return String(text ?? '').toLowerCase().replace(/[\s，。,.；;：:！!？?、"'“”‘’「」（）()《》]/g, '');
  }

  // ---------- Markdown：只认摘要/记忆里会出现的子集；先转义再加标记 ----------

  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

  function stripFrontmatter(text) {
    const s = String(text ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    if (!s.startsWith('---\n')) return s;
    const end = s.indexOf('\n---', 3);
    if (end < 0) return s;
    const next = s.indexOf('\n', end + 4);
    return next < 0 ? '' : s.slice(next + 1);
  }

  function inlineMd(text) {
    const codes = [];
    const marked = String(text ?? '')
      .replace(/\u0000/g, '')
      .replace(/`([^`\n]+)`/g, (_, code) => `\u0000${codes.push(code) - 1}\u0000`);
    return esc(marked)
      .replace(/\*\*([^*\n]+?)\*\*/g, '<strong>$1</strong>')
      .replace(/\[([^\]\n]+)\]\([^)\s]+\)/g, '$1')
      .replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(codes[Number(i)])}</code>`);
  }

  const LIST_ITEM_RE = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
  const TABLE_ROW_RE = /^\s*\|.*\|\s*$/;

  function mdToHtml(src) {
    const lines = stripFrontmatter(src).split('\n');
    const out = [];
    const lists = [];
    let para = [];
    const flush = () => {
      if (para.length) out.push(`<p>${inlineMd(para.join(' '))}</p>`);
      para = [];
    };
    const closeLists = () => {
      while (lists.length) out.push(`</li></${lists.pop().type}>`);
    };
    const cells = (row) => row.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (/^\s*```/.test(line)) {
        flush();
        closeLists();
        const code = [];
        i += 1;
        while (i < lines.length && !/^\s*```/.test(lines[i])) {
          code.push(lines[i]);
          i += 1;
        }
        out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
        i += 1;
        continue;
      }
      if (!line.trim()) {
        flush();
        i += 1;
        const next = lines[i] ?? '';
        if (lists.length && !LIST_ITEM_RE.test(next) && !/^\s{2,}\S/.test(next)) closeLists();
        continue;
      }
      const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
      if (heading) {
        flush();
        closeLists();
        const level = Math.min(4, Math.max(2, heading[1].length));
        out.push(`<h${level}>${inlineMd(heading[2])}</h${level}>`);
        i += 1;
        continue;
      }
      if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
        flush();
        closeLists();
        out.push('<hr>');
        i += 1;
        continue;
      }
      const item = LIST_ITEM_RE.exec(line);
      if (item) {
        flush();
        const indent = item[1].replace(/\t/g, '    ').length;
        const type = /\d/.test(item[2]) ? 'ol' : 'ul';
        while (lists.length && indent < lists[lists.length - 1].indent) out.push(`</li></${lists.pop().type}>`);
        const top = lists[lists.length - 1];
        if (!top || indent > top.indent) {
          out.push(`<${type}><li>`);
          lists.push({ type, indent });
        } else if (top.type !== type) {
          out.push(`</li></${lists.pop().type}><${type}><li>`);
          lists.push({ type, indent });
        } else {
          out.push('</li><li>');
        }
        out.push(inlineMd(item[3]));
        i += 1;
        continue;
      }
      if (lists.length && /^\s+\S/.test(line)) {
        out.push(` ${inlineMd(line.trim())}`);
        i += 1;
        continue;
      }
      if (/^\s*>/.test(line)) {
        flush();
        closeLists();
        const quote = [];
        while (i < lines.length && /^\s*>/.test(lines[i])) {
          quote.push(lines[i].replace(/^\s*>\s?/, ''));
          i += 1;
        }
        out.push(`<blockquote>${inlineMd(quote.join(' '))}</blockquote>`);
        continue;
      }
      if (TABLE_ROW_RE.test(line) && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1] ?? '')) {
        flush();
        closeLists();
        const rows = [];
        while (i < lines.length && TABLE_ROW_RE.test(lines[i])) {
          rows.push(lines[i]);
          i += 1;
        }
        const [head, , ...body] = rows;
        const th = cells(head).map((c) => `<th>${inlineMd(c)}</th>`).join('');
        const tb = body.map((r) => `<tr>${cells(r).map((c) => `<td>${inlineMd(c)}</td>`).join('')}</tr>`).join('');
        out.push(`<div class="table-wrap"><table><thead><tr>${th}</tr></thead><tbody>${tb}</tbody></table></div>`);
        continue;
      }
      closeLists();
      para.push(line.trim());
      i += 1;
    }
    flush();
    closeLists();
    return out.join('');
  }

  /** 按二级标题切段：[{title, body}]；标题前的内容 title 为空 */
  function splitSections(text) {
    const sections = [];
    let current = { title: '', lines: [] };
    let fenced = false;
    const push = () => {
      const body = current.lines.join('\n').trim();
      if (current.title || body) sections.push({ title: current.title, body });
    };
    for (const line of stripFrontmatter(text).split('\n')) {
      if (/^\s*```/.test(line)) fenced = !fenced;
      const m = fenced ? null : /^##\s+(.+?)\s*#*\s*$/.exec(line);
      if (m) {
        push();
        current = { title: m[1].trim(), lines: [] };
      } else {
        current.lines.push(line);
      }
    }
    push();
    return sections;
  }

  /** 摘要正文的段落归类：决定它在侧页里放哪儿、叫什么 */
  function sectionKind(title) {
    const t = String(title ?? '').trim();
    if (/^(总览|概览|概要|摘要)/.test(t)) return 'lead';
    if (/^(活动记录|活动|经过)/.test(t)) return 'story';
    if (/^(还没做完|未完成|卡点|待办)/.test(t)) return 'open';
    if (/^(相关上下文|重要上下文|上下文|背景)/.test(t)) return 'context';
    if (/^(依据|证据)/.test(t)) return 'evidence';
    if (/^引用/.test(t)) return 'refs';
    return 'other';
  }

  /** 顶层列表项（续行并入上一项） */
  function listItems(text) {
    const items = [];
    for (const line of String(text ?? '').split('\n')) {
      const m = /^[-*+]\s+(.*)$/.exec(line);
      if (m) items.push(m[1].trim());
      else if (items.length && /^\s+\S/.test(line)) items[items.length - 1] += ` ${line.trim()}`;
    }
    return items;
  }

  const STATUS_TONES = [
    [/^mixed$/i, '部分完成', 'amber'],
    [/blocked|卡住|阻塞/i, '卡住了', 'rose'],
    [/partial|in[\s_-]?progress|doing|active|进行中|部分/i, '进行中', 'amber'],
    [/success|done|complete|finished|完成/i, '完成了', 'leaf'],
  ];

  function statusTone(raw) {
    const s = String(raw ?? '').trim();
    for (const [re, text, tone] of STATUS_TONES) if (re.test(s)) return { text, tone };
    return null;
  }

  /** 「**名称（blocked）**：说明」「名称（partial）：说明」或「分组：任务（partial） [标签、标签]」 */
  function parseTaskLine(line) {
    let text = String(line ?? '').trim();
    let tags = [];
    const tagMatch = /\s*\[([^\]]+)\]\s*$/.exec(text);
    if (tagMatch) {
      tags = tagMatch[1].split(/[、,，]/).map((t) => t.trim()).filter(Boolean);
      text = text.slice(0, tagMatch.index).trim();
    }
    let title = text;
    let desc = '';
    let group = '';
    const bold = /^\*\*(.+?)\*\*\s*[：:]?\s*(.*)$/.exec(text);
    if (bold) {
      title = bold[1].trim();
      desc = bold[2].trim();
    } else {
      const sep = /：|:\s/.exec(text);
      if (sep && sep.index > 0 && sep.index < 40) {
        const head = text.slice(0, sep.index).trim();
        const rest = text.slice(sep.index + sep[0].length).trim();
        const st = /[（(]\s*([^（()）]{1,24})\s*[)）]$/.exec(head);
        if (st && statusTone(st[1])) {
          title = head;
          desc = rest;
        } else {
          group = head;
          title = rest;
        }
      }
    }
    let status = null;
    const st = /[（(]\s*([^（()）]{1,24})\s*[)）]\s*$/.exec(title);
    if (st && statusTone(st[1])) {
      status = statusTone(st[1]);
      title = title.slice(0, st.index).trim();
    }
    return { title, desc, group, status, tags };
  }

  /** 「最近进展。下一步：做某事」→ desc 只留进展，next 单独拿出来 */
  function splitNextStep(t) {
    const m = /[。；;，,]?\s*下一步[:：]\s*/.exec(t.desc || '');
    if (!m) return { ...t, next: '' };
    return { ...t, desc: t.desc.slice(0, m.index).trim(), next: t.desc.slice(m.index + m[0].length).trim() };
  }

  /** 记忆摘要里「在推进的事」小节（旧标题 Ongoing Tasks 也认） */
  function ongoingFrom(summaryMarkdown) {
    const out = [];
    for (const sec of splitSections(summaryMarkdown || '')) {
      if (/ongoing|在推进|进行中|在做/i.test(sec.title)) out.push(...listItems(sec.body).map(parseTaskLine).map(splitNextStep));
    }
    return out;
  }

  /** 接下来 = 每件还没做完的事的下一步；做没做完由 AI 整理记忆时判断，不需要你操作 */
  function nextThings(ongoing) {
    return (ongoing || []).filter((t) => t.next && !(t.status && t.status.tone === 'leaf'));
  }

  // ---------- 记忆页的分区：你 / 人 / 账 / 节奏（数据是 /api/memory 的 atomsView；老服务端没有这个字段就一个都不渲染） ----------

  const ATOM_TYPES = { signal: '偏好信号', decide: '决定', promise: '承诺', person: '人', fact: '事实' };
  const ATOM_FIELDS = {
    toward: '对谁', kind: '说法', situation: '情境', implies: '意味着', domain: '领域', statement: '原话',
    rejected: '放弃了', because: '因为', dependsOn: '依赖', who: '谁', what: '什么事', due: '约定日期',
    direction: '方向', status: '状态', name: '称呼', role: '角色', topic: '话题', denies: '否认了', supersedes: '取代了',
  };
  const ATOM_VALUES = {
    kind: { stated: '说过', corrected: '纠正过' },
    direction: { owe: '我欠对方', owed: '对方欠我' },
    status: { open: '还没完成', done: '已完成' },
  };
  const DAY_MS = 24 * HOUR;
  const listOf = (v) => (Array.isArray(v) ? v : []);
  const numOrNull = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  const numOr0 = (v) => numOrNull(v) || 0;
  /** 最多保留一位小数，当文字用 */
  const dec1 = (n) => String(Math.round(n * 10) / 10);
  /** 0–1 的小数 → 百分比的文字（0.08 → 8，0.125 → 12.5），夹在 0–100 */
  const pctOf = (v) => dec1(Math.min(1, Math.max(0, numOr0(v))) * 100);
  /** ISO 时间 → 本地那一天；解析不了是空串 */
  const dayOf = (iso) => {
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? dateKey(ms) : '';
  };
  const denyHtml = (id) => (id ? `<button class="btn small" type="button" data-action="atom-deny" data-atom="${esc(id)}">不对</button>` : '');
  const verifiedMark = (item) => item.manualVerified ? '<span class="pill quiet">本人核实</span>' : '';

  // 每行只核对一个事实。称呼与话题独立，核实选择不等于核实推断的原因。
  function reviewRowHtml(item, kind, today) {
    const id = item.atomId || listOf(item.evidence)[0];
    const day = dayOf(item.t || item.since || item.lastSeen);
    const meta = [day && dayTitle(day, today)];
    let title, label;
    if (kind === 'decision') {
      title = item.chosen;
      label = '确认选择';
      meta.push(item.relatedInput ? '找到相关输入，未确认选择' : item.reviewReason || '缺少本人选择的依据');
    } else if (kind === 'promise') {
      const who = item.who || '对象不明';
      const source = item.direction === 'owe' ? `我答应${who}` : item.direction === 'owed' ? `${who}答应我` : `${who}（方向不明）`;
      title = `${source}：${item.what}`;
      label = '确认承诺';
      meta.push(item.status === 'done' ? '已完成' : item.status === 'open' ? '未完成' : '状态不明', item.due && `约定 ${item.due}`, item.reviewReason);
    } else if (kind === 'topic') {
      title = `${item.name}：${item.text}`;
      label = '确认话题';
    } else {
      title = item.name;
      label = '确认称呼';
      meta.push(item.reviewReason);
    }
    const reviewKey = typeof item.reviewKey === 'string' ? item.reviewKey : '';
    const needsWho = kind === 'promise' && item.needsWho === true;
    const name = needsWho && reviewKey
      ? '<label class="review-who">补全承诺对象<input class="field" type="text" data-review-who maxlength="40" required placeholder="填写具体称呼" autocomplete="off" spellcheck="false"></label>' : '';
    const button = (action, text) => `<button class="btn small" type="button" data-action="atom-review" data-feedback="${action}" data-atom="${esc(id)}">${text}</button>`;
    const accept = item.canVerify === false && !needsWho ? '' : button(kind === 'topic' ? 'verify-topic' : 'verify', label);
    const dismiss = button(kind === 'topic' ? 'dismiss-topic' : 'deny', '排除');
    const source = id ? `<button type="button" class="link" data-atom="${esc(id)}">看依据</button>` : '';
    const controls = id && reviewKey ? `<span class="rowx-side">${accept}${dismiss}</span>` : '<span class="rowx-meta">请刷新后核对</span>';
    return `<div class="rowx review-row" data-review-key="${esc(reviewKey)}"><span class="rowx-main"><span class="rowx-title">${esc(title)}</span><span class="rowx-meta">${esc(meta.filter(Boolean).join(' · '))} ${source}</span>${name}</span>${controls}</div>`;
  }

  function reviewQueueHtml(groups, today, section) {
    const count = groups.reduce((n, [, , items]) => n + items.length, 0);
    if (!count) return '';
    const folds = groups.filter(([, , items]) => items.length).map(([kind, title, items, note]) =>
      `<details class="fold review-group" data-review-group="${kind}"><summary>${title}（${items.length} 条）</summary><div class="fold-body"><p class="section-sub">${note}</p><div class="rows">${items.map(item => reviewRowHtml(item, kind, today)).join('')}</div></div></details>`
    ).join('');
    return section('待你核对', '<p class="section-sub">这些内容尚未证实，助手不会当作事实引用。可以逐条查看依据、确认或排除。</p>' + folds, `${count} 条`, '待你核对', count, '条');
  }

  // 时间线只加总各时段亲手操作的分钟数。记忆页按有操作的天数求平均。
  function hourlyMinutes(buckets) {
    const hours = Array(24).fill(0);
    for (const b of listOf(buckets)) {
      if (!Number.isFinite(b?.startMs)) continue;
      const hour = new Date(b.startMs).getHours();
      if (Number.isFinite(hour)) hours[hour] += Math.max(0, numOr0(b.activeMs)) / MIN;
    }
    return hours;
  }

  function histogramHtml(values, label) {
    const hours = Array.from({ length: 24 }, (_, h) => Math.max(0, numOr0(values[h])));
    const peak = Math.max(...hours);
    if (!peak) return '';
    const bars = hours.map((v, i) => {
      const text = v > 0 && v < .5 ? '＜1' : Math.round(v);
      const title = `${pad2(i)}:00–${pad2(i + 1)}:00 · ${text} 分钟`;
      return `<li class="hour${v === peak ? ' peak' : ''}" title="${title}" aria-label="${title}">
        <div class="hour-column">${v ? `<i style="height:${pctOf(v / peak)}%"><b>${text}</b></i>` : ''}</div><span>${pad2(i)}</span></li>`;
    }).join('');
    return `<figure class="histogram"><figcaption class="chart-label">${esc(label)}<span>单位 / 分钟</span></figcaption><ol>${bars}</ol></figure>`;
  }

  // 侧边的浅色大字、套准十字和刻度只作装饰，不混入读屏顺序。
  function marginsHtml(left, right) {
    const ticks = Array.from({ length: 10 }, (_, i) => `<i style="width:${100 - i * 8}%">${pad2(i + 1)}</i>`).join('');
    const rail = (value) => `<div class="margin-scale" aria-hidden="true"><b>${esc(value)}</b>${ticks}</div>`;
    return rail(left) + rail(right);
  }

  function rankingHtml(rows, title, accent, note) {
    if (!rows.length) return '';
    const max = Math.max(...rows.map(row => row.value));
    const items = rows.map((row, i) => {
      const body = `<b class="rank-no">${pad2(i + 1)}</b>
        <span class="rank-name" title="${esc(row.name)}">${esc(row.name)}${row.sub ? `<small>${esc(row.sub)}</small>` : ''}</span>
        <span class="rank-scale" aria-hidden="true"><i style="width:${pctOf(row.value / max)}%"></i></span>
        <strong>${esc(row.amount)}</strong>`;
      return `<li>${row.target ? `<button type="button" class="rank-item" data-action="mem-jump" aria-controls="${row.target}">${body}</button>` : `<div class="rank-item">${body}</div>`}</li>`;
    }).join('');
    return `<section class="rank-block">
      <header><h2>${esc(title)} <em>${esc(accent)}</em></h2><span>${esc(note)}</span></header>
      <ol style="--rows:${Math.ceil(rows.length / 2)}">${items}</ol>
    </section>`;
  }

  function rankedApps(activity) {
    return listOf(activity.apps).filter(a => a?.activeMs > 0 && Number.isFinite(a.activeMs))
      .sort((a, b) => b.activeMs - a.activeMs).slice(0, 10).map(a => ({
        name: a.appName || a.bundleId || '未知应用', bundleId: a.bundleId, value: a.activeMs,
        amount: fmtDur(a.activeMs), sub: activity.activeMs > 0 ? `占操作时间 ${pctOf(a.activeMs / activity.activeMs)}%` : '',
      }));
  }

  function foregroundHtml(d, apps) {
    const spans = listOf(d.overview.ruler);
    const total = d.end - d.start;
    if (!apps.length || !spans.length || !(total > 0)) return '';
    let any = false;
    const rows = apps.map((a, i) => {
      const marks = [];
      for (const span of spans) {
        if (!span || (a.bundleId ? span.bundleId !== a.bundleId : span.bundleId || span.appName !== a.name)) continue;
        const start = Math.max(span.startMs, d.start);
        const end = Math.min(span.endMs, d.end);
        if (!(end > start)) continue;
        any = true;
        marks.push(`<i style="left:${((start - d.start) / total * 100).toFixed(4)}%;width:${((end - start) / total * 100).toFixed(4)}%"></i>`);
      }
      return `<div class="app-track" aria-hidden="true"><b title="${esc(a.name)}">${pad2(i + 1)}</b>${marks.join('')}</div>`;
    });
    return any ? rows.join('') : '';
  }

  /** 记忆页的一个分区：标题、右边的小字、正文 */
  function memSection(title, inner, aside = '', id = '') {
    return `<section class="mem-section"${id ? ` id="${id}" tabindex="-1"` : ''}><header><h2 class="section-title">${esc(title)}</h2>${aside ? `<span class="muted">${esc(aside)}</span>` : ''}</header>${inner}</section>`;
  }

  /** 「怎么判断」的一条：规则，旁边小字是原话 / 推断、出现在几天里、最近一次在哪天；下面用更淡的字列原话 */
  function principleHtml(p, today) {
    const days = listOf(p.days).filter((d) => parseDateKey(d)).sort();
    const last = parseDateKey(p.lastSeen) ? p.lastSeen : days[days.length - 1];
    const scope = p.scope === 'context' && p.context ? `适用于${p.context}` : '';
    const meta = [p.basis === 'inferred' ? '推断' : '原话', scope, `${days.length} 天`, last ? `最近一次：${dayTitle(last, today)}` : ''].filter(Boolean).join(' · ');
    const quotes = listOf(p.quotes).map((q) => String(q ?? '').trim()).filter(Boolean);
    // 每句原话能点回去：点到它出自的那条记忆，再从那里点到那一刻的记录
    const ids = listOf(p.quoteIds);
    const said = quotes.length ? `<div class="atom-quotes">${quotes.map((q, i) => (ids[i]
      ? `<button class="atom-quote as-button" type="button" data-atom="${esc(ids[i])}" title="看这句话出自哪条记忆">“${inlineMd(q)}”</button>`
      : `<p class="atom-quote">“${inlineMd(q)}”</p>`)).join('')}</div>` : '';
    return `<li>${inlineMd(p.text)}<span class="note-meta principle-meta">${esc(meta)}</span>${said}</li>`;
  }

  /** 「纠正过的」的一行：纠正过（什么情境下）+ 原话（→ 意味着什么）；整行能点开看依据，行尾是日期和「不对」 */
  function tasteRowHtml(it, today) {
    const day = dayOf(it.t);
    // 旧画像导入的条目：模型以前推断的，不是本人说的
    const legacy = it.by === 'observed';
    const pill = it.ocr ? '' : `<span class="pill${legacy || it.kind !== 'corrected' ? '' : ' amber'}">${it.temporary ? '仅限当次' : legacy ? '旧记忆' : it.kind === 'corrected' ? '纠正过' : '说过'}</span>`;
    const ocr = it.ocr ? '<span class="pill quiet" title="这句话是截图认字认出来的，可能有错字">认字</span>' : '';
    // 情境有的自带「时」（看方案时），没有的补上
    const when = String(it.situation ?? '').trim();
    const text = legacy
      ? `以前记下的画像“${inlineMd(it.quote)}”（模型推断的，不对就点「不对」）`
      : `${when ? `${inlineMd(when)}${/时$/.test(when) ? '' : '时'}` : ''}“${inlineMd(it.quote)}”${it.implies && !it.temporary ? ` → ${inlineMd(it.implies)}` : ''}`;
    const side = `<span class="rowx-side">${day ? `<span class="rowx-meta">${esc(dayTitle(day, today))}</span>` : ''}${denyHtml(it.atomId)}<span class="chev" aria-hidden="true"></span></span>`;
    return `<div class="rowx" role="button" tabindex="0" data-atom="${esc(it.atomId)}"><span class="rowx-main"><span class="rowx-title">${pill}${ocr}${text}</span></span>${side}</div>`;
  }

  /** 「纠正过的」：按领域分小节，没有条目的领域不出 */
  function tasteHtml(groups, today) {
    return listOf(groups).map((g) => {
      const items = listOf(g && g.items);
      return items.length ? `<h3 class="mem-day">${esc((g && g.domain) || '其他')}</h3><div class="rows">${items.map((it) => tasteRowHtml(it, today)).join('')}</div>` : '';
    }).join('');
  }

  /** 仅在有后续证据时标注，最新话题尚无后续不能推断没有跟进。 */
  function personHtml(c, today) {
    const day = dayOf(c.lastSeen);
    const meta = [day ? `最近 ${dayTitle(day, today)}` : '', `出现 ${numOr0(c.days)} 天`].filter(Boolean).join(' · ');
    const roles = listOf(c.roles).map((r) => String(r ?? '').trim()).filter(Boolean).map((r) => `<span class="pill">${esc(r)}</span>`).join('')
      + (c.stale ? '<span class="pill quiet">近 30 天无记录</span>' : '');
    const topics = listOf(c.topics).filter((t) => t?.text && t.topicVerified !== false).map((t) => {
      const raw = String(t.text);
      const prefix = t.kind === 'owe' ? '我答应了' : t.kind === 'owed' ? '对方答应了' : '';
      // 服务端有的已经把「谁答应了」写在话题开头：去掉，统一由这里加
      const body = prefix && raw.startsWith(prefix) ? raw.slice(prefix.length).replace(/^\s*[:：]\s*/, '') : raw;
      const mark = verifiedMark(t) + (t.followUp === true ? '<span class="pill quiet">有后续记录</span>' : '');
      return `<li><button class="person-topic" type="button" data-atom="${esc(t.atomId)}"><span class="person-text">${prefix ? `<b>${prefix}</b>：` : ''}${inlineMd(body)}</span>${mark}</button></li>`;
    }).join('');
    return `<article class="person"><header class="person-head"><h3 class="person-name">${esc(c.name)}</h3>${verifiedMark(c)}${roles}</header><p class="note-meta">${esc(meta)}</p><ul class="person-topics">${topics}</ul></article>`;
  }

  /** 「账」的一行：谁：什么；小字是从哪天起、已经几天、有没有约好的日期；行尾是「不对」 */
  function ledgerRowHtml(e, today) {
    const since = dayOf(e.since);
    const waited = since ? Math.max(0, Math.round((parseDateKey(today) - parseDateKey(since)) / DAY_MS)) : null;
    const meta = [e.reviewReason, since ? `从 ${dayTitle(since, today)} 起` : '', waited === null ? '' : `已 ${waited} 天`, parseDateKey(e.due) ? `约定 ${dayTitle(e.due, today)}` : ''].filter(Boolean).join(' · ');
    const main = `<span class="rowx-main"><span class="rowx-title">${e.who ? `${esc(e.who)}：` : ''}${inlineMd(e.what)}${e.stalled && e.who ? '<span class="pill quiet">记录已满 14 天</span>' : ''}</span>${meta ? `<span class="rowx-meta">${esc(meta)}</span>` : ''}</span>`;
    return `<div class="rowx">${main}<span class="rowx-side">${verifiedMark(e)}${denyHtml(e.atomId)}</span></div>`;
  }

  /** 「账」：两列，等别人的 / 我答应别人的 */
  function ledgerHtml({ waitingFor, owedByMe }, today) {
    const col = (title, items, empty) => `<section class="ledger-col"><h3 class="mem-day">${title}</h3>${items.length ? `<div class="rows">${items.map((e) => ledgerRowHtml(e, today)).join('')}</div>` : `<p class="section-sub">${empty}</p>`}</section>`;
    return `<div class="ledger">${col('等别人的', waitingFor, '没有在等别人的。')}${col('我答应别人的', owedByMe, '没有答应了别人还没做完的。')}</div>`;
  }

  /** 「决定」的一行：选了什么（放弃了什么）；另起一行写因为什么；前提被新事实推翻的标「待重看」；整行能点开看依据 */
  function decisionRowHtml(d, today) {
    const day = dayOf(d.t);
    const rejected = d.rejected && !d.manualVerified ? ` <span class="muted">（放弃了 ${inlineMd(d.rejected)}）</span>` : '';
    const body = `<span class="rowx-main"><span class="rowx-title">${verifiedMark(d)}${inlineMd(d.chosen)}${rejected}</span>${d.because && !d.manualVerified ? `<span class="rowx-desc">因为 ${inlineMd(d.because)}</span>` : ''}</span>`;
    const side = `<span class="rowx-side">${day ? `<span class="rowx-meta">${esc(dayTitle(day, today))}</span>` : ''}${d.status === 'revisit' ? '<span class="pill amber">待重看</span>' : ''}<span class="chev" aria-hidden="true"></span></span>`;
    return `<button class="rowx" type="button" data-atom="${esc(d.atomId)}">${body}${side}</button>`;
  }

  /** 「13–15 点」连着的小时写成一段；不连的用顿号：「09、11、13 点」 */
  function hourList(hours) {
    const hs = [...new Set(listOf(hours).map(Number).filter(Number.isFinite))].sort((a, b) => a - b);
    if (!hs.length) return '';
    const run = hs.length > 1 && hs.every((h, i) => !i || h === hs[i - 1] + 1);
    return `${run ? `${pad2(hs[0])}–${pad2(hs[hs.length - 1])}` : hs.map((h) => pad2(h)).join('、')} 点`;
  }

  /** 「节奏」：几行人话，然后是应用占比的细条，最后写明哪些 app 算聊天 */
  function rhythmHtml(r) {
    const hour = (v) => (numOrNull(v) === null ? '' : pad2(numOrNull(v)));
    const from = hour(r.startHour);
    const to = hour(r.endHour);
    const peak = hourList(r.peakHours);
    const chat = numOr0(r.chatSwitchPerHour);
    const lines = [
      `平均每天有效操作 ${dec1(numOr0(r.activeHoursPerDay))} 小时（${numOr0(r.activeDays)} 天）`,
      [from && to ? `主要在 ${from}–${to} 点` : '', peak ? `最密集 ${peak}` : ''].filter(Boolean).join('，'),
      chat > 0 ? `平均每 ${dec1(60 / chat)} 分钟切进一次聊天` : '基本不切进聊天',
      `一天里最长的一段不碰聊天，中位数 ${dec1(numOr0(r.chatFreeMedian))} 分钟`,
      `25 分钟以上的整块时间占 ${pctOf(r.deepShare)}%（${numOr0(r.deepBlocks)} 块）`,
    ].filter(Boolean);
    const bars = listOf(r.appShare).filter((a) => a && a.app).slice(0, 5).map((a) => {
      const share = pctOf(a.share);
      return `<div class="share"><span class="share-name">${esc(a.app)}</span><span class="share-track"><span class="share-bar" style="width:${share}%"></span></span><span class="share-num">${share}%</span></div>`;
    }).join('');
    const chatApps = listOf(r.chatApps).map((x) => String(x ?? '').trim()).filter(Boolean);
    const tail = `${bars ? `<li class="share-list">${bars}</li><li><span class="note-meta">只列前五个应用。同一分钟操作多个应用时，按应用数平分。</span></li>` : ''}${chatApps.length ? `<li><span class="note-meta">聊天类应用：${esc(chatApps.join('、'))}</span></li>` : ''}`;
    return `<ul class="rhythm">${lines.map((l) => `<li>${esc(l)}</li>`).join('')}${tail}</ul>`;
  }

  /** 「怎么判断」旁边的猜中率：近 30 天里提前猜中几次、不带记忆时猜中几次；没有考试记录就不出 */
  function examLineHtml(exam) {
    const total = numOr0(exam && exam.total && exam.total.corrections);
    if (!(total > 0)) return '';
    const rec = exam.total.recurring;
    const again = rec && numOr0(rec.corrections) > 0 ? `；本人反复提过的 ${numOr0(rec.corrections)} 条里 ${numOr0(rec.hits)} 对 ${numOr0(rec.base)}` : '';
    return `<p class="note-meta exam-line">提前猜中 ${numOr0(exam.total.hits)}/${total}（不带记忆 ${numOr0(exam.total.base)}/${total}${again}）</p>`;
  }

  function examCoverageHtml(total) {
    if (!total || !numOr0(total.dayCount)) return '';
    const p = total.paired;
    const paired = numOr0(p?.count) > 0
      ? `<p class="exam-paired">逐题对比 ${numOr0(p.count)} 条，带记忆后 ${numOr0(p.better)} 条改善，${numOr0(p.same)} 条持平，${numOr0(p.worse)} 条变差。</p>` : '';
    const partial = total.corrections && 'partial' in total && 'basePartial' in total
      ? `另有部分猜中 ${numOr0(total.partial)} 条，不带记忆 ${numOr0(total.basePartial)} 条。` : '';
    const counts = { ...total, noMemory: numOr0(total.noMemory) - numOr0(total.noMatch) };
    const reasons = [['noDraft', '缺少先前输出'], ['noMemory', '缺少历史记忆'], ['noMatch', '没有相关记忆'], ['invalid', '结果无法判定'], ['skipped', '模型未作答']]
      .filter(([key]) => numOr0(counts[key]) > 0).map(([key, text]) => `${text} ${numOr0(counts[key])} 条`);
    const f = total.focused;
    const focused = f && numOr0(f.count) > 0
      ? `<p class="note-meta">其中按草稿筛选记忆的 ${numOr0(f.count)} 条，${numOr0(f.better)} 条改善，${numOr0(f.same)} 条持平，${numOr0(f.worse)} 条变差。</p>`
      : f ? '<p class="note-meta">按草稿筛选记忆后，还没有可对比的结果。</p>' : '';
    const previous = p && f && numOr0(p.count) > numOr0(f.count)
      ? `<p class="note-meta">原检索方式 ${numOr0(p.count) - numOr0(f.count)} 条，${numOr0(p.better) - numOr0(f.better)} 条改善，${numOr0(p.same) - numOr0(f.same)} 条持平，${numOr0(p.worse) - numOr0(f.worse)} 条变差。</p>` : '';
    return `${paired}${focused}${previous}<p class="note-meta">${partial}近 30 天有 ${numOr0(total.dayCount)} 天参加盲测。这些天有 ${numOr0(total.eligible)} 条符合条件的纠正，抽取 ${numOr0(total.selected)} 条，完成两组对比 ${numOr0(total.corrections)} 条。${reasons.length ? reasons.join('，') + '。' : ''}</p>`;
  }

  function toolUsageHtml(usage, today) {
    if (!usage) return '';
    const { recall: r = {}, review: v = {} } = usage;
    const since = Date.parse(usage.since);
    const last = Date.parse(usage.lastAt);
    const times = [
      Number.isFinite(since) && `期间首次调用 ${whenLabel(since, today)}`,
      Number.isFinite(last) && `上次调用 ${whenLabel(last, today)}`,
    ].filter(Boolean).join(' · ');
    const types = [['projects', '项目'], ['preferences', '偏好'], ['decisions', '决定'], ['people', '人物'], ['promises', '承诺']]
      .filter(([key]) => numOr0(r[key]) > 0).map(([key, label]) => label + ' ' + numOr0(r[key]) + ' 次');
    const results = numOr0(r.calls) + numOr0(v.calls) > 0
      ? `<div class="usage-results"><p><b>查记忆 ${numOr0(r.calls)} 次</b>查到 ${numOr0(r.hits)} 次，未查到 ${numOr0(r.empty)} 次，失败 ${numOr0(r.errors)} 次</p><p><b>复核草稿 ${numOr0(v.calls)} 次</b>指出问题 ${numOr0(v.flagged)} 次，未发现问题 ${numOr0(v.clear)} 次，跳过 ${numOr0(v.skipped)} 次，失败 ${numOr0(v.errors)} 次</p></div>
        ${types.length ? `<p class="note-meta">查到的内容包括${types.join('、')}。一次可能查到多类内容。</p>` : ''}
        <p class="note-meta">仅统计更新后记录到的调用，无法判断助手是否采纳，也无法区分主动查询和按要求查询。</p>`
      : '<p class="section-sub">这段时间暂未记录到调用。更新前的使用情况没有计入。</p>';
    return memSection('助手实际调用', results + (times ? `<p class="note-meta">${esc(times)}</p>` : ''), `近 ${numOr0(usage.days) || 30} 天`);
  }

  /** 今天页的成绩单：拿你当天的纠正考昨天的记忆，近 30 天猜中几次；点了去记忆页看每次猜了什么。没有考试记录就不出 */
  function examTodayHtml(exam, cls = '') {
    const total = exam && exam.total ? exam.total : null;
    if (total?.dayCount) {
      return `<section class="cta exam-today${cls}"><h3>记忆盲测</h3>${examLineHtml(exam)}${examCoverageHtml(total)}<p><a href="/?view=memory" data-nav="memory">查看最近的盲测记录</a></p></section>`;
    }
    if (!total || !(numOr0(total.corrections) > 0)) return '';
    const rec = total.recurring;
    const again = rec && numOr0(rec.corrections) > 0 ? ` 其中你反复提过的 ${numOr0(rec.corrections)} 条，带记忆猜中 ${numOr0(rec.hits)} 条、不带记忆 ${numOr0(rec.base)} 条。` : '';
    return `<section class="cta exam-today${cls}"><h3>记忆的成绩单</h3><p>拿你当天的纠正去考昨天的记忆：近 30 天 ${numOr0(total.corrections)} 次纠正，带记忆提前猜中 ${numOr0(total.hits)} 次，不带记忆 ${numOr0(total.base)} 次。${again}</p>${examGapHtml(exam)}<p><a href="/?view=memory" data-nav="memory">看每次猜了什么</a></p></section>`;
  }

  /** 没考成的部分：服务商拒答（内容被拦）的考题不算进成绩；连着几次没考成的日子不再自动重考。没有就不出 */
  function examGapHtml(exam) {
    const refused = listOf(exam && exam.days).reduce((n, d) => n + numOr0(d && d.skipped), 0);
    const gaveUp = Object.entries((exam && exam.failed) || {}).filter(([, f]) => f && numOr0(f.attempts) >= 3).map(([day]) => day);
    if (!refused && !gaveUp.length) return '';
    const parts = [];
    if (refused) parts.push(`另有 ${refused} 条考题服务商拒答（内容被拦），没算进成绩`);
    if (gaveUp.length) parts.push(`${gaveUp.map((d) => `${numOr0(String(d).slice(5, 7))} 月 ${numOr0(String(d).slice(8, 10))} 日`).join('、')}连着 3 次没考成，已不再自动重考`);
    return `<p class="rowx-meta">${esc(parts.join('；'))}。</p>`;
  }


  /** 「你 · 变化」：相邻两个月，各类事（任务组）占的份额变了多少；只报变化 ≥ 15 个点的 */
  function shiftHtml(s) {
    const moves = listOf(s && s.moves).filter((m) => m && m.group);
    const label = (ym) => `${numOr0(String(ym || '').slice(5, 7))} 月`;
    const span = `${label(s && s.from)} → ${label(s && s.to)}`;
    if (!moves.length) return `<p class="section-sub">${esc(span)}：各类事占的份额没有超过 15 个点的变化。</p>`;
    const rows = moves.map((m) => {
      const up = numOr0(m.delta) > 0;
      return `<li>「${esc(m.group)}」占的事从 ${numOr0(m.from)}% ${up ? '升' : '降'}到 ${numOr0(m.to)}%（${up ? '+' : ''}${numOr0(m.delta)} 点）</li>`;
    });
    return `<ul class="rhythm">${rows.join('')}</ul><p class="section-sub">${esc(span)}，按每类事有进展的天数算；只列变化超过 15 个点的。</p>`;
  }

  const VERDICT_PILL = { hit: ['leaf', '猜中'], partial: ['amber', '擦边'], miss: ['quiet', '没中'] };

  /** 「最近猜中了什么」的一行：哪天、什么情境、你的原话、带记忆 / 不带记忆各猜得怎样，下面淡字是带记忆时的猜测 */
  function examRowHtml(r, today) {
    const day = dayOf(r.t);
    const head = `${day ? `<span class="rowx-meta">${esc(dayTitle(day, today))}</span>` : ''}${r.recurring ? '<span class="pill quiet" title="本人以前就提过这条">反复提过</span>' : ''}当 ${inlineMd(String(r.situation ?? ''))}，“${inlineMd(String(r.quote ?? ''))}”`;
    if (r.unexaminable) {
      const why = { NO_DRAFT: '没有找到纠正前的输出', NO_MEMORY: '当时没有历史记忆', NO_MATCH: '没有相关记忆', INVALID_OUTPUT: '结果无法判定' };
      return `<li><span class="exam-head">${head}<span class="exam-verdicts"><span class="pill quiet">${esc(why[r.unexaminable] || '考不了')}</span></span></span></li>`;
    }
    const pill = (label, g) => {
      const [tone, text] = VERDICT_PILL[g && g.verdict] || VERDICT_PILL.miss;
      return `${label}<span class="pill ${tone}">${text}</span>`;
    };
    const guess = guessText(r.withMemory && r.withMemory.prediction);
    return `<li><span class="exam-head">${head}<span class="exam-verdicts">${pill('带记忆 ', r.withMemory)}${pill('不带记忆 ', r.withoutMemory)}</span></span>${guess ? `<span class="rowx-desc">${inlineMd(guess)}</span>` : ''}</li>`;
  }

  /** 带记忆那次猜的要求：几条拼成一句；模型输出不像 JSON（null）就是空 */
  const guessText = (p) => (Array.isArray(p && p.demands) ? p.demands.map(String).join('；') : typeof p === 'string' ? p : '');

  const MIRROR_VERDICTS = { keep: '还做', drop: '不做了', done: '早做完了' };

  /** 「镜子」的一行：一件有数字的事实；有依据的能点开看；卡住的事还没表态时行尾是「还做 / 不做了 / 早做完了」，表过态就显示表过的态 */
  function mirrorRowHtml(m) {
    const text = String(m.text ?? '');
    const atomId = m.kind === 'waiting' ? m.atomId : m.kind === 'repeat' ? listOf(m.atomIds)[0] : '';
    const body = atomId
      ? `<button class="person-topic mirror-text" type="button" data-atom="${esc(atomId)}"><span class="person-text">${inlineMd(text)}</span><span class="chev" aria-hidden="true"></span></button>`
      : `<span class="mirror-text">${inlineMd(text)}</span>`;
    let side = '';
    if (m.kind === 'stuck') {
      side = MIRROR_VERDICTS[m.verdict]
        ? `<span class="pill">${MIRROR_VERDICTS[m.verdict]}</span>`
        : `<span class="mirror-actions">${Object.entries(MIRROR_VERDICTS).map(([v, label]) => `<button class="btn small" type="button" data-action="mirror-verdict" data-title="${esc(String(m.taskTitle ?? ''))}" data-verdict="${v}">${label}</button>`).join('')}</span>`;
    } else if (m.kind === 'repeat' && atomId) {
      side = `<button class="btn small" type="button" data-atom="${esc(atomId)}">看原话</button>`;
    }
    return `<div class="rowx"><span class="rowx-main">${body}</span>${side ? `<span class="rowx-side">${side}</span>` : ''}</div>`;
  }

  /** atomsView → 分区的 HTML，顺序是 你（怎么判断、纠正过）/ 人 / 账 / 决定 / 节奏 / 镜子；空的分区不出，没有 atomsView 就一个都不出 */
  function atomSections(view, today, section = memSection) {
    if (!view) return [];
    const principles = listOf(view.principles).filter((p) => p && p.text);
    const taste = listOf(view.taste).map((g) => ({ ...g, items: listOf(g && g.items) })).filter((g) => g.items.length);
    const named = listOf(view.people).filter(c => c?.name && !c.unconfirmed);
    const hasTopic = c => listOf(c.topics).some(t => t?.text && t.topicVerified !== false);
    const people = named.filter(hasTopic);
    const namesOnly = named.filter(c => !hasTopic(c));
    const pendingTopics = named.flatMap(c => listOf(c.topics).filter(t => t?.text && t.topicVerified === false).map(t => ({ ...t, name: c.name })));
    const pendingPeople = listOf(view.people).filter(c => c?.name && c.unconfirmed);
    const ledger = view.ledger || {};
    const waiting = listOf(ledger.waitingFor).filter((e) => e && e.what);
    const owed = listOf(ledger.owedByMe).filter((e) => e && e.what);
    const decisions = listOf(view.decisions).filter(d => d?.chosen && d.status !== 'unconfirmed');
    const pendingDecisions = listOf(view.decisions).filter(d => d?.chosen && d.status === 'unconfirmed');
    const r = view.rhythm;
    const examLine = examLineHtml(view.exam) + examCoverageHtml(view.exam?.total);
    const examRecent = listOf(view.exam && view.exam.recent).filter((x) => x);
    const legacy = view.exam?.legacyTotal;
    const versioned = view.exam && 'legacyTotal' in view.exam;
    const details = (items, title) => items.length ? `<details class="fold exam-fold"><summary>${title}</summary><ul class="exam">${items.map(x => examRowHtml(x, today)).join('')}</ul></details>` : '';
    const examDetails = details(examRecent.filter(x => !versioned || x.protocol === 'blind-v1'), '最近猜中了什么')
      + (legacy ? `<p class="note-meta">旧版回顾共 ${numOr0(legacy.corrections)} 条，带记忆命中 ${numOr0(legacy.hits)} 条，不带记忆命中 ${numOr0(legacy.base)} 条。旧方法用已知答案查找提示，不计入盲测。</p>` + details(examRecent.filter(x => !x.protocol), '查看旧版回顾') : '');
    const mirror = listOf(view.mirror).filter((m) => m && m.text);
    const out = [];
    if (view.toolUsage) out.push(toolUsageHtml(view.toolUsage, today));
    if (view.exam?.total?.dayCount) out.push(memSection('记忆盲测', '<p class="section-sub">用当时的草稿预测你后来提出的要求。这里衡量预测准不准，不代表实际交付质量。</p>' + examLine + examDetails));
    const oldExam = view.exam?.total?.dayCount ? '' : examLine + examDetails;
    if (principles.length || taste.length || view.principlesAsOf || oldExam) {
      const list = principles.length ? `<ul class="prose-list">${principles.map((p) => principleHtml(p, today)).join('')}</ul>` : '<p class="section-sub">暂时没有通过跨日核验的判断原则。</p>';
      const when = dayOf(view.principlesAsOf);
      const refresh = view.principlesAsOf || taste.length ? '<button class="btn small" type="button" data-action="you-synthesize">重新整理判断原则</button>' : '';
      out.push(section('你 · 怎么判断', list + refresh + oldExam, [principles.length + ' 条', when && principles.length ? '整理于 ' + when : ''].filter(Boolean).join(' · '), '判断原则', principles.length, '条'));
    }
    const queue = reviewQueueHtml([
      ['decision', '决定待核对', pendingDecisions, '只确认选了什么。原因和放弃项仅供核对。'],
      ['promise', '承诺待确认', listOf(ledger.unconfirmed).filter(e => e?.what), '请核对谁答应谁、完成情况和约定日期。若缺少具体称呼，可以补全后确认。'],
      ['name', '称呼待核对', pendingPeople, '只确认称呼。角色和谈话内容需要另外核实。'],
      ['topic', '话题待核对', pendingTopics, '确认或排除某次谈话的内容，不影响称呼。'],
    ], today, section);
    if (queue) out.push(queue);
    const corrections = taste.reduce((n, g) => n + g.items.length, 0);
    if (corrections) out.push(section('你 · 纠正过的', '<p class="section-sub">引号内是当时的输入，箭头后是系统推断。仅限当次的要求不用于以后交付。</p>' + tasteHtml(taste, today), `${corrections} 条`, '历史纠正', corrections, '条'));
    const pending = listOf(view.unverifiedTaste).filter(g => g?.items?.length);
    if (pending.length) out.push(`<details class="fold"><summary>待核对的旧推断和认字结果（${pending.reduce((n, g) => n + g.items.length, 0)} 条）</summary><p class="section-sub">仅供回看，不用于个人判断、交付检查或盲测。</p>${tasteHtml(pending, today)}</details>`);
    if (named.length) {
      const cards = people.length ? `<div class="people">${people.map(c => personHtml(c, today)).join('')}</div>` : '';
      const names = namesOnly.map(c => {
        const id = listOf(c.evidence)[0];
        const text = esc(c.name) + verifiedMark(c);
        return id ? `<button type="button" class="ref" data-atom="${esc(id)}">${text}</button>` : `<span class="ref">${text}</span>`;
      }).join('');
      const extra = names ? `<details class="fold names-only"><summary>仅核实称呼，暂无已核话题（${namesOnly.length} 人）</summary><div class="fold-body refs">${names}</div></details>` : '';
      out.push(section('人', cards + extra, `${people.length} 人有已核话题`, '往来人物', people.length, '人'));
    }
    if (waiting.length || owed.length) out.push(section('账', ledgerHtml({ waitingFor: waiting, owedByMe: owed }, today), '', '待办往来', waiting.length + owed.length, '项'));
    if (decisions.length) out.push(section('决定', `<div class="rows">${decisions.map((d) => decisionRowHtml(d, today)).join('')}</div>`, `${decisions.length} 条`, '已做决定', decisions.length, '条'));
    if (r && numOr0(r.activeDays) > 0) out.push(memSection('节奏', rhythmHtml(r), numOr0(r.windowDays) > 0 ? `近 ${numOr0(r.windowDays)} 天` : ''));
    if (view.shift) out.push(memSection('你 · 变化', shiftHtml(view.shift), '按月'));
    if (mirror.length) out.push(section('镜子 · 每周照一次', `<p class="section-sub">当前卡住的事、在等的答复和跨天反复提出的纠正。</p><div class="rows">${mirror.map((m) => mirrorRowHtml(m)).join('')}</div>`, '', '每周观察', mirror.length, '条'));
    return out;
  }

  /** 记忆页的一行「事」：标题、说明、下一步、从哪天开始；有分组页的整行能点开 */
  function memRowHtml(t, key, today) {
    const pill = t.status ? `<span class="pill ${t.status.tone}">${esc(t.status.text)}</span>` : '';
    const desc = `${t.desc ? `<span class="rowx-desc">${inlineMd(t.desc)}</span>` : ''}${t.next ? `<span class="rowx-desc">下一步：${inlineMd(t.next)}</span>` : ''}`;
    const metaParts = [];
    if (t.group && normTitle(t.group) !== normTitle(t.title)) metaParts.push(t.group);
    if (t.since && t.date && t.since < t.date) metaParts.push(`${dayTitle(t.since, today)}开始`);
    const meta = metaParts.length ? `<span class="rowx-meta">${esc(metaParts.join(' · '))}</span>` : '';
    const tags = t.tags.length ? `<span class="tags">${t.tags.slice(0, 5).map((x) => `<span>${esc(x)}</span>`).join('')}</span>` : '';
    const body = `<span class="rowx-main"><span class="rowx-title">${inlineMd(t.title)}</span>${desc}${meta}${tags}</span>`;
    if (!t.ref) return `<div class="rowx">${body}<span class="rowx-side no-chev">${pill}</span></div>`;
    return `<button class="rowx" type="button" data-mem="${key}">${body}<span class="rowx-side">${pill}<span class="chev" aria-hidden="true"></span></span></button>`;
  }

  /** 「记得的事」按最近有进展的那天分段，新→旧 */
  function thingsHtml(things, hidden, today) {
    const out = [];
    for (let i = 0; i < things.length;) {
      const day = things[i].date;
      const rows = [];
      for (; i < things.length && things[i].date === day; i++) rows.push(memRowHtml(things[i], `things:${i}`, today));
      out.push(`<h3 class="mem-day">${esc(day ? dayLabel(day, today) : '日子不详')}</h3><div class="rows">${rows.join('')}</div>`);
    }
    if (hidden) out.push(`<p class="section-sub">更早的 ${hidden} 组没有列在这里，接入的 AI 工具仍然查得到。</p>`);
    return out.join('');
  }

  /** 「回顾」：写过的回顾，和写新回顾的入口（没接模型就引导去设置） */
  function insightsHtml(m, today, modelOn, section) {
    const rows = m.insights.map((x) => {
      const kind = x.range === 'day' ? '一天的回顾' : '一周的回顾';
      const when = Date.parse(x.generatedAt);
      const meta = `${kind}${Number.isFinite(when) ? ` · ${whenLabel(when, today)} 写的` : ''}`;
      return `<button class="rowx" type="button" data-insight="${esc(x.file)}"><span class="rowx-main"><span class="rowx-title">${esc(x.title || kind)}</span><span class="rowx-meta">${esc(meta)}</span></span><span class="rowx-side"><span class="chev" aria-hidden="true"></span></span></button>`;
    }).join('');
    const gen = modelOn
      ? '<div class="gen-row"><button class="btn small" type="button" data-action="insight-gen" data-range="day">写今天的回顾</button><button class="btn small" type="button" data-action="insight-gen" data-range="week">写这一周的回顾</button><span class="muted">AI 会读这段时间的摘要，找出反复出现的事和没收尾的事。</span></div>'
      : '<div class="gen-row"><span class="muted">接上模型以后，AI 可以把一天或一周写成回顾。</span><a class="link" href="/?view=settings#model" data-nav="settings">设置模型</a></div>';
    return section('回顾', `${rows ? `<div class="rows">${rows}</div>` : ''}${gen}`, '', '回顾文章', m.insights.length, '篇');
  }

  /** 「技能」：存下来的做法，能复制路径 */
  function skillsHtml(m, today, section) {
    const rows = m.skills.map((k) => {
      const when = Date.parse(k.createdAt);
      const meta = Number.isFinite(when) ? `<span class="rowx-meta">${esc(whenLabel(when, today))} 存下</span>` : '';
      return `<div class="rowx"><span class="rowx-main"><span class="rowx-title">${esc(k.name || k.slug)}</span>${k.description ? `<span class="rowx-desc">${esc(k.description)}</span>` : ''}${meta}</span>`
        + `<span class="rowx-side"><button class="btn small" type="button" data-action="copy" data-copy="${esc(k.path)}">复制路径</button></span></div>`;
    }).join('');
    return section('技能', `<p class="section-sub">存下来的做法。AI 工具读到它，下次就能照着做。</p><div class="rows">${rows}</div>`, '', '已存技能', m.skills.length, '项');
  }

  /** 记忆页的 HTML，顺序是 你在推进的事 → 你（怎么判断、纠正过）/ 人 / 账 / 决定 / 节奏 / 镜子 → 记得的事 → 回顾 → 技能；空的分区不出 */
  function memoryHtml(m, { animate = false, today, modelOn = false } = {}) {
    const en = (n = 1) => (animate ? ` enter${n > 1 ? ` enter-${n}` : ''}` : '');
    const index = [];
    // 分区和索引共用同一份已经筛选过的列表，空分区没有跳转入口。
    const section = (title, inner, aside, name, value, unit) => {
      if (!value) return memSection(title, inner, aside);
      const target = 'memory-part-' + index.length;
      index.push({ target, name, value, amount: value + ' ' + unit });
      return memSection(title, inner, aside, target);
    };
    const out = [];
    if (!m.hasAny) {
      const act = modelOn ? '' : '<p class="empty-acts"><a class="btn primary" href="/?view=settings#model" data-nav="settings">设置模型</a></p>';
      out.push(`<div class="empty${en(3)}"><b>还没有记忆</b>AI 整理过一些记录以后，这里会出现它记住的事。${act}</div>`);
    }
    if (m.ongoing.length) out.push(section('你在推进的事', `<div class="rows">${m.ongoing.map((t, i) => memRowHtml(t, `ongoing:${i}`, today)).join('')}</div>`, `${m.ongoing.length} 件`, '正在推进', m.ongoing.length, '件'));
    out.push(...atomSections(m.atoms, today, section));
    if (m.things.length) out.push(section('记得的事', thingsHtml(m.things, m.hidden, today), `${m.things.length} 件`, '近期事项', m.things.length, '件'));
    out.push(insightsHtml(m, today, modelOn, section));
    if (m.skills.length) out.push(skillsHtml(m, today, section));
    const stamps = [['短摘要', m.latestSummaryAt], ['项目进度', m.progressUpdatedAt], ['判断原则', m.atoms?.principlesAsOf]];
    const updated = stamps.some(([, value]) => value !== undefined)
      ? `<span class="memory-stamps">${stamps.map(([label, value]) => {
        const ms = typeof value === 'number' ? value : Date.parse(value);
        return `<span>${label} ${Number.isFinite(ms) ? esc(whenLabel(ms, today)) : '暂无'}</span>`;
      }).join('')}</span>`
      : Number.isFinite(m.updatedAt) ? '最近更新 ' + esc(relTime(m.updatedAt, Date.now())) : '';
    if (m.hasAny && index.length) {
      const r = m.atoms?.rhythm;
      const hours = r?.activeDays > 0 ? listOf(r.hourHistogram).map(v => numOr0(v) / r.activeDays) : [];
      const chart = histogramHtml(hours, `每小时平均操作时长 · 按 ${numOr0(r?.activeDays)} 个活跃日计算`);
      index.sort((a, b) => b.value - a.value);
      out.unshift(`<div class="report memory-report${en()}">
        ${chart || index.length > 4 ? marginsHtml('02', pad2(index.length)) : ''}
        <div class="report-head"><h1>个人记忆</h1><span>${updated}</span></div>
        ${chart}
        ${rankingHtml(index, '记忆索引', index.length + ' 个分类', '按当前页数量排序 · 点击跳转')}
        <p class="access-note">已接入的助手可以按任务查询相关记忆。<a href="/?view=settings#ai" data-nav="settings">查看接入设置 ↗</a></p>
      </div>`);
    } else {
      out.unshift(
        `<h1 class="display${en()}">记忆</h1>`,
        `<p class="lead mem-lead${en(2)}">Chronicle 从每天的记录里慢慢记住的事：你怎么判断、和谁聊到哪、欠谁什么、在推进什么。接入的 AI 工具也能读到这些。</p>`,
        updated ? `<p class="mem-updated${en(2)}">${updated}</p>` : '',
      );
    }
    return `<div class="page">${out.join('')}</div>`;
  }

  /** 细节字段的值 → 一行字：数组用顿号连，对象转 JSON，空的去掉 */
  function flatText(v) {
    if (v === null || v === undefined) return '';
    if (Array.isArray(v)) return v.map(flatText).filter(Boolean).join('、');
    if (typeof v === 'object') return JSON.stringify(v);
    return String(v).trim();
  }

  /** 一条记忆（原子）的详情：类型、时间、原文、细节里非空的字段、来源、证据 */
  function atomDetailHtml(atom, today) {
    if (!atom) return '<p class="muted">这条记忆已经不在了。</p>';
    const ms = Date.parse(atom.t);
    const head = [ATOM_TYPES[atom.type] || String(atom.type || '记忆'), Number.isFinite(ms) ? whenLabel(ms, today) : ''].filter(Boolean).join(' · ');
    const rows = [['toward', atom.toward], ...Object.entries(atom.detail || {})].map(([k, v]) => {
      const table = ATOM_VALUES[k];
      const shown = table && Object.prototype.hasOwnProperty.call(table, v) ? table[v] : flatText(v);
      return [ATOM_FIELDS[k] || k, shown];
    }).filter(([, v]) => v);
    const detail = rows.length ? `<div class="md"><table><tbody>${rows.map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join('')}</tbody></table></div>` : '';
    const evidence = listOf(atom.evidence).map((x) => String(x ?? '').trim()).filter(Boolean);
    const moment = Number.isFinite(ms) && evidence.length
      ? `<p><button class="btn small" type="button" data-action="open-moment" data-at="${ms}" data-date="${esc(dayOf(atom.t))}">看那一刻的记录</button></p>`
      : '';
    return [
      `<p class="sheet-note">${esc(head)}</p>`,
      atom.unconfirmed ? `<p class="sheet-note">待核对 · ${esc(atom.reviewReason || '本人输入依据不足')}</p>` : '',
      atom.manualVerified ? `<p class="sheet-note">本人核实${atom.type === 'decide' ? '了所选事项，原因和放弃项仅供核对' : atom.type === 'person' ? '了称呼' : '了承诺'}。</p>` : '',
      atom.topicManualVerified ? '<p class="sheet-note">话题已由本人核实。</p>' : atom.detail?.topic && atom.topicVerified === false ? '<p class="sheet-note">话题待核对。</p>' : '',
      `<div class="md lead-md sheet-lead"><p>${inlineMd(atom.text)}</p></div>`,
      detail ? `<section class="sheet-section"><h3>细节</h3>${detail}</section>` : '',
      atom.source ? `<section class="sheet-section"><h3>来源</h3><p class="sheet-note">${esc(atom.source)}</p></section>` : '',
      evidence.length ? `<section class="sheet-section"><h3>证据</h3><pre class="code">${esc(evidence.join('\n'))}</pre>${moment}</section>` : '',
    ].join('');
  }

  /** 摘要文件名 → 起点毫秒：10min-<段名>.md / 6h-YYYY-MM-DDTHH.md */
  function summaryFileStartMs(name) {
    const s = String(name ?? '');
    const ten = /^10min-(.+)\.md$/.exec(s);
    if (ten) return segmentStartMs(ten[1]);
    const six = /^6h-(\d{4})-(\d{2})-(\d{2})T(\d{2})\.md$/.exec(s);
    if (six) return Date.UTC(Number(six[1]), Number(six[2]) - 1, Number(six[3]), Number(six[4]));
    return null;
  }

  /**
   * 一句话讲清这一天：亲手操作多久、主要在哪些应用；
   * 屏幕在变但没人动手（后台任务、AI 助手）的时间单独说，不混进「你做了什么」。
   */
  function describeDay({ activity, topApps, isToday }) {
    const a = activity || {};
    const active = Math.max(0, Number(a.activeMs) || 0);
    const seen = (a.buckets || []).reduce((sum, b) => sum + (Number(b && b.seenMs) || 0), 0);
    const passive = Math.max(0, seen - active);
    let apps = (a.apps || []).filter((x) => x && x.bundleId && x.activeMs > 0 && x.activeMs >= active * 0.1).slice(0, 3);
    if (!apps.length) apps = (topApps || []).filter((x) => x && x.bundleId).slice(0, 3);
    const tokens = [];
    if (active > 0) {
      const first = a.firstActiveMs;
      const last = a.lastActiveMs;
      if (isToday) tokens.push(first ? `今天从 ${hm(first)} 开始，你亲手操作了 ` : '今天你亲手操作了 ');
      else tokens.push(first && last ? `这一天从 ${hm(first)} 到 ${hm(last)}，你亲手操作了 ` : '这一天你亲手操作了 ');
      tokens.push({ strong: fmtDur(active) });
      if (apps.length) {
        tokens.push('，大部分时间在 ');
        apps.forEach((app, i) => {
          if (i) tokens.push(i === apps.length - 1 ? ' 和 ' : '、');
          tokens.push({ app: app.bundleId, name: app.appName });
        });
      }
      tokens.push('。');
    } else if (seen > 0) {
      tokens.push(isToday ? '今天你还没有亲手操作，不过屏幕记下了 ' : '这一天你没有亲手操作，不过屏幕记下了 ');
      tokens.push({ strong: fmtDur(seen) });
      tokens.push(' 的变化。');
    }
    const aside = [];
    if (active > 0 && passive >= 30 * MIN && passive >= seen * 0.25) {
      aside.push('另外有 ', { strong: fmtDur(passive) }, '，屏幕在变但你没有动手，通常是后台任务或 AI 助手在跑。');
    }
    return { tokens, aside, activeMs: active, seenMs: seen, passiveMs: passive };
  }

  /** AI 整理这一会儿卡住了的原因：模型额度用完 / 网络不通，都先停着、恢复后自动补上；没卡着返回空 */
  function analysisBlockText(a) {
    if (!a) return '';
    if (a.blocked === 'quota' || a.code === 'LLM_QUOTA') return '模型额度用完了，AI 整理先停着；额度恢复后自动补上。';
    if (a.offline) return '网络不通，AI 整理先停着，恢复后会自动补上。';
    return '';
  }

  function analysisIssue(a) {
    if (!a) return '';
    const blocked = analysisBlockText(a);
    const failed = numOr0(a.failedSummaries);
    if (failed) return blocked + `${fmtCount(failed)} 份摘要请求被模型拒绝，已暂停自动重试。可以手动重试。`;
    if (blocked) return blocked;
    if (a.skipped === 'backoff') return '尚未重试，请稍后再试。';
    if (a.skipped === 'summarizer-disabled') return '尚未启用整理，请检查模型设置。';
    const error = a.last_error || a.error || listOf(a.errors)[0];
    if (error) return `上次整理未完成，${clip(String(error), 80)}`;
    if (a.ok === false || a.skipped) return '本次未完成整理，请检查模型设置和连接。';
    return '';
  }

  function summaryIssue(r) {
    const skipped = listOf(r.skipped);
    if (!skipped.length) return r.summarized ? '' : '没有生成新摘要。';
    const reason = String(skipped[0]).split(': ').pop();
    const why = {
      paused: '模型已拒绝请求，已暂停自动重试', LLM_HTTP: '模型请求未通过，请检查配置',
      LLM_NETWORK: '网络连接失败', LLM_TIMEOUT: '请求超时', LLM_QUOTA: '模型额度用完了', empty: '没有可整理的内容',
    };
    return `${r.summarized ? `已生成 ${fmtCount(r.summarized)} 份，` : ''}${skipped.length} 份摘要未生成，${why[reason] || '请检查模型设置和连接'}。`;
  }

  /** AI 整理的排队情况（/api/analysis/status），一句人话：只有 10 分钟摘要按「段」数 */
  function backlogText(a) {
    if (!a) return '暂时读不到整理进度。';
    const issue = analysisIssue(a);
    if (issue) return issue;
    const segs = Number(a && a.pending && a.pending.summaries10) || 0;
    const rest = Math.max(0, (Number(a && a.total) || 0) - segs);
    if (segs) return `还有 ${fmtCount(segs)} 段记录等 AI 整理。`;
    if (rest) return '记录都整理好了，AI 正在更新回顾和记忆。';
    if (a.running) return '正在整理，请稍后查看。';
    return 'AI 已经整理完全部记录。';
  }

  /** 时间段内的主要应用（按亲手操作加权） */
  function appsInRange(buckets, start, end, bucketMs) {
    const weight = new Map();
    for (const b of buckets || []) {
      if (!b || !b.bundleId) continue;
      if (b.startMs + bucketMs <= start || b.startMs >= end) continue;
      weight.set(b.bundleId, (weight.get(b.bundleId) || 0) + (b.activeMs || 0) * 2 + (b.seenMs || 0));
    }
    return [...weight.entries()].sort((x, y) => y[1] - x[1]).map(([id]) => id).slice(0, 4);
  }

  /**
   * 把一天拆成章节：章节 = 6 小时回顾的时间窗（UTC 对齐，与摘要器一致），
   * 章节里是时刻：有 10 分钟摘要的段、还没整理的连续段（合成一条）、正在记录的段。
   * 返回按时间正序；界面自己决定倒着排。
   */
  function buildChapters({ dayStart, dayEnd, nowMs, segments, summaries, buckets, bucketMs }) {
    const step = bucketMs || 5 * MIN;
    const tens = (summaries || []).filter((x) => x && x.type === '10min');
    const sixes = (summaries || []).filter((x) => x && x.type === '6h' && Number.isFinite(x.startMs));
    const bySegment = new Map(tens.filter((x) => x.segment).map((x) => [x.segment, x]));
    const used = new Set();
    const items = [];
    for (const seg of segments || []) {
      if (!seg || !Number.isFinite(seg.startMs)) continue;
      const end = Number.isFinite(seg.endMs) ? seg.endMs : Math.max(seg.startMs, Math.min(nowMs, dayEnd));
      const summary = bySegment.get(seg.segment);
      if (summary) {
        used.add(summary.filename);
        items.push({ kind: 'summary', startMs: seg.startMs, endMs: end, summary, segments: [seg.segment], eventCount: seg.eventCount || 0 });
      } else {
        const live = seg.open === true || !Number.isFinite(seg.endMs);
        items.push({ kind: live ? 'live' : 'raw', startMs: seg.startMs, endMs: end, segments: [seg.segment], eventCount: seg.eventCount || 0 });
      }
    }
    for (const summary of tens) {
      if (used.has(summary.filename) || !Number.isFinite(summary.startMs)) continue;
      const end = summary.startMs + (summary.spanMs || TEN_MIN);
      if (summary.startMs >= dayEnd || end <= dayStart) continue;
      items.push({ kind: 'summary', startMs: summary.startMs, endMs: end, summary, segments: summary.segment ? [summary.segment] : [], eventCount: 0 });
    }
    items.sort((x, y) => x.startMs - y.startMs);

    const windowOf = (t) => Math.floor(t / SIX_HOURS) * SIX_HOURS;
    const windows = new Map();
    for (let ws = windowOf(dayStart); ws < dayEnd; ws += SIX_HOURS) windows.set(ws, { startMs: ws, summary: null, items: [] });
    for (const summary of sixes) {
      const w = windows.get(windowOf(summary.startMs));
      if (w && !w.summary) w.summary = summary;
    }
    for (const item of items) {
      const w = windows.get(windowOf(Math.max(item.startMs, dayStart)));
      if (!w) continue;
      const prev = w.items[w.items.length - 1];
      if (item.kind === 'raw' && prev && prev.kind === 'raw' && item.startMs - prev.endMs < 2 * MIN) {
        prev.endMs = Math.max(prev.endMs, item.endMs);
        prev.segments.push(...item.segments);
        prev.eventCount += item.eventCount;
      } else {
        w.items.push({ ...item, segments: [...item.segments] });
      }
    }
    const chapters = [];
    for (const w of windows.values()) {
      if (!w.items.length && !w.summary) continue;
      for (const item of w.items) {
        const listed = item.kind === 'summary' && Array.isArray(item.summary.applications) ? item.summary.applications.filter(Boolean) : [];
        item.apps = listed.length ? listed.slice(0, 6) : appsInRange(buckets, item.startMs, item.endMs, step);
      }
      chapters.push({ startMs: Math.max(w.startMs, dayStart), endMs: Math.min(w.startMs + SIX_HOURS, dayEnd), summary: w.summary, items: w.items });
    }
    return chapters;
  }

  const itemKey = (item) => (item.kind === 'summary' ? `s:${item.summary.filename}` : `r:${item.segments.join(',')}`);

  function itemAt(items, t) {
    let found = null;
    for (const item of items || []) if (item.startMs <= t && t < item.endMs) found = item;
    return found;
  }

  // ---------- 原始事件 → 人话 ----------

  const MOD_SYMBOLS = { command: '⌘', cmd: '⌘', control: '⌃', ctrl: '⌃', option: '⌥', alt: '⌥', shift: '⇧', fn: 'fn ' };
  const KEY_NAMES = { return: '↩', enter: '↩', delete: '⌫', backspace: '⌫', forwarddelete: '⌦', escape: 'esc', tab: '⇥', space: '空格', left: '←', right: '→', up: '↑', down: '↓' };

  function keyCombo(d) {
    const mods = (Array.isArray(d && d.modifiers) ? d.modifiers : []).map((m) => MOD_SYMBOLS[String(m).toLowerCase()] || '').join('');
    const raw = String((d && d.keyEquivalent) || '');
    const key = KEY_NAMES[raw.toLowerCase()] || (raw.length === 1 ? raw.toUpperCase() : raw);
    return `${mods}${key}`;
  }

  function targetName(t) {
    if (!t || typeof t !== 'object') return '';
    return String(t.title || t.value || t.description || '').trim();
  }

  /** 返回 {text, quote?, pre?, minor?}；null = 噪音，不显示 */
  function describeEvent(e) {
    const d = (e && e.data) || {};
    switch (e && e.type) {
      case 'window-change':
        return d.windowTitle ? { text: '窗口', quote: clip(d.windowTitle, 120) } : null;
      case 'click':
      case 'context-menu': {
        const verb = `${e.type === 'click' ? '点击' : '右键点击'}${d.target && d.target.role ? d.target.role : ''}`;
        const name = targetName(d.target);
        return name ? { text: verb, quote: clip(name, 80) } : { text: verb };
      }
      case 'text-input':
        return d.text ? { text: '输入', quote: clip(d.text, 200) } : { text: `输入了 ${d.charCount || 0} 个字` };
      case 'submit':
        return { text: '提交' };
      case 'shortcut':
        return d.keyEquivalent ? { text: `按下 ${keyCombo(d)}` } : null;
      case 'selection': {
        const picked = d.selectedText || d.text;
        if (picked) return { text: '选中', quote: clip(picked, 160) };
        const names = (Array.isArray(d.selectedItems) ? d.selectedItems : []).map(targetName).filter(Boolean);
        return names.length ? { text: '选中', quote: clip(names.join('、'), 120) } : null;
      }
      case 'drag': {
        const name = targetName(d.origin);
        return name ? { text: '拖动', quote: clip(name, 80) } : { text: '拖动' };
      }
      case 'url-change':
        return /^https?:/i.test(d.url || '') ? { text: '打开网页', quote: clip(d.url, 160) } : null;
      case 'visual-text':
        return { text: d.mode === 'diff' ? `窗口里新出现 ${d.lineCount || 0} 行字` : `认出窗口里的字（${d.lineCount || 0} 行）`, pre: String(d.text || '').slice(0, 4000) };
      case 'scroll':
        return { text: '滚动浏览', minor: true };
      default:
        return null;
    }
  }

  /** 事件里可被搜索/摘录的文字 */
  function eventText(e) {
    const d = (e && e.data) || {};
    const parts = [d.text, d.selectedText, d.value, d.url, d.windowTitle, d.title, targetName(d.target)];
    if (Array.isArray(d.windows)) parts.push(d.windows.map((w) => w && w.title).filter(Boolean).join(' · '));
    if (Array.isArray(d.selectedItems)) parts.push(d.selectedItems.map(targetName).filter(Boolean).join('、'));
    return parts.filter((p) => typeof p === 'string' && p.trim()).join(' · ');
  }

  /** 关键词附近的一小段原文 */
  function snippet(text, q, radius = 48) {
    const s = String(text ?? '').replace(/\s+/g, ' ').trim();
    const at = q ? s.toLowerCase().indexOf(String(q).toLowerCase()) : -1;
    if (at < 0) return clip(s, radius * 2);
    const start = Math.max(0, at - radius);
    const end = Math.min(s.length, at + String(q).length + radius);
    return `${start > 0 ? '…' : ''}${s.slice(start, end)}${end < s.length ? '…' : ''}`;
  }

  // ---------- 地址：只有三个页面；旧地址（菜单栏、文档里的链接）照样能用 ----------

  const VIEW_ALIASES = {
    '': ['day', ''], day: ['day', ''], today: ['day', ''], timeline: ['day', ''], history: ['day', ''], work: ['day', ''],
    memory: ['memory', ''], insights: ['memory', ''], skills: ['memory', ''],
    settings: ['settings', ''], recording: ['settings', 'recording'], permissions: ['settings', 'recording'],
    privacy: ['settings', 'privacy'], config: ['settings', 'privacy'],
    model: ['settings', 'model'], ai: ['settings', 'ai'], integrations: ['settings', 'ai'], data: ['settings', 'data'],
  };
  const SETTINGS_SECTIONS = ['recording', 'privacy', 'model', 'ai', 'data'];

  function parseRoute(loc) {
    const params = new URLSearchParams(loc.search || '');
    const hash = String(loc.hash || '').replace(/^#\/?/, '').toLowerCase();
    let view = String(params.get('view') || '').toLowerCase();
    if (!view && hash && Object.prototype.hasOwnProperty.call(VIEW_ALIASES, hash)) view = hash;
    const [name, alias] = Object.prototype.hasOwnProperty.call(VIEW_ALIASES, view) ? VIEW_ALIASES[view] : ['day', ''];
    const section = name === 'settings' && SETTINGS_SECTIONS.includes(hash) ? hash : alias;
    const date = name === 'day' && parseDateKey(params.get('date')) ? params.get('date') : '';
    const at = Number(params.get('at'));
    return { view: name, section, date, open: String(params.get('open') || ''), at: Number.isFinite(at) && at > 0 ? at : null };
  }

  function routeUrl(route, today) {
    const params = new URLSearchParams();
    if (route.view === 'memory' || route.view === 'settings') params.set('view', route.view);
    if (route.view === 'day' && route.date && route.date !== today) params.set('date', route.date);
    if (route.open) params.set('open', route.open);
    if (route.at) params.set('at', String(route.at));
    const qs = params.toString();
    return `/${qs ? `?${qs}` : ''}${route.view === 'settings' && route.section ? `#${route.section}` : ''}`;
  }

  /** 关键词高亮：先转义再包 <mark> */
  function highlight(text, q) {
    const s = String(text ?? '');
    const needle = String(q ?? '').trim().toLowerCase();
    if (!needle) return esc(s);
    const lower = s.toLowerCase();
    if (lower.length !== s.length) return esc(s);
    let out = '';
    let from = 0;
    for (let at = lower.indexOf(needle); at >= 0; at = lower.indexOf(needle, from)) {
      out += `${esc(s.slice(from, at))}<mark>${esc(s.slice(at, at + needle.length))}</mark>`;
      from = at + needle.length;
    }
    return out + esc(s.slice(from));
  }

  /**
   * 原始记录的搜索结果：只留能看见匹配的那些。搜索接口会因为前台应用名命中整条事件
   * （比如一分钟一条的「屏幕上的窗口」），这类只在 app-switch 上算数。
   * 同一应用、同一种动作、同一段匹配文字只留最新的一条。events 按新到旧排列。
   */
  function eventHits(events, q, max = 30) {
    const terms = String(q ?? '').toLowerCase().split(/\s+/).filter(Boolean);
    const has = (s) => terms.length > 0 && terms.every((w) => s.includes(w));
    const seen = new Set();
    const hits = [];
    for (const e of events || []) {
      if (hits.length >= max) break;
      const d = (e && e.data) || {};
      const text = eventText(e) || (e && e.type === 'app-switch' ? String(d.appName || d.bundleId || '') : '');
      const t = Number.isFinite(e && e.tsMs) ? e.tsMs : Date.parse(e && e.ts);
      if (!text || !Number.isFinite(t)) continue;
      const appHit = e.type === 'app-switch' && has(`${d.appName || ''} ${d.bundleId || ''}`.toLowerCase());
      if (!appHit && !has(text.toLowerCase())) continue;
      const key = `${e.type}|${d.bundleId || d.appName || ''}|${snippet(text, terms[0], 24)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push({ kind: 'event', e, t, text });
    }
    return hits;
  }

  // ---------- 波形：一天按 5 分钟铺开；窄屏把 k 个桶并成一列 ----------

  function ribbonColumns(activity, dayStart, dayEnd) {
    const step = (activity && activity.bucketMs) || 5 * MIN;
    const cols = Math.max(1, Math.round((dayEnd - dayStart) / step));
    const arr = new Array(cols).fill(null);
    for (const b of (activity && activity.buckets) || []) {
      const i = Math.floor((b.startMs - dayStart) / step);
      if (i >= 0 && i < cols) arr[i] = b;
    }
    return { step, cols, arr };
  }

  /** 高柱 = 亲手操作（越满越高），矮柱 = 开着但没动手；颜色归这一列的主角应用 */
  function ribbonBars(columns, k = 1) {
    const { step, cols, arr } = columns;
    const span = step * k;
    const bars = [];
    for (let j = 0; j * k < cols; j++) {
      let active = 0;
      let seen = 0;
      const weight = new Map();
      for (let i = j * k; i < Math.min(cols, j * k + k); i++) {
        const b = arr[i];
        if (!b) continue;
        active += b.activeMs || 0;
        seen += b.seenMs || 0;
        const id = b.bundleId || '';
        weight.set(id, (weight.get(id) || 0) + (b.activeMs || 0) * 4 + (b.seenMs || 0));
      }
      if (active <= 0 && seen <= 0) continue;
      let app = '';
      let best = -1;
      for (const [id, w] of weight) {
        if (w > best) {
          best = w;
          app = id;
        }
      }
      const a = Math.min(1, active / span);
      const height = a > 0 ? 12 + 50 * Math.pow(a, 0.6) : 4 + 8 * Math.min(1, seen / span);
      bars.push({ x: j, app, height, faint: a <= 0 });
    }
    return { count: Math.ceil(cols / k), bars };
  }

  /** 波形上方的图标：连续亲手操作最久的几段，互相不挤 */
  function pickPins(columns, { minGap = 12, max = 7, minActiveMs = 15 * MIN } = {}) {
    const runs = [];
    let cur = null;
    columns.arr.forEach((b, i) => {
      if (!b || !(b.activeMs > 0) || !b.bundleId) return;
      if (cur && cur.app === b.bundleId && i - cur.last <= 3) {
        cur.last = i;
        cur.active += b.activeMs;
      } else {
        cur = { app: b.bundleId, first: i, last: i, active: b.activeMs };
        runs.push(cur);
      }
    });
    const picked = [];
    for (const run of runs.filter((r) => r.active >= minActiveMs).sort((x, y) => y.active - x.active)) {
      const at = (run.first + run.last + 1) / 2;
      if (picked.some((p) => Math.abs(p.at - at) < minGap)) continue;
      picked.push({ app: run.app, at, active: run.active });
      if (picked.length >= max) break;
    }
    return picked.sort((x, y) => x.at - y.at);
  }

  /** 图标像素 → 最鲜明的那种颜色（按色相分桶、饱和度加权）；几乎没有彩色时返回 null */
  function vividColor(px) {
    const bins = Array.from({ length: 12 }, () => ({ w: 0, r: 0, g: 0, b: 0 }));
    let opaque = 0;
    for (let i = 0; i + 3 < px.length; i += 4) {
      if (px[i + 3] < 200) continue;
      opaque += 1;
      const r = px[i] / 255;
      const g = px[i + 1] / 255;
      const b = px[i + 2] / 255;
      const max = Math.max(r, g, b);
      const min = Math.min(r, g, b);
      const d = max - min;
      const l = (max + min) / 2;
      if (d < 0.12 || l < 0.12 || l > 0.92) continue;
      const sector = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
      const bin = bins[Math.floor(sector * 2) % 12];
      const w = d * (d / (1 - Math.abs(2 * l - 1)));
      bin.w += w;
      bin.r += r * w;
      bin.g += g * w;
      bin.b += b * w;
    }
    const top = bins.reduce((x, y) => (y.w > x.w ? y : x));
    if (!opaque || top.w < opaque * 0.04) return null;
    const r = top.r / top.w;
    const g = top.g / top.w;
    const b = top.b / top.w;
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const d = max - min || 1e-6;
    const l = (max + min) / 2;
    const s = d / (1 - Math.abs(2 * l - 1) || 1e-6);
    const sector = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
    return `hsl(${Math.round(sector * 60)} ${Math.round(clamp(s, 0.42, 0.85) * 100)}% ${Math.round(clamp(l, 0.46, 0.6) * 100)}%)`;
  }

  /* ================= 2. 测试出口；不在浏览器里就到此为止 ================= */

  globalThis.ChronicleUI = {
    hourlyMinutes, histogramHtml, rankedApps, rankingHtml, foregroundHtml,
    dateKey, parseDateKey, shiftDateKey, dayBounds, hm, hms, endLabel, fmtDur, fmtCount,
    dayTitle, dayLabel, whenLabel, relTime, partOfDay, stripTimePrefix, segmentStartMs, clip, normTitle,
    esc, stripFrontmatter, inlineMd, mdToHtml, splitSections, sectionKind, listItems, statusTone, parseTaskLine,
    splitNextStep, ongoingFrom, nextThings, summaryFileStartMs, describeDay, backlogText, appsInRange, buildChapters, itemKey, itemAt,
    keyCombo, describeEvent, eventText,
    snippet, highlight, eventHits, ribbonColumns, ribbonBars, pickPins, vividColor, parseRoute, routeUrl, atomSections, atomDetailHtml, examTodayHtml, analysisBlockText, summaryIssue, shiftHtml, lanesHtml, memoryHtml,
  };
  if (typeof document === 'undefined' || !document.getElementById('main')) return;

  /* ================= 3. 基础设施：请求、图标、提示、浮层 ================= */

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
  const main = $('#main');
  const bar = $('#bar');
  const layerRoot = $('#layer');
  const toastZone = $('#toast');
  const statusBtn = $('#status');

  const SVG = {
    left: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M12.5 4.5 7 10l5.5 5.5"/></svg>',
    right: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M7.5 4.5 13 10l-5.5 5.5"/></svg>',
    up: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4.5 12.5 10 7l5.5 5.5"/></svg>',
    down: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4.5 7.5 10 13l5.5-5.5"/></svg>',
    close: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m5.5 5.5 9 9m0-9-9 9"/></svg>',
    check: '<svg viewBox="0 0 14 14" aria-hidden="true"><path d="m3 7.4 2.6 2.6L11 4.4"/></svg>',
    search: '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.6" cy="8.6" r="5.6"/><path d="m12.8 12.8 4.2 4.2"/></svg>',
    lines: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 4.5h10M3 8h10M3 11.5h6"/></svg>',
    globe: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.8"/><path d="M2.2 8h11.6M8 2.2c2.2 2.4 2.2 9.2 0 11.6M8 2.2c-2.2 2.4-2.2 9.2 0 11.6"/></svg>',
    app: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="2.5" width="11" height="11" rx="3"/></svg>',
  };

  class ApiError extends Error {
    constructor(message, { status = 0, code = '', body = null } = {}) {
      super(message);
      this.status = status;
      this.code = code;
      this.body = body;
    }
  }

  async function api(path, { method = 'GET', body } = {}) {
    const init = { method, headers: { Accept: 'application/json' } };
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let res;
    try {
      res = await fetch(path, init);
    } catch {
      throw new ApiError('连不上 Chronicle，它可能没有在运行。', { code: 'OFFLINE' });
    }
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok || (data && data.ok === false)) {
      const listed = data && Array.isArray(data.errors) ? data.errors.join('；') : '';
      const message = (data && (data.error || listed)) || `请求没有成功（${res.status}）`;
      throw new ApiError(message, { status: res.status, code: (data && data.code) || '', body: data });
    }
    return data || {};
  }

  // ---------- 应用图标与名字 ----------

  const appNames = new Map();
  const iconMissing = new Set();
  const iconColors = new Map();
  const iconColorJobs = new Map();

  function rememberApp(id, name) {
    if (id && name && name !== id) appNames.set(id, String(name));
  }

  function nameOf(id) {
    const s = String(id ?? '');
    if (!s) return '未知应用';
    if (appNames.has(s)) return appNames.get(s);
    if (!s.includes('.')) return s;
    const last = s.split('.').filter(Boolean).pop() || s;
    return last.charAt(0).toUpperCase() + last.slice(1);
  }

  function hueOf(text) {
    let h = 0;
    for (const ch of String(text ?? '')) h = (h * 31 + ch.codePointAt(0)) % 360;
    return h;
  }

  const tintOf = (id) => `hsl(${hueOf(id)} 36% 50%)`;
  const isBundleId = (s) => s.includes('.') && BUNDLE_RE.test(s);

  function iconSrc(id) {
    const s = String(id ?? '');
    return `/api/app-icon?${isBundleId(s) ? 'bundleId' : 'app'}=${encodeURIComponent(s)}`;
  }

  function monoIcon(id, name, label) {
    const n = name || nameOf(id);
    const letter = (Array.from(n.trim())[0] || '?').toUpperCase();
    const a11y = label ? `role="img" aria-label="${esc(n)}"` : 'aria-hidden="true"';
    return `<span class="appicon mono" style="--tint:${tintOf(id || n)}" ${a11y} title="${esc(n)}">${esc(letter)}</span>`;
  }

  /** 真实应用图标；取不到时（error 监听）换成字母方块 */
  function icon(id, { name = '', label = false } = {}) {
    const s = String(id ?? '');
    const n = name || nameOf(s);
    if (!s || iconMissing.has(s)) return monoIcon(s, n, label);
    const a11y = label ? `alt="${esc(n)}"` : 'alt="" aria-hidden="true"';
    return `<img class="appicon" src="${esc(iconSrc(s))}" ${a11y} title="${esc(n)}" loading="lazy" decoding="async" data-icon="${esc(s)}">`;
  }

  document.addEventListener('error', (e) => {
    const img = e.target;
    if (!(img instanceof HTMLImageElement) || !img.classList.contains('appicon')) return;
    const id = img.dataset.icon || '';
    iconMissing.add(id);
    const tpl = document.createElement('template');
    tpl.innerHTML = monoIcon(id, nameOf(id), img.getAttribute('aria-hidden') !== 'true');
    img.replaceWith(tpl.content.firstElementChild);
  }, true);

  /** 波形的颜色取自应用图标；灰色图标用中性色，拿不到图标用字母方块的颜色 */
  function iconColor(id) {
    if (iconColors.has(id)) return Promise.resolve(iconColors.get(id));
    if (iconColorJobs.has(id)) return iconColorJobs.get(id);
    const job = new Promise((resolve) => {
      if (!id || iconMissing.has(id)) {
        resolve(id ? tintOf(id) : 'var(--ink-3)');
        return;
      }
      const img = new Image();
      img.onload = () => {
        let color = null;
        try {
          const canvas = document.createElement('canvas');
          canvas.width = 24;
          canvas.height = 24;
          const ctx = canvas.getContext('2d', { willReadFrequently: true });
          ctx.drawImage(img, 0, 0, 24, 24);
          color = vividColor(ctx.getImageData(0, 0, 24, 24).data);
        } catch {
          color = null;
        }
        resolve(color || 'var(--ink-3)');
      };
      img.onerror = () => {
        iconMissing.add(id);
        resolve(tintOf(id));
      };
      img.src = iconSrc(id);
    }).then((color) => {
      iconColors.set(id, color);
      iconColorJobs.delete(id);
      return color;
    });
    iconColorJobs.set(id, job);
    return job;
  }

  function iconStack(ids, max = 4) {
    const list = [...new Set((ids || []).filter(Boolean))];
    if (!list.length) return '<span class="icons"></span>';
    const shown = list.slice(0, max);
    const more = list.length - shown.length;
    return `<span class="icons" role="img" aria-label="${esc(list.map((id) => nameOf(id)).join('、'))}">${shown.map((id) => icon(id)).join('')}${more > 0 ? `<span class="more">+${more}</span>` : ''}</span>`;
  }

  // ---------- 提示、浮层、确认框、复制 ----------

  function toast(message, { bad = false, action = null, ms = 4200 } = {}) {
    const el = document.createElement('div');
    el.className = bad ? 'toast bad' : 'toast';
    el.innerHTML = `<span>${esc(message)}</span>${action ? `<button type="button">${esc(action.label)}</button>` : ''}`;
    if (action) {
      el.querySelector('button').addEventListener('click', () => {
        el.remove();
        action.run();
      });
    }
    toastZone.append(el);
    while (toastZone.children.length > 3) toastZone.firstElementChild.remove();
    setTimeout(() => el.remove(), action ? ms + 3000 : ms);
    return el;
  }

  const fail = (err) => toast(err && err.message ? err.message : String(err), { bad: true, ms: 6500 });

  const layers = [];
  const MODAL = new Set(['sheet', 'spot', 'dialog']);
  const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])';

  function openLayer({ cls, html, label = '', anchor = null, onDismiss = null, onClose = null }) {
    const kind = cls.split(' ')[0];
    const shade = document.createElement('div');
    shade.className = kind === 'pop' ? 'backdrop clear' : 'backdrop';
    const box = document.createElement('div');
    box.className = cls;
    box.setAttribute('role', 'dialog');
    if (MODAL.has(kind)) box.setAttribute('aria-modal', 'true');
    if (label) box.setAttribute('aria-label', label);
    box.tabIndex = -1;
    box.innerHTML = html;
    layerRoot.append(shade, box);
    const layer = { kind, shade, box, restore: document.activeElement, onDismiss, onClose };
    layers.push(layer);
    shade.addEventListener('click', () => dismiss(layer));
    if (anchor) placeNear(box, anchor);
    syncScrollLock();
    requestAnimationFrame(() => (box.querySelector('[autofocus]') || box).focus({ preventScroll: true }));
    return layer;
  }

  /** 用户主动关掉（点背景、Esc）：有自定义收尾就走收尾 */
  function dismiss(layer = layers[layers.length - 1]) {
    if (!layer) return;
    if (layer.onDismiss) layer.onDismiss(layer);
    else closeLayer(layer);
  }

  function closeLayer(layer) {
    const at = layers.indexOf(layer);
    if (at < 0) return;
    const removed = layers.splice(at).reverse();
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    for (const l of removed) {
      l.shade.remove();
      if (l.kind === 'sheet' && !reduce) {
        l.box.classList.add('closing');
        setTimeout(() => l.box.remove(), 280);
      } else {
        l.box.remove();
      }
      if (l.onClose) l.onClose(l);
    }
    syncScrollLock();
    const back = removed[removed.length - 1].restore;
    if (back && back.isConnected && typeof back.focus === 'function') back.focus({ preventScroll: true });
  }

  function closeAllLayers() {
    if (layers.length) closeLayer(layers[0]);
  }

  function syncScrollLock() {
    document.documentElement.style.overflow = layers.some((l) => MODAL.has(l.kind)) ? 'hidden' : '';
  }

  function placeNear(box, anchor) {
    const r = anchor.getBoundingClientRect();
    const w = box.offsetWidth;
    const vw = document.documentElement.clientWidth;
    box.style.top = `${Math.round(r.bottom + 8)}px`;
    box.style.left = `${Math.round(Math.min(Math.max(12, r.left + r.width / 2 - w / 2), vw - w - 12))}px`;
  }

  function trapFocus(e, box) {
    const items = $$(FOCUSABLE, box).filter((el) => el.getClientRects().length > 0);
    if (!items.length) {
      e.preventDefault();
      box.focus();
      return;
    }
    const first = items[0];
    const last = items[items.length - 1];
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === box || !box.contains(active))) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (active === last || !box.contains(active))) {
      e.preventDefault();
      first.focus();
    }
  }

  function confirmDialog({ title, body, confirm, danger = false, typed = '' }) {
    return new Promise((resolve) => {
      let answered = false;
      const layer = openLayer({
        cls: 'dialog',
        label: title,
        html: `<h3>${esc(title)}</h3><p>${esc(body)}</p>${typed ? `<input class="field" type="text" autocomplete="off" spellcheck="false" placeholder="输入「${esc(typed)}」确认" aria-label="输入「${esc(typed)}」确认" autofocus>` : ''}`
          + `<div class="acts"><button class="btn" type="button" data-answer="no"${typed ? '' : ' autofocus'}>取消</button>`
          + `<button class="btn ${danger ? 'danger' : 'primary'}" type="button" data-answer="yes"${typed ? ' disabled' : ''}>${esc(confirm)}</button></div>`,
        onClose: () => {
          if (!answered) resolve(false);
        },
      });
      const yes = $('[data-answer="yes"]', layer.box);
      const input = $('input', layer.box);
      if (input) {
        input.addEventListener('input', () => {
          yes.disabled = input.value.trim() !== typed;
        });
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && !yes.disabled) yes.click();
        });
      }
      layer.box.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-answer]');
        if (!btn) return;
        answered = true;
        closeLayer(layer);
        resolve(btn.dataset.answer === 'yes');
      });
    });
  }

  async function copyText(text) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
      document.body.append(area);
      area.select();
      let ok = false;
      try {
        ok = document.execCommand('copy');
      } catch {
        ok = false;
      }
      area.remove();
      return ok;
    }
  }

  /** 按钮转圈：执行期间禁用，结束后恢复 */
  async function busy(btn, run) {
    if (btn) {
      btn.classList.add('busy');
      btn.setAttribute('aria-busy', 'true');
    }
    try {
      return await run();
    } finally {
      if (btn) {
        btn.classList.remove('busy');
        btn.removeAttribute('aria-busy');
      }
    }
  }

  /* ================= 4. 状态与路由 ================= */

  const state = {
    today: dateKey(Date.now()),
    route: parseRoute(location),
    renderToken: 0,
    status: null,
    statusError: null,
    perms: null,
    permsAt: 0,
    analysis: null,
    model: null,
    presets: [],
    days: null,
    daysAt: 0,
    day: null,
    openChapters: new Set(),
    sheet: null,
  };

  const modelOn = () => Boolean(state.model && state.model.enabled === true && state.model.provider !== 'none');
  const isCurrent = (token) => token === state.renderToken;

  function go(route, { replace = false } = {}) {
    const url = routeUrl(route, state.today);
    if (replace) history.replaceState(null, '', url);
    else history.pushState(null, '', url);
    state.route = parseRoute(location);
    window.scrollTo(0, 0);
    render();
  }

  async function ensureModel(force = false) {
    if (state.model && !force) return state.model;
    try {
      const r = await api('/api/model/config');
      state.model = r.config || null;
      state.presets = Array.isArray(r.presets) ? r.presets : [];
    } catch {
      /* 拿不到模型信息不影响时间线 */
    }
    return state.model;
  }

  async function ensureDays(force = false) {
    if (state.days && !force && Date.now() - state.daysAt < 5 * MIN) return state.days;
    try {
      state.days = (await api('/api/days')).days || [];
      state.daysAt = Date.now();
    } catch {
      state.days = state.days || [];
    }
    return state.days;
  }

  function updateNav() {
    for (const a of $$('[data-nav]', bar)) {
      if (!a.classList.contains('brand') && a.dataset.nav === state.route.view) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    }
  }

  async function render() {
    const token = ++state.renderToken;
    closeAllLayers();
    updateNav();
    main.setAttribute('aria-busy', 'true');
    const slow = setTimeout(() => {
      if (isCurrent(token)) main.innerHTML = '<div class="page"><p class="loading">正在打开…</p></div>';
    }, 220);
    try {
      if (state.route.view === 'memory') await renderMemory(token);
      else if (state.route.view === 'settings') await renderSettings(token);
      else await renderDay(token);
    } catch (err) {
      if (isCurrent(token)) {
        main.innerHTML = errorHtml(err);
        document.title = 'Chronicle';
      }
    } finally {
      clearTimeout(slow);
      if (isCurrent(token)) main.setAttribute('aria-busy', 'false');
    }
  }

  /** 后台刷新：不清屏、不重播动画，保住滚动位置和焦点 */
  async function softRender() {
    if (layers.some((l) => l.kind !== 'sheet')) return;
    const token = ++state.renderToken;
    const y = window.scrollY;
    const focus = focusKey(document.activeElement);
    try {
      if (state.route.view === 'memory') await renderMemory(token, { quiet: true });
      else if (state.route.view === 'settings') await renderSettings(token, { quiet: true });
      else await renderDay(token, { quiet: true });
    } catch {
      return;
    }
    if (!isCurrent(token)) return;
    window.scrollTo(0, y);
    const again = focus && main.querySelector(focus);
    if (again) again.focus({ preventScroll: true });
  }

  function focusKey(el) {
    if (!el || !main.contains(el) || el === main) return '';
    if (el.id) return `#${CSS.escape(el.id)}`;
    for (const attr of ['data-open', 'data-task', 'data-setting', 'data-action']) {
      const v = el.getAttribute(attr);
      if (v) return `[${attr}="${CSS.escape(v)}"]`;
    }
    return '';
  }

  function errorHtml(err) {
    const offline = err && err.code === 'OFFLINE';
    const title = offline ? '连不上 Chronicle' : '这一页没能打开';
    const body = offline ? '后台服务没有在运行。在终端里运行 npm run daemon，或者从菜单栏打开 Chronicle。' : (err && err.message) || '出了点问题。';
    return `<div class="page"><div class="empty"><b>${esc(title)}</b>${esc(body)}<p class="empty-acts"><button class="btn" type="button" data-action="reload">再试一次</button></p></div></div>`;
  }

  /* ================= 5. 顶栏：记录状态 ================= */

  const DOT_STYLE = {
    recording: 'background:var(--ember)',
    warn: 'background:var(--ember)',
    paused: 'background:transparent;box-shadow:inset 0 0 0 2px var(--ink-3)',
    off: 'background:transparent;box-shadow:inset 0 0 0 2px var(--ink-3)',
    down: 'background:var(--rose)',
  };

  function recState() {
    if (!state.status) {
      const offline = !state.statusError || state.statusError.code === 'OFFLINE';
      return {
        key: 'down',
        text: '未连接',
        title: offline ? '连不上 Chronicle' : '记录程序没有响应',
        desc: offline
          ? '后台服务没有在运行。在终端里运行 npm run daemon，或者从菜单栏打开 Chronicle。'
          : '后台服务还在，但记录程序没有回应。它通常会在几秒内自己重启。',
      };
    }
    const s = state.status.status || {};
    const cfg = s.config || {};
    if (s.paused) return { key: 'paused', text: '已暂停', title: '已暂停', desc: '暂停期间什么都不记。准备好了就继续。' };
    if (!s.running) {
      return cfg.enabled === false
        ? { key: 'off', text: '没在记录', title: '记录已关闭', desc: '打开后，Chronicle 会在后台记下你用过的应用、窗口和网页。不存截图，不录音。' }
        : { key: 'off', text: '已停止', title: '记录程序没有运行', desc: '后台服务会自动把它重新拉起来，通常只要几秒。' };
    }
    if (state.perms && state.perms.axGranted === false) {
      return { key: 'warn', text: '需要授权', title: '正在记录，但看不清细节', desc: '还没有「辅助功能」权限，Chronicle 只知道你在用哪个应用，看不到窗口标题、网页和你点了什么。' };
    }
    const seg = s.currentSegment || {};
    const since = Date.parse(seg.startTs);
    return {
      key: 'recording',
      text: '正在记录',
      title: '正在记录',
      desc: Number.isFinite(since)
        ? `这一段从 ${hm(since)} 开始，已经记下 ${fmtCount(seg.eventCount)} 条记录。每 10 分钟存成一段。不存截图，不录音。`
        : '每 10 分钟存成一段。不存截图，不录音。',
    };
  }

  function statusPopHtml() {
    const r = recState();
    const cfg = (state.status && state.status.status && state.status.status.config) || {};
    const out = [`<h3><i class="status-dot" style="${DOT_STYLE[r.key]}" aria-hidden="true"></i>${esc(r.title)}</h3><p>${esc(r.desc)}</p>`];
    if (r.key === 'recording' || r.key === 'warn') {
      out.push('<div class="stack"><div class="row-btns"><button class="btn" type="button" data-action="pause" data-sec="3600">暂停 1 小时</button><button class="btn" type="button" data-action="pause">一直暂停</button></div></div>');
    } else if (r.key === 'paused') {
      out.push('<div class="stack"><button class="btn primary" type="button" data-action="resume">继续记录</button></div>');
    } else if (r.key === 'off' && cfg.enabled === false) {
      out.push('<div class="stack"><button class="btn primary" type="button" data-action="enable">开始记录</button></div>');
    } else if (r.key === 'down') {
      out.push('<div class="stack"><button class="btn" type="button" data-action="status-retry">再试一次</button></div>');
    }
    if (r.key === 'warn') {
      out.push('<div class="warn">打开以后，摘要会具体得多：哪份文档、哪个网页、点了哪个按钮。<br><button class="btn primary small" type="button" data-action="perm-ax">打开「辅助功能」权限</button></div>');
    }
    const a = state.analysis;
    if (state.status && modelOn() && a) {
      const pending = Number(a.total) || 0;
      const line = backlogText(a);
      const retry = pending || a.last_error ? `<div class="stack"><button class="btn small" type="button" data-action="analysis-retry">${a.failedSummaries ? '手动重试' : '现在整理'}</button></div>` : '';
      out.push(`<div class="sep"></div><p>${esc(line)}</p>${retry}`);
    }
    out.push('<div class="foot"><a class="link" href="/?view=settings#recording" data-nav="settings">记录设置</a><span class="muted">数据只在这台 Mac 上</span></div>');
    return out.join('');
  }

  function paintStatus() {
    const r = recState();
    statusBtn.dataset.state = r.key;
    $('.status-text', statusBtn).textContent = r.text;
    statusBtn.setAttribute('aria-label', `${r.title}，查看详情`);
    const pop = layers.find((l) => l.box.dataset.pop === 'status');
    if (!pop) return;
    const html = statusPopHtml();
    if (pop.html === html) return;
    const focused = pop.box.contains(document.activeElement) ? document.activeElement.getAttribute('data-action') : '';
    pop.box.innerHTML = html;
    pop.html = html;
    const again = focused && pop.box.querySelector(`[data-action="${focused}"]`);
    if (again) again.focus();
  }

  async function refreshStatus() {
    try {
      state.status = await api('/api/status');
      state.statusError = null;
    } catch (err) {
      state.status = null;
      state.statusError = err;
    }
    if (state.status && Date.now() - state.permsAt > MIN) {
      try {
        state.perms = await api('/api/permissions');
        state.permsAt = Date.now();
      } catch {
        /* 权限探测失败时沿用上次结果 */
      }
    }
    if (state.status && modelOn() && layers.some((l) => l.box.dataset.pop === 'status')) {
      state.analysis = await api('/api/analysis/status').catch(() => state.analysis);
    }
    paintStatus();
  }

  async function openStatus() {
    const layer = openLayer({
      cls: 'pop',
      label: '记录状态',
      anchor: statusBtn,
      html: statusPopHtml(),
      onClose: () => statusBtn.setAttribute('aria-expanded', 'false'),
    });
    layer.box.dataset.pop = 'status';
    statusBtn.setAttribute('aria-expanded', 'true');
    await ensureModel();
    if (modelOn()) state.analysis = await api('/api/analysis/status').catch(() => null);
    await refreshStatus();
  }

  async function afterRecordingChange() {
    await refreshStatus();
    if (state.route.view !== 'memory') softRender();
  }

  async function pause(sec) {
    try {
      await api('/api/pause', { method: 'POST', body: sec ? { durationSec: sec } : {} });
      toast(sec ? `已暂停，${hm(Date.now() + sec * 1000)} 自动继续` : '已暂停。需要时点「继续记录」。');
    } catch (err) {
      fail(err);
    }
    await afterRecordingChange();
  }

  async function resume() {
    try {
      await api('/api/resume', { method: 'POST' });
      toast('继续记录了');
    } catch (err) {
      fail(err);
    }
    await afterRecordingChange();
  }

  async function setRecording(enabled) {
    try {
      await api('/api/config', { method: 'PUT', body: { enabled } });
      toast(enabled ? '开始记录了' : '记录已关闭');
    } catch (err) {
      fail(err);
    }
    await afterRecordingChange();
  }

  async function requestAx() {
    try {
      const r = await api('/api/permissions/request', { method: 'POST', body: {} });
      if (r.axGranted) {
        toast('「辅助功能」权限已经打开了');
      } else {
        await api('/api/permissions/card', { method: 'POST', body: {} }).catch(() => null);
        toast('在「系统设置 › 隐私与安全性 › 辅助功能」里打开 Chronicle', { ms: 9000 });
      }
    } catch (err) {
      fail(err);
    }
    state.permsAt = 0;
    await afterRecordingChange();
  }

  async function requestScreen() {
    try {
      const r = await api('/api/permissions/screen', { method: 'POST', body: {} });
      toast(r.screenGranted ? '「屏幕录制」权限已经打开了' : '在「系统设置 › 隐私与安全性 › 屏幕录制」里打开 Chronicle', { ms: 9000 });
    } catch (err) {
      fail(err);
    }
    state.permsAt = 0;
    await afterRecordingChange();
  }

  async function retryAnalysis(btn) {
    await busy(btn, async () => {
      try {
        const r = await api('/api/analysis/retry', { method: 'POST', body: {} });
        const result = r.result;
        const issue = analysisIssue(result);
        if (issue) toast(issue, { bad: true });
        else if (result?.remaining > 0) toast(`还有 ${fmtCount(result.remaining)} 项待整理`);
        else if (result?.ok && result.remaining === 0) toast('整理完了');
        else toast('暂时无法确认整理结果', { bad: true });
      } catch (err) {
        fail(err);
      }
    });
    state.analysis = await api('/api/analysis/status').catch(() => state.analysis);
    paintStatus();
    softRender();
  }

  /* ================= 6. 时间线：一天 ================= */

  const RIBBON_H = 64;
  let ribbonObserver = null;
  let preferWave = false;

  const currentDate = () => (state.day && state.day.date) || state.route.date || state.today;
  const urlKeyOf = (item) => (item.kind === 'summary' ? `s:${item.summary.filename}` : `r:${item.segments[0]}`);

  function replaceRoute(patch) {
    state.route = { ...state.route, ...patch };
    history.replaceState(history.state, '', routeUrl(state.route, state.today));
  }

  function goDay(date) {
    state.openChapters.clear();
    go({ view: 'day', section: '', date: date === state.today ? '' : date, open: '', at: null });
  }

  /** 前后翻：跳到最近一个有记录的日子；往后最多到今天 */
  function neighborDay(date, dir) {
    const known = (state.days || []).map((x) => x.date).filter((x) => (dir < 0 ? x < date : x > date && x <= state.today));
    if (known.length) return known.reduce((a, b) => ((dir < 0 ? a > b : a < b) ? a : b));
    if (dir > 0) return date < state.today ? state.today : null;
    return null;
  }

  async function loadDay(date) {
    const isToday = date === state.today;
    const [overview, sums, mem] = await Promise.all([
      api(`/api/overview?date=${encodeURIComponent(date)}`),
      api(`/api/summaries?date=${encodeURIComponent(date)}`).catch(() => ({ summaries: [] })),
      isToday ? api('/api/memory').catch(() => null) : null,
    ]);
    const { start, end } = dayBounds(date);
    const activity = overview.activity || { bucketMs: 5 * MIN, buckets: [], apps: [], activeMs: 0 };
    for (const a of overview.topApps || []) rememberApp(a.bundleId, a.appName);
    for (const a of activity.apps || []) rememberApp(a.bundleId, a.appName);
    for (const b of activity.buckets || []) rememberApp(b.bundleId, b.appName);
    const summaries = (sums.summaries || []).filter((s) => Number.isFinite(s.startMs));
    const chapters = buildChapters({
      dayStart: start,
      dayEnd: end,
      nowMs: Date.now(),
      segments: overview.segments || [],
      summaries,
      buckets: activity.buckets,
      bucketMs: activity.bucketMs,
    });
    return {
      date,
      isToday,
      start,
      end,
      overview,
      activity,
      summaries,
      chapters,
      items: chapters.flatMap((c) => c.items),
      ribbon: ribbonColumns(activity, start, end),
      lanes: Array.isArray(overview.lanes) ? overview.lanes : [],
      ongoing: mem && mem.memory ? ongoingFrom(mem.memory.summaryMarkdown) : null,
      exam: mem && mem.atomsView ? mem.atomsView.exam : null,
    };
  }

  async function renderDay(token, { quiet = false } = {}) {
    const date = state.route.date || state.today;
    const [d] = await Promise.all([loadDay(date), ensureModel(), ensureDays()]);
    if (!isCurrent(token)) return;
    state.day = d;
    document.title = `${dayTitle(date, state.today)} · Chronicle`;
    main.innerHTML = dayHtml(d, !quiet);
    mountRibbon(d, !quiet);
    if (!quiet) openFromRoute(d);
  }

  function openFromRoute(d) {
    const { open, at } = state.route;
    if (!open && !at) return;
    const item = open ? findItem(d, open) : itemAt(d.items, at) || nearestItem(d.items, at);
    if (!item) {
      replaceRoute({ open: '', at: null });
      toast(open ? '没找到这一刻，它可能已经被删掉了' : '那个时间附近没有记录', { bad: true });
      return;
    }
    if (at) replaceRoute({ open: urlKeyOf(item), at: null });
    showSheet(item);
    let row = main.querySelector(`[data-open="${CSS.escape(urlKeyOf(item))}"]`);
    if (!row && !item.chapter) {
      const c = d.chapters.find((x) => x.items.includes(item));
      if (c) expandChapter(c.startMs);
      row = main.querySelector(`[data-open="${CSS.escape(urlKeyOf(item))}"]`);
    }
    if (row) {
      row.scrollIntoView({ block: 'center' });
      row.classList.add('flash');
    }
  }

  function findItem(d, key) {
    const k = String(key || '');
    if (k.startsWith('s:')) {
      const file = k.slice(2);
      const hit = d.items.find((it) => it.kind === 'summary' && it.summary.filename === file);
      if (hit) return hit;
      const c = d.chapters.find((ch) => ch.summary && ch.summary.filename === file);
      if (!c) return null;
      const apps = Array.isArray(c.summary.applications) ? c.summary.applications.filter(Boolean).slice(0, 8) : [];
      return { kind: 'summary', chapter: true, summary: c.summary, startMs: c.startMs, endMs: c.endMs, segments: [], eventCount: 0, apps };
    }
    if (k.startsWith('r:')) {
      const seg = k.slice(2);
      return d.items.find((it) => it.segments.includes(seg)) || null;
    }
    return null;
  }

  function nearestItem(items, t, within = 10 * MIN) {
    let best = null;
    let dist = Infinity;
    for (const it of items || []) {
      const gap = t < it.startMs ? it.startMs - t : t >= it.endMs ? t - it.endMs : 0;
      if (gap < dist) {
        dist = gap;
        best = it;
      }
    }
    return dist <= within ? best : null;
  }

  function dayHtml(d, animate) {
    const en = (n = 1) => (animate ? ` enter${n > 1 ? ` enter-${n}` : ''}` : '');
    const hasData = d.items.length > 0 || (d.activity.buckets || []).length > 0;
    const title = dayTitle(d.date, state.today);
    const relative = title === '今天' || title === '昨天';
    const dateLabel = relative ? dayLabel(d.date, state.today) : `星期${WEEKDAYS[parseDateKey(d.date).getDay()]}`;
    const apps = rankedApps(d.activity);
    const prev = neighborDay(d.date, -1);
    const next = neighborDay(d.date, 1);
    return `<div class="page">
      <div class="report day-report${en()}">
      ${apps.length ? marginsHtml(d.date.slice(5, 7), d.date.slice(-2)) : ''}
      <div class="day-head report-head">
        <h1>${esc(title)}</h1>
        <button class="date-btn" type="button" data-action="cal-open" aria-haspopup="dialog" aria-label="选择日期，现在是${esc(dayLabel(d.date, state.today))}">${esc(dateLabel)}${SVG.down}</button>
        <div class="day-nav">
          ${d.isToday ? '' : '<button class="btn small" type="button" data-action="day-today">回到今天</button>'}
          <button class="icon-btn" type="button" data-action="day-prev" aria-label="更早一天"${prev ? '' : ' disabled'}>${SVG.left}</button>
          <button class="icon-btn" type="button" data-action="day-next" aria-label="更晚一天"${next ? '' : ' disabled'}>${SVG.right}</button>
        </div>
      </div>
      ${histogramHtml(hourlyMinutes(d.activity.buckets), '每小时操作时长')}
      ${rankingHtml(apps, '应用排行', '共 ' + fmtDur(d.activity.activeMs), '按亲手操作时长 · 前 ' + apps.length + ' 名')}
      ${hasData ? ribbonShell(d, apps) : ''}
      </div>
      ${leadHtml(d, en(2))}
      ${d.isToday ? nextHtml(d, en(3)) : ''}
      ${d.isToday ? examTodayHtml(d.exam, en(3)) : ''}
      ${ctaHtml(d)}
      ${hasData ? chaptersHtml(d) : emptyDayHtml(d)}
    </div>`;
  }

  function tokensHtml(tokens, strongTag = 'strong') {
    return tokens.map((t) => {
      if (typeof t === 'string') return esc(t);
      if (t.strong) return `<${strongTag}>${esc(t.strong)}</${strongTag}>`;
      if (t.app) return `<span class="app-inline">${icon(t.app, { name: t.name })}${esc(t.name || nameOf(t.app))}</span>`;
      return '';
    }).join('');
  }

  function leadHtml(d, cls) {
    const story = describeDay({ activity: d.activity, topApps: d.overview.topApps, isToday: d.isToday });
    if (!story.tokens.length) return '';
    const aside = story.aside.length ? `<p class="note${cls}">${tokensHtml(story.aside, 'b')}</p>` : '';
    return `<p class="lead day-lead${cls}">${tokensHtml(story.tokens)}</p>${aside}`;
  }

  // ---------- 一天的波形 ----------

  function ribbonShell(d, apps) {
    const minutes = Math.round((d.end - d.start) / MIN);
    const initial = Math.min(minutes - 1, Math.max(0, Math.floor((defaultRibbonTime(d) - d.start) / MIN)));
    const tracks = foregroundHtml(d, apps);
    const bands = tracks && !preferWave;
    const toggle = tracks ? `<button type="button" data-action="ribbon-toggle">${bands ? '查看操作波形' : '查看应用时段'} ↗</button>` : '';
    return `<section class="ribbon" aria-label="这一天的节奏">
      <div class="chart-label">${bands ? '前台时段概览 · 编号对应上表' : '操作波形'}${toggle}</div>
      ${bands ? '' : '<div class="ribbon-icons" aria-hidden="true"></div>'}
      <div class="ribbon-wave${bands ? ' app-bands' : ''}" tabindex="0" role="slider" aria-label="时间轴：左右键移动，回车打开那一刻" aria-valuemin="0" aria-valuemax="${minutes - 1}" aria-valuenow="${initial}" aria-valuetext="${hm(d.start + initial * MIN)}">${bands ? tracks : ''}</div>
      <div class="ribbon-axis" aria-hidden="true">${axisHtml(d)}</div>
      ${lanesHtml(d)}
      ${bands ? '' : `<div class="ribbon-legend"><span><i class="tall"></i>亲手操作</span><span><i class="short"></i>开着，没动手</span><span>颜色来自当时在用的应用</span></div>`}
    </section>`;
  }

  /** 时间线双泳道：这一天哪几分钟是哪台电脑在用（多设备时才出）；本机一条、别的设备各一条，深色是有输入的 5 分钟 */
  function lanesHtml(d) {
    const lanes = listOf(d && d.lanes).filter((l) => l && Array.isArray(l.minutes));
    if (lanes.length < 2) return '';
    const rows = lanes.map((l) => {
      const cells = new Set(listOf(l.minutes).map((m) => Math.floor(Number(Array.isArray(m) ? m[0] : m) / 5)).filter((n) => Number.isFinite(n) && n >= 0 && n < 288));
      const marks = [...cells].sort((a, b) => a - b).map((n) => `<i style="left:${(n / 288) * 100}%;width:${100 / 288}%"></i>`).join('');
      return `<div class="lane"><span class="lane-name">${esc(String(l.device))}${l.self ? ' · 本机' : ''}</span><span class="lane-track">${marks}</span></div>`;
    });
    return `<div class="lanes" aria-label="这一天各台电脑在用的时间">${rows.join('')}</div>`;
  }
  function axisHtml(d) {
    const base = parseDateKey(d.date);
    const total = d.end - d.start;
    const out = [];
    for (let h = 0; h <= 24; h += 3) {
      const t = new Date(base.getFullYear(), base.getMonth(), base.getDate(), h).getTime() - d.start;
      out.push(`<span${h % 6 ? ' class="minor"' : ''} style="left:${((t / total) * 100).toFixed(3)}%">${h}:00</span>`);
    }
    return out.join('');
  }

  function ribbonSvg(d, k, animate) {
    const { count, bars } = ribbonBars(d.ribbon, k);
    const mid = RIBBON_H / 2;
    const groups = new Map();
    for (const b of bars) {
      if (!groups.has(b.app)) groups.set(b.app, []);
      const y = (mid - b.height / 2).toFixed(2);
      groups.get(b.app).push(`<rect x="${(b.x + 0.18).toFixed(2)}" y="${y}" width=".64" height="${b.height.toFixed(2)}"${b.faint ? ' opacity=".38"' : ''}/>`);
    }
    const nowX = d.isToday ? Math.max(0, Math.min(count, ((Date.now() - d.start) / (d.end - d.start)) * count)) : count;
    let track = `<rect class="track" x="0" y="${mid - 0.5}" width="${nowX.toFixed(2)}" height="1"/>`;
    if (nowX < count) track += `<rect class="track" x="${nowX.toFixed(2)}" y="${mid - 0.5}" width="${(count - nowX).toFixed(2)}" height="1" opacity=".4"/>`;
    const body = [...groups].map(([app, rects]) => `<g data-app="${esc(app)}" style="fill:${iconColors.get(app) || 'var(--ink-3)'};transition:fill .6s">${rects.join('')}</g>`).join('');
    return `<svg viewBox="0 0 ${count} ${RIBBON_H}" preserveAspectRatio="none" aria-hidden="true" focusable="false">${track}<g class="bars"${animate ? '' : ' style="animation:none;clip-path:none"'}>${body}</g></svg>`;
  }

  function mountRibbon(d, animate) {
    if (ribbonObserver) {
      ribbonObserver.disconnect();
      ribbonObserver = null;
    }
    const wave = $('.ribbon-wave', main);
    if (!wave) return;
    let lastK = 0;
    let lastWidth = 0;
    const draw = (first) => {
      const width = wave.clientWidth;
      if (!width || Math.abs(width - lastWidth) < 1) return;
      lastWidth = width;
      const k = Math.max(1, Math.ceil((2.6 * d.ribbon.cols) / width));
      if (k !== lastK) {
        lastK = k;
        const old = wave.querySelector('svg');
        if (old) old.remove();
        wave.insertAdjacentHTML('afterbegin', ribbonSvg(d, k, first && animate));
        paintRibbon(wave);
      }
      placePins(d, width);
    };
    if (!wave.classList.contains('app-bands')) {
      draw(true);
      ribbonObserver = new ResizeObserver(() => draw(false));
      ribbonObserver.observe(wave);
    }
    if (d.isToday) {
      const pct = Math.max(0, Math.min(100, ((Date.now() - d.start) / (d.end - d.start)) * 100));
      wave.insertAdjacentHTML('beforeend', `<div class="ribbon-now" style="left:${pct.toFixed(3)}%"><span>现在</span></div>`);
    }
    wireRibbon(wave, d);
  }

  function paintRibbon(wave) {
    for (const g of $$('g[data-app]', wave)) {
      const app = g.dataset.app;
      if (!app || iconColors.has(app)) continue;
      iconColor(app).then((color) => {
        g.style.fill = color;
      });
    }
  }

  function placePins(d, width) {
    const box = $('.ribbon-icons', main);
    if (!box) return;
    const perCol = width / d.ribbon.cols;
    const pins = pickPins(d.ribbon, { minGap: Math.ceil(36 / perCol), max: width < 520 ? 4 : 7 });
    box.innerHTML = pins.map((p) => `<span class="pin" style="left:${((p.at / d.ribbon.cols) * 100).toFixed(3)}%">${icon(p.app)}</span>`).join('');
  }

  function defaultRibbonTime(d) {
    if (d.isToday) return Date.now() - MIN;
    return d.activity.lastActiveMs || d.start + 12 * HOUR;
  }

  function ribbonTipHtml(d, t, bands) {
    if (bands) {
      const head = `<div class="t">${hms(t)}</div>`;
      if (d.isToday && t > Date.now()) return head + '<div class="s">还没到</div>';
      const span = d.overview.ruler.find(s => s && s.startMs <= t && t < s.endMs);
      const label = span ? '前台 · ' + (span.appName || span.bundleId || '未知应用') : '没有前台记录';
      const hint = itemAt(d.items, t) ? '<div class="go">点一下，打开这一刻</div>' : '';
      return head + `<div class="a">${esc(label)}</div>` + hint;
    }
    const step = d.ribbon.step;
    const i = Math.floor((t - d.start) / step);
    const from = d.start + i * step;
    const head = `<div class="t">${hm(from)} – ${endLabel(from + step)}</div>`;
    if (d.isToday && from > Date.now()) return `${head}<div class="s">还没到</div>`;
    const b = d.ribbon.arr[i];
    const item = itemAt(d.items, t);
    let body = '';
    if (b && b.bundleId) {
      body += `<div class="a">${icon(b.bundleId, { name: b.appName })}${esc(b.appName || nameOf(b.bundleId))}</div>`;
      body += `<div class="s">${b.activeMs > 0 ? `亲手操作 ${esc(fmtDur(b.activeMs))}` : '开着，没动手'}</div>`;
    } else {
      body += '<div class="s">没有记录</div>';
    }
    if (item && item.kind === 'summary') body += `<div class="s">${esc(clip(stripTimePrefix(item.summary.title), 40))}</div>`;
    if (item) body += '<div class="go">点一下，打开这一刻</div>';
    return head + body;
  }

  function wireRibbon(wave, d) {
    const total = d.end - d.start;
    let cursorT = null;
    const cursor = document.createElement('div');
    cursor.className = 'ribbon-cursor';
    cursor.hidden = true;
    const tip = document.createElement('div');
    tip.className = 'ribbon-tip';
    tip.hidden = true;
    wave.append(cursor, tip);
    const timeAt = (clientX) => {
      const r = wave.getBoundingClientRect();
      const x = Math.min(Math.max(clientX - r.left, 0), r.width - 0.01);
      return d.start + (x / r.width) * total;
    };
    const show = (t) => {
      cursorT = Math.min(Math.max(t, d.start), d.end - 1);
      const width = wave.clientWidth;
      const x = ((cursorT - d.start) / total) * width;
      cursor.hidden = false;
      cursor.style.left = `${x}px`;
      tip.innerHTML = ribbonTipHtml(d, cursorT, wave.classList.contains('app-bands'));
      tip.hidden = false;
      const half = tip.offsetWidth / 2;
      tip.style.left = `${Math.min(Math.max(x, half), width - half)}px`;
      wave.setAttribute('aria-valuenow', String(Math.floor((cursorT - d.start) / MIN)));
      wave.setAttribute('aria-valuetext', tip.textContent.replace(/\s+/g, ' ').trim());
    };
    const hide = () => {
      cursor.hidden = true;
      tip.hidden = true;
    };
    const openAt = (t) => {
      if (d.isToday && t > Date.now()) return;
      const item = itemAt(d.items, t) || nearestItem(d.items, t, 5 * MIN);
      if (item) openItem(item);
      else toast('这个时间没有记录');
    };
    wave.addEventListener('pointermove', (e) => show(timeAt(e.clientX)));
    wave.addEventListener('pointerleave', () => {
      if (document.activeElement !== wave) hide();
    });
    wave.addEventListener('click', (e) => openAt(timeAt(e.clientX)));
    wave.addEventListener('focus', () => show(cursorT ?? defaultRibbonTime(d)));
    wave.addEventListener('blur', hide);
    wave.addEventListener('keydown', (e) => {
      const step = e.shiftKey ? HOUR : d.ribbon.step;
      let t = cursorT ?? defaultRibbonTime(d);
      if (e.key === 'ArrowRight') t += step;
      else if (e.key === 'ArrowLeft') t -= step;
      else if (e.key === 'Home') t = d.start;
      else if (e.key === 'End') t = d.isToday ? Date.now() - MIN : d.end - 1;
      else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        openAt(t);
        return;
      } else {
        return;
      }
      e.preventDefault();
      show(t);
    });
  }

  // ---------- 接下来 ----------

  function nextHtml(d, cls) {
    const things = nextThings(d.ongoing);
    if (!things.length) return '';
    const rows = things.map((t) => `<li class="todo"><span class="suggest-dot" aria-hidden="true"></span><div class="todo-text">${esc(t.next)}<small>${esc(t.title)}${t.status ? ` · ${esc(t.status.text)}` : ''}</small></div></li>`).join('');
    return `<section class="next${cls}" aria-labelledby="next-title">
      <div class="next-head"><h2 class="section-title" id="next-title">接下来</h2><span class="muted num">${things.length} 件</span></div>
      <ul class="next-list">${rows}</ul>
    </section>`;
  }

  // ---------- 提示卡、章节、时刻 ----------

  function ctaHtml(d) {
    const cfg = state.status && state.status.status && state.status.status.config;
    if (d.isToday && cfg && cfg.enabled === false) {
      return '<section class="cta"><h3>记录已关闭</h3><p>打开后，Chronicle 会在后台记下你用过的应用、窗口和网页，每 10 分钟存成一段。不存截图，不录音。</p><button class="btn primary" type="button" data-action="enable">开始记录</button></section>';
    }
    if (state.model && !modelOn() && d.items.length) {
      return '<section class="cta"><h3>让 AI 把每 10 分钟写成一句话</h3><p>现在你看到的只是原始记录。接上一个模型（也可以是本机的 Ollama），Chronicle 会写下每一段在做什么、卡在哪里，还会慢慢记住你在推进的事。</p><a class="btn primary" href="/?view=settings#model" data-nav="settings">设置模型</a></section>';
    }
    return '';
  }

  const CHAPTER_PEEK = 6;

  function chaptersHtml(d) {
    return `<div class="chapters">${[...d.chapters].reverse().map((c) => chapterHtml(c, d)).join('')}</div>`;
  }

  function chapterHtml(c, d) {
    const six = c.summary;
    const part = partOfDay(c.startMs);
    const range = `${hm(c.startMs)} – ${endLabel(c.endMs)}${six ? ` · ${part}` : ''}`;
    const title = (six && stripTimePrefix(six.title)) || part;
    const head = six
      ? `<h2><button class="chapter-title" type="button" data-open="s:${esc(six.filename)}">${esc(title)}</button></h2>${six.description ? `<p class="chapter-desc">${esc(six.description)}</p>` : ''}`
      : `<h2 class="chapter-title">${esc(title)}</h2>`;
    const all = [...c.items].reverse();
    const folded = all.length > CHAPTER_PEEK + 2 && !state.openChapters.has(c.startMs);
    const items = (folded ? all.slice(0, CHAPTER_PEEK) : all).map((it) => momentHtml(it, d)).join('');
    const more = folded ? `<button class="moments-more" type="button" data-action="chapter-more" data-chapter="${c.startMs}">再看 ${all.length - CHAPTER_PEEK} 个时刻</button>` : '';
    return `<section class="chapter" data-chapter="${c.startMs}"><header class="chapter-head"><p class="chapter-range">${esc(range)}</p>${head}</header>${items ? `<div class="moments">${items}</div>${more}` : ''}</section>`;
  }

  /** 长章节先只露出最近的几个时刻；展开后焦点落在第一个新露出来的时刻上 */
  function expandChapter(startMs, focus = false) {
    const c = state.day && state.day.chapters.find((x) => x.startMs === startMs);
    const el = c && main.querySelector(`.chapter[data-chapter="${startMs}"]`);
    if (!el) return;
    state.openChapters.add(startMs);
    el.outerHTML = chapterHtml(c, state.day);
    const first = focus && main.querySelectorAll(`.chapter[data-chapter="${startMs}"] .moment`)[CHAPTER_PEEK];
    if (first) first.focus({ preventScroll: true });
  }

  function momentHtml(it, d) {
    const key = esc(urlKeyOf(it));
    const time = `<span class="moment-time">${hm(Math.max(it.startMs, d.start))}</span>`;
    const icons = iconStack(it.apps, 4);
    if (it.kind === 'summary') {
      const s = it.summary;
      const desc = s.description ? `<span class="moment-desc">${esc(s.description)}</span>` : '';
      return `<button class="moment" type="button" data-open="${key}">${time}<span class="moment-main"><span class="moment-title">${esc(stripTimePrefix(s.title) || '没有标题')}</span>${desc}</span>${icons}</button>`;
    }
    if (it.kind === 'live') {
      const desc = `已经记下 ${fmtCount(it.eventCount)} 条记录。${modelOn() ? '这一段结束后，AI 会把它写成一句话。' : ''}`;
      return `<button class="moment live" type="button" data-open="${key}">${time}<span class="moment-main"><span class="moment-title">正在记录</span><span class="moment-desc">${esc(desc)}</span></span>${icons}</button>`;
    }
    return `<button class="moment quiet" type="button" data-open="${key}">${time}<span class="moment-main"><span class="moment-title">${esc(`${fmtDur(it.endMs - it.startMs)}的原始记录`)}</span></span>${icons}</button>`;
  }

  function emptyDayHtml(d) {
    if (d.isToday) return '<div class="empty"><b>今天还没有记录</b>Chronicle 开着的时候，你用过的应用、窗口和网页会一段一段出现在这里。</div>';
    return '<div class="empty"><b>这一天没有记录</b>那天 Chronicle 没有在运行，或者记录已经被删掉了。</div>';
  }

  /* ================= 7. 侧边阅读页：一个时刻 ================= */

  const EVENTS_PAGE = 250;
  const eventStore = new WeakMap();

  const sheetLayer = () => layers.find((l) => l.kind === 'sheet') || null;
  const appChips = (ids) => ids.map((id) => `<span class="chip">${icon(id)}${esc(nameOf(id))}</span>`).join('');

  /** 打开一个时刻：地址里带上 open=，浏览器的返回键能关掉它 */
  function openItem(item) {
    const key = urlKeyOf(item);
    if (state.route.view === 'day' && state.route.open !== key) {
      const next = { ...state.route, open: key, at: null };
      const url = routeUrl(next, state.today);
      if (state.route.open) history.replaceState(history.state, '', url);
      else history.pushState({ sheet: true }, '', url);
      state.route = next;
    }
    showSheet(item);
  }

  /** 用户关掉侧页（关闭按钮、Esc、点背景）：地址同步回去 */
  function userCloseSheet() {
    const layer = sheetLayer();
    if (layer) closeLayer(layer);
    if (!state.route.open) return;
    if (history.state && history.state.sheet) {
      state.route = { ...state.route, open: '' };
      history.back();
    } else {
      replaceRoute({ open: '' });
    }
  }

  /** 打开侧页，已经开着就换内容 */
  function presentSheet({ html, label, item = null }) {
    let layer = sheetLayer();
    if (layer) {
      const above = layers[layers.indexOf(layer) + 1];
      if (above) closeLayer(above);
      layer.box.innerHTML = html;
      layer.box.setAttribute('aria-label', label);
      layer.box.scrollTop = 0;
      layer.box.focus({ preventScroll: true });
    } else {
      layer = openLayer({
        cls: 'sheet',
        label,
        html,
        onDismiss: userCloseSheet,
        onClose: (l) => {
          if (state.sheet && state.sheet.layer === l) state.sheet = null;
        },
      });
    }
    state.sheet = { item, layer };
    return state.sheet;
  }

  function sheetBarHtml(meta, nav = null) {
    const arrows = nav
      ? `<button class="icon-btn" type="button" data-action="sheet-newer" aria-label="更晚的一段"${nav.newer ? '' : ' disabled'}>${SVG.up}</button>`
        + `<button class="icon-btn" type="button" data-action="sheet-older" aria-label="更早的一段"${nav.older ? '' : ' disabled'}>${SVG.down}</button>`
      : '';
    return `<div class="sheet-bar"><span class="meta">${esc(meta)}</span><span class="tools">${arrows}<button class="icon-btn" type="button" data-action="sheet-close" aria-label="关闭">${SVG.close}</button></span></div>`;
  }

  function itemNeighbors(item) {
    const items = (state.day && state.day.items) || [];
    const key = urlKeyOf(item);
    const at = items.findIndex((x) => urlKeyOf(x) === key);
    return at < 0 ? null : { older: items[at - 1] || null, newer: items[at + 1] || null };
  }

  function rangeLabel(start, end) {
    return `${dayTitle(dateKey(start), state.today)} ${hm(start)} – ${endLabel(end)}`;
  }

  function showSheet(item) {
    const meta = rangeLabel(item.startMs, item.endMs);
    const body = item.kind === 'summary' ? summaryBodyHtml(item.summary, item) : rawBodyHtml(item);
    const label = item.kind === 'summary' ? stripTimePrefix(item.summary.title) || meta : `${meta} 的记录`;
    const { layer } = presentSheet({ html: `${sheetBarHtml(meta, item.chapter ? null : itemNeighbors(item))}<div class="sheet-body">${body}</div>`, label, item });
    if (item.kind !== 'summary') {
      const box = $('.events[data-events]', layer.box);
      if (box) fillEvents(box);
    }
  }

  function foldHtml(title, inner, extra = '') {
    return `<details class="fold"><summary>${esc(title)}${extra}</summary><div class="fold-body md">${inner}</div></details>`;
  }

  function summaryBodyHtml(s, item) {
    const groups = { lead: [], story: [], open: [], context: [], evidence: [], refs: [], other: [] };
    for (const sec of splitSections(s.body || '')) groups[sectionKind(sec.title)].push(sec);
    const md = (list) => list.map((sec) => mdToHtml(sec.body)).join('');
    const listed = Array.isArray(s.applications) ? s.applications.filter(Boolean) : [];
    const apps = (listed.length ? listed : item.apps || []).slice(0, 8);
    const out = [`<h2 class="sheet-title">${esc(stripTimePrefix(s.title) || '没有标题')}</h2>`];
    if (apps.length) out.push(`<div class="sheet-apps">${appChips(apps)}</div>`);
    const lead = md(groups.lead) || (s.description ? `<p>${esc(s.description)}</p>` : '');
    if (lead) out.push(`<div class="md lead-md sheet-lead">${lead}</div>`);
    out.push(nextActionsHtml(s));
    if (groups.story.length) out.push(`<section class="sheet-section"><h3>经过</h3><div class="md">${md(groups.story)}</div></section>`);
    if (groups.open.length) out.push(`<section class="sheet-section"><h3>还没做完</h3><div class="md">${md(groups.open)}</div></section>`);
    out.push(skillCardHtml(s));
    const folds = [];
    if (groups.context.length) folds.push(foldHtml('背景', md(groups.context)));
    for (const sec of groups.other) if (sec.body) folds.push(foldHtml(sec.title || '其他', mdToHtml(sec.body)));
    if (groups.evidence.length) folds.push(foldHtml('依据', md(groups.evidence)));
    if (item.segments && item.segments.length) {
      folds.push(`<details class="fold"><summary>原始记录</summary><div class="fold-body events" data-events="${esc(item.segments.join(','))}"><p class="muted">正在读取…</p></div></details>`);
    }
    if (folds.length) out.push(`<section class="sheet-section">${folds.join('')}</section>`);
    return out.join('');
  }

  function nextActionsHtml(s) {
    const list = (s.nextActions || []).filter((n) => n && n.action).slice(0, 4);
    if (!list.length) return '';
    const rows = list.map((n) => `<li class="todo"><span class="suggest-dot" aria-hidden="true"></span><div class="todo-text">${esc(n.action)}${n.reason ? `<small>${esc(clip(n.reason, 140))}</small>` : ''}</div></li>`).join('');
    return `<section class="sheet-section"><h3>AI 建议的下一步</h3><ul class="next-list">${rows}</ul></section>`;
  }

  function skillCardHtml(s) {
    const sug = s.suggestion;
    if (!sug || sug.type !== 'skill' || !sug.name) return '';
    const desc = sug.description ? `<p>${esc(clip(sug.description, 160))}</p>` : '';
    return `<section class="sheet-section"><div class="sheet-card"><h4>这件事以后可能还要做</h4><p>可以把做法存成技能「${esc(sug.name)}」，AI 工具下次照着做。</p>${desc}<button class="btn small" type="button" data-action="skill-save">存成技能</button></div></section>`;
  }

  function rawBodyHtml(item) {
    const live = item.kind === 'live';
    const apps = (item.apps || []).slice(0, 8);
    let note = '下面是记下的原始动作。接上模型后，AI 会把每 10 分钟写成一句话。';
    if (live) note = `这一段还在进行，已经记下 ${fmtCount(item.eventCount)} 条记录。${modelOn() ? '结束后 AI 会把它写成一句话。' : ''}`;
    else if (modelOn()) note = '这一段还没有摘要。可以现在整理，也可以在记录状态中查看进度。';
    let act = '';
    if (!live && modelOn()) act = '<button class="btn primary small" type="button" data-action="summarize-now">现在整理</button>';
    else if (!modelOn()) act = '<a class="btn small" href="/?view=settings#model" data-nav="settings">设置模型</a>';
    return `<h2 class="sheet-title">${live ? '正在记录' : '还没整理的记录'}</h2>`
      + `${apps.length ? `<div class="sheet-apps">${appChips(apps)}</div>` : ''}`
      + `<p class="sheet-note">${esc(note)}</p>${act ? `<div class="sheet-acts">${act}</div>` : ''}`
      + `<section class="sheet-section"><h3>记下的动作</h3><div class="events" data-events="${esc(item.segments.join(','))}"><p class="muted">正在读取…</p></div></section>`;
  }

  // ---------- 原始动作：按应用分组，连续重复的只留一条 ----------

  function eventRows(events) {
    const rows = [];
    let last = '';
    for (const e of events || []) {
      const desc = describeEvent(e);
      if (!desc) continue;
      const d = e.data || {};
      const app = d.bundleId || d.appName || '';
      rememberApp(d.bundleId, d.appName);
      const key = `${app}|${desc.text}|${desc.quote || ''}`;
      if (key === last) continue;
      last = key;
      const t = Number.isFinite(e.tsMs) ? e.tsMs : Date.parse(e.ts);
      rows.push({ t, app, appName: d.appName || '', ...desc });
    }
    return rows;
  }

  function eventsHtml(rows) {
    const groups = [];
    for (const r of rows) {
      const g = groups[groups.length - 1];
      if (g && g.app === r.app) g.rows.push(r);
      else groups.push({ app: r.app, name: r.appName, rows: [r] });
    }
    return groups.map((g) => {
      const head = `<div class="ev-app">${g.app ? icon(g.app, { name: g.name }) : ''}<span>${esc(g.name || nameOf(g.app))}</span><span class="t">${hm(g.rows[0].t)}</span></div>`;
      const rowsHtml = g.rows.map((r) => {
        const quote = r.quote ? ` <q>${esc(r.quote)}</q>` : '';
        const pre = r.pre ? `<pre>${esc(r.pre)}</pre>` : '';
        return `<div class="ev${r.minor ? ' minor' : ''}"><span class="t">${hms(r.t)}</span><div class="x">${esc(r.text)}${quote}${pre}</div></div>`;
      }).join('');
      return `<div class="ev-group">${head}${rowsHtml}</div>`;
    }).join('');
  }

  /** 段一批批读（一次 3 段），够一屏就停；「显示更多」再往后读 */
  async function fillEvents(box, more = false) {
    let st = eventStore.get(box);
    if (!st) {
      st = { segs: String(box.dataset.events || '').split(',').filter(Boolean), loaded: 0, rows: [], limit: EVENTS_PAGE, busy: false, failed: false };
      eventStore.set(box, st);
    }
    if (st.busy) return;
    if (more) st.limit += EVENTS_PAGE;
    st.busy = true;
    try {
      while (st.rows.length < st.limit && st.loaded < st.segs.length) {
        const batch = st.segs.slice(st.loaded, st.loaded + 3);
        const results = await Promise.all(batch.map((seg) => api(`/api/segment/${encodeURIComponent(seg)}/events`).catch(() => null)));
        st.loaded += batch.length;
        for (const r of results) {
          if (r && Array.isArray(r.events)) st.rows.push(...eventRows(r.events));
          else st.failed = true;
        }
      }
    } finally {
      st.busy = false;
    }
    if (!box.isConnected) return;
    const shown = st.rows.slice(0, st.limit);
    if (!shown.length) {
      box.innerHTML = `<p class="muted">${st.failed ? '没能读到这一段的记录。' : '这一段没有可以显示的动作。'}</p>`;
      return;
    }
    const more_ = st.rows.length > shown.length || st.loaded < st.segs.length;
    box.innerHTML = eventsHtml(shown) + (more_ ? `<div class="ev-more"><span>先显示到 ${hm(shown[shown.length - 1].t)}</span><button class="btn small" type="button" data-action="events-more">显示更多</button></div>` : '');
  }

  // ---------- 侧页里的动作 ----------

  function stepSheet(dir) {
    const item = state.sheet && state.sheet.item;
    const nb = item && itemNeighbors(item);
    const next = nb && (dir > 0 ? nb.newer : nb.older);
    if (next) openItem(next);
  }


  async function saveSkill(btn) {
    const s = state.sheet && state.sheet.item && state.sheet.item.summary;
    const sug = s && s.suggestion;
    if (!sug) return;
    await busy(btn, async () => {
      try {
        const description = String(sug.description || s.description || sug.name).slice(0, 2000);
        await api('/api/skills/create', { method: 'POST', body: { name: sug.name.slice(0, 80), description, file: s.filename } });
        btn.outerHTML = '<span class="added">已存成技能，在「记忆」里能看到</span>';
        toast('技能存好了');
      } catch (err) {
        if (err.code === 'SKILL_EXISTS') toast('已经有同名的技能了');
        else fail(err);
      }
    });
  }

  async function summarizeNow(btn) {
    const item = state.sheet && state.sheet.item;
    if (!item || !item.segments.length) return;
    await busy(btn, async () => {
      try {
        const r = await api('/api/summarize/run', { method: 'POST', body: item.segments.length === 1 ? { segment: item.segments[0] } : {} });
        const issue = summaryIssue(r);
        toast(issue || `本轮生成了 ${fmtCount(r.summarized)} 份摘要`, { bad: !!issue });
        if (!r.summarized) return;
        await softRender();
        const again = state.day && findItem(state.day, `r:${item.segments[0]}`);
        if (again && sheetLayer()) openItem(again);
      } catch (err) {
        fail(err);
      }
    });
  }

  /* ================= 8. 搜索 ================= */

  const EVENT_KINDS = {
    'ax-snapshot': '窗口内容', 'visible-windows': '屏幕上的窗口', 'window-change': '窗口', 'url-change': '网页',
    'text-input': '输入', selection: '选中', click: '点击', 'context-menu': '右键', 'visual-text': '窗口文字', shortcut: '快捷键',
  };
  let searchSeq = 0;

  function openSearch() {
    const open = layers.find((l) => l.kind === 'spot');
    if (open) {
      $('input', open.box).select();
      return;
    }
    const layer = openLayer({
      cls: 'spot',
      label: '搜索',
      html: `<div class="spot-input">${SVG.search}<input type="text" enterkeyhint="search" autocomplete="off" spellcheck="false" placeholder="搜索做过的事、看过的网页、打过的字" aria-label="搜索记录" role="combobox" aria-expanded="false" aria-controls="spot-list" aria-autocomplete="list" autofocus></div>`
        + '<div class="spot-results" id="spot-list" role="listbox" aria-label="搜索结果"></div>'
        + '<div class="spot-foot" aria-hidden="true"><span><kbd>↑</kbd><kbd>↓</kbd>选择</span><span><kbd>↩</kbd>打开</span><span><kbd>esc</kbd>关闭</span></div>',
    });
    layer.hits = [];
    layer.sel = -1;
    const input = $('input', layer.box);
    const list = $('.spot-results', layer.box);
    let timer = 0;
    input.addEventListener('input', () => {
      clearTimeout(timer);
      timer = setTimeout(() => runSearch(layer, input.value), 180);
    });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        selectHit(layer, layer.sel + (e.key === 'ArrowDown' ? 1 : -1));
      } else if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        if (layer.sel >= 0) pickHit(layer, layer.sel);
        else {
          clearTimeout(timer);
          runSearch(layer, input.value);
        }
      }
    });
    list.addEventListener('click', (e) => {
      const hit = e.target.closest('.hit');
      if (hit) pickHit(layer, Number(hit.dataset.hit));
    });
    list.addEventListener('pointermove', (e) => {
      const hit = e.target.closest('.hit');
      if (hit && Number(hit.dataset.hit) !== layer.sel) selectHit(layer, Number(hit.dataset.hit), false);
    });
  }

  async function runSearch(layer, raw) {
    const q = String(raw || '').trim();
    const seq = ++searchSeq;
    const input = $('input', layer.box);
    const list = $('.spot-results', layer.box);
    if (!q) {
      layer.hits = [];
      layer.sel = -1;
      list.innerHTML = '';
      list.removeAttribute('aria-busy');
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
      return;
    }
    // 第一次搜：先说一声在找；已经有结果：留着，淡一点，等新结果替换
    if (!list.querySelector('.hit')) list.innerHTML = '<p class="spot-note">正在找…</p>';
    list.setAttribute('aria-busy', 'true');
    const enc = encodeURIComponent(q);
    const [sums, evs] = await Promise.all([
      api(`/api/summaries?q=${enc}&limit=6`).catch(() => null),
      api(`/api/search?q=${enc}&limit=60`).catch(() => null),
    ]);
    if (seq !== searchSeq || !layer.box.isConnected) return;
    list.removeAttribute('aria-busy');
    const hits = [];
    for (const s of (sums && sums.summaries) || []) {
      if (Number.isFinite(s.startMs)) hits.push({ kind: 'summary', s, t: s.startMs });
    }
    hits.push(...eventHits(evs && evs.events, q, 30 - hits.length));
    layer.hits = hits;
    layer.sel = -1;
    input.setAttribute('aria-expanded', hits.length ? 'true' : 'false');
    if (!sums && !evs) {
      list.innerHTML = '<p class="spot-note">搜索没能完成，Chronicle 可能没有在运行。</p>';
      return;
    }
    if (!hits.length) {
      list.innerHTML = `<p class="spot-note">没有找到「${esc(q)}」</p>`;
      return;
    }
    const moments = hits.filter((h) => h.kind === 'summary');
    const events = hits.filter((h) => h.kind === 'event');
    let html = '';
    if (moments.length) html += `<p class="spot-group" role="presentation">AI 整理的时刻</p>${moments.map((h) => hitHtml(h, hits.indexOf(h), q)).join('')}`;
    if (events.length) html += `<p class="spot-group" role="presentation">原始记录</p>${events.map((h) => hitHtml(h, hits.indexOf(h), q)).join('')}`;
    list.innerHTML = html;
    selectHit(layer, 0, false);
  }

  function hitHtml(h, i, q) {
    const open = `<button class="hit" type="button" role="option" id="hit-${i}" data-hit="${i}" aria-selected="false" tabindex="-1">`;
    if (h.kind === 'summary') {
      const s = h.s;
      // 摘要正文命中、一句话描述没命中时，从正文里截出命中的那一段
      const ql = String(q).toLowerCase();
      const plain = stripFrontmatter(String(s.body || '')).replace(/^#+\s.*$/gm, ' ').replace(/^\s*[-+]\s+/gm, '').replace(/[*`>]/g, '');
      const body = s.description && (s.description.toLowerCase().includes(ql) || !plain.toLowerCase().includes(ql)) ? s.description : plain;
      const kind = s.type === '6h' ? '6 小时回顾' : '10 分钟';
      return `${open}<span class="hit-moment-glyph">${SVG.lines}</span><span><span class="ht">${highlight(stripTimePrefix(s.title) || '没有标题', q)}</span><span class="hs">${highlight(snippet(body, q, 40), q)}</span><span class="hm">${esc(whenLabel(h.t, state.today))} · ${kind}</span></span></button>`;
    }
    const d = h.e.data || {};
    const app = d.bundleId || d.appName || '';
    rememberApp(d.bundleId, d.appName);
    const what = EVENT_KINDS[h.e.type] || '记录';
    return `${open}${app ? icon(app, { name: d.appName }) : `<span class="hit-moment-glyph">${SVG.app}</span>`}<span><span class="ht">${esc(d.appName || nameOf(app))} · ${esc(what)}</span><span class="hs">${highlight(snippet(h.text, q, 40), q)}</span><span class="hm">${esc(whenLabel(h.t, state.today))}</span></span></button>`;
  }

  function selectHit(layer, i, scroll = true) {
    const els = $$('.hit', layer.box);
    const input = $('input', layer.box);
    if (!els.length) return;
    const n = Math.max(0, Math.min(els.length - 1, i));
    for (const el of els) el.setAttribute('aria-selected', String(Number(el.dataset.hit) === n));
    const el = els.find((x) => Number(x.dataset.hit) === n);
    input.setAttribute('aria-activedescendant', el.id);
    if (scroll) el.scrollIntoView({ block: 'nearest' });
    layer.sel = n;
  }

  function pickHit(layer, i) {
    const hit = layer.hits[i];
    if (!hit) return;
    closeLayer(layer);
    if (hit.kind === 'summary') openMoment(dateKey(hit.t), `s:${hit.s.filename}`);
    else openMomentAt(dateKey(hit.t), hit.t);
  }

  const dayRoute = (date, extra) => ({ view: 'day', section: '', date: date === state.today ? '' : date, open: '', at: null, ...extra });

  function openMoment(date, key) {
    const item = state.route.view === 'day' && state.day && state.day.date === date ? findItem(state.day, key) : null;
    if (item) openItem(item);
    else go(dayRoute(date, { open: key }));
  }

  function openMomentAt(date, t) {
    const d = state.route.view === 'day' && state.day && state.day.date === date ? state.day : null;
    const item = d && (itemAt(d.items, t) || nearestItem(d.items, t));
    if (item) openItem(item);
    else go(dayRoute(date, { at: t }));
  }

  /* ================= 9. 日历 ================= */

  function openCalendar(anchor) {
    const cur = parseDateKey(currentDate());
    const layer = openLayer({ cls: 'pop cal', label: '选择日期', anchor: null, html: '' });
    layer.month = new Date(cur.getFullYear(), cur.getMonth(), 1);
    paintCalendar(layer);
    placeNear(layer.box, anchor);
    layer.box.addEventListener('click', (e) => {
      const nav = e.target.closest('[data-cal]');
      if (nav) {
        layer.month = new Date(layer.month.getFullYear(), layer.month.getMonth() + Number(nav.dataset.cal), 1);
        paintCalendar(layer);
        const again = $(`[data-cal="${nav.dataset.cal}"]:not([disabled])`, layer.box);
        (again || layer.box).focus();
        return;
      }
      const day = e.target.closest('[data-date]');
      if (day) {
        closeLayer(layer);
        goDay(day.dataset.date);
      }
    });
    layer.box.addEventListener('keydown', (e) => {
      const btn = e.target.closest('[data-date]');
      const delta = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key];
      if (!btn || !delta) return;
      e.preventDefault();
      const key = shiftDateKey(btn.dataset.date, delta);
      if (key > state.today) return;
      const target = parseDateKey(key);
      if (target.getMonth() !== layer.month.getMonth() || target.getFullYear() !== layer.month.getFullYear()) {
        layer.month = new Date(target.getFullYear(), target.getMonth(), 1);
        paintCalendar(layer);
      }
      const el = $(`[data-date="${key}"]`, layer.box);
      if (el) el.focus();
    });
    ensureDays().then(() => {
      if (!layer.box.isConnected) return;
      const focused = document.activeElement && layer.box.contains(document.activeElement) ? document.activeElement.dataset.date : '';
      paintCalendar(layer);
      const el = focused && $(`[data-date="${focused}"]`, layer.box);
      if (el) el.focus();
    });
  }

  function paintCalendar(layer) {
    const y = layer.month.getFullYear();
    const m = layer.month.getMonth();
    const has = new Set((state.days || []).filter((x) => x.segments > 0).map((x) => x.date));
    const sel = currentDate();
    const today = parseDateKey(state.today);
    const cells = [];
    for (let i = (new Date(y, m, 1).getDay() + 6) % 7; i > 0; i--) cells.push('<span></span>');
    const count = new Date(y, m + 1, 0).getDate();
    for (let dd = 1; dd <= count; dd++) {
      const key = dateKey(new Date(y, m, dd));
      const cls = ['cal-day', has.has(key) ? 'has' : '', key === state.today ? 'today' : '', key === sel ? 'sel' : ''].filter(Boolean).join(' ');
      const attrs = [
        `aria-label="${m + 1}月${dd}日${has.has(key) ? '，有记录' : ''}"`,
        key === sel ? 'aria-pressed="true" autofocus' : '',
        key === state.today ? 'aria-current="date"' : '',
        key > state.today ? 'disabled' : '',
      ].filter(Boolean).join(' ');
      cells.push(`<button class="${cls}" type="button" data-date="${key}" ${attrs}>${dd}</button>`);
    }
    const canNext = y < today.getFullYear() || (y === today.getFullYear() && m < today.getMonth());
    layer.box.innerHTML = `<div class="cal-head"><button class="icon-btn" type="button" data-cal="-1" aria-label="上个月">${SVG.left}</button><b>${y}年${m + 1}月</b>`
      + `<button class="icon-btn" type="button" data-cal="1" aria-label="下个月"${canNext ? '' : ' disabled'}>${SVG.right}</button></div>`
      + `<div class="cal-grid">${['一', '二', '三', '四', '五', '六', '日'].map((w) => `<span class="wd" aria-hidden="true">${w}</span>`).join('')}${cells.join('')}</div>`
      + '<div class="foot"><span class="muted">带小点的日子有记录</span><button class="link" type="button" data-date-today>今天</button></div>';
    $('[data-date-today]', layer.box).addEventListener('click', () => {
      closeLayer(layer);
      goDay(state.today);
    });
  }

  /* ================= 10. 记忆 ================= */

  const MEM_FIELDS = [['learnings', '学到的'], ['failures', '卡住的地方'], ['preferences', '这件事的要求（从回顾中归纳）']];
  const proseList = (items, soft = false) => `<ul class="prose-list${soft ? ' soft' : ''}">${items.map((x) => `<li>${inlineMd(x)}</li>`).join('')}</ul>`;

  /** 摘要里的一条任务 → 记得的事里对应的任务组 */
  function findGroup(groups, t) {
    const title = normTitle(t.title);
    const group = normTitle(t.group);
    const loose = (n) => n && title && (n.includes(title) || title.includes(n));
    return groups.find((g) => group && normTitle(g.title) === group)
      || groups.find((g) => title && normTitle(g.title) === title)
      || groups.find((g) => g.tasks.some((k) => normTitle(k.title) === title))
      || groups.find((g) => g.tasks.some((k) => loose(normTitle(k.title))))
      || null;
  }

  /** 记得的每件事，最近有进展的在前；点开看它所在的整组 */
  function memoryThings(groups) {
    const things = [];
    for (const g of groups) {
      for (const k of g.tasks) {
        things.push({
          title: k.title, desc: '', next: '', group: g.title, status: taskStatus(k), tags: k.keywords || [],
          date: parseDateKey(k.date) ? k.date : '', since: parseDateKey(k.since) ? k.since : '', ref: g,
        });
      }
    }
    return things.sort((a, b) => b.date.localeCompare(a.date));
  }

  async function renderMemory(token, { quiet = false } = {}) {
    const [mem, ins, sk] = await Promise.all([
      api('/api/memory'),
      api('/api/insights').catch(() => ({ insights: [] })),
      api('/api/skills').catch(() => ({ skills: [] })),
      ensureModel(),
    ]);
    if (!isCurrent(token)) return;
    const m = mem.memory || {};
    const groups = (mem.groups || []).map((g) => ({ ...g, tasks: g.tasks || [] }));
    state.memory = {
      updatedAt: Date.parse(m.updatedAt || ''),
      progressUpdatedAt: m.progressUpdatedAt,
      latestSummaryAt: m.latestSummaryAt,
      hasAny: Boolean(m.hasSummary || m.hasMemory) || Boolean(mem.atomsView && mem.atomsView.count > 0),
      ongoing: ongoingFrom(m.summaryMarkdown).map((t) => ({ ...t, ref: findGroup(groups, t) })),
      things: memoryThings(groups),
      hidden: Math.max(0, (Number(m.groupCount) || 0) - groups.length),
      insights: (ins.insights || []).slice().sort((a, b) => String(b.generatedAt).localeCompare(String(a.generatedAt))),
      skills: sk.skills || [],
      atoms: mem.atomsView || null,
    };
    document.title = '记忆 · Chronicle';
    const expanded = new Set(quiet ? $$('details[data-review-group][open]', main).map(d => d.dataset.reviewGroup) : []);
    const names = new Map(quiet ? $$('[data-review-who]', main).map(el => [el.closest('.review-row').dataset.reviewKey, el.value]) : []);
    main.innerHTML = memoryHtml(state.memory, { animate: !quiet, today: state.today, modelOn: modelOn() });
    for (const fold of $$('details[data-review-group]', main)) fold.open = expanded.has(fold.dataset.reviewGroup);
    for (const el of $$('[data-review-who]', main)) el.value = names.get(el.closest('.review-row').dataset.reviewKey) || '';
  }

  function openMemoryRow(key) {
    const [list, at] = String(key).split(':');
    const m = state.memory;
    const rows = m && (list === 'ongoing' ? m.ongoing : list === 'things' ? m.things : null);
    const t = rows && rows[Number(at)];
    if (!t || !t.ref) return;
    const dates = t.ref.tasks.map((k) => k.date).filter((x) => parseDateKey(x)).sort();
    const meta = dates.length ? `记忆 · 最近一次在 ${dayTitle(dates[dates.length - 1], state.today)}` : '记忆';
    presentSheet({ html: `${sheetBarHtml(meta)}<div class="sheet-body">${memoryGroupHtml(t.ref, t)}</div>`, label: t.ref.title });
  }

  /** 「11月20日 – 11月28日」；只有一天就只写那天 */
  function memSpan(task) {
    const date = parseDateKey(task.date) ? task.date : '';
    const since = parseDateKey(task.since) ? task.since : '';
    if (!date) return '';
    return since && since < date ? `${dayTitle(since, state.today)} – ${dayTitle(date, state.today)}` : dayTitle(date, state.today);
  }

  function taskStatus(task) {
    if (task.dropped) return { tone: 'quiet', text: '已放弃' };
    return task.hasCompletionEvidence === false ? { tone: 'amber', text: '完成情况待核对' } : statusTone(task.outcome);
  }

  function memoryGroupHtml(g, t) {
    const out = [`<h2 class="sheet-title">${esc(g.title)}</h2>`];
    if (t.desc) out.push(`<div class="md lead-md sheet-lead"><p>${inlineMd(t.desc)}</p></div>`);
    if (g.scope) out.push(`<p class="sheet-note">${esc(g.scope)}</p>`);
    for (const task of g.tasks) {
      const status = taskStatus(task);
      const pill = status ? ` <span class="pill ${status.tone}">${esc(status.text)}</span>` : '';
      const parts = [`<h3 class="mem-task-title">${esc(task.title)}${pill}</h3>`];
      const span = memSpan(task);
      if (span) parts.push(`<p class="mem-when">${esc(span)}</p>`);
      if (task.waiting) parts.push(`<p class="sheet-note">${esc(task.waiting)}</p>`);
      const tags = task.keywords || [];
      if (tags.length) parts.push(`<div class="tags">${tags.map((x) => `<span>${esc(x)}</span>`).join('')}</div>`);
      for (const [field, label] of MEM_FIELDS) {
        const items = task[field] || [];
        if (items.length) parts.push(`<h4 class="mem-field">${label}</h4>${proseList(items, true)}`);
      }
      parts.push(memRefsHtml((task.references || []).join('；')));
      if (task.evidence) parts.push(foldHtml('依据', `<p>${inlineMd(task.evidence)}</p>`));
      out.push(`<section class="sheet-section mem-task">${parts.join('')}</section>`);
    }
    return out.join('');
  }

  /** 记忆引用的摘要文件 → 可以点开的时刻 */
  function memRefsHtml(text) {
    const seen = new Set();
    const links = [];
    for (const raw of String(text || '').split(/[；;,，\s]+/)) {
      const file = raw.trim();
      const t = summaryFileStartMs(file);
      if (!Number.isFinite(t) || seen.has(file)) continue;
      seen.add(file);
      const href = routeUrl(dayRoute(dateKey(t), { open: `s:${file}` }), state.today);
      links.push({ t, html: `<a class="ref" href="${esc(href)}" data-nav="day">${esc(whenLabel(t, state.today))}${file.startsWith('6h-') ? ' 的回顾' : ''}</a>` });
    }
    if (!links.length) return '';
    links.sort((a, b) => b.t - a.t);
    return `<h4 class="mem-field">相关的时刻</h4><div class="refs">${links.slice(0, 12).map((x) => x.html).join('')}</div>`;
  }

  async function openInsight(file) {
    const x = state.memory && state.memory.insights.find((i) => i.file === file);
    const kind = x && x.range === 'day' ? '一天的回顾' : '一周的回顾';
    const sheet = presentSheet({ html: `${sheetBarHtml(kind)}<div class="sheet-body"><p class="muted">正在读取…</p></div>`, label: (x && x.title) || kind });
    let html;
    try {
      const ins = (await api(`/api/insights/${encodeURIComponent(file)}`)).insight || {};
      html = `<h2 class="sheet-title">${esc(ins.title || kind)}</h2><div class="md sheet-lead">${mdToHtml(ins.markdown || '')}</div>`;
    } catch (err) {
      html = `<p class="muted">${esc(err.message)}</p>`;
    }
    if (state.sheet === sheet) $('.sheet-body', sheet.layer.box).innerHTML = html;
  }

  /** 镜子里对卡住的事表个态：还做 / 不做了 / 早做完了；不确认，告诉服务端后悄悄重画 */
  async function mirrorVerdict(btn) {
    try {
      await busy(btn, () => api('/api/memory/feedback', { method: 'POST', body: { action: 'task', title: btn.dataset.title, verdict: btn.dataset.verdict } }));
      await softRender();
    } catch (err) {
      fail(err);
    }
  }

  /** 「不对」：确认后告诉服务端否认这条记忆，然后悄悄重画记忆页 */
  async function denyAtom(btn) {
    const yes = await confirmDialog({ title: '这条记忆不对？', body: '否认后不再出现。', confirm: '否认', danger: true });
    if (!yes) return;
    try {
      await busy(btn, () => api('/api/memory/feedback', { method: 'POST', body: { action: 'deny', ids: [btn.dataset.atom] } }));
      await softRender();
    } catch (err) {
      fail(err);
    }
  }

  /** 只提交所点的那条记录。保留展开的分组，方便接着核对。 */
  async function reviewAtom(btn) {
    const action = btn.dataset.feedback;
    const row = btn.closest('.review-row');
    const reviewKey = row?.dataset.reviewKey;
    if (!reviewKey) return toast('这条记录缺少核对依据，请刷新后再试。', { bad: true });
    const input = $('[data-review-who]', row);
    const body = { action, ids: [btn.dataset.atom], reviewKey };
    if (action === 'verify' && input) {
      body.who = input.value.trim();
      if (!body.who || body.who.length > 40) {
        input.focus();
        return toast('请填写具体称呼，最多 40 字。', { bad: true });
      }
    }
    const dismiss = action === 'deny' || action === 'dismiss-topic';
    if (dismiss && !await confirmDialog({
      title: action === 'dismiss-topic' ? '排除这条话题？' : '排除这条记忆？',
      body: action === 'dismiss-topic' ? '这条话题将被移除，已核实的称呼会保留。' : '排除后这条记忆不再出现。原始记录会保留。',
      confirm: '排除', danger: true,
    })) return;
    const actions = $$('[data-feedback], [data-review-who]', row);
    for (const el of actions) el.disabled = true;
    try {
      const r = await busy(btn, () => api('/api/memory/feedback', { method: 'POST', body }));
      if (r.error || (action !== 'deny' && !r.reviewed)) throw new Error(r.error || '核对结果未保存，请刷新后再试。');
      toast(dismiss ? '已排除这一条' : '已核实这一条');
      if (state.route.view === 'memory') await softRender();
    } catch (err) {
      if (err.status === 409) toast('这条记录已变化，操作未保存。请刷新后重新核对。', {
        bad: true, action: { label: '刷新', run: () => softRender() },
      });
      else fail(err);
    } finally {
      for (const el of actions) el.disabled = false;
    }
  }

  /** 重新整理「怎么判断」 */
  async function synthesizeYou(btn) {
    try {
      const r = await busy(btn, () => api('/api/memory/you', { method: 'POST' }));
      if (r?.skipped === 'no-valid-principles') toast('这次没有通过核验的规则，已保留原结果。');
      else if (r && r.skipped) toast(r.skipped === 'disabled' ? '模型没接上，整理不了' : '新信号还不够，暂时不重整', { bad: r.skipped === 'disabled' });
      else toast(`「怎么判断」重新整理好了：${Array.isArray(r?.principles) ? r.principles.length : 0} 条`);
      await softRender();
    } catch (err) {
      fail(err);
    }
  }

  /** 点一条记忆 → 侧页里看它的依据 */
  async function openAtom(id) {
    if (!id) return;
    const sheet = presentSheet({ html: `${sheetBarHtml('记忆的依据')}<div class="sheet-body"><p class="muted">正在读取…</p></div>`, label: '记忆的依据' });
    let html;
    try {
      html = atomDetailHtml((await api(`/api/memory/atom?id=${encodeURIComponent(id)}`)).atom, state.today);
    } catch (err) {
      html = `<p class="muted">${esc(err.message)}</p>`;
    }
    if (state.sheet === sheet) $('.sheet-body', sheet.layer.box).innerHTML = html;
  }

  async function generateInsight(btn) {
    const range = btn.dataset.range === 'day' ? 'day' : 'week';
    await busy(btn, async () => {
      try {
        const r = await api('/api/insights/generate', { method: 'POST', body: { range } });
        toast(r.skipped ? '这段时间没有新内容，回顾还是最新的' : '回顾写好了');
        await softRender();
        if (r.insight && r.insight.file) openInsight(r.insight.file);
      } catch (err) {
        if (err.body && err.body.queued) toast('模型暂时连不上，已经排队，恢复后自动补上', { ms: 6500 });
        else if (err.code === 'NO_SUMMARIES') toast(range === 'day' ? '今天还没有整理好的记录，晚点再写' : '这一周还没有整理好的记录', { bad: true });
        else fail(err);
      }
    });
  }

  /* ================= 11. 设置 ================= */

  const RETENTION_CHOICES = [[0, '永远保留'], [7, '保留 7 天'], [30, '保留 30 天'], [90, '保留 90 天'], [180, '保留半年'], [365, '保留一年']];
  const CLIENT_HINTS = { cli: '在终端里运行这一行', json: '把这段合并进它的配置文件', toml: '把这段加到配置文件末尾' };
  const EFFORT_LABELS = { '': '自动', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高' };
  const SETTINGS_NAV = [['recording', '记录'], ['privacy', '隐私'], ['model', 'AI 整理'], ['ai', '接入 AI 工具'], ['data', '数据']];

  async function renderSettings(token, { quiet = false } = {}) {
    const [cfg, integ, observed] = await Promise.all([
      api('/api/config').then((r) => r.config || null).catch(() => null),
      api('/api/integrations').catch(() => null),
      api('/api/observed').catch(() => null),
      ensureModel(true),
      api('/api/permissions').then((p) => {
        state.perms = p;
        state.permsAt = Date.now();
      }).catch(() => {}),
      api('/api/analysis/status').then((a) => {
        state.analysis = a;
      }).catch(() => {}),
    ]);
    if (!isCurrent(token)) return;
    state.config = cfg;
    state.integrations = integ;
    state.observed = observed;
    for (const a of (observed && observed.apps) || []) rememberApp(a.bundleId, a.appName);
    document.title = '设置 · Chronicle';
    const page = $('.settings', main);
    if (quiet && page) {
      const group = $('#recording', page);
      if (group) group.outerHTML = recordingGroupHtml();
      return;
    }
    state.modelDraft = null;
    main.innerHTML = settingsHtml(!quiet);
    if (!quiet && state.route.section) scrollToSection(state.route.section, false);
  }

  function scrollToSection(id, smooth = true) {
    const el = id && document.getElementById(id);
    if (!el) return;
    const reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollIntoView({ behavior: smooth && !reduce ? 'smooth' : 'auto', block: 'start' });
  }

  /** label / desc 传进来的是已经转义好的 HTML */
  function rowHtml({ label, desc = '', side = '', cls = '' }) {
    return `<div class="row${cls ? ` ${cls}` : ''}"><div class="row-main"><div class="row-label">${label}</div>${desc ? `<div class="row-desc">${desc}</div>` : ''}</div>${side ? `<div class="row-side">${side}</div>` : ''}</div>`;
  }

  function switchHtml(key, on, label, attr = 'data-setting') {
    return `<label class="switch"><input type="checkbox" role="switch" ${attr}="${esc(key)}"${on ? ' checked' : ''} aria-label="${esc(label)}"><span></span></label>`;
  }

  const okMark = (text) => `<span class="ok-mark">${SVG.check}${esc(text)}</span>`;

  function settingsHtml(animate) {
    const en = (n = 1) => (animate ? ` enter${n > 1 ? ` enter-${n}` : ''}` : '');
    const nav = SETTINGS_NAV.map(([id, label]) => `<a href="/?view=settings#${id}" data-nav="settings">${label}</a>`).join('');
    return `<div class="page settings"><h1 class="display${en()}">设置</h1>`
      + `<p class="lead set-intro${en(2)}">Chronicle 能看到什么、交给谁读、留多久，都在这里决定。所有记录只存在这台 Mac 上。</p>`
      + `<nav class="set-nav${en(2)}" aria-label="设置分区">${nav}</nav>`
      + `${recordingGroupHtml()}${privacyGroupHtml()}${modelGroupHtml()}${aiGroupHtml()}${dataGroupHtml()}</div>`;
  }

  function recordingGroupHtml() {
    const cfg = state.config || {};
    const r = recState();
    const live = r.key === 'recording' || r.key === 'warn';
    let now = '';
    if (live) now = '<button class="btn small" type="button" data-action="pause" data-sec="3600">暂停 1 小时</button>';
    else if (r.key === 'paused') now = '<button class="btn primary small" type="button" data-action="resume">继续记录</button>';
    const perms = state.perms || {};
    const ax = perms.axGranted === true ? okMark('已打开') : '<button class="btn primary small" type="button" data-action="perm-ax">打开</button>';
    const screen = perms.screenGranted === true ? okMark('已打开') : '<button class="btn small" type="button" data-action="perm-screen">打开</button>';
    return `<section class="set-group" id="recording"><h2>记录</h2>`
      + '<p class="section-sub">在后台记下你用过的应用、窗口和网页，每 10 分钟存成一段。不存截图，不录音。</p>'
      + `<div class="card">${rowHtml({ label: '在后台记录', desc: '关掉以后什么都不记，已经记下的不受影响。', side: switchHtml('enabled', cfg.enabled !== false, '在后台记录') })}`
      + `${rowHtml({ label: esc(r.title), desc: esc(r.desc), side: now })}</div>`
      + `<div class="card">${rowHtml({ label: '辅助功能', desc: '让 Chronicle 看清窗口标题、网页和你点了什么。没有它，只知道你在用哪个应用。', side: ax })}`
      + `${rowHtml({ label: '屏幕录制', desc: '微信、终端这类应用不让 Chronicle 直接读字。有了它，Chronicle 会截下你正在用的那个窗口，在这台 Mac 上认出上面的字；图片用完就丢。', side: screen })}</div>`
      + '</section>';
  }

  function privacyGroupHtml() {
    const cfg = state.config;
    if (!cfg) return '<section class="set-group" id="privacy"><h2>隐私</h2><p class="section-sub">还没有配置文件。先在终端里运行一次 npm run setup。</p></section>';
    const p = cfg.privacy || {};
    const toggles = [
      ['includeURLs', cfg.includeURLs !== false, '记录网址', '浏览器里打开的网页地址。'],
      ['privacy.redactURLQuery', p.redactURLQuery !== false, '去掉网址里的参数', '问号后面的部分常带着搜索词和登录信息。建议打开。'],
      ['includeContent', cfg.includeContent !== false, '记录窗口里的文字', '窗口里能读到的文字和你输入的内容。摘要会具体得多。'],
      ['autoOCR', cfg.autoOCR !== false, '截图认出读不到的字', '有些应用不让 Chronicle 直接读字，比如微信和终端。打开后，会截下你正在用的那个窗口，在这台 Mac 上认出上面的字，只留文字，图片不存。需要「屏幕录制」权限。'],
      ['includeFocusedElement', cfg.includeFocusedElement !== false, '记录正在操作的控件', '比如按钮和输入框的名字。'],
      ['privacy.safariPrivateDetection', p.safariPrivateDetection !== 'off', '识别 Safari 无痕窗口', 'Safari 不会直接说哪个窗口是无痕的，Chronicle 靠窗口特征认。关掉后可能会记下无痕窗口。'],
      ['privacy.excludeSafariURLs', p.excludeSafariURLs === true, '不记 Safari 的网址', '只记 Safari 的窗口标题，不记地址。'],
    ];
    const allow = (cfg.allowlist || []).length;
    return `<section class="set-group" id="privacy"><h2>隐私</h2>`
      + '<p class="section-sub">输入密码的时候，什么都不读也不写。其余的由你决定。</p>'
      + `<div class="card">${toggles.map(([key, on, label, desc]) => rowHtml({ label: esc(label), desc: esc(desc), side: switchHtml(key, on, label) })).join('')}</div>`
      + rulesCardHtml('blocklist')
      + `<details class="fold set-fold"${allow ? ' open' : ''}><summary>只记录指定的应用${allow ? `<small>${allow} 条</small>` : '<small>高级</small>'}</summary><div class="fold-body">${rulesCardHtml('allowlist')}</div></details>`
      + '</section>';
  }

  function globToRe(glob) {
    return new RegExp(`^${String(glob).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');
  }

  function ruleHtml(list, r, i) {
    let glyph = `<span class="rule-glyph">${SVG.globe}</span>`;
    let name = `网址里有 ${r.value.replace(/^\*+|\*+$/g, '')}`;
    if (r.scope === 'app' && !/[*?]/.test(r.value)) {
      glyph = icon(r.value);
      name = nameOf(r.value);
    } else if (r.scope === 'app') {
      const re = globToRe(r.value);
      const known = [...appNames].find(([id]) => re.test(id));
      glyph = known ? icon(known[0]) : `<span class="rule-glyph">${SVG.app}</span>`;
      name = known ? `${known[1]} 等应用` : '一组应用';
    }
    return `<div class="rule">${glyph}<div class="rule-main"><div class="rule-name">${esc(name)}</div><div class="rule-val">${esc(r.value)}</div></div>`
      + `<button class="icon-btn" type="button" data-action="rule-remove" data-list="${list}" data-i="${i}" aria-label="移除：${esc(name)}">${SVG.close}</button></div>`;
  }

  function rulesCardHtml(list) {
    const rules = (state.config && state.config[list]) || [];
    const block = list === 'blocklist';
    const title = block ? '不记录的应用和网站' : '只记录这些应用';
    const desc = block ? '用这些应用、或者打开这些网址的时候，Chronicle 什么都不记。' : '列表里有东西时，只记录这些应用；网址规则可以单独放行某个网站。';
    const empty = block ? '还没有。' : '没有设置，所有应用都会记录。';
    const items = rules.length ? rules.map((r, i) => ruleHtml(list, r, i)).join('') : `<p class="rule-empty">${empty}</p>`;
    return `<div class="card" data-rules="${list}">${rowHtml({ label: esc(title), desc: esc(desc), cls: 'stack' })}${items}`
      + `<div class="adder"><input class="field" type="text" data-adder="${list}" placeholder="应用 ID 或网址，比如 com.apple.Notes、bank.com" aria-label="${esc(title)}：输入应用 ID 或网址" autocomplete="off" spellcheck="false">`
      + `<select class="field scope" data-adder-scope="${list}" aria-label="规则类型"><option value="app">应用</option><option value="url">网址</option></select>`
      + `<button class="btn small" type="button" data-action="rule-add" data-list="${list}">添加</button>`
      + `<button class="btn plain small" type="button" data-action="rule-pick" data-list="${list}">从用过的里选…</button></div></div>`;
  }

  /** 输入框里的东西更像应用 ID 还是网址 */
  function guessScope(text) {
    const s = String(text || '').trim();
    if (!s || appNames.has(s)) return 'app';
    if (/[/:]/.test(s)) return 'url';
    return /^(com|org|net|io|dev|app|me|cn|co|ai|de|jp|uk|us|tv)\.[A-Za-z0-9-]+\.[A-Za-z0-9.*-]+$/i.test(s) ? 'app' : 'url';
  }

  async function saveConfig(patch, message = '已保存', { quiet = false } = {}) {
    try {
      const r = await api('/api/config', { method: 'PUT', body: patch });
      state.config = r.config || state.config;
      if (!quiet) toast(r.applied ? `${message}，马上生效` : message);
      return true;
    } catch (err) {
      fail(err);
      return false;
    }
  }

  function repaintRules(list) {
    const card = $(`[data-rules="${list}"]`, main);
    if (card) card.outerHTML = rulesCardHtml(list);
  }

  async function addRule(list, rule) {
    const rules = ((state.config && state.config[list]) || []).slice();
    if (rules.some((r) => r.scope === rule.scope && r.value === rule.value)) {
      toast('已经在列表里了');
      return;
    }
    rules.push(rule);
    if (await saveConfig({ [list]: rules }, '已添加')) repaintRules(list);
  }

  async function addRuleFromInput(list) {
    const card = $(`[data-rules="${list}"]`, main);
    const input = card && $('input[data-adder]', card);
    const value = input ? input.value.trim() : '';
    if (!value) {
      if (input) input.focus();
      return;
    }
    const scopeSel = $('select[data-adder-scope]', card);
    const scope = scopeSel ? scopeSel.value : guessScope(value);
    await addRule(list, { scope, value: scope === 'url' && !/[*?]/.test(value) ? `*${value}*` : value });
    // 卡片重画过了：焦点留在新输入框里，方便接着加
    const again = $(`input[data-adder="${list}"]`, main);
    if (again && document.activeElement === document.body) again.focus();
  }

  async function removeRule(list, i) {
    const rules = ((state.config && state.config[list]) || []).slice();
    const [gone] = rules.splice(i, 1);
    if (!gone) return;
    if (!(await saveConfig({ [list]: rules }, '', { quiet: true }))) return;
    repaintRules(list);
    toast('已移除', { action: { label: '撤销', run: () => addRule(list, gone) } });
  }

  function openRulePicker(btn) {
    const list = btn.dataset.list;
    const rules = (state.config && state.config[list]) || [];
    const has = (scope, value) => rules.some((r) => r.scope === scope && r.value === value);
    const apps = ((state.observed && state.observed.apps) || []).filter((a) => a.bundleId && !has('app', a.bundleId));
    const domains = ((state.observed && state.observed.domains) || []).filter((d) => d.domain && !has('url', d.domain));
    const appRows = apps.map((a) => `<button class="rule" type="button" data-pick-scope="app" data-pick="${esc(a.bundleId)}">${icon(a.bundleId, { name: a.appName })}<span class="rule-main"><span class="rule-name">${esc(a.appName)}</span><span class="rule-val">${esc(a.bundleId)}</span></span></button>`).join('');
    const siteRows = domains.map((d) => `<button class="rule" type="button" data-pick-scope="url" data-pick="${esc(d.domain)}"><span class="rule-glyph">${SVG.globe}</span><span class="rule-main"><span class="rule-name">${esc(d.domain)}</span><span class="rule-val">网站</span></span></button>`).join('');
    const body = appRows || siteRows
      ? `<div class="picker">${appRows}${siteRows}</div>`
      : '<p>最近的记录里没有别的应用了。</p>';
    const layer = openLayer({ cls: 'pop pick', label: '最近用过的应用和网站', anchor: btn, html: `<h3>最近用过的</h3>${body}` });
    layer.box.addEventListener('click', (e) => {
      const pick = e.target.closest('[data-pick]');
      if (!pick) return;
      closeLayer(layer);
      addRule(list, { scope: pick.dataset.pickScope, value: pick.dataset.pick });
    });
  }

  async function onSettingChange(input) {
    const key = input.dataset.setting;
    const on = input.checked;
    if (key === 'enabled') {
      await setRecording(on);
      return;
    }
    let patch = { [key]: on };
    if (key.startsWith('privacy.')) {
      const field = key.slice('privacy.'.length);
      const value = field === 'safariPrivateDetection' ? (on ? 'heuristic' : 'off') : on;
      patch = { privacy: { ...((state.config && state.config.privacy) || {}), [field]: value } };
    }
    input.disabled = true;
    const ok = await saveConfig(patch);
    input.disabled = false;
    if (!ok) input.checked = !on;
  }

  async function onRetentionChange(select) {
    const days = Number(select.value) || 0;
    const section = (state.config && state.config.maintenance) || {};
    const prev = Number(section.retentionDays) || 0;
    if (days > 0 && (prev === 0 || days < prev)) {
      const yes = await confirmDialog({
        title: `只保留最近 ${days} 天？`,
        body: '更早的原始记录和它们的摘要会在下一次检查时删除（每 6 小时一次），删了就找不回来。记忆不受影响。',
        confirm: '确定',
        danger: true,
      });
      if (!yes) {
        select.value = String(prev);
        return;
      }
    }
    if (!(await saveConfig({ maintenance: { ...section, retentionDays: days } }, days ? `已改成保留 ${days} 天` : '已改成永远保留'))) select.value = String(prev);
  }

  // ---------- AI 整理 ----------

  function modelDraft() {
    if (!state.modelDraft && state.model) {
      const m = state.model;
      state.modelDraft = { preset: m.preset, model: m.model, baseUrl: m.baseUrl, reasoningEffort: m.reasoningEffort || '' };
    }
    return state.modelDraft;
  }

  function modelStatusText() {
    const m = state.model;
    const a = state.analysis;
    if (!modelOn()) return m && !m.hasKey && !m.keyOptional ? '先选一个服务商，填上 API Key。' : '打开以后，每 10 分钟写成一句话，每 6 小时写一段回顾。';
    if (!a) return '每 10 分钟写成一句话，每 6 小时写一段回顾。';
    return backlogText(a);
  }

  function modelGroupHtml() {
    const m = state.model;
    const head = '<h2>AI 整理</h2><p class="section-sub">发给模型的只有文字记录，没有截图。可以用你自己的 API Key，也可以用本机的 Ollama，数据不出这台 Mac。</p>';
    if (!m) return `<section class="set-group" id="model">${head}<div class="card"><p class="rule-empty">读不到模型设置。</p></div></section>`;
    const a = state.analysis;
    const retry = modelOn() && a && (Number(a.total) || a.last_error) ? `<button class="btn small" type="button" data-action="analysis-retry">${a.failedSummaries ? '手动重试' : '现在整理'}</button>` : '';
    return `<section class="set-group" id="model">${head}`
      + `<div class="card">${rowHtml({ label: '用 AI 整理记录', desc: esc(modelStatusText()), side: `${retry}${switchHtml('enabled', m.enabled === true, '用 AI 整理记录', 'data-model')}` })}</div>`
      + `<div class="card"><form class="form" id="model-form" novalidate>${modelFormHtml()}</form></div></section>`;
  }

  function modelFormHtml() {
    const m = state.model;
    const d = modelDraft();
    const presets = state.presets.length ? state.presets : [{ id: m.preset, label: m.presetLabel || m.preset, models: m.presetModels || [], keyOptional: m.keyOptional, note: m.presetNote }];
    const p = presets.find((x) => x.id === d.preset) || { models: [], keyOptional: false, note: '' };
    const providers = presets.map((x) => `<button class="provider" type="button" role="radio" aria-checked="${x.id === d.preset}" data-preset="${esc(x.id)}">${esc(x.label)}</button>`).join('');
    const models = [...new Set([...(p.models || []), d.model].filter(Boolean))];
    const effort = m.capabilities && m.capabilities.reasoningEffort;
    const effortField = effort && effort.supported && d.model === m.model
      ? `<label>推理强度<select class="field" name="reasoningEffort">${effort.values.map((v) => `<option value="${esc(v)}"${v === d.reasoningEffort ? ' selected' : ''}>${esc(EFFORT_LABELS[v] || v)}${v === effort.recommended ? '（推荐）' : ''}</option>`).join('')}</select><span class="hint">${esc(effort.note || '')}</span></label>`
      : '';
    const modelField = `<label>模型<input class="field" name="model" value="${esc(d.model)}" list="model-options" autocomplete="off" spellcheck="false" required><datalist id="model-options">${models.map((x) => `<option value="${esc(x)}"></option>`).join('')}</datalist></label>`;
    let keyHint = p.keyOptional ? '本机模型可以不填。' : '只存在这台 Mac 上，之后不会再显示出来。';
    if (m.hasKey) keyHint = m.keySource === 'env' ? `已经从环境变量 ${m.apiKeyEnv} 读到。在这里填了就改用这里的。` : '已经保存过。留空就不改。';
    return `<div class="providers" role="radiogroup" aria-label="服务商">${providers}</div>${p.note ? `<p class="hint">${esc(p.note)}</p>` : ''}`
      + (effortField ? `<div class="two">${modelField}${effortField}</div>` : modelField)
      + `<label>API Key<input class="field" name="key" type="password" autocomplete="off" spellcheck="false" placeholder="${m.hasKey ? '已保存' : '粘贴 API Key'}"><span class="hint">${esc(keyHint)}</span></label>`
      + `<label>接口地址<input class="field" name="baseUrl" value="${esc(d.baseUrl)}" inputmode="url" autocomplete="off" spellcheck="false" required><span class="hint">OpenAI 兼容的接口，形如 https://api.example.com/v1</span></label>`
      + '<div class="form-acts"><button class="btn primary" type="submit">保存</button><button class="btn" type="button" data-action="model-test">测试连接</button><span class="test-line" role="status"></span></div>';
  }

  /** 重画模型区，保住正在填的 Key */
  function repaintModel() {
    const group = $('#model', main);
    if (!group) return;
    const typed = $('#model-form [name="key"]', main);
    const key = typed ? typed.value : '';
    group.outerHTML = modelGroupHtml();
    const again = $('#model-form [name="key"]', main);
    if (again && key) again.value = key;
  }

  function pickPreset(id) {
    const p = state.presets.find((x) => x.id === id);
    const d = modelDraft();
    if (!p || !d || d.preset === id) return;
    const form = $('#model-form', main);
    const key = form ? $('[name="key"]', form).value : '';
    state.modelDraft = { preset: id, model: p.model || '', baseUrl: p.baseUrl || '', reasoningEffort: '' };
    if (form) {
      form.innerHTML = modelFormHtml();
      $('[name="key"]', form).value = key;
      const checked = $(`[data-preset="${CSS.escape(id)}"]`, form);
      if (checked) checked.focus();
    }
  }

  function modelFormValues(form) {
    const fd = new FormData(form);
    const body = { preset: modelDraft().preset, model: String(fd.get('model') || '').trim(), baseUrl: String(fd.get('baseUrl') || '').trim() };
    if (fd.has('reasoningEffort')) body.reasoningEffort = String(fd.get('reasoningEffort'));
    const key = String(fd.get('key') || '').trim();
    if (key) body.key = key;
    return body;
  }

  async function saveModel(form) {
    const body = modelFormValues(form);
    await busy($('button[type="submit"]', form), async () => {
      try {
        const r = await api('/api/model/config', { method: 'PUT', body });
        state.model = r.config;
        state.modelDraft = null;
        const typed = $('[name="key"]', form);
        if (typed) typed.value = '';
        repaintModel();
        const canTurnOn = !modelOn() && (state.model.hasKey || state.model.keyOptional);
        toast('模型设置已保存', canTurnOn ? { action: { label: '打开 AI 整理', run: () => setModelEnabled(true) } } : {});
      } catch (err) {
        fail(err);
      }
    });
  }

  async function testModel(btn) {
    const form = btn.closest('form');
    const line = $('.test-line', form);
    line.className = 'test-line';
    line.textContent = '正在测试…';
    await busy(btn, async () => {
      try {
        const t = (await api('/api/model/test', { method: 'POST', body: modelFormValues(form) })).test || {};
        line.className = t.ok ? 'test-line ok' : 'test-line bad';
        line.textContent = t.ok ? `连接正常，${(Number(t.latencyMs || 0) / 1000).toFixed(1)} 秒有回应` : `没连上：${clip(t.error || '没有回应', 120)}`;
      } catch (err) {
        line.className = 'test-line bad';
        line.textContent = err.message;
      }
    });
  }

  async function setModelEnabled(on) {
    try {
      state.model = (await api('/api/model/config', { method: 'PUT', body: { enabled: on } })).config;
      if (on) state.analysis = await api('/api/analysis/status').catch(() => state.analysis);
      toast(on ? 'AI 整理已打开' : 'AI 整理已关闭');
    } catch (err) {
      fail(err);
    }
    repaintModel();
  }

  async function onModelSwitch(input) {
    const m = state.model || {};
    if (input.checked && !m.hasKey && !m.keyOptional) {
      input.checked = false;
      toast('先填上 API Key，保存以后再打开');
      const key = $('#model-form [name="key"]', main);
      if (key) key.focus();
      return;
    }
    input.disabled = true;
    await setModelEnabled(input.checked);
  }

  // ---------- 接入 AI 工具、数据 ----------

  function aiGroupHtml() {
    const head = '<h2>接入 AI 工具</h2><p class="section-sub">默认提供 recall（唤起记忆）和 review（检查成果）。助手可以在开始任务时查找相关记忆，交付前检查草稿。检查时会将任务背景、草稿和相关记忆发送给你配置的模型服务。</p>';
    const integ = state.integrations;
    if (!integ) return `<section class="set-group" id="ai">${head}<div class="card"><p class="rule-empty">读不到接入信息。</p></div></section>`;
    const clients = (integ.tools || []).map((t) => `<div class="client"><div class="client-head">${icon(t.iconApp || t.label, { name: t.label })}<div><b>${esc(t.label)}</b><p>${esc(CLIENT_HINTS[t.kind] || '')}</p></div>`
      + `<button class="btn small" type="button" data-action="copy" data-copy-from="snip-${esc(t.id)}">复制</button></div>`
      + `<pre class="code" id="snip-${esc(t.id)}">${esc(t.snippet)}</pre>${t.path ? `<p class="path">${esc(t.path)}</p>` : ''}</div>`).join('');
    const cmd = integ.installer && integ.installer.command;
    const all = cmd
      ? `<div class="card">${rowHtml({ label: '一次接好全部', desc: '在终端里运行这一行，会把上面每个工具的配置都写好。写之前会先备份原来的文件。', side: '<button class="btn small" type="button" data-action="copy" data-copy-from="snip-installer">复制命令</button>' })}<div class="client-code"><pre class="code" id="snip-installer">${esc(cmd)}</pre></div></div>`
      : '';
    return `<section class="set-group" id="ai">${head}<div class="card">${clients}</div>${all}</section>`;
  }

  function dataGroupHtml() {
    const cfg = state.config || {};
    const days = Number((cfg.maintenance || {}).retentionDays) || 0;
    const choices = RETENTION_CHOICES.some(([n]) => n === days) ? RETENTION_CHOICES : [...RETENTION_CHOICES, [days, `保留 ${days} 天`]].sort((a, b) => a[0] - b[0]);
    const home = state.integrations && state.integrations.home;
    const where = home ? rowHtml({ label: '存放位置', desc: `<span class="mono">${esc(home)}</span>`, side: `<button class="btn small" type="button" data-action="copy" data-copy="${esc(home)}">复制路径</button>` }) : '';
    const select = `<select class="field" data-setting-select="retentionDays" aria-label="旧记录保留多久">${choices.map(([n, label]) => `<option value="${n}"${n === days ? ' selected' : ''}>${esc(label)}</option>`).join('')}</select>`;
    return '<section class="set-group" id="data"><h2>数据</h2><p class="section-sub">所有记录都是这台 Mac 上的普通文件。删掉就没了。</p>'
      + `<div class="card">${where}${rowHtml({ label: '旧记录保留多久', desc: '每 6 小时检查一次。只删原始记录和它们的摘要，记忆保留。', side: select })}</div>`
      + `<div class="card danger-zone">${rowHtml({ label: '清空全部记录', desc: '删除所有原始记录和 AI 摘要。设置、记忆和技能都保留。不能撤销。', side: '<button class="btn danger small" type="button" data-action="clear-history">清空…</button>' })}</div>`
      + '</section>';
  }

  async function clearAll() {
    const yes = await confirmDialog({
      title: '清空全部记录？',
      body: '所有原始记录和 AI 摘要都会被删除，找不回来。设置、记忆和技能会保留。',
      confirm: '清空',
      danger: true,
      typed: '清空',
    });
    if (!yes) return;
    try {
      const r = await api('/api/history', { method: 'DELETE' });
      toast(`已删除 ${fmtCount(r.removedSegments)} 段记录和 ${fmtCount(r.removedSummaries)} 份摘要`);
      state.day = null;
      await ensureDays(true);
    } catch (err) {
      fail(err);
    }
  }

  async function copyFrom(btn) {
    const source = btn.dataset.copyFrom ? document.getElementById(btn.dataset.copyFrom) : null;
    const text = btn.dataset.copy ?? (source ? source.textContent : '');
    if (!text) return;
    const ok = await copyText(text);
    toast(ok ? '已复制' : '没能复制，请手动选中后复制', { bad: !ok });
  }

  /* ================= 12. 事件与启动 ================= */

  const ACTIONS = {
    'status-open': () => openStatus(),
    'search-open': () => openSearch(),
    'cal-open': (btn) => openCalendar(btn),
    'day-prev': () => {
      const date = neighborDay(currentDate(), -1);
      if (date) goDay(date);
    },
    'day-next': () => {
      const date = neighborDay(currentDate(), 1);
      if (date) goDay(date);
    },
    'day-today': () => goDay(state.today),
    'mem-jump': (btn) => {
      const part = document.getElementById(btn.getAttribute('aria-controls'));
      if (!part) return;
      part.focus({ preventScroll: true });
      part.scrollIntoView({ block: 'start' });
    },
    'ribbon-toggle': (btn) => {
      preferWave = !preferWave;
      const d = state.day;
      btn.closest('.ribbon').outerHTML = ribbonShell(d, rankedApps(d.activity));
      mountRibbon(d, false);
      $('[data-action="ribbon-toggle"]', main)?.focus({ preventScroll: true });
    },
    'chapter-more': (btn) => expandChapter(Number(btn.dataset.chapter), true),
    enable: () => setRecording(true),
    pause: (btn) => pause(Number(btn.dataset.sec) || 0),
    resume: () => resume(),
    'status-retry': () => refreshStatus(),
    'perm-ax': () => requestAx(),
    'perm-screen': () => requestScreen(),
    'analysis-retry': (btn) => retryAnalysis(btn),
    reload: () => render(),
    'sheet-close': () => userCloseSheet(),
    // 从一条记忆点回原始事件的那一毫秒：关掉侧页，跳到那一天的记录并打开那一刻
    'open-moment': (btn) => {
      const at = Number(btn.dataset.at);
      userCloseSheet();
      if (!Number.isFinite(at)) return;
      state.openChapters.clear();
      go({ view: 'day', section: '', date: btn.dataset.date === state.today ? '' : String(btn.dataset.date || ''), open: '', at });
    },
    'sheet-newer': () => stepSheet(1),
    'sheet-older': () => stepSheet(-1),
    'skill-save': (btn) => saveSkill(btn),
    'summarize-now': (btn) => summarizeNow(btn),
    'events-more': (btn) => {
      const box = btn.closest('.events');
      if (box) busy(btn, () => fillEvents(box, true));
    },
    'insight-gen': (btn) => generateInsight(btn),
    'atom-deny': (btn) => denyAtom(btn),
    'atom-review': (btn) => reviewAtom(btn),
    'you-synthesize': (btn) => synthesizeYou(btn),
    copy: (btn) => copyFrom(btn),
    'mirror-verdict': (btn) => mirrorVerdict(btn),
    'rule-add': (btn) => addRuleFromInput(btn.dataset.list),
    'rule-pick': (btn) => openRulePicker(btn),
    'rule-remove': (btn) => removeRule(btn.dataset.list, Number(btn.dataset.i)),
    'model-test': (btn) => testModel(btn),
    'clear-history': () => clearAll(),
  };

  document.addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button !== 0 || !(e.target instanceof Element)) return;
    const t = e.target;
    const nav = t.closest('a[data-nav]');
    if (nav) {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      const route = parseRoute(new URL(nav.href, location.href));
      if (route.view === 'settings' && state.route.view === 'settings' && $('.settings', main)) {
        closeAllLayers();
        replaceRoute({ section: route.section });
        scrollToSection(route.section);
        return;
      }
      go(route);
      return;
    }
    const open = t.closest('[data-open]');
    if (open && main.contains(open)) {
      const item = state.day && findItem(state.day, open.dataset.open);
      if (item) openItem(item);
      return;
    }
    const mem = t.closest('[data-mem]');
    if (mem) return openMemoryRow(mem.dataset.mem);
    const insight = t.closest('[data-insight]');
    if (insight) return openInsight(insight.dataset.insight);
    const preset = t.closest('[data-preset]');
    if (preset) return pickPreset(preset.dataset.preset);
    const act = t.closest('[data-action]');
    if (act?.disabled) return;
    if (act && !act.disabled && Object.prototype.hasOwnProperty.call(ACTIONS, act.dataset.action)) return ACTIONS[act.dataset.action](act);
    const atom = t.closest('[data-atom]');
    if (atom) return openAtom(atom.dataset.atom);
  });

  document.addEventListener('change', (e) => {
    const t = e.target;
    if (!(t instanceof HTMLElement)) return;
    if (t.matches('input[data-setting]')) onSettingChange(t);
    else if (t.matches('input[data-model]')) onModelSwitch(t);
    else if (t.matches('select[data-setting-select]')) onRetentionChange(t);
    else if (t.matches('select[data-adder-scope]')) t.dataset.touched = '1';
  });

  document.addEventListener('input', (e) => {
    const t = e.target;
    if (!(t instanceof HTMLInputElement) || !t.dataset.adder) return;
    const scope = t.parentElement && $('select[data-adder-scope]', t.parentElement);
    if (scope && !scope.dataset.touched) scope.value = guessScope(t.value);
  });

  document.addEventListener('submit', (e) => {
    if (e.target instanceof HTMLFormElement && e.target.id === 'model-form') {
      e.preventDefault();
      saveModel(e.target);
    }
  });

  // 折起来的「原始记录」第一次展开时才去读
  document.addEventListener('toggle', (e) => {
    const d = e.target;
    if (!(d instanceof HTMLDetailsElement) || !d.open) return;
    const box = d.querySelector(':scope > .events[data-events]');
    if (box && !eventStore.has(box)) fillEvents(box);
  }, true);

  document.addEventListener('keydown', (e) => {
    const top = layers[layers.length - 1];
    if (e.key === 'Escape' && top) {
      e.preventDefault();
      dismiss(top);
      return;
    }
    if (e.key === 'Tab' && top && MODAL.has(top.kind)) {
      trapFocus(e, top.box);
      return;
    }
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openSearch();
      return;
    }
    const t = e.target;
    const typing = t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName));
    if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === 'Enter' && t instanceof HTMLInputElement && t.dataset.adder) return;
    if (e.key === '/' && !top) {
      e.preventDefault();
      openSearch();
    }
  });

  document.addEventListener('keydown', (e) => {
    const t = e.target;
    if (e.key === 'Enter' && !e.isComposing && t instanceof HTMLInputElement && t.dataset.adder) {
      e.preventDefault();
      addRuleFromInput(t.dataset.adder);
    }
  });

  window.addEventListener('popstate', () => {
    const prev = state.route;
    const next = parseRoute(location);
    state.route = next;
    const sameDay = prev.view === 'day' && next.view === 'day' && state.day && (next.date || state.today) === state.day.date;
    if (sameDay && !next.at) {
      if (!next.open) {
        const sheet = sheetLayer();
        if (sheet) closeLayer(sheet);
        return;
      }
      const item = findItem(state.day, next.open);
      if (item) {
        showSheet(item);
        return;
      }
    }
    if (prev.view === 'settings' && next.view === 'settings' && $('.settings', main)) {
      closeAllLayers();
      scrollToSection(next.section);
      return;
    }
    render();
  });

  const onScroll = () => bar.classList.toggle('scrolled', window.scrollY > 4);
  window.addEventListener('scroll', onScroll, { passive: true });

  // 每 15 秒看一眼记录状态；今天的时间线每分钟悄悄刷新；过了午夜换到新的一天
  let lastSoft = Date.now();
  async function tick() {
    if (document.hidden) return;
    const today = dateKey(Date.now());
    if (today !== state.today && !layers.length) {
      state.today = today;
      ensureDays(true);
      if (state.route.view === 'day' && !state.route.date) {
        render();
        return;
      }
    }
    await refreshStatus();
    const quietDay = state.route.view === 'day' && state.day && state.day.isToday && !layers.some((l) => l.kind !== 'sheet');
    if (quietDay && Date.now() - lastSoft > MIN) {
      lastSoft = Date.now();
      softRender();
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) tick();
  });

  onScroll();
  paintStatus();
  refreshStatus();
  render();
  setInterval(tick, 15 * 1000);
})();
