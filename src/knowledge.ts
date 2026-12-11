import { chunkText, type ChunkOptions } from './chunk.js';

/** The two parts of a SQLite-backed Durable Object's storage this store uses. */
export interface KnowledgeStorage {
  sql: Pick<SqlStorage, 'exec'>;
  transactionSync<T>(fn: () => T): T;
}

export interface KnowledgeVectors {
  index: VectorizeIndex;
  ai: Ai;
  /** One namespace per tenant: every vector is written to and searched in it. */
  namespace: string;
  /** Workers AI embedding model; its dimensions must match the index. Defaults to `@cf/baai/bge-m3`. */
  model?: string;
}

export interface KnowledgeStoreOptions {
  /** Without vectors the store searches by keyword only. */
  vectors?: KnowledgeVectors;
  chunk?: ChunkOptions;
  /** Largest document accepted, in characters. Defaults to 1,000,000. */
  maxDocumentChars?: number;
}

export type DocumentStatus = 'indexing' | 'ready' | 'deleted';

export interface KnowledgeDocument {
  id: string;
  name: string;
  version: number;
  status: DocumentStatus;
  chars: number;
  chunks: number;
  updatedAt: number;
}

export interface KnowledgeHit {
  docId: string;
  docName: string;
  version: number;
  seq: number;
  label: string;
  text: string;
  /** Reciprocal-rank score across the keyword and vector lists. */
  score: number;
  matchedBy: Array<'keyword' | 'vector'>;
}

export interface KnowledgeSearchOptions {
  /** Hits returned. Defaults to 3. */
  limit?: number;
  /**
   * How long the vector half may take. Past it the keyword hits are
   * returned alone. Unset means wait for both.
   */
  vectorTimeoutMs?: number;
}

export interface SyncResult {
  upserted: number;
  deleted: number;
  /** Outbox rows still waiting, including any that failed this time. */
  pending: number;
  /** Documents whose vectors Vectorize has accepted but not yet made searchable. */
  awaitingIndex: number;
}

export const DEFAULT_KNOWLEDGE_EMBEDDING_MODEL = '@cf/baai/bge-m3';
export class VersionConflictError extends Error {
  constructor(
    readonly docId: string,
    readonly expectedVersion: number,
    readonly currentVersion: number,
  ) {
    super(`Document "${docId}" is at version ${currentVersion}, not ${expectedVersion}`);
    this.name = 'VersionConflictError';
  }
}

/** Columns added after the table's first release; existing objects get them on start. */
const ADDED_DOCUMENT_COLUMNS: Array<[string, string]> = [
  ['vectors_submitted_at', 'INTEGER'],
  ['vectors_verified', 'INTEGER NOT NULL DEFAULT 0'],
];

const RRF_K = 60;
const GET_BY_IDS_BATCH = 20;
/** Vector ids read back per sync, across documents: well inside a Worker's subrequest budget. */
const APPLY_CHECK_IDS = 200;
const CANDIDATES = 10;
const EMBED_BATCH = 50;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS knowledge_documents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    version INTEGER NOT NULL,
    content_hash TEXT NOT NULL,
    status TEXT NOT NULL,
    chars INTEGER NOT NULL,
    chunk_count INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS knowledge_chunks (
    id INTEGER PRIMARY KEY,
    doc_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    label TEXT NOT NULL,
    text TEXT NOT NULL,
    vector_id TEXT NOT NULL UNIQUE,
    UNIQUE (doc_id, version, seq)
  )`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_chunks_fts USING fts5(
    text, label, content='knowledge_chunks', content_rowid='id'
  )`,
  `CREATE TRIGGER IF NOT EXISTS knowledge_chunks_ai AFTER INSERT ON knowledge_chunks BEGIN
    INSERT INTO knowledge_chunks_fts(rowid, text, label) VALUES (new.id, new.text, new.label);
  END`,
  `CREATE TRIGGER IF NOT EXISTS knowledge_chunks_ad AFTER DELETE ON knowledge_chunks BEGIN
    INSERT INTO knowledge_chunks_fts(knowledge_chunks_fts, rowid, text, label) VALUES ('delete', old.id, old.text, old.label);
  END`,
  `CREATE TABLE IF NOT EXISTS knowledge_vector_outbox (
    vector_id TEXT PRIMARY KEY,
    op TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT
  )`,
];

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Quote each word so user text can never be read as FTS5 query syntax. */
export function ftsQuery(text: string): string {
  const words = [...new Set((text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 1))];
  return words.map((w) => `"${w}"`).join(' OR ');
}

