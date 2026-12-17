import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { canonical, sensitive } from './memory-policy.js';
import { queryTerms } from './recall.js';

const minute = 60_000,
  hour = 60 * minute,
  day = 24 * hour;
const timeZone = 'Asia/Shanghai';
const date = new Intl.DateTimeFormat('sv-SE', { timeZone, dateStyle: 'short', timeStyle: 'short' });
const format = (at: number) => date.format(at);

export type EventSource = 'voice' | 'text' | 'screen' | 'camera' | 'tool' | 'initiative';
export type Observation = {
  source: Exclude<EventSource, 'voice' | 'text'>;
  id: string;
  scope: string;
  at: number;
  expires: number;
  description: string;
  status: 'observed' | 'inferred' | 'delivered';
};
export type Phase = 'open' | 'closed' | 'noted';
export type Delivery = 'pending' | 'interrupted' | 'complete';
export type Episode = {
  id: number;
  topic: string;
  session: string;
  source: 'voice' | 'text';
  at: number;
  seen: number;
  detailUntil: number;
  expires: number;
  halfLife: number;
  reinforced: number;
  mentions: number;
  phase: Phase;
  delivery: Delivery;
  user: string;
  assistant: string;
  gist: string;
  version: number;
};
export type Recollection = {
  now: string;
  lastInteraction: string;
  gap: string;
  ambiguous: boolean;
  events: Array<{
    at: string;
    source: Episode['source'];
    topic: number;
    state: Phase;
    user?: string;
    gist?: string;
    assistant?: string;
    eventId?: number;
    impression?: string;
    summary?: string;
    delivery: Delivery;
    significance: 'shared' | 'milestone' | 'everyday';
  }>;
};
export interface MemoryReader {
  recall(query: string, now: number, exclude?: ReadonlySet<number>): Recollection | undefined;
  observations(now: number): readonly Observation[];
}

// Explicitly scoped observations and a read-only view for future consumers.
// Readers cannot confirm user requests or promote hypotheses to profile facts.
export interface ObservationSink {
  observe(item: Observation, now: number): void;
  release(scope?: string): void;
}

export function privateContent(text: string) {
  return (
    sensitive(text) ||
    /身份证|银行卡|手机号|电话号码|病历|诊断|处方|住址|家庭地址|联系方式|工资|薪资|隐私|秘密|私事|[\w.-]+@[\w.-]+\.|\d{7,}|[零一二三四五六七八九〇]{8,}|https?:\/\/|[a-z]:[\\/]/iu.test(
      text,
    )
  );
}
// Provisional records are unclassified until a validated assessment arrives.
function summarize(text: string) {
  return text.replace(/\d+(?:\.\d+)?/gu, '…').slice(0, 54);
}
function words(text: string) {
  return new Set(queryTerms(text, ''));
}
function overlap(tokens: Set<string>, event: Episode) {
  const other = words(event.user || event.gist);
  let matches = 0;
  for (const token of tokens) if (other.has(token)) matches++;
  return matches;
}
export function strength(e: Episode, now: number) {
  return Math.min(1, (1 + Math.log2(e.mentions) * 0.15) * 2 ** (-Math.max(0, now - e.reinforced) / e.halfLife));
}
function gap(ms: number) {
  if (ms < 0) return '时钟异常，间隔未知';
  if (ms < minute) return '不到一分钟';
  if (ms < hour) return Math.floor(ms / minute) + '分钟';
  const minutes = Math.floor((ms % hour) / minute),
    hours = Math.floor((ms % day) / hour);
  if (ms < day) return hours + '小时' + (minutes ? minutes + '分钟' : '');
  return Math.floor(ms / day) + '天' + (hours ? hours + '小时' : '');
}
export class ExperienceMemory implements MemoryReader, ObservationSink {
  private session = randomUUID();
  private lastMeeting?: number;
  private temporary = false;
  private readonly inputs = new Map<string, Observation>();
  constructor(private readonly db: DatabaseSync) {
    db.exec(
      'CREATE TABLE IF NOT EXISTS last_contact(id INTEGER PRIMARY KEY CHECK(id=1), seen INTEGER NOT NULL);' +
        'CREATE TABLE IF NOT EXISTS experiences(' +
        'id INTEGER PRIMARY KEY AUTOINCREMENT, topic TEXT NOT NULL, session TEXT NOT NULL, source TEXT NOT NULL,' +
        'at INTEGER NOT NULL, seen INTEGER NOT NULL, detailUntil INTEGER NOT NULL, expires INTEGER NOT NULL,' +
        'halfLife INTEGER NOT NULL, reinforced INTEGER NOT NULL, mentions INTEGER NOT NULL,' +
        'phase TEXT NOT NULL, delivery TEXT NOT NULL, user TEXT NOT NULL, assistant TEXT NOT NULL, gist TEXT NOT NULL,' +
        'version INTEGER NOT NULL DEFAULT 1);' +
        'CREATE INDEX IF NOT EXISTS experience_topic ON experiences(topic,id);' +
        'CREATE INDEX IF NOT EXISTS experience_expiry ON experiences(expires);' +
        'CREATE TABLE IF NOT EXISTS experience_links(event INTEGER NOT NULL REFERENCES experiences(id) ON DELETE CASCADE,' +
        'entry INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE, PRIMARY KEY(event,entry)) WITHOUT ROWID;',
    );
    this.begin();
  }

