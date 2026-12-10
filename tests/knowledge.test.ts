import { describe, expect, it } from 'bun:test';
import { chunkText } from '../src/chunk.js';
import { KnowledgeStore, VersionConflictError, ftsQuery } from '../src/knowledge.js';
import { barrier, failOnCall } from './helpers/fault.js';
import { sqliteStorage } from './helpers/sqlite-storage.js';

const HOURS = `# Opening hours

We are open 9am to 5pm, Monday to Friday. Closed on bank holidays.

# Parking

Free parking is available behind the building for up to two hours.`;

function fakeVectorIndex() {
  const stored = new Map<string, { namespace?: string }>();
  let nextQuery: string[] = [];
  const log: string[] = [];
  let holding = false;
  const queued = new Map<string, { namespace?: string }>();
  const index = {
    getByIds: async (ids: string[]) => ids.filter((id) => stored.has(id)).map((id) => ({ id })),
    upsert: async (vectors: Array<{ id: string; namespace?: string }>) => {
      log.push(`upsert:${vectors.map((v) => v.id).join(',')}`);
      for (const v of vectors) (holding ? queued : stored).set(v.id, { namespace: v.namespace });
      return { mutationId: 'm' };
    },
    deleteByIds: async (ids: string[]) => {
      log.push(`delete:${ids.join(',')}`);
      for (const id of ids) stored.delete(id);
      return { mutationId: 'm' };
    },
    query: async (_values: number[], options: { namespace?: string }) => ({
      matches: nextQuery
        .filter((id) => stored.get(id)?.namespace === options.namespace)
        .map((id, i) => ({ id, score: 0.9 - i * 0.01 })),
      count: nextQuery.length,
    }),
  };
  return {
    index: index as unknown as VectorizeIndex,
    raw: index,
    stored,
    log,
    answer: (ids: string[]) => (nextQuery = ids),
    hold: (on: boolean) => {
      holding = on;
      if (!on) for (const [id, v] of queued) stored.set(id, v), queued.delete(id);
    },
  };
}

function fakeAi(gate?: () => Promise<void>) {
  const ai = {
    calls: 0,
    run: async (_model: string, inputs: { text: string[] }) => {
      ai.calls += 1;
      if (gate) await gate();
      return { data: inputs.text.map(() => [0.1, 0.2]) };
    },
  };
  return ai;
}

function vectorStore(options: { gate?: () => Promise<void> } = {}) {
  const storage = sqliteStorage();
  const vec = fakeVectorIndex();
  const ai = fakeAi(options.gate);
  const store = new KnowledgeStore(storage, {
    vectors: { index: vec.index, ai: ai as unknown as Ai, namespace: 'tenant:acme' },
  });
  return { storage, vec, ai, store };
}