type DocRow = {
  id: string;
  name: string;
  version: number;
  content_hash: string;
  status: DocumentStatus;
  chars: number;
  chunk_count: number;
  updated_at: number;
};

type ChunkRow = {
  doc_id: string;
  doc_name: string;
  version: number;
  seq: number;
  label: string;
  text: string;
  vector_id: string;
};

/**
 * A tenant's documents, in the SQLite storage of the Durable Object that
 * holds that tenant. SQLite is the source of truth: chunks, versions and
 * full-text search live here, and Vectorize holds only vectors keyed by
 * chunk id, so the vector index can always be rebuilt from this store.
 *
 * Writes to Vectorize go through an outbox in the same transaction as the
 * chunks they describe; `syncVectors` drains it and is safe to repeat.
 */
export class KnowledgeStore {
  private readonly sql: Pick<SqlStorage, 'exec'>;
  private syncing: Promise<SyncResult> | undefined;
  private readonly docKeys = new Map<string, string>();

  constructor(
    private readonly storage: KnowledgeStorage,
    private readonly options: KnowledgeStoreOptions = {},
  ) {
    this.sql = storage.sql;
    for (const statement of SCHEMA) this.sql.exec(statement);
    const columns = new Set(
      this.sql.exec<{ name: string }>('PRAGMA table_info(knowledge_documents)').toArray().map((c) => c.name),
    );
    for (const [name, type] of ADDED_DOCUMENT_COLUMNS) {
      if (!columns.has(name)) this.sql.exec(`ALTER TABLE knowledge_documents ADD COLUMN ${name} ${type}`);
    }
  }

  get hasVectors(): boolean {
    return this.options.vectors !== undefined;
  }

  /**
   * Store a new version of a document and make it searchable by keyword at
   * once. The previous version's chunks go in the same transaction, so a
   * search sees either the old text or the new, never both or neither.
   * Re-sending unchanged text is a no-op.
   *
   * Without `expectedVersion` the last write wins. Pass the version the
   * caller last saw (0 for "never stored"; a delete is a version too) so a
   * late retry of an older write fails with `VersionConflictError` instead of
   * undoing a newer one or bringing back a deleted document.
   */
  async putDocument(input: {
    id: string;
    name: string;
    text: string;
    expectedVersion?: number;
  }): Promise<KnowledgeDocument> {
    const max = this.options.maxDocumentChars ?? 1_000_000;
    if (!input.id) throw new Error('Document id is required');
    if (input.text.length > max) throw new Error(`Document is ${input.text.length} characters; the limit is ${max}`);
    const hash = await sha256Hex(JSON.stringify([input.name, input.text]));
    const docKey = await this.docKey(input.id);
    const chunks = chunkText(input.text, this.options.chunk);
    const now = Date.now();

    return this.storage.transactionSync(() => {
      const existing = this.sql
        .exec<DocRow>('SELECT * FROM knowledge_documents WHERE id = ?', input.id)
        .toArray()[0];
      const live = existing && existing.status !== 'deleted' ? existing : undefined;
      if (live && live.content_hash === hash) return toDocument(live);
      if (input.expectedVersion !== undefined && input.expectedVersion !== (existing?.version ?? 0)) {
        throw new VersionConflictError(input.id, input.expectedVersion, existing?.version ?? 0);
      }

      const version = (existing?.version ?? 0) + 1;
      if (existing) this.retireChunks(input.id);
      for (const chunk of chunks) {
        const vectorId = `${docKey}:${version}:${chunk.seq}`;
        this.sql.exec(
          'INSERT INTO knowledge_chunks (doc_id, version, seq, label, text, vector_id) VALUES (?, ?, ?, ?, ?, ?)',
          input.id,
          version,
          chunk.seq,
          chunk.label,
          chunk.text,
          vectorId,
        );
        if (this.hasVectors) {
          this.sql.exec(
            `INSERT INTO knowledge_vector_outbox (vector_id, op) VALUES (?, 'upsert')
             ON CONFLICT (vector_id) DO UPDATE SET op = 'upsert', attempts = 0, last_error = NULL`,
            vectorId,
          );
        }
      }
      const status: DocumentStatus = this.hasVectors && chunks.length > 0 ? 'indexing' : 'ready';
      this.sql.exec(
        `INSERT INTO knowledge_documents (id, name, version, content_hash, status, chars, chunk_count, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET name = excluded.name, version = excluded.version,
           content_hash = excluded.content_hash, status = excluded.status, chars = excluded.chars,
           chunk_count = excluded.chunk_count, updated_at = excluded.updated_at,
           vectors_submitted_at = NULL, vectors_verified = 0`,
        input.id,
        input.name,
        version,
        hash,
        status,
        input.text.length,
        chunks.length,
        now,
      );
      return toDocument(
        this.sql.exec<DocRow>('SELECT * FROM knowledge_documents WHERE id = ?', input.id).one(),
      );
    });
  }

