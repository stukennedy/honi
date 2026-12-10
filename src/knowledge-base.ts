import type { ChunkOptions } from './chunk.js';
import {
  KnowledgeStore,
  type KnowledgeDocument,
  type KnowledgeHit,
  type KnowledgeSearchOptions,
  type KnowledgeStorage,
  type KnowledgeVectors,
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

export interface KnowledgeClient {
  putDocument(tenantId: string, doc: { id: string; name: string; text: string }): Promise<KnowledgeDocument>;
  deleteDocument(tenantId: string, id: string): Promise<{ removed: boolean }>;
  listDocuments(tenantId: string): Promise<KnowledgeDocument[]>;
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
    /** @internal */ store: KnowledgeStore | undefined;

    /** @internal */ ctx: DurableObjectState;
    /** @internal */ env: Record<string, unknown>;

    constructor(ctx: DurableObjectState, env: unknown) {
      this.ctx = ctx;
      this.env = env as Record<string, unknown>;
    }

    /** @internal */
    async storeFor(tenantId: string): Promise<KnowledgeStore> {
      const storage = this.ctx.storage as unknown as KnowledgeStorage;
      if (!this.store) {
        storage.sql.exec('CREATE TABLE IF NOT EXISTS knowledge_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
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
        this.store = new KnowledgeStore(storage, {
          vectors,
          chunk: config.chunk,
          maxDocumentChars: config.maxDocumentChars,
        });
      }
      const pinned = storage.sql
        .exec<{ value: string }>("SELECT value FROM knowledge_meta WHERE key = 'tenant'")
        .toArray()[0]?.value;
      if (pinned === undefined) {
        storage.sql.exec("INSERT INTO knowledge_meta (key, value) VALUES ('tenant', ?)", tenantId);
      } else if (pinned !== tenantId) {
        throw new TenantMismatch();
      }
      return this.store;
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
      const url = new URL(request.url);
      const docMatch = url.pathname.match(/^\/documents\/(.+)$/);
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
          });
          await this.scheduleSync(store, 0);
          return json(doc);
        }
        if (request.method === 'DELETE' && docMatch) {
          const result = store.deleteDocument(decodeURIComponent(docMatch[1]));
          await this.scheduleSync(store, 0);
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
        if (error instanceof Error && /limit|required/.test(error.message)) return json({ error: error.message }, 400);
        throw error;
      }
      return json({ error: 'Not found' }, 404);
    }

    async alarm(): Promise<void> {
      const storage = this.ctx.storage as unknown as KnowledgeStorage;
      const tenant = storage.sql
        .exec<{ value: string }>("SELECT value FROM knowledge_meta WHERE key = 'tenant'")
        .toArray()[0]?.value;
      if (tenant === undefined) return;
      const store = await this.storeFor(tenant);
      const result = await store.syncVectors();
      if (result.pending > 0) await this.scheduleSync(store, config.syncRetryMs ?? 30_000);
    }

    /** @internal */
    async scheduleSync(store: KnowledgeStore, delayMs: number): Promise<void> {
      if (!store.hasVectors || store.pendingVectorWrites() === 0) return;
      await this.ctx.storage.setAlarm(Date.now() + delayMs);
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
      call(env, tenantId, `/documents/${encodeURIComponent(doc.id)}`, {
        method: 'PUT',
        body: { name: doc.name, text: doc.text },
      }),
    deleteDocument: (tenantId, id) =>
      call(env, tenantId, `/documents/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    listDocuments: async (tenantId) =>
      (await call<{ documents: KnowledgeDocument[] }>(env, tenantId, '/documents', { method: 'GET' })).documents,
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

export function formatKnowledgeHits(hits: KnowledgeHit[]): string {
  return hits
    .map((h) => `- ${h.docName}${h.label ? ` › ${h.label}` : ''}: ${h.text.replace(/\s+/g, ' ').trim()}`)
    .join('\n');
}