const rowCount = (storage: ReturnType<typeof sqliteStorage>, table: string) =>
  (storage.db.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe('chunkText', () => {
  it('labels chunks by their heading and never mixes two sections', () => {
    const chunks = chunkText(HOURS);
    expect(chunks.map((c) => c.label)).toEqual(['Opening hours', 'Parking']);
    expect(chunks[0].text).toContain('9am to 5pm');
    expect(chunks[1].text).not.toContain('9am');
  });

  it('keeps every chunk under maxChars, splitting long paragraphs at sentences', () => {
    const long = Array.from({ length: 80 }, (_, i) => `Sentence number ${i} is here.`).join(' ');
    const chunks = chunkText(long, { targetChars: 300, maxChars: 400 });
    expect(chunks.length).toBeGreaterThan(3);
    expect(chunks.every((c) => c.text.length <= 400)).toBe(true);
    expect(chunks.map((c) => c.text).join(' ').replace(/\s+/g, ' ')).toBe(long);
  });
});

describe('ftsQuery', () => {
  it('quotes words so caller text is never FTS5 syntax', () => {
    expect(ftsQuery('hours" OR NEAR(x')).toBe('"hours" OR "or" OR "near"');
    expect(ftsQuery('?! a')).toBe('');
  });
});

describe('KnowledgeStore without vectors', () => {
  it('finds a document by keyword as soon as it is stored, cited by section', async () => {
    const store = new KnowledgeStore(sqliteStorage());
    const doc = await store.putDocument({ id: 'faq', name: 'FAQ', text: HOURS });
    expect(doc).toMatchObject({ version: 1, status: 'ready', chunks: 2 });
    const [hit] = await store.search('When are you open on Monday?');
    expect(hit).toMatchObject({ docId: 'faq', docName: 'FAQ', label: 'Opening hours', matchedBy: ['keyword'] });
  });

  it('swaps a replaced version whole and treats an unchanged resend as a no-op', async () => {
    const store = new KnowledgeStore(sqliteStorage());
    await store.putDocument({ id: 'faq', name: 'FAQ', text: HOURS });
    const again = await store.putDocument({ id: 'faq', name: 'FAQ', text: HOURS });
    expect(again.version).toBe(1);
    const next = await store.putDocument({ id: 'faq', name: 'FAQ', text: '# Opening hours\n\nNow open 8am to 8pm daily.' });
    expect(next.version).toBe(2);
    const hits = await store.search('open hours');
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ version: 2, label: 'Opening hours' });
    expect(hits[0].text).toContain('Now open 8am to 8pm daily.');
  });

  it('takes a deleted document out of search and never reuses its version numbers', async () => {
    const store = new KnowledgeStore(sqliteStorage());
    await store.putDocument({ id: 'faq', name: 'FAQ', text: HOURS });
    expect(store.deleteDocument('faq')).toEqual({ removed: true, version: 2 });
    expect(store.deleteDocument('faq')).toEqual({ removed: false, version: 2 });
    expect(await store.search('parking')).toEqual([]);
    expect(store.listDocuments()).toEqual([]);
    const back = await store.putDocument({ id: 'faq', name: 'FAQ', text: HOURS });
    expect(back.version).toBe(3);
  });

  it('refuses a document over the size limit', async () => {
    const store = new KnowledgeStore(sqliteStorage(), { maxDocumentChars: 10 });
    await expect(store.putDocument({ id: 'x', name: 'X', text: 'x'.repeat(11) })).rejects.toThrow('limit');
  });
});

describe('KnowledgeStore with vectors', () => {
  it('queues upserts in the tenant namespace and is ready once they are applied', async () => {
    const { store, vec } = vectorStore();
    const doc = await store.putDocument({ id: 'faq', name: 'FAQ', text: HOURS });
    expect(doc.status).toBe('indexing');
    expect(await store.syncVectors()).toEqual({ upserted: 2, deleted: 0, pending: 0, awaitingIndex: 0 });
    expect([...vec.stored.values()].every((v) => v.namespace === 'tenant:acme')).toBe(true);
    expect(store.getDocument('faq')?.status).toBe('ready');
  });

  it('merges vector and keyword ranks, and drops vectors of a superseded version', async () => {
    const { store, vec } = vectorStore();
    await store.putDocument({ id: 'faq', name: 'FAQ', text: HOURS });
    await store.syncVectors();
    vec.answer([await store.vectorId('faq', 1, 1), await store.vectorId('faq', 1, 0)]);
    const hits = await store.search('when do you shut', { limit: 2 });
    expect(hits[0]).toMatchObject({ label: 'Parking', matchedBy: ['vector'] });

    await store.putDocument({ id: 'faq', name: 'FAQ', text: '# Opening hours\n\nNow open 8am to 8pm.' });
    const after = await store.search('when do you shut');
    expect(after.every((h) => h.version === 2)).toBe(true);
  });

  it('answers by keyword alone when the vector half misses its deadline', async () => {
    let release!: () => void;
    const slow = new Promise<void>((r) => (release = r));
    const { store, vec } = vectorStore({ gate: () => slow });
    await store.putDocument({ id: 'faq', name: 'FAQ', text: HOURS });
    vec.answer([await store.vectorId('faq', 1, 1)]);
    const started = Date.now();
    const hits = await store.search('parking', { vectorTimeoutMs: 20 });
    expect(Date.now() - started).toBeLessThan(200);
    expect(hits.map((h) => h.matchedBy)).toEqual([['keyword']]);
    release();
  });

  it('deletes every vector of a deleted document on the next sync', async () => {
    const { store, vec } = vectorStore();
    await store.putDocument({ id: 'faq', name: 'FAQ', text: HOURS });
    await store.syncVectors();
    store.deleteDocument('faq');
    expect(await store.syncVectors()).toEqual({ upserted: 0, deleted: 2, pending: 0, awaitingIndex: 0 });
    expect(vec.stored.size).toBe(0);
  });
});

