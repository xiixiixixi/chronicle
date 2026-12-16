// 本机按日计数。只存固定分类和首次/末次时间，不保存查询、目录、草稿、原子编号或返回内容。
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import path from 'node:path';

const DAYS = 30;
const fileOf = home => path.join(home, 'views', 'tool-usage.sqlite');
const dateKey = d => [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
function startDay(now) {
  return dateKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - DAYS + 1));
}

export function recordToolUsage(home, tool, result, now = new Date()) {
  if (tool !== 'recall' && tool !== 'review') return;
  const c = tool === 'recall' ? result?.counts : null;
  // 每类每次最多计一次，同一条原则可能带有很多份依据。
  const categories = [c?.项目记录, c?.本人纠正 || c?.本人原话 || c?.原则, c?.历史决定, c?.沟通记录, c?.待跟进]
    .map(x => Number(x > 0));
  let outcome;
  if (tool === 'recall') outcome = !c ? 'errors' : categories.some(Boolean) ? 'hits' : 'empty';
  else if (result?.ok && typeof result.pass === 'boolean') outcome = result.pass ? 'clear' : 'flagged';
  else outcome = ['no-memory', 'disabled'].includes(result?.skipped) ? 'skipped' : 'errors';

  let db;
  try {
    const file = fileOf(home);
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    closeSync(openSync(file, 'a', 0o600));
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    db = new DatabaseSync(file, { timeout: 1000 });
    db.exec(`CREATE TABLE IF NOT EXISTS usage (
      day TEXT, tool TEXT, outcome TEXT, n INTEGER, firstAt TEXT, lastAt TEXT,
      projects INTEGER, preferences INTEGER, decisions INTEGER, people INTEGER, promises INTEGER,
      PRIMARY KEY(day, tool, outcome))`);
    const at = now.toISOString();
    db.prepare(`INSERT INTO usage VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(day, tool, outcome) DO UPDATE SET
      n=n+1, firstAt=min(firstAt, excluded.firstAt), lastAt=max(lastAt, excluded.lastAt),
      projects=projects+excluded.projects, preferences=preferences+excluded.preferences,
      decisions=decisions+excluded.decisions, people=people+excluded.people, promises=promises+excluded.promises`)
      .run(dateKey(now), tool, outcome, at, at, ...categories);
    db.prepare('DELETE FROM usage WHERE day < ?').run(startDay(now));
  } catch { /* 无写权限、计数库损坏或被占用时不影响助手交付。 */ }
  finally { db?.close(); }
}

export function toolUsage(home, now = new Date()) {
  const report = {
    days: DAYS, since: null, lastAt: null,
    recall: { calls: 0, hits: 0, empty: 0, errors: 0, projects: 0, preferences: 0, decisions: 0, people: 0, promises: 0 },
    review: { calls: 0, flagged: 0, clear: 0, skipped: 0, errors: 0 },
  };
  const file = fileOf(home);
  if (!existsSync(file)) return report;
  let db;
  try {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    db = new DatabaseSync(file, { readOnly: true });
    for (const r of db.prepare('SELECT * FROM usage WHERE day BETWEEN ? AND ?').all(startDay(now), dateKey(now))) {
      if (r.tool !== 'review' && r.tool !== 'recall') continue;
      const target = report[r.tool];
      if (!Object.hasOwn(target, r.outcome) || !Number.isSafeInteger(r.n)) continue;
      target.calls += r.n;
      target[r.outcome] += r.n;
      if (r.tool === 'recall') {
        for (const key of ['projects', 'preferences', 'decisions', 'people', 'promises']) target[key] += r[key];
      }
      if (!report.since || r.firstAt < report.since) report.since = r.firstAt;
      if (!report.lastAt || r.lastAt > report.lastAt) report.lastAt = r.lastAt;
    }
  } catch { /* 保留其他记忆视图。 */ }
  finally { db?.close(); }
  return report;
}