  /**
   * Remove a document from every search at once. Its vectors are deleted by
   * the next `syncVectors`. The row stays as a tombstone so a later upload
   * under the same id never reuses a version number, or a vector id.
   * With `expectedVersion`, a replayed delete cannot remove a later upload.
   */
  /**
   * Re-embeds every live chunk under a fresh vector id: for documents stored
   * before vectors were configured (their ids carry no tenant), or after
   * moving to a new index or model. Fresh ids mean readiness cannot be
   * satisfied by the old vectors. Old ids are queued for deletion.
   */
  async reindexVectors(): Promise<{ queued: number }> {
    if (!this.hasVectors) return { queued: 0 };
    const chunks = this.sql
      .exec<{ id: number; doc_id: string; version: number; seq: number; vector_id: string }>(
        `SELECT c.id, c.doc_id, c.version, c.seq, c.vector_id FROM knowledge_chunks c
         JOIN knowledge_documents d ON d.id = c.doc_id AND d.version = c.version AND d.status != 'deleted'`,
      )
      .toArray();
    const generation = this.nextStamp().toString(36);
    const fresh = await Promise.all(
      chunks.map(async (c) => `${await this.vectorId(c.doc_id, c.version, c.seq)}:${generation}`),
    );
    return this.storage.transactionSync(() => {
      let queued = 0;
      const docs = new Set<string>();
      chunks.forEach((c, i) => {
        const moved = this.sql
          .exec('UPDATE knowledge_chunks SET vector_id = ? WHERE id = ? AND vector_id = ?', fresh[i], c.id, c.vector_id)
          .rowsWritten;
        if (moved === 0) return;
        this.sql.exec(
          `INSERT INTO knowledge_vector_outbox (vector_id, op) VALUES (?, 'delete')
           ON CONFLICT (vector_id) DO UPDATE SET op = 'delete', attempts = 0, last_error = NULL`,
          c.vector_id,
        );
        this.sql.exec("INSERT INTO knowledge_vector_outbox (vector_id, op) VALUES (?, 'upsert')", fresh[i]);
        docs.add(c.doc_id);
        queued += 1;
      });
      for (const id of docs) {
        this.sql.exec(
          `UPDATE knowledge_documents SET status = 'indexing', vectors_submitted_at = NULL, vectors_verified = 0
           WHERE id = ?`,
          id,
        );
      }
      return { queued };
    });
  }

  /**
   * Strictly increasing within this object, so a readiness check that read
   * one submission stamp cannot match a later submission's.
   */
  /** @internal */
  nextStamp(): number {
    this.lastStamp = Math.max(Date.now(), this.lastStamp + 1);
    return this.lastStamp;
  }

  /** @internal */
  lastStamp = 0;

  deleteDocument(id: string, options: { expectedVersion?: number } = {}): { removed: boolean; version?: number } {
    return this.storage.transactionSync(() => {
      const existing = this.sql
        .exec<DocRow>('SELECT * FROM knowledge_documents WHERE id = ?', id)
        .toArray()[0];
      if (!existing || existing.status === 'deleted') return { removed: false, version: existing?.version };
      if (options.expectedVersion !== undefined && options.expectedVersion !== existing.version) {
        throw new VersionConflictError(id, options.expectedVersion, existing.version);
      }
      this.retireChunks(id);
      const version = existing.version + 1;
      this.sql.exec(
        `UPDATE knowledge_documents SET status = 'deleted', version = ?, content_hash = '', chars = 0, chunk_count = 0,
           updated_at = ?, vectors_submitted_at = NULL, vectors_verified = 0
         WHERE id = ?`,
        version,
        Date.now(),
        id,
      );
      return { removed: true, version };
    });
  }