describe('KnowledgeStore writes: interrupted', () => {
  it('leaves nothing half-written when a statement inside putDocument throws, and a retry applies once', async () => {
    const { storage, store } = vectorStore();
    const exec = storage.sql.exec.bind(storage.sql);
    storage.sql.exec = failOnCall(exec, 3) as typeof storage.sql.exec;
    await expect(store.putDocument({ id: 'faq', name: 'FAQ', text: HOURS })).rejects.toThrow('injected');
    expect(rowCount(storage, 'knowledge_documents')).toBe(0);
    expect(rowCount(storage, 'knowledge_chunks')).toBe(0);
    expect(rowCount(storage, 'knowledge_vector_outbox')).toBe(0);
    expect(await store.search('parking')).toEqual([]);

    storage.sql.exec = exec as typeof storage.sql.exec;
    const doc = await store.putDocument({ id: 'faq', name: 'FAQ', text: HOURS });
    expect(doc.version).toBe(1);
    expect(rowCount(storage, 'knowledge_chunks')).toBe(2);
    expect(rowCount(storage, 'knowledge_vector_outbox')).toBe(2);
  });

  it('keeps the outbox when Vectorize fails mid-sync, and the retry neither duplicates nor loses a write', async () => {
    const { store, vec } = vectorStore();
    await store.putDocument({ id: 'faq', name: 'FAQ', text: HOURS });
    const upsert = vec.raw.upsert;
    vec.raw.upsert = failOnCall(upsert, 1, new Error('vectorize down'));
    const first = await store.syncVectors();
    expect(first).toEqual({ upserted: 0, deleted: 0, pending: 2, awaitingIndex: 0 });
    expect(store.getDocument('faq')?.status).toBe('indexing');

    const second = await store.syncVectors();
    expect(second).toEqual({ upserted: 2, deleted: 0, pending: 0, awaitingIndex: 0 });
    expect(vec.stored.size).toBe(2);
    expect(store.getDocument('faq')?.status).toBe('ready');
  });

  it('queues a delete for vectors a sync wrote after their version was replaced', async () => {
    const gate = barrier(2);
    let holding = true;
    const { store, vec } = vectorStore({ gate: () => (holding ? gate.wait() : Promise.resolve()) });
    await store.putDocument({ id: 'faq', name: 'FAQ', text: HOURS });
    const sync = store.syncVectors();
    await store.putDocument({ id: 'faq', name: 'FAQ', text: '# Hours\n\nNow 8 to 8.' });
    holding = false;
    await gate.wait();
    await sync;

    while ((await store.syncVectors()).pending > 0);
    expect([...vec.stored.keys()].sort()).toEqual([await store.vectorId('faq', 2, 0)]);
    expect(store.getDocument('faq')).toMatchObject({ version: 2, status: 'ready' });
  });
});

describe('KnowledgeStore writes: concurrent', () => {
  it('two different versions sent together both apply, in order, with only the last searchable', async () => {
    const { storage, store } = vectorStore();
    const [a, b] = await Promise.all([
      store.putDocument({ id: 'faq', name: 'FAQ', text: '# Hours\n\nOpen nine to five.' }),
      store.putDocument({ id: 'faq', name: 'FAQ', text: '# Hours\n\nOpen eight to eight.' }),
    ]);
    expect([a.version, b.version].sort()).toEqual([1, 2]);
    const final = store.getDocument('faq')!;
    expect(final.version).toBe(2);
    const chunks = storage.db.query('SELECT version FROM knowledge_chunks').all() as Array<{ version: number }>;
    expect(chunks.every((c) => c.version === 2)).toBe(true);
    const ops = storage.db
      .query('SELECT vector_id, op FROM knowledge_vector_outbox ORDER BY vector_id')
      .all();
    const expected = [
      { vector_id: await store.vectorId('faq', 1, 0), op: 'delete' },
      { vector_id: await store.vectorId('faq', 2, 0), op: 'upsert' },
    ].sort((x, y) => x.vector_id.localeCompare(y.vector_id));
    expect(ops).toEqual(expected);
  });

  it('the same text sent twice together is stored once', async () => {
    const { storage, store } = vectorStore();
    const [a, b] = await Promise.all([
      store.putDocument({ id: 'faq', name: 'FAQ', text: HOURS }),
      store.putDocument({ id: 'faq', name: 'FAQ', text: HOURS }),
    ]);
    expect([a.version, b.version]).toEqual([1, 1]);
    expect(rowCount(storage, 'knowledge_chunks')).toBe(2);
  });

  it('overlapping syncs share one run', async () => {
    const { store, vec } = vectorStore();
    await store.putDocument({ id: 'faq', name: 'FAQ', text: HOURS });
    const [x, y] = await Promise.all([store.syncVectors(), store.syncVectors()]);
    expect(x).toEqual(y);
    expect(vec.log.filter((l) => l.startsWith('upsert'))).toHaveLength(1);
  });
});