  begin(temporary = false) {
    this.inputs.clear();
    this.session = randomUUID();
    this.temporary = temporary;
    this.lastMeeting = temporary
      ? undefined
      : (this.db.prepare('SELECT seen FROM last_contact WHERE id=1').get()?.seen as number | undefined);
  }

  contact(now: number) {
    if (!this.temporary) this.db.prepare('INSERT OR REPLACE INTO last_contact VALUES(1,?)').run(now);
  }
  // Transient multimodal input has no SQL write path or tool authority.
  observe(item: Observation, now: number) {
    if (
      this.temporary ||
      !item.id ||
      !item.scope ||
      !Number.isFinite(item.at) ||
      !Number.isFinite(item.expires) ||
      item.at > now ||
      item.expires <= now ||
      privateContent(item.description)
    )
      return;
    this.inputs.set(item.id, {
      ...item,
      description: item.description.slice(0, 240),
      expires: Math.min(now + 5 * minute, item.expires),
    });
    if (this.inputs.size > 32) this.inputs.delete(this.inputs.keys().next().value!);
  }
  release(scope?: string) {
    for (const [key, item] of this.inputs) if (!scope || item.scope === scope) this.inputs.delete(key);
  }
  observations(now: number) {
    for (const [key, item] of this.inputs) if (item.expires <= now) this.inputs.delete(key);
    return Array.from(this.inputs.values(), (item) => ({ ...item }));
  }

  prune(now: number) {
    this.db.prepare('DELETE FROM experiences WHERE expires<=?').run(now);
    this.db
      .prepare(
        "UPDATE experiences SET user='',assistant='',version=version+1 WHERE detailUntil<=? AND (user<>'' OR assistant<>'')",
      )
      .run(now);
  }
  list(now: number) {
    const rows = this.db
      .prepare('SELECT * FROM experiences WHERE expires>? ORDER BY id DESC LIMIT 512')
      .all(now) as Episode[];
    for (const row of rows) if (row.detailUntil <= now) row.user = row.assistant = '';
    return rows;
  }

  private match(rows: Episode[], query: string, now: number) {
    const keys = words(query);
    const scores = new Map<string, number>();
    for (const row of rows) {
      const matches = overlap(keys, row);
      if (matches) scores.set(row.topic, Math.max(scores.get(row.topic) ?? 0, matches + strength(row, now) * 0.5));
    }
    const ranked = [...scores].sort((a, b) => b[1] - a[1]);
    return ranked
      .filter(([, n]) => n >= ranked[0][1] - 0.35)
      .slice(0, 2)
      .map(([topic]) => topic);
  }

  // Called inside the same transaction as any change of the durable profile.
  unlink(entry: number, previous: string) {
    const subject = canonical(previous).replace(
      /^(?:我的|我)?(?:短片|项目|作品|小说|课题|论文|宠物|猫|狗|名字|昵称)?(?:的名字是|名叫|叫做|名字是|叫|名称是|平时喜欢喝|平时喜欢|喜欢喝|喜欢)/u,
      '',
    );
    const linked = this.db
      .prepare('SELECT DISTINCT topic FROM experiences JOIN experience_links ON event=id WHERE entry=?')
      .all(entry);
    const topics = new Set(linked.map((row) => String(row.topic)));
    for (const row of this.db.prepare('SELECT * FROM experiences').all() as Episode[]) {
      const raw = canonical(row.user + row.gist + row.assistant);
      if (raw.includes(canonical(previous)) || (subject.length >= 2 && raw.includes(subject)))
        topics.add(row.topic);
    }
    for (const key of topics) this.db.prepare('DELETE FROM experiences WHERE topic=?').run(key);
  }