  listDocuments(): KnowledgeDocument[] {
    return this.sql
      .exec<DocRow>("SELECT * FROM knowledge_documents WHERE status != 'deleted' ORDER BY updated_at")
      .toArray()
      .map(toDocument);
  }

  getDocument(id: string): KnowledgeDocument | undefined {
    const row = this.sql.exec<DocRow>('SELECT * FROM knowledge_documents WHERE id = ?', id).toArray()[0];
    return row && row.status !== 'deleted' ? toDocument(row) : undefined;
  }

  /**
   * Hybrid search: FTS5 keyword ranks and Vectorize similarity ranks merged
   * by reciprocal rank. The keyword half is local and fast; the vector half
   * is dropped for this call if it misses `vectorTimeoutMs`.
   */
  async search(query: string, options: KnowledgeSearchOptions = {}): Promise<KnowledgeHit[]> {
    const limit = options.limit ?? 3;
    const vector = this.hasVectors ? await this.vectorSearch(query, options.vectorTimeoutMs) : [];
    const keyword = this.keywordSearch(query);

    const merged = new Map<string, KnowledgeHit>();
    const add = (rows: ChunkRow[], source: 'keyword' | 'vector') => {
      rows.forEach((row, rank) => {
        const score = 1 / (RRF_K + rank + 1);
        const hit = merged.get(row.vector_id);
        if (hit) {
          hit.score += score;
          hit.matchedBy.push(source);
        } else {
          merged.set(row.vector_id, {
            docId: row.doc_id,
            docName: row.doc_name,
            version: row.version,
            seq: row.seq,
            label: row.label,
            text: row.text,
            score,
            matchedBy: [source],
          });
        }
      });
    };
    add(keyword, 'keyword');
    add(vector, 'vector');
    return [...merged.values()].sort((a, b) => b.score - a.score).slice(0, limit);
  }

  /**
   * Apply pending Vectorize writes. Safe to call repeatedly and
   * concurrently: overlapping calls share one run, upserts are idempotent,
   * and a row is cleared only if nothing re-queued it while the run was out.
   */
  syncVectors(): Promise<SyncResult> {
    if (!this.syncing) {
      this.syncing = this.runSync().finally(() => {
        this.syncing = undefined;
      });
    }
    return this.syncing;
  }

