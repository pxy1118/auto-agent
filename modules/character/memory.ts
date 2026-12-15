import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { canonical, sensitive } from './memory-policy.js';
import { asksProgress, indexTerms, projectName, queryTerms } from './recall.js';
import { speakingStyle } from './conversation-style.js';
import { ExperienceMemory, type Episode } from './experience.js';
import { SemanticStore, type Assessment } from './semantic-store.js';

export const kinds = ['address', 'fact', 'preference', 'agreement', 'episode', 'project'] as const;
export type Kind = (typeof kinds)[number];
export type Entry = {
  id: number;
  version: number;
  kind: Kind;
  label: string;
  content: string;
  evidence: string;
  origin: 'explicit' | 'observed';
  updated: string;
};
export type Draft = Pick<Entry, 'kind' | 'label' | 'content' | 'evidence' | 'origin'>;

function validate(row: Draft) {
  if (
    !kinds.includes(row.kind) ||
    !row.label.trim() ||
    row.label.length > 80 ||
    !canonical(row.content) ||
    row.content.length > 500 ||
    !row.evidence ||
    row.evidence.length > 500 ||
    sensitive([row.content, row.label, row.evidence].join(' '))
  )
    throw Error('不适合保存的内容。');
  if (row.origin === 'observed' && (row.kind === 'address' || row.evidence !== row.content))
    throw Error('自动记忆需要用户原话。');
  if (row.kind === 'address' && !/^[\p{L}\p{N}][\p{L}\p{N}·_ -]{0,23}$/u.test(row.content))
    throw Error('称呼格式无效。');
}

