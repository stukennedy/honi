import type { ChunkOptions } from './chunk.js';
import {
  KnowledgeStore,
  type KnowledgeDocument,
  type KnowledgeHit,
  type KnowledgeSearchOptions,
  type KnowledgeStorage,
  type KnowledgeVectors,
  VersionConflictError,
} from './knowledge.js';
import { TENANT_HEADER, decodeHeaderId, encodeHeaderId, vectorNamespace } from './tenancy.js';
import type { ContextProvider } from './types.js';

export interface KnowledgeBaseConfig {
  /** Durable Object binding of the knowledge base class. Defaults to "KNOWLEDGE". */
  binding?: string;
  /**
   * Hybrid search. Without it the knowledge base searches by keyword only.
   * Use an index of its own, not the one semantic memory writes to.
   */
  vectorize?: {
    /** VectorizeIndex binding. Defaults to "KNOWLEDGE_VECTORS". */
    binding?: string;
    /** Workers AI binding. Defaults to "AI". */
    aiBinding?: string;
    /** Embedding model; its dimensions must match the index. Defaults to `@cf/baai/bge-m3` (1024). */
    model?: string;
  };
  chunk?: ChunkOptions;
  maxDocumentChars?: number;
  /** Delay before retrying vector writes that failed. Defaults to 30 s. */
  syncRetryMs?: number;
}

/** The tenant used when an agent has no `resolveTenant`. */
export const DEFAULT_KNOWLEDGE_TENANT = 'default';

const json = (body: unknown, status = 200) => Response.json(body, { status });
const APPLY_POLL_MS = 2_000;

export interface KnowledgeClient {
  /** With `expectedVersion`, fails (409) unless the stored version is still that one; 0 means "not stored yet". */
  putDocument(
    tenantId: string,
    doc: { id: string; name: string; text: string; expectedVersion?: number },
  ): Promise<KnowledgeDocument>;
  /** `version` is the delete's own version: pass it as `expectedVersion` to recreate the document. */
  deleteDocument(
    tenantId: string,
    id: string,
    options?: { expectedVersion?: number },
  ): Promise<{ removed: boolean; version?: number }>;
  listDocuments(tenantId: string): Promise<KnowledgeDocument[]>;
  /** Re-embeds every live document, e.g. after vectors were first configured or the index or model changed. */
  reindex(tenantId: string): Promise<{ queued: number }>;
  search(
    tenantId: string,
    query: string,
    options?: KnowledgeSearchOptions & { signal?: AbortSignal },
  ): Promise<KnowledgeHit[]>;
}

export interface KnowledgeProviderOptions {
  /** Block label in the prompt. Defaults to "Business documents". */
  name?: string;
  /** Passages per turn. Defaults to 3. */
  limit?: number;
  /** How long the turn waits for the whole search. */
  timeoutMs?: number;
  /** How long the vector half may take inside that; past it keyword hits go alone. */
  vectorTimeoutMs?: number;
}

/**
 * A per-tenant document store for agents: one SQLite-backed Durable Object
 * per tenant holds that tenant's documents, chunks and full-text index, and
 * (optionally) mirrors chunk vectors into a Vectorize namespace of its own.
 *
 * Declare the class under `new_sqlite_classes` in wrangler: it needs the
 * SQLite storage backend.
 */