  /** Documents whose vectors were accepted but are not yet searchable. */
  awaitingIndex(): number {
    return this.sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) AS n FROM knowledge_documents WHERE status = 'indexing' AND vectors_submitted_at IS NOT NULL",
      )
      .one().n;
  }

  get isSyncing(): boolean {
    return this.syncing !== undefined;
  }

  /** Outbox rows never tried yet: work that should run now, not after a retry delay. */
  freshVectorWrites(): number {
    return this.sql
      .exec<{ n: number }>('SELECT COUNT(*) AS n FROM knowledge_vector_outbox WHERE attempts = 0')
      .one().n;
  }

  pendingVectorWrites(): number {
    return this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM knowledge_vector_outbox').one().n;
  }

  private retireChunks(docId: string): void {
    if (this.hasVectors) {
      this.sql.exec(
        `INSERT INTO knowledge_vector_outbox (vector_id, op)
         SELECT vector_id, 'delete' FROM knowledge_chunks WHERE doc_id = ?
         ON CONFLICT (vector_id) DO UPDATE SET op = 'delete', attempts = 0, last_error = NULL`,
        docId,
      );
    }
    this.sql.exec('DELETE FROM knowledge_chunks WHERE doc_id = ?', docId);
  }

  private keywordSearch(query: string): ChunkRow[] {
    const match = ftsQuery(query);
    if (!match) return [];
    return this.sql
      .exec<ChunkRow>(
        `SELECT c.doc_id, d.name AS doc_name, c.version, c.seq, c.label, c.text, c.vector_id
         FROM knowledge_chunks_fts f
         JOIN knowledge_chunks c ON c.id = f.rowid
         JOIN knowledge_documents d ON d.id = c.doc_id AND d.version = c.version AND d.status != 'deleted'
         WHERE knowledge_chunks_fts MATCH ?
         ORDER BY bm25(knowledge_chunks_fts)
         LIMIT ?`,
        match,
        CANDIDATES,
      )
      .toArray();
  }

  private async vectorSearch(query: string, timeoutMs?: number): Promise<ChunkRow[]> {
    const vectors = this.options.vectors!;
    const work = (async () => {
      const [values] = await this.embed([query]);
      const result = await vectors.index.query(values, { topK: CANDIDATES, namespace: vectors.namespace });
      return result.matches.map((m) => m.id);
    })();
    let ids: string[];
    try {
      if (timeoutMs === undefined) {
        ids = await work;
      } else {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const late = new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), timeoutMs);
        });
        const first = await Promise.race([work, late]);
        clearTimeout(timer);
        if (first === null) {
          work.catch(() => undefined);
          return [];
        }
        ids = first;
      }
    } catch (error) {
      console.warn('[honi] Knowledge vector search failed; using keyword hits only:', (error as Error).message);
      return [];
    }
    if (ids.length === 0) return [];
    const rows = this.sql
      .exec<ChunkRow>(
        `SELECT c.doc_id, d.name AS doc_name, c.version, c.seq, c.label, c.text, c.vector_id
         FROM knowledge_chunks c
         JOIN knowledge_documents d ON d.id = c.doc_id AND d.version = c.version AND d.status != 'deleted'
         WHERE c.vector_id IN (${ids.map(() => '?').join(', ')})`,
        ...ids,
      )
      .toArray();
    const byId = new Map(rows.map((r) => [r.vector_id, r]));
    return ids.map((id) => byId.get(id)).filter((r): r is ChunkRow => r !== undefined);
  }

  private async embed(texts: string[]): Promise<number[][]> {
    const vectors = this.options.vectors!;
    const ai = vectors.ai as unknown as { run(model: string, inputs: unknown): Promise<unknown> };
    const result = await ai.run(vectors.model ?? DEFAULT_KNOWLEDGE_EMBEDDING_MODEL, { text: texts });
    return (result as { data: number[][] }).data;
  }

  private async runSync(): Promise<SyncResult> {
    if (!this.hasVectors) return { upserted: 0, deleted: 0, pending: 0, awaitingIndex: 0 };
    const vectors = this.options.vectors!;
    let upserted = 0;
    let deleted = 0;

    const deletes = this.sql
      .exec<{ vector_id: string }>("SELECT vector_id FROM knowledge_vector_outbox WHERE op = 'delete' LIMIT 1000")
      .toArray()
      .map((r) => r.vector_id);
    if (deletes.length > 0) {
      try {
        await vectors.index.deleteByIds(deletes);
        this.clearOutbox(deletes, 'delete');
        deleted = deletes.length;
      } catch (error) {
        this.recordFailure(deletes, 'delete', error);
      }
    }

    const upserts = this.sql
      .exec<{ vector_id: string; text: string }>(
        `SELECT o.vector_id, c.text FROM knowledge_vector_outbox o
         JOIN knowledge_chunks c ON c.vector_id = o.vector_id
         WHERE o.op = 'upsert' LIMIT 1000`,
      )
      .toArray();
    for (let i = 0; i < upserts.length; i += EMBED_BATCH) {
      const batch = upserts.slice(i, i + EMBED_BATCH);
      const ids = batch.map((r) => r.vector_id);
      try {
        const values = await this.embed(batch.map((r) => r.text));
        await vectors.index.upsert(
          batch.map((r, j) => ({ id: r.vector_id, values: values[j], namespace: vectors.namespace })),
        );
        this.clearOutbox(ids, 'upsert');
        upserted += batch.length;
      } catch (error) {
        this.recordFailure(ids, 'upsert', error);
      }
    }

    await this.markApplied();
    return {
      upserted,
      deleted,
      pending: this.pendingVectorWrites(),
      awaitingIndex: this.sql
        .exec<{ n: number }>(
          "SELECT COUNT(*) AS n FROM knowledge_documents WHERE status = 'indexing' AND vectors_submitted_at IS NOT NULL",
        )
        .one().n,
    };
  }

  /**
   * Vectorize applies writes asynchronously: an accepted upsert is not yet
   * searchable. A document turns `ready` once `getByIds` has returned every
   * vector of its current version. Ids are never reused, so presence means
   * this version's writes were applied. Progress is saved, and each sync
   * reads back a bounded number of ids. A binding without `getByIds` is
   * taken at its word.
   */
  private async markApplied(): Promise<void> {
    const index = this.options.vectors!.index as Partial<Pick<VectorizeIndex, 'getByIds'>>;
    const waitingDocs = this.sql
      .exec<{ id: string; version: number; chunk_count: number; vectors_verified: number; vectors_submitted_at: number }>(
        `SELECT id, version, chunk_count, vectors_verified, vectors_submitted_at FROM knowledge_documents
         WHERE status = 'indexing' AND vectors_submitted_at IS NOT NULL AND NOT EXISTS (
           SELECT 1 FROM knowledge_vector_outbox o JOIN knowledge_chunks c ON c.vector_id = o.vector_id
           WHERE c.doc_id = knowledge_documents.id AND o.op = 'upsert')
         ORDER BY updated_at`,
      )
      .toArray();
    let budget = APPLY_CHECK_IDS;
    for (const doc of waitingDocs) {
      let verified = doc.vectors_verified;
      if (typeof index.getByIds === 'function') {
        while (verified < doc.chunk_count && budget > 0) {
          const ids = this.sql
            .exec<{ vector_id: string }>(
              'SELECT vector_id FROM knowledge_chunks WHERE doc_id = ? AND version = ? ORDER BY seq LIMIT ? OFFSET ?',
              doc.id,
              doc.version,
              Math.min(GET_BY_IDS_BATCH, budget),
              verified,
            )
            .toArray()
            .map((r) => r.vector_id);
          if (ids.length === 0) break;
          budget -= ids.length;
          let found: unknown[];
          try {
            found = await index.getByIds(ids);
          } catch (error) {
            console.warn('[honi] Could not check knowledge vectors:', (error as Error).message);
            return;
          }
          if (found.length !== ids.length) break;
          verified += ids.length;
        }
      } else {
        verified = doc.chunk_count;
      }
      this.sql.exec(
        `UPDATE knowledge_documents
         SET vectors_verified = ?, status = CASE WHEN ? >= chunk_count THEN 'ready' ELSE status END
         WHERE id = ? AND version = ? AND status = 'indexing' AND vectors_submitted_at = ?`,
        verified,
        verified,
        doc.id,
        doc.version,
        doc.vectors_submitted_at,
      );
      if (budget <= 0) return;
    }
  }

  /** Clear rows only while they still ask for `op`: a supersede during the await re-queued them as something else. */
  private clearOutbox(ids: string[], op: 'upsert' | 'delete'): void {
    this.storage.transactionSync(() => {
      for (const id of ids) {
        this.sql.exec('DELETE FROM knowledge_vector_outbox WHERE vector_id = ? AND op = ?', id, op);
      }
      if (op === 'upsert') {
        this.sql.exec(
          `UPDATE knowledge_documents SET vectors_submitted_at = ?
           WHERE status = 'indexing' AND EXISTS (
             SELECT 1 FROM knowledge_chunks c
             WHERE c.doc_id = knowledge_documents.id AND c.version = knowledge_documents.version
               AND c.vector_id IN (SELECT value FROM json_each(?))
           )`,
          this.nextStamp(),
          JSON.stringify(ids),
        );
        this.sql.exec(
          `INSERT INTO knowledge_vector_outbox (vector_id, op)
           SELECT value, 'delete' FROM json_each(?)
           WHERE value NOT IN (SELECT vector_id FROM knowledge_chunks)
           ON CONFLICT (vector_id) DO NOTHING`,
          JSON.stringify(ids),
        );
      }
    });
  }

  private recordFailure(ids: string[], op: 'upsert' | 'delete', error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.storage.transactionSync(() => {
      for (const id of ids) {
        this.sql.exec(
          'UPDATE knowledge_vector_outbox SET attempts = attempts + 1, last_error = ? WHERE vector_id = ? AND op = ?',
          message.slice(0, 500),
          id,
          op,
        );
      }
    });
  }

  /** The Vectorize id of one chunk. */
  async vectorId(docId: string, version: number, seq: number): Promise<string> {
    return `${await this.docKey(docId)}:${version}:${seq}`;
  }

  /**
   * Vector ids are unique across the whole index, not per namespace, so the
   * document part hashes the tenant's namespace with the document id: two
   * tenants' "faq" never share an id. Hex keeps it well inside 64 bytes.
   */
  private async docKey(id: string): Promise<string> {
    const cached = this.docKeys.get(id);
    if (cached) return cached;
    const key = (await sha256Hex(JSON.stringify([this.options.vectors?.namespace ?? '', id]))).slice(0, 40);
    this.docKeys.set(id, key);
    return key;
  }
}

function toDocument(row: DocRow): KnowledgeDocument {
  return {
    id: row.id,
    name: row.name,
    version: row.version,
    status: row.status,
    chars: row.chars,
    chunks: row.chunk_count,
    updatedAt: row.updated_at,
  };
}