// The expiring timeline and the durable profile share one transaction boundary.
export class MemoryRepository {
  private readonly db: DatabaseSync;
  readonly recent: ExperienceMemory;
  readonly semantic: SemanticStore;
  constructor(file: string) {
    if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=1500;
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS state(id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL);
      INSERT OR IGNORE INTO state VALUES(1,1);
      CREATE TABLE IF NOT EXISTS entries(
        id INTEGER PRIMARY KEY AUTOINCREMENT, version INTEGER NOT NULL DEFAULT 1,
        kind TEXT NOT NULL, label TEXT NOT NULL, content TEXT NOT NULL, fingerprint TEXT NOT NULL,
        evidence TEXT NOT NULL, origin TEXT NOT NULL, updated TEXT NOT NULL,
        UNIQUE(kind,fingerprint)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_address ON entries(kind) WHERE kind='address';
      CREATE TABLE IF NOT EXISTS terms(
        term TEXT NOT NULL, entry INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
        weight INTEGER NOT NULL, PRIMARY KEY(term,entry)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS entry_terms ON terms(entry);`);
    this.recent = new ExperienceMemory(this.db);
    this.semantic = new SemanticStore(this.db);
    if (Number(this.db.prepare('PRAGMA user_version').get()?.user_version) < 2) {
      this.transaction(() => {
        for (const row of this.all()) this.indexStyle(row.id, row);
        this.db.exec('PRAGMA user_version=2');
      });
    }
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS milestone_expiry(entry INTEGER PRIMARY KEY REFERENCES entries(id) ON DELETE CASCADE, expires INTEGER NOT NULL)',
    );
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS automatic_sources(event INTEGER NOT NULL REFERENCES experiences(id) ON DELETE CASCADE, entry INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE, PRIMARY KEY(event,entry)) WITHOUT ROWID',
    );
    if (Number(this.db.prepare('PRAGMA user_version').get()?.user_version) < 3) this.db.exec('PRAGMA user_version=3');
  }

  maintain(now: number) {
    this.recent.prune(now);
    this.expireMilestones(now);
  }

  private expireMilestones(now: number) {
    this.db.prepare('DELETE FROM entries WHERE id IN (SELECT entry FROM milestone_expiry WHERE expires<=?)').run(now);
  }

  assess(id: number, revision: number, now: number, decision: Assessment | null) {
    return this.transaction(() => this.revision === revision && this.semantic.apply(id, now, decision));
  }

  linkRecall(event: number, entries: Entry[], revision: number) {
    if (!entries.length) return;
    this.transaction(() => {
      if (this.revision !== revision) return;
      const link = this.db.prepare(
        'INSERT OR IGNORE INTO experience_links SELECT x.id,p.id FROM experiences x,entries p WHERE x.id=? AND p.id=? AND p.version=?',
      );
      for (const entry of entries) link.run(event, entry.id, entry.version);
    });
  }

  record(
    text: string,
    source: Episode['source'],
    at: number,
    revision: number,
    entries: number[],
    provisional = false,
  ) {
    return this.transaction(() => {
      if (this.revision !== revision) return;
      return this.recent.record(text, source, at, entries, provisional);
    });
  }

  forgetRecent(topic: string, version: number, now: number) {
    return this.transaction(() => {
      const last = this.recent.list(now).find((r) => r.topic === topic);
      if (!last || last.id !== version) return false;
      this.db
        .prepare(
          "DELETE FROM entries WHERE origin='observed' AND id IN (SELECT entry FROM automatic_sources JOIN experiences ON experiences.id=event WHERE topic=?)",
        )
        .run(topic);
      this.recent.forget(topic);
      this.db.exec('UPDATE state SET revision=revision+1 WHERE id=1');
      return true;
    });
  }

  get revision() {
    return Number(this.db.prepare('SELECT revision FROM state WHERE id=1').get()!.revision);
  }
  get address() {
    return this.db.prepare("SELECT * FROM entries WHERE kind='address'").get() as Entry | undefined;
  }

  all() {
    return this.db.prepare('SELECT * FROM entries ORDER BY updated DESC,id DESC').all() as Entry[];
  }

  // Only consume explicit style choices, never free-form text as system instructions.
  preferences() {
    return this.db
      .prepare(
        `SELECT content FROM entries JOIN terms ON entry=id
      WHERE term='@style'
      ORDER BY updated DESC,id DESC`,
      )
      .iterate() as Iterable<{ content: string }>;
  }

  private timeline(name: string) {
    const tokens = queryTerms(name, '');
    if (!tokens.length) return [];
    return this.db
      .prepare(
        `
      SELECT * FROM entries WHERE kind='episode' AND id IN
        (SELECT entry FROM terms WHERE term IN (SELECT value FROM json_each(?)))
        AND instr(lower(content),lower(?)) > 0
      ORDER BY updated DESC,id DESC LIMIT 4`,
      )
      .all(JSON.stringify(tokens), name) as Entry[];
  }

  recall(user: string, previous = '', now?: number) {
    if (now !== undefined) this.expireMilestones(now);
    const tokens = queryTerms(user, previous);
    if (!tokens.length) return [];
    const rows = this.db
      .prepare(
        `
      SELECT e.*,sum(t.weight) AS score FROM terms t JOIN entries e ON e.id=t.entry
      WHERE t.term IN (SELECT value FROM json_each(?)) AND e.kind <> 'address'
      GROUP BY e.id ORDER BY score DESC, e.origin='explicit' DESC, e.updated DESC, e.id DESC LIMIT 12`,
      )
      .all(JSON.stringify(tokens)) as Entry[];
    if (asksProgress(user)) {
      const projects = rows.filter((row) => row.kind === 'project' && projectName(row.content));
      const named = projects.filter((row) => user.includes(projectName(row.content)!));
      const matches = named.length ? named : projects;
      if (matches.length === 1) {
        const project = matches[0];
        const events = this.timeline(projectName(project.content)!);
        if (events.length) rows.splice(0, rows.length, project, ...events);
      }
    }
    const selected: Entry[] = [];
    let budget = 950;
    for (const row of rows) {
      const cost = row.label.length + row.content.length;
      if (cost > budget || sensitive(row.label + row.content + row.evidence)) continue;
      selected.push(row);
      budget -= cost;
      if (selected.length === 4) break;
    }
    // Apply the budget newest-first, then tell the story in reporting order.
    return selected
      .filter((r) => r.kind !== 'episode')
      .concat(
        selected.filter((r) => r.kind === 'episode').sort((a, b) => a.updated.localeCompare(b.updated) || a.id - b.id),
      );
  }

  private transaction<T>(work: () => T) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = work();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private indexStyle(id: number, row: Draft) {
    if (
      row.origin === 'explicit' &&
      ['agreement', 'preference', 'fact'].includes(row.kind) &&
      speakingStyle(row.content)
    ) {
      this.db.prepare("INSERT OR IGNORE INTO terms(term,entry,weight) VALUES('@style',?,1)").run(id);
    }
  }

  private index(id: number, row: Draft) {
    if (row.kind === 'address') return;
    this.indexStyle(id, row);
    const insert = this.db.prepare('INSERT INTO terms(term,entry,weight) VALUES(?,?,?)');
    for (const [term, weight] of indexTerms(row)) insert.run(term, id, weight);
  }

  add(row: Draft, revision: number, reportedAt = new Date().toISOString(), sourceEvent?: number) {
    validate(row);
    return this.transaction(() => {
      if (this.revision !== revision) throw Error('记忆已更新。');
      const key = canonical(row.content);
      const previous = this.db.prepare('SELECT * FROM entries WHERE fingerprint=? AND kind=?').get(key, row.kind) as
        | Entry
        | undefined;
      if (previous) {
        if (row.origin === 'explicit' && previous.origin === 'observed') {
          this.db
            .prepare("UPDATE entries SET origin='explicit',updated=?,version=version+1 WHERE id=?")
            .run(reportedAt, previous.id);
          this.db.prepare('DELETE FROM milestone_expiry WHERE entry=?').run(previous.id);
          this.indexStyle(previous.id, row);
          return true;
        }
        return false;
      }
      // An inferred fact can never silently replace an explicit decision.
      if (
        row.origin === 'observed' &&
        this.db
          .prepare("SELECT 1 FROM entries WHERE fingerprint=? OR (kind=? AND label=? AND kind<>'episode')")
          .get(key, row.kind, row.label)
      )
        return false;
      const result = this.db
        .prepare(
          `INSERT INTO entries(kind,label,content,fingerprint,evidence,origin,updated)
        VALUES(?,?,?,?,?,?,?)`,
        )
        .run(row.kind, row.label, row.content, key, row.evidence, row.origin, reportedAt);
      this.index(Number(result.lastInsertRowid), row);
      if (sourceEvent && row.origin === 'observed') {
        this.db
          .prepare('INSERT INTO automatic_sources(event,entry) SELECT id,? FROM experiences WHERE id=?')
          .run(result.lastInsertRowid, sourceEvent);
      }
      if (row.origin === 'observed' && row.kind === 'episode') {
        this.db
          .prepare('INSERT INTO milestone_expiry VALUES(?,?)')
          .run(result.lastInsertRowid, Date.parse(reportedAt) + 120 * 86_400_000);
      }
      return true;
    });
  }

  revise(previous: Entry, replacement?: Draft) {
    if (replacement && replacement.kind !== previous.kind) throw Error('记忆类型不匹配。');
    if (replacement) validate(replacement);
    this.transaction(() => {
      if (!this.db.prepare('SELECT 1 FROM entries WHERE id=? AND version=?').get(previous.id, previous.version)) {
        throw Error('这条记忆已被修改。');
      }
      this.db
        .prepare(
          'DELETE FROM experiences WHERE topic IN (SELECT topic FROM experiences JOIN automatic_sources ON event=id WHERE entry=?)',
        )
        .run(previous.id);
      this.recent.unlink(previous.id, previous.content);
      this.db.prepare('DELETE FROM milestone_expiry WHERE entry=?').run(previous.id);
      if (replacement) {
        this.db.prepare('DELETE FROM terms WHERE entry=?').run(previous.id);
        this.db
          .prepare(
            `UPDATE entries SET label=?,content=?,fingerprint=?,evidence=?,origin=?,updated=?,version=version+1 WHERE id=?`,
          )
          .run(
            replacement.label,
            replacement.content,
            canonical(replacement.content),
            replacement.evidence,
            replacement.origin,
            new Date().toISOString(),
            previous.id,
          );
        this.index(previous.id, replacement);
      } else this.db.prepare('DELETE FROM entries WHERE id=?').run(previous.id);
      this.db.exec('UPDATE state SET revision=revision+1 WHERE id=1');
    });
  }

  close() {
    this.db.close();
  }
}