export function createKnowledgeBase(config: KnowledgeBaseConfig = {}) {
  const binding = config.binding ?? 'KNOWLEDGE';

  class KnowledgeBaseDO implements DurableObject {

    /** @internal */ ctx: DurableObjectState;
    /** @internal */ env: Record<string, unknown>;

    constructor(ctx: DurableObjectState, env: unknown) {
      this.ctx = ctx;
      this.env = env as Record<string, unknown>;
    }

    /** @internal */ storePromise: Promise<KnowledgeStore> | undefined;

    /**
     * The tenant's store. The object is pinned to the first tenant it ever
     * serves, checked before anything is built, so a request for another
     * tenant can never leave a store bound to the wrong namespace.
     */
    /** @internal */
    async storeFor(tenantId: string): Promise<KnowledgeStore> {
      const storage = this.ctx.storage as unknown as KnowledgeStorage;
      storage.sql.exec('CREATE TABLE IF NOT EXISTS knowledge_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      const pinned = storage.sql
        .exec<{ value: string }>("SELECT value FROM knowledge_meta WHERE key = 'tenant'")
        .toArray()[0]?.value;
      if (pinned === undefined) {
        storage.sql.exec("INSERT INTO knowledge_meta (key, value) VALUES ('tenant', ?)", tenantId);
      } else if (pinned !== tenantId) {
        throw new TenantMismatch();
      }
      this.storePromise ??= this.buildStore(tenantId).catch((error) => {
        this.storePromise = undefined;
        throw error;
      });
      return this.storePromise;
    }

    /** @internal */
    async buildStore(tenantId: string): Promise<KnowledgeStore> {
      const storage = this.ctx.storage as unknown as KnowledgeStorage;
      let vectors: KnowledgeVectors | undefined;
      if (config.vectorize) {
        const index = this.env[config.vectorize.binding ?? 'KNOWLEDGE_VECTORS'] as VectorizeIndex | undefined;
        const ai = this.env[config.vectorize.aiBinding ?? 'AI'] as Ai | undefined;
        if (index && ai) {
          vectors = {
            index,
            ai,
            namespace: await vectorNamespace('knowledge', tenantId),
            model: config.vectorize.model,
          };
        } else {
          console.warn('[honi] Knowledge base vectorize configured but its bindings are missing; keyword search only.');
        }
      }
      return new KnowledgeStore(storage, {
        vectors,
        chunk: config.chunk,
        maxDocumentChars: config.maxDocumentChars,
      });
    }

    async fetch(request: Request): Promise<Response> {
      const tenantId = decodeHeaderId(request.headers.get(TENANT_HEADER));
      if (!tenantId) return json({ error: 'Tenant not resolved' }, 403);
      let store: KnowledgeStore;
      try {
        store = await this.storeFor(tenantId);
      } catch (error) {
        if (error instanceof TenantMismatch) return json({ error: 'Wrong tenant for this knowledge base' }, 403);
        throw error;
      }
      await this.ensureSyncScheduled(store);
      const url = new URL(request.url);
      const docMatch = url.pathname.match(/^\/documents\/(.+)$/);
      const expected = url.searchParams.get('expectedVersion');
      const expectedVersion = expected === null ? undefined : Number(expected);
      if (expectedVersion !== undefined && !Number.isInteger(expectedVersion)) {
        return json({ error: '`expectedVersion` must be an integer' }, 400);
      }
      try {
        if (request.method === 'GET' && url.pathname === '/documents') {
          return json({ documents: store.listDocuments() });
        }
        if (request.method === 'PUT' && docMatch) {
          const body = (await request.json()) as { name?: string; text?: string };
          if (typeof body.text !== 'string') return json({ error: '`text` is required' }, 400);
          const doc = await store.putDocument({
            id: decodeURIComponent(docMatch[1]),
            name: body.name ?? decodeURIComponent(docMatch[1]),
            text: body.text,
            expectedVersion,
          });
          await this.wakeNow(store);
          return json(doc);
        }
        if (request.method === 'DELETE' && docMatch) {
          const result = store.deleteDocument(decodeURIComponent(docMatch[1]), { expectedVersion });
          await this.wakeNow(store);
          return json(result);
        }
        if (request.method === 'POST' && url.pathname === '/reindex') {
          const result = await store.reindexVectors();
          await this.wakeNow(store);
          return json(result);
        }
        if (request.method === 'POST' && url.pathname === '/search') {
          const body = (await request.json()) as { query?: string } & KnowledgeSearchOptions;
          if (typeof body.query !== 'string') return json({ error: '`query` is required' }, 400);
          const hits = await store.search(body.query, {
            limit: body.limit,
            vectorTimeoutMs: body.vectorTimeoutMs,
          });
          return json({ hits });
        }
      } catch (error) {
        if (error instanceof VersionConflictError) {
          return json({ error: error.message, currentVersion: error.currentVersion }, 409);
        }
        if (error instanceof Error && /limit|required/.test(error.message)) return json({ error: error.message }, 400);
        throw error;
      }
      return json({ error: 'Not found' }, 404);
    }

    async alarm(): Promise<void> {
      const storage = this.ctx.storage as unknown as KnowledgeStorage;
      storage.sql.exec('CREATE TABLE IF NOT EXISTS knowledge_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
      const tenant = storage.sql
        .exec<{ value: string }>("SELECT value FROM knowledge_meta WHERE key = 'tenant'")
        .toArray()[0]?.value;
      if (tenant === undefined) return;
      this.alarmRunning = true;
      try {
        const store = await this.storeFor(tenant);
        const result = await store.syncVectors();
        if (store.freshVectorWrites() > 0) await this.scheduleSync(store, 0);
        else if (result.pending > 0) await this.scheduleSync(store, config.syncRetryMs ?? 30_000);
        else if (result.awaitingIndex > 0) await this.scheduleSync(store, APPLY_POLL_MS);
      } finally {
        this.alarmRunning = false;
      }
    }

    /** @internal */
    alarmRunning = false;

    /** @internal */
    async scheduleSync(store: KnowledgeStore, delayMs: number): Promise<void> {
      if (!store.hasVectors) return;
      const at = Date.now() + delayMs;
      const current = await this.ctx.storage.getAlarm();
      if (current !== null && current <= at) return;
      await this.ctx.storage.setAlarm(at);
    }

    /**
     * Called straight after a write commits, with no await in between, so
     * the alarm write is coalesced with the write it follows. "Now" is
     * always the earliest time, so no read of the current alarm is needed.
     */
    /** @internal */
    async wakeNow(store: KnowledgeStore): Promise<void> {
      if (store.hasVectors && store.pendingVectorWrites() > 0) await this.ctx.storage.setAlarm(Date.now());
    }

    /**
     * A last resort for work whose wakeup was lost, for example after the
     * platform gave up retrying a failing alarm. An existing alarm is left
     * alone, so reads never shorten a back-off; failed rows wait the retry
     * delay again rather than running at once.
     */
    /** @internal */
    async ensureSyncScheduled(store: KnowledgeStore): Promise<void> {
      if (!store.hasVectors || store.isSyncing || this.alarmRunning) return;
      const fresh = store.freshVectorWrites() > 0;
      const pending = fresh || store.pendingVectorWrites() > 0;
      if (!pending && store.awaitingIndex() === 0) return;
      if ((await this.ctx.storage.getAlarm()) !== null) return;
      const delay = fresh ? 0 : pending ? (config.syncRetryMs ?? 30_000) : APPLY_POLL_MS;
      await this.ctx.storage.setAlarm(Date.now() + delay);
    }
  }

  const stubFor = (env: Record<string, unknown>, tenantId: string) => {
    const ns = env[binding] as DurableObjectNamespace | undefined;
    if (!ns) throw new Error(`Missing Durable Object binding: "${binding}"`);
    return ns.get(ns.idFromName(JSON.stringify(['knowledge', tenantId])));
  };

  const call = async <T>(
    env: Record<string, unknown>,
    tenantId: string,
    path: string,
    init: { method: string; body?: unknown; signal?: AbortSignal },
  ): Promise<T> => {
    const response = await stubFor(env, tenantId).fetch(
      new Request(`https://knowledge${path}`, {
        method: init.method,
        headers: { 'content-type': 'application/json', [TENANT_HEADER]: encodeHeaderId(tenantId) },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: init.signal,
      }),
    );
    const body = (await response.json()) as T & { error?: string };
    if (!response.ok) throw new Error(`Knowledge base ${init.method} ${path} failed (${response.status}): ${body.error ?? ''}`);
    return body;
  };

  const client = (env: Record<string, unknown>): KnowledgeClient => ({
    putDocument: (tenantId, doc) =>
      call(env, tenantId, `/documents/${encodeURIComponent(doc.id)}${versionQuery(doc.expectedVersion)}`, {
        method: 'PUT',
        body: { name: doc.name, text: doc.text },
      }),
    deleteDocument: (tenantId, id, options = {}) =>
      call(env, tenantId, `/documents/${encodeURIComponent(id)}${versionQuery(options.expectedVersion)}`, {
        method: 'DELETE',
      }),
    listDocuments: async (tenantId) =>
      (await call<{ documents: KnowledgeDocument[] }>(env, tenantId, '/documents', { method: 'GET' })).documents,
    reindex: (tenantId) => call(env, tenantId, '/reindex', { method: 'POST' }),
    search: async (tenantId, query, options = {}) =>
      (
        await call<{ hits: KnowledgeHit[] }>(env, tenantId, '/search', {
          method: 'POST',
          body: { query, limit: options.limit, vectorTimeoutMs: options.vectorTimeoutMs },
          signal: options.signal,
        })
      ).hits,
  });

  /** A context provider that searches the turn's tenant's documents with what the user just said. */
  const provider = (options: KnowledgeProviderOptions = {}): ContextProvider => ({
    name: options.name ?? 'Business documents',
    placement: 'turn',
    timeoutMs: options.timeoutMs,
    async provide({ message, tenantId, env, signal }) {
      const hits = await client(env).search(tenantId ?? DEFAULT_KNOWLEDGE_TENANT, message, {
        limit: options.limit ?? 3,
        vectorTimeoutMs: options.vectorTimeoutMs,
        signal,
      });
      return formatKnowledgeHits(hits);
    },
  });

  return { DurableObject: KnowledgeBaseDO, client, provider };
}

class TenantMismatch extends Error {}

const versionQuery = (v?: number) => (v === undefined ? '' : `?expectedVersion=${v}`);

export function formatKnowledgeHits(hits: KnowledgeHit[]): string {
  return hits
    .map((h) => `- ${h.docName}${h.label ? ` › ${h.label}` : ''}: ${h.text.replace(/\s+/g, ' ').trim()}`)
    .join('\n');
}