  forget(topic: string) {
    this.db.prepare('DELETE FROM experiences WHERE topic=?').run(topic);
  }

  discard(id: number) {
    this.db.prepare('DELETE FROM experiences WHERE id=? AND session=?').run(id, this.session);
  }

  record(text: string, source: Episode['source'], now: number, entries: number[], provisional = false) {
    if (this.temporary || !text || privateContent(text) || text.startsWith('/')) return;
    const state = 'noted',
      topic = randomUUID(),
      half = provisional ? 6 * hour : 4 * day,
      mentions = 1;
    const until = now + Math.min(day, half);
    const id = Number(
      this.db
        .prepare(
          "INSERT INTO experiences(topic,session,source,at,seen,detailUntil,expires,halfLife,reinforced,mentions,phase,delivery,user,assistant,gist) VALUES(?,?,?,?,?,?,?,?,?,?,?,'pending',?,'',?)",
        )
        .run(
          topic,
          this.session,
          source,
          now,
          now,
          until,
          now + half * 4,
          half,
          now,
          mentions,
          state,
          text.slice(0, 420),
          summarize(text),
        ).lastInsertRowid,
    );
    for (const entry of entries)
      this.db.prepare('INSERT OR IGNORE INTO experience_links VALUES(?,?)').run(id, entry);
    // Reserve room for ordinary fresh conversation even with many milestones.
    this.db.exec(
      'DELETE FROM experiences WHERE id IN (SELECT id FROM experiences WHERE id NOT IN (SELECT id FROM experiences ORDER BY id DESC LIMIT 64) ORDER BY expires DESC,id DESC LIMIT -1 OFFSET 448)',
    );
    return id;
  }

  delivered(id: number, answer: string, delivery: Delivery, now: number) {
    const safe = privateContent(answer) ? '' : answer.slice(-400);
    this.db
      .prepare(
        "UPDATE experiences SET assistant=?,seen=max(seen,?),delivery=?,version=version+1 WHERE id=? AND session=? AND detailUntil>? AND (delivery<>'complete' OR ?='complete')",
      )
      .run(safe, now, delivery, id, this.session, now, delivery);
  }

  recall(
    query: string,
    now: number,
    exclude: ReadonlySet<number> = new Set(),
    picked?: number[],
  ): Recollection | undefined {
    if (this.temporary || privateContent(query)) return;
    const rows = this.list(now).filter((row) => !exclude.has(row.id));
    if (!rows.length && this.lastMeeting === undefined) return;
    const matches = picked
      ? [...new Set(rows.filter((r) => picked.includes(r.id)).map((r) => r.topic))].slice(0, 2)
      : this.match(rows, query, now);
    const reference = this.lastMeeting ?? rows[0].seen;
    const events: Recollection['events'] = [];
    const shared = this.db.prepare('SELECT shared FROM reflections WHERE id=?');
    const current = matches.map(
      (key) => rows.find((row) => row.topic === key && row.phase !== 'noted')?.phase ?? 'noted',
    );
    for (const topic of matches) {
      const history = rows.filter((r) => r.topic === topic);
      const index = matches.indexOf(topic);
      const chosen = picked ? history.filter((r) => picked.includes(r.id)).slice(0, 4) : history.slice(0, 3);
      const first = history.at(-1)!;
      if (!picked && !chosen.includes(first)) chosen.push(first);
      for (const e of chosen.reverse()) {
        const detail = !!e.user && (picked !== undefined || strength(e, now) > 0.55);
        events.push({
          ...(picked ? { eventId: e.id } : {}),
          at: format(e.at),
          source: e.source,
          topic: index + 1,
          state: current[index],
          delivery: e.delivery,
          significance: shared.get(e.id)?.shared ? 'shared' : e.halfLife >= 30 * day ? 'milestone' : 'everyday',
          ...(detail
            ? { user: e.user.slice(0, 220), assistant: e.assistant.slice(-180) || undefined }
            : { gist: e.gist }),
        });
      }
    }
    if (!events.length && this.lastMeeting === undefined) return;
    return {
      now: format(now),
      lastInteraction: format(reference),
      gap: gap(now - reference),
      ambiguous: matches.length > 1,
      events,
    };
  }
}