describe('review fixes: knowledge store', () => {
  it('gives two tenants\' same-named documents different vector ids in a shared index', async () => {
    const shared = fakeVectorIndex();
    const make = (namespace: string) =>
      new KnowledgeStore(sqliteStorage(), {
        vectors: { index: shared.index, ai: fakeAi() as unknown as Ai, namespace },
      });
    const acme = make('tenant:acme');
    const globex = make('tenant:globex');
    await acme.putDocument({ id: 'faq', name: 'FAQ', text: HOURS });
    await globex.putDocument({ id: 'faq', name: 'FAQ', text: HOURS });
    await acme.syncVectors();
    await globex.syncVectors();
    expect(shared.stored.size).toBe(4);
    acme.deleteDocument('faq');
    await acme.syncVectors();
    expect([...shared.stored.values()].every((v) => v.namespace === 'tenant:globex')).toBe(true);
    expect(shared.stored.size).toBe(2);
  });

  it('refuses a late retry of an older PUT once a newer version is stored', async () => {
    const store = new KnowledgeStore(sqliteStorage());
    await store.putDocument({ id: 'faq', name: 'FAQ', text: 'Open nine to five.', expectedVersion: 0 });
    await store.putDocument({ id: 'faq', name: 'FAQ', text: 'Open eight to eight.', expectedVersion: 1 });
    await expect(
      store.putDocument({ id: 'faq', name: 'FAQ', text: 'Open nine to five.', expectedVersion: 0 }),
    ).rejects.toBeInstanceOf(VersionConflictError);
    expect((await store.search('open'))[0].text).toBe('Open eight to eight.');
    const retry = await store.putDocument({ id: 'faq', name: 'FAQ', text: 'Open eight to eight.', expectedVersion: 1 });
    expect(retry.version).toBe(2);
  });

  it('refuses a replayed DELETE once the document was uploaded again', async () => {
    const store = new KnowledgeStore(sqliteStorage());
    await store.putDocument({ id: 'faq', name: 'FAQ', text: HOURS });
    expect(store.deleteDocument('faq', { expectedVersion: 1 })).toEqual({ removed: true, version: 2 });
    await store.putDocument({ id: 'faq', name: 'FAQ', text: HOURS, expectedVersion: 2 });
    expect(() => store.deleteDocument('faq', { expectedVersion: 1 })).toThrow(VersionConflictError);
    expect(store.listDocuments()).toHaveLength(1);
  });

  it('stays indexing until Vectorize has applied the writes', async () => {
    const { store, vec } = vectorStore();
    vec.hold(true);
    await store.putDocument({ id: 'faq', name: 'FAQ', text: HOURS });
    expect(await store.syncVectors()).toEqual({ upserted: 2, deleted: 0, pending: 0, awaitingIndex: 1 });
    expect(store.getDocument('faq')?.status).toBe('indexing');
    vec.hold(false);
    expect((await store.syncVectors()).awaitingIndex).toBe(0);
    expect(store.getDocument('faq')?.status).toBe('ready');
  });
});

