import type { DatabaseSync } from 'node:sqlite';
import type { Phase } from './experience.js';

export type Reflection = {
  id: number;
  importance: number;
  summary: string;
  cues: string;
  impression: string;
  shared: boolean;
  links: number[];
};
export type Assessment = Omit<Reflection, 'id'> & {
  hours: number;
  phase: Phase;
  continuation?: number;
  reinforce: boolean;
  revise?: number;
};

// Only the original confirmed episode owns its note. Cross-event conclusions
// are invalid as soon as any evidence disappears. No separate transcript.
export class SemanticStore {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS reflections(
        id INTEGER PRIMARY KEY REFERENCES experiences(id) ON DELETE CASCADE,
        importance REAL NOT NULL, summary TEXT NOT NULL, cues TEXT NOT NULL,
        impression TEXT NOT NULL, shared INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS associations(
        child INTEGER NOT NULL REFERENCES reflections(id) ON DELETE CASCADE,
        parent INTEGER NOT NULL REFERENCES experiences(id) ON DELETE CASCADE,
        PRIMARY KEY(child,parent), CHECK(child>parent));
      CREATE INDEX IF NOT EXISTS association_parent ON associations(parent);
      CREATE TABLE IF NOT EXISTS semantic_vectors(
        key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, vector BLOB NOT NULL);
      CREATE TRIGGER IF NOT EXISTS remove_note_index BEFORE DELETE ON reflections BEGIN
        DELETE FROM semantic_vectors WHERE key='e'||OLD.id;
      END;
      CREATE TRIGGER IF NOT EXISTS remove_episode_index BEFORE DELETE ON experiences BEGIN
        DELETE FROM semantic_vectors WHERE key='e'||OLD.id;
        DELETE FROM reflections WHERE id IN (
          WITH RECURSIVE derived(id) AS (
            SELECT child FROM associations WHERE parent=OLD.id
            UNION SELECT a.child FROM associations a JOIN derived d ON a.parent=d.id
          ) SELECT id FROM derived
        );
      END;
      CREATE TRIGGER IF NOT EXISTS remove_profile_index BEFORE DELETE ON entries BEGIN
        DELETE FROM semantic_vectors WHERE key='p'||OLD.id;
      END;
      CREATE TRIGGER IF NOT EXISTS edit_profile_index BEFORE UPDATE ON entries BEGIN
        DELETE FROM semantic_vectors WHERE key='p'||OLD.id;
      END;
    `);
  }

  all(now: number) {
    const rows = this.db
      .prepare(
        `
      SELECT r.* FROM reflections r JOIN experiences e ON e.id=r.id WHERE e.expires>?
        AND NOT EXISTS (SELECT 1 FROM associations a JOIN experiences p ON p.id=a.parent
          WHERE a.child=r.id AND p.expires<=?)`,
      )
      .all(now, now);
    const notes = new Map<number, Reflection>();
    for (const r of rows)
      notes.set(Number(r.id), {
        id: Number(r.id),
        importance: Number(r.importance),
        summary: String(r.summary),
        cues: String(r.cues),
        impression: String(r.impression),
        shared: Boolean(r.shared),
        links: [],
      });
    for (const edge of this.db.prepare('SELECT child,parent FROM associations').iterate())
      notes.get(Number(edge.child))?.links.push(Number(edge.parent));
    return notes;
  }

  vector(key: string, fingerprint: string) {
    const row = this.db
      .prepare('SELECT vector FROM semantic_vectors WHERE key=? AND fingerprint=?')
      .get(key, fingerprint);
    if (row?.vector instanceof Uint8Array) return new Float32Array(row.vector.slice().buffer);
  }

  index(key: string, fingerprint: string, vector: Float32Array) {
    const table = key[0] === 'e' ? 'experiences' : 'entries';
    this.db
      .prepare('INSERT OR REPLACE INTO semantic_vectors SELECT ?,?,? FROM ' + table + ' WHERE id=?')
      .run(key, fingerprint, new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength), Number(key.slice(1)));
  }

  // Call under BEGIN IMMEDIATE. Ignore stale responses and never use a
  // model-supplied database key without rechecking it inside the transaction.
  apply(id: number, now: number, decision: Assessment | null) {
    const row = this.db
      .prepare("SELECT * FROM experiences WHERE id=? AND expires>? AND detailUntil>? AND user<>''")
      .get(id, now, now);
    if (!row || this.db.prepare('SELECT 1 FROM reflections WHERE id=?').get(id)) return false;
    if (!decision) {
      this.db.prepare('DELETE FROM experiences WHERE id=?').run(id);
      return true;
    }
    const d = decision;
    const related = this.db.prepare(
      'SELECT topic,halfLife,mentions FROM experiences WHERE id=? AND id<? AND expires>?',
    );
    if (!d.links.every((key) => related.get(key, id, now))) return false;
    if (d.revise && !d.links.includes(d.revise)) return false;
    const prior = d.continuation ? related.get(d.continuation, id, now) : undefined;
    if (d.continuation && !prior) return false;
    if (d.revise) this.db.prepare("UPDATE reflections SET impression='' WHERE id=?").run(d.revise);
    const half = d.hours * 3600000;
    const topic = prior?.topic ?? row.topic;
    const mentions = Number(prior?.mentions ?? 1) + (prior && d.reinforce ? 1 : 0);
    const at = Number(row.at);
    this.db
      .prepare(
        `UPDATE experiences SET topic=?, phase=?, halfLife=?, reinforced=?, mentions=?,
      detailUntil=?, expires=?,version=version+1 WHERE id=?`,
      )
      .run(topic, d.phase, half, at, mentions, at + Math.min(86400000, half), at + 4 * half, id);
    if (prior && d.reinforce) {
      const extended = Math.min(60 * 86400000, Math.max(Number(prior.halfLife) * 1.5, half));
      this.db
        .prepare(
          `UPDATE experiences SET halfLife=?,reinforced=?,mentions=?,expires=max(expires,?),version=version+1
        WHERE id=? AND expires>?`,
        )
        .run(extended, at, mentions, at + extended * 4, d.continuation!, now);
    }
    this.db
      .prepare('INSERT INTO reflections VALUES(?,?,?,?,?,?)')
      .run(id, d.importance, d.summary, d.cues, d.impression, Number(d.shared));
    for (const parent of d.links) this.db.prepare('INSERT INTO associations VALUES(?,?)').run(id, parent);
    this.db.prepare('DELETE FROM semantic_vectors WHERE key=?').run('e' + id);
    return true;
  }
}