describe('review fixes: final round', () => {
  it('upgrades a store created before the readiness columns existed', async () => {
    const storage = sqliteStorage();
    storage.db.run(`CREATE TABLE knowledge_documents (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, version INTEGER NOT NULL, content_hash TEXT NOT NULL,
      status TEXT NOT NULL, chars INTEGER NOT NULL, chunk_count INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
    const store = new KnowledgeStore(storage);
    expect((await store.putDocument({ id: 'faq', name: 'FAQ', text: HOURS })).version).toBe(1);
  });

  it('a replayed create cannot bring back a document deleted since', async () => {
    const store = new KnowledgeStore(sqliteStorage());
    await store.putDocument({ id: 'faq', name: 'FAQ', text: HOURS, expectedVersion: 0 });
    store.deleteDocument('faq', { expectedVersion: 1 });
    await expect(
      store.putDocument({ id: 'faq', name: 'FAQ', text: HOURS, expectedVersion: 0 }),
    ).rejects.toBeInstanceOf(VersionConflictError);
    expect(await store.search('parking')).toEqual([]);
  });

  it('never gives two tenants the same vector id, whatever their ids contain', async () => {
    const a = new KnowledgeStore(sqliteStorage(), {
      vectors: { index: fakeVectorIndex().index, ai: fakeAi() as unknown as Ai, namespace: 'acme' },
    });
    const b = new KnowledgeStore(sqliteStorage(), {
      vectors: { index: fakeVectorIndex().index, ai: fakeAi() as unknown as Ai, namespace: 'acme\u0000branch' },
    });
    expect(await a.vectorId('branch\u0000faq', 1, 0)).not.toBe(await b.vectorId('faq', 1, 0));
  });

  it('turns ready once its vectors can be read back, however idle or busy the index is', async () => {
    const { store, vec } = vectorStore();
    vec.raw.upsert = (async (v: Array<{ id: string; namespace?: string }>) => {
      for (const x of v) vec.stored.set(x.id, { namespace: x.namespace });
      return { mutationId: 'mut-7' };
    }) as typeof vec.raw.upsert;
    (vec.raw as unknown as { describe: () => Promise<unknown> }).describe = async () => ({
      processedUpToDatetime: new Date(Date.now() - 60_000).toISOString(),
      processedUpToMutation: 'mut-7',
    });
    await store.putDocument({ id: 'faq', name: 'FAQ', text: HOURS });
    await store.syncVectors();
    expect(store.getDocument('faq')?.status).toBe('ready');
  });

  it('two conditional writes from the same version: one applies, the other conflicts', async () => {
    const store = new KnowledgeStore(sqliteStorage());
    await store.putDocument({ id: 'faq', name: 'FAQ', text: HOURS });
    const results = await Promise.allSettled([
      store.putDocument({ id: 'faq', name: 'FAQ', text: 'A', expectedVersion: 1 }),
      store.putDocument({ id: 'faq', name: 'FAQ', text: 'B', expectedVersion: 1 }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(store.getDocument('faq')?.version).toBe(2);
  });
});

describe('review fixes: bounded readiness checks', () => {
  it('reads back a large document across several syncs, keeping progress', async () => {
    const vec = fakeVectorIndex();
    const store = new KnowledgeStore(sqliteStorage(), {
      vectors: { index: vec.index, ai: fakeAi() as unknown as Ai, namespace: 'tenant:acme' },
      chunk: { targetChars: 10, maxChars: 60 },
    });
    let reads = 0;
    const getByIds = vec.raw.getByIds;
    vec.raw.getByIds = async (ids: string[]) => ((reads += 1), getByIds(ids));
    const text = Array.from({ length: 450 }, (_, i) => `Paragraph ${i} about hours.`).join('\n\n');
    const doc = await store.putDocument({ id: 'big', name: 'Big', text });
    expect(doc.chunks).toBe(450);

    const first = await store.syncVectors();
    expect(first.awaitingIndex).toBe(1);
    expect(reads).toBe(10);
    let syncs = 1;
    while (store.getDocument('big')!.status === 'indexing' && syncs < 10) {
      await store.syncVectors();
      syncs += 1;
    }
    expect(store.getDocument('big')!.status).toBe('ready');
    expect(syncs).toBe(3);
    expect(reads).toBe(Math.ceil(450 / 20));
  });
});

describe('review fixes: full review 2', () => {
  it('calls the AI binding as a method, keeping its receiver', async () => {
    const vec = fakeVectorIndex();
    class ReceiverAi {
      #model = 'ok';
      async run(_m: string, inputs: { text: string[] }) {
        if (this.#model !== 'ok') throw new Error('lost receiver');
        return { data: inputs.text.map(() => [1, 0]) };
      }
    }
    const store = new KnowledgeStore(sqliteStorage(), {
      vectors: { index: vec.index, ai: new ReceiverAi() as unknown as Ai, namespace: 'tenant:acme' },
    });
    await store.putDocument({ id: 'faq', name: 'FAQ', text: HOURS });
    expect((await store.syncVectors()).pending).toBe(0);
  });

  it('treats a name and text that share a separator as a change', async () => {
    const store = new KnowledgeStore(sqliteStorage());
    await store.putDocument({ id: 'faq', name: 'FAQ\u0000Closed', text: 'Open' });
    const next = await store.putDocument({ id: 'faq', name: 'FAQ', text: 'Closed\u0000Open', expectedVersion: 1 });
    expect(next.version).toBe(2);
  });

  it('does not return keyword hits from a document deleted while the vector search ran', async () => {
    let release!: () => void;
    const { store, vec } = vectorStore({ gate: () => new Promise<void>((r) => (release = r)) });
    await store.putDocument({ id: 'faq', name: 'FAQ', text: HOURS });
    const searching = store.search('parking');
    await new Promise((r) => setTimeout(r, 0));
    store.deleteDocument('faq');
    release();
    expect(await searching).toEqual([]);
    expect(vec.stored.size).toBe(0);
  });

  it('a failed upsert does not count against delete rows queued during it', async () => {
    let release!: () => void;
    const { store, storage, vec } = vectorStore({ gate: () => new Promise<void>((r) => (release = r)) });
    vec.raw.upsert = async () => {
      throw new Error('down');
    };
    await store.putDocument({ id: 'faq', name: 'FAQ', text: HOURS });
    const syncing = store.syncVectors();
    await new Promise((r) => setTimeout(r, 0));
    store.deleteDocument('faq');
    release();
    await syncing;
    const rows = storage.db
      .query("SELECT attempts FROM knowledge_vector_outbox WHERE op = 'delete'")
      .all() as Array<{ attempts: number }>;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.attempts === 0)).toBe(true);
  });
});

describe('reindexVectors', () => {
  it('embeds documents stored before vectors were configured', async () => {
    const storage = sqliteStorage();
    await new KnowledgeStore(storage).putDocument({ id: 'faq', name: 'FAQ', text: HOURS });
    const vec = fakeVectorIndex();
    const store = new KnowledgeStore(storage, {
      vectors: { index: vec.index, ai: fakeAi() as unknown as Ai, namespace: 'tenant:acme' },
    });
    expect((await store.reindexVectors()).queued).toBe(2);
    expect(store.getDocument('faq')?.status).toBe('indexing');
    await store.syncVectors();
    expect(vec.stored.size).toBe(2);
    expect(store.getDocument('faq')?.status).toBe('ready');
  });
});

describe('reindexVectors gives fresh, tenant-specific ids', () => {
  const legacy = async () => {
    const storage = sqliteStorage();
    await new KnowledgeStore(storage).putDocument({ id: 'faq', name: 'FAQ', text: HOURS });
    return storage;
  };

  it('two tenants reindexing the same document id never share a vector', async () => {
    const vec = fakeVectorIndex();
    const stores = await Promise.all(
      ['tenant:a', 'tenant:b'].map(async (namespace) =>
        new KnowledgeStore(await legacy(), {
          vectors: { index: vec.index, ai: fakeAi() as unknown as Ai, namespace },
        }),
      ),
    );
    for (const store of stores) {
      await store.reindexVectors();
      await store.syncVectors();
    }
    expect(vec.stored.size).toBe(4);
    stores[0].deleteDocument('faq');
    await stores[0].syncVectors();
    expect(vec.stored.size).toBe(2);
  });

  it('stays indexing until the new vectors are applied, even when the old ones are present', async () => {
    const { store, vec } = vectorStore();
    await store.putDocument({ id: 'faq', name: 'FAQ', text: HOURS });
    await store.syncVectors();
    expect(store.getDocument('faq')?.status).toBe('ready');
    vec.hold(true);
    await store.reindexVectors();
    await store.syncVectors();
    expect(store.getDocument('faq')?.status).toBe('indexing');
    vec.hold(false);
    await store.syncVectors();
    expect(store.getDocument('faq')?.status).toBe('ready');
    expect(vec.stored.size).toBe(2);
  });
});

describe('a reindex during a readiness check', () => {
  it('is not marked ready by the check that read the old ids', async () => {
    const { store, vec } = vectorStore();
    await store.putDocument({ id: 'faq', name: 'FAQ', text: HOURS });
    vec.hold(true);
    await store.syncVectors();
    vec.hold(false);
    let release!: () => void;
    const getByIds = vec.raw.getByIds;
    vec.raw.getByIds = async (ids: string[]) => {
      await new Promise<void>((r) => (release = r));
      return getByIds(ids);
    };
    const checking = store.syncVectors();
    await new Promise((r) => setTimeout(r, 0));
    await store.reindexVectors();
    vec.raw.getByIds = getByIds;
    vec.hold(true);
    release();
    await checking;
    await store.syncVectors();
    expect(store.getDocument('faq')?.status).toBe('indexing');
  });
});
