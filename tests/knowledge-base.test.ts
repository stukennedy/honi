import { describe, expect, it } from 'bun:test';
import { createAgent } from '../src/agent.js';
import { createKnowledgeBase } from '../src/knowledge-base.js';
import { TENANT_HEADER, THREAD_HEADER } from '../src/tenancy.js';
import { sqliteStorage } from './helpers/sqlite-storage.js';

function namespaceOf(kb: ReturnType<typeof createKnowledgeBase>, env: Record<string, unknown>) {
  const objects = new Map<string, InstanceType<typeof kb.DurableObject>>();
  const alarms = new Map<string, number>();
  const ns = {
    idFromName: (name: string) => ({ name }) as unknown as DurableObjectId,
    get: (id: { name: string }) => {
      let object = objects.get(id.name);
      if (!object) {
        const storage = Object.assign(sqliteStorage(), {
          setAlarm: async (at: number) => void alarms.set(id.name, at),
          getAlarm: async () => alarms.get(id.name) ?? null,
        });
        object = new kb.DurableObject({ storage } as unknown as DurableObjectState, env);
        objects.set(id.name, object);
      }
      return { fetch: (r: Request) => object!.fetch(r) };
    },
  } as unknown as DurableObjectNamespace;
  return { ns, objects, alarms };
}

const DOC = { id: 'faq', name: 'FAQ', text: '# Opening hours\n\nWe are open 9am to 5pm on weekdays.' };

describe('createKnowledgeBase', () => {
  it('keeps each tenant\'s documents in its own object', async () => {
    const kb = createKnowledgeBase();
    const env: Record<string, unknown> = {};
    const { ns, objects } = namespaceOf(kb, env);
    env.KNOWLEDGE = ns;
    const client = kb.client(env);

    await client.putDocument('acme', DOC);
    expect(await client.search('acme', 'when are you open')).toHaveLength(1);
    expect(await client.search('globex', 'when are you open')).toEqual([]);
    expect(objects.size).toBe(2);
    expect(await client.listDocuments('acme')).toMatchObject([{ id: 'faq', status: 'ready' }]);
    expect(await client.deleteDocument('acme', 'faq')).toEqual({ removed: true, version: 2 });
    expect(await client.search('acme', 'open')).toEqual([]);
  });

  it('refuses a request with no tenant, or with another tenant than the object holds', async () => {
    const kb = createKnowledgeBase();
    const env: Record<string, unknown> = {};
    const { ns } = namespaceOf(kb, env);
    env.KNOWLEDGE = ns;
    await kb.client(env).putDocument('acme', DOC);
    const stub = ns.get(ns.idFromName(JSON.stringify(['knowledge', 'acme'])));

    const none = await stub.fetch(new Request('https://knowledge/documents'));
    expect(none.status).toBe(403);
    const other = await stub.fetch(
      new Request('https://knowledge/documents', { headers: { [TENANT_HEADER]: 'globex' } }),
    );
    expect(other.status).toBe(403);
  });

  it('mirrors chunks into the tenant\'s vector namespace from an alarm, and retries a failed sync', async () => {
    const upserts: Array<{ id: string; namespace?: string }> = [];
    let failNext = true;
    const env: Record<string, unknown> = {
      AI: { run: async (_m: string, i: { text: string[] }) => ({ data: i.text.map(() => [1, 0]) }) },
      KNOWLEDGE_VECTORS: {
        upsert: async (v: Array<{ id: string; namespace?: string }>) => {
          if (failNext) {
            failNext = false;
            throw new Error('vectorize down');
          }
          upserts.push(...v);
          return {};
        },
        deleteByIds: async () => ({}),
        query: async () => ({ matches: [] }),
      },
    };
    const kb = createKnowledgeBase({ vectorize: {}, syncRetryMs: 1000 });
    const { ns, objects, alarms } = namespaceOf(kb, env);
    env.KNOWLEDGE = ns;
    const doc = await kb.client(env).putDocument('acme', DOC);
    expect(doc.status).toBe('indexing');
    const name = JSON.stringify(['knowledge', 'acme']);
    expect(alarms.has(name)).toBe(true);

    const object = objects.get(name)!;
    const fire = async () => {
      alarms.delete(name);
      await object.alarm();
    };
    const firstAlarm = alarms.get(name)!;
    await fire();
    expect(alarms.get(name)!).toBeGreaterThan(firstAlarm + 500);
    await fire();
    expect(upserts.map((u) => u.namespace)).toEqual(['tenant:acme']);
    expect((await kb.client(env).listDocuments('acme'))[0].status).toBe('ready');
  });

  it('feeds an agent turn the tenant\'s passages through its provider', async () => {
    const kb = createKnowledgeBase();
    const inputs: Array<{ messages: unknown }> = [];
    const encoder = new TextEncoder();
    const env: Record<string, unknown> = {
      AI: {
        run: async (_m: string, input: { messages: unknown }) => {
          inputs.push(input);
          const frame = (delta: object, finish: string | null) =>
            `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
          return new ReadableStream({
            start(c) {
              c.enqueue(encoder.encode(frame({ role: 'assistant', content: 'Nine to five.' }, null)));
              c.enqueue(encoder.encode(frame({}, 'stop')));
              c.enqueue(encoder.encode('data: [DONE]\n\n'));
              c.close();
            },
          });
        },
      },
    };
    const { ns } = namespaceOf(kb, env);
    env.KNOWLEDGE = ns;
    await kb.client(env).putDocument('acme', DOC);
    await kb.client(env).putDocument('globex', { id: 'faq', name: 'FAQ', text: 'Globex opens at noon.' });

    const agent = createAgent({
      name: 'reception',
      model: 'google/gemini-3.5-flash-lite',
      resolveTenant: () => 'unused-in-do',
      context: [kb.provider({ timeoutMs: 1000 })],
    });
    const state = { storage: { get: async () => undefined, put: async () => {} }, waitUntil: () => {} };
    const instance = new agent.DurableObject(state as unknown as DurableObjectState, env);
    const response = await instance.fetch(
      new Request('https://do/', {
        method: 'POST',
        headers: { 'content-type': 'application/json', [TENANT_HEADER]: 'acme', [THREAD_HEADER]: 'call-1' },
        body: JSON.stringify({ message: 'When do you open?' }),
      }),
    );
    await response.text();
    const sent = JSON.stringify(inputs[0].messages);
    expect(sent).toMatch(/\[Business documents #[0-9a-f]{12}\]/);
    expect(sent).toContain('FAQ › Opening hours: We are open 9am to 5pm on weekdays.');
    expect(sent).not.toContain('Globex');
  });
});

describe('review fixes: knowledge base object', () => {
  it('re-arms vector sync on the next request when a write committed but its alarm was lost', async () => {
    const env: Record<string, unknown> = {
      AI: { run: async (_m: string, i: { text: string[] }) => ({ data: i.text.map(() => [1, 0]) }) },
      KNOWLEDGE_VECTORS: { upsert: async () => ({}), deleteByIds: async () => ({}), query: async () => ({ matches: [] }) },
    };
    const kb = createKnowledgeBase({ vectorize: {} });
    const { ns, alarms } = namespaceOf(kb, env);
    env.KNOWLEDGE = ns;
    await kb.client(env).putDocument('acme', DOC);
    const name = JSON.stringify(['knowledge', 'acme']);
    alarms.delete(name);
    await kb.client(env).listDocuments('acme');
    expect(alarms.has(name)).toBe(true);
  });

  it('a request for another tenant cannot rebind a fresh object\'s store', async () => {
    const kb = createKnowledgeBase();
    const env: Record<string, unknown> = {};
    const { ns } = namespaceOf(kb, env);
    env.KNOWLEDGE = ns;
    const stub = ns.get(ns.idFromName('fresh'));
    const [a, b] = await Promise.all([
      stub.fetch(new Request('https://knowledge/documents', { headers: { [TENANT_HEADER]: 'acme' } })),
      stub.fetch(new Request('https://knowledge/documents', { headers: { [TENANT_HEADER]: 'globex' } })),
    ]);
    expect([a.status, b.status]).toEqual([200, 403]);
  });

  it('answers a stale expectedVersion with 409', async () => {
    const kb = createKnowledgeBase();
    const env: Record<string, unknown> = {};
    const { ns } = namespaceOf(kb, env);
    env.KNOWLEDGE = ns;
    const client = kb.client(env);
    await client.putDocument('acme', { ...DOC, expectedVersion: 0 });
    await expect(client.putDocument('acme', { ...DOC, text: 'changed', expectedVersion: 0 })).rejects.toThrow('409');
    await expect(client.deleteDocument('acme', 'faq', { expectedVersion: 2 })).rejects.toThrow('409');
    expect(await client.deleteDocument('acme', 'faq', { expectedVersion: 1 })).toEqual({ removed: true, version: 2 });
  });
});

describe('review fixes: alarm back-off', () => {
  it('a read does not cut short the retry delay of writes that already failed', async () => {
    const env: Record<string, unknown> = {
      AI: { run: async (_m: string, i: { text: string[] }) => ({ data: i.text.map(() => [1, 0]) }) },
      KNOWLEDGE_VECTORS: {
        upsert: async () => {
          throw new Error('down');
        },
        deleteByIds: async () => ({}),
        query: async () => ({ matches: [] }),
      },
    };
    const kb = createKnowledgeBase({ vectorize: {}, syncRetryMs: 30_000 });
    const { ns, objects, alarms } = namespaceOf(kb, env);
    env.KNOWLEDGE = ns;
    await kb.client(env).putDocument('acme', DOC);
    const name = JSON.stringify(['knowledge', 'acme']);
    alarms.delete(name);
    await objects.get(name)!.alarm();
    const retryAt = alarms.get(name)!;
    expect(retryAt).toBeGreaterThan(Date.now() + 20_000);
    alarms.delete(name);
    await kb.client(env).listDocuments('acme');
    expect(alarms.get(name)!).toBeGreaterThan(Date.now() + 20_000);
  });
});

describe('review fixes: reads during the first sync', () => {
  it('a read while the first upsert is in flight leaves the retry delay to the alarm', async () => {
    let release!: () => void;
    const blocked = new Promise<void>((r) => (release = r));
    const env: Record<string, unknown> = {
      AI: { run: async (_m: string, i: { text: string[] }) => ({ data: i.text.map(() => [1, 0]) }) },
      KNOWLEDGE_VECTORS: {
        upsert: async () => {
          await blocked;
          throw new Error('down');
        },
        deleteByIds: async () => ({}),
        query: async () => ({ matches: [] }),
      },
    };
    const kb = createKnowledgeBase({ vectorize: {}, syncRetryMs: 30_000 });
    const { ns, objects, alarms } = namespaceOf(kb, env);
    env.KNOWLEDGE = ns;
    await kb.client(env).putDocument('acme', DOC);
    const name = JSON.stringify(['knowledge', 'acme']);
    alarms.delete(name);
    const running = objects.get(name)!.alarm();
    await new Promise((r) => setTimeout(r, 5));
    await kb.client(env).listDocuments('acme');
    expect(alarms.has(name)).toBe(false);
    release();
    await running;
    expect(alarms.get(name)!).toBeGreaterThan(Date.now() + 20_000);
  });
});

describe('review fixes: lost alarm after failures', () => {
  it('a read re-arms failed work whose alarm the platform gave up on, after the retry delay', async () => {
    const env: Record<string, unknown> = {
      AI: { run: async (_m: string, i: { text: string[] }) => ({ data: i.text.map(() => [1, 0]) }) },
      KNOWLEDGE_VECTORS: {
        upsert: async () => {
          throw new Error('down');
        },
        deleteByIds: async () => ({}),
        query: async () => ({ matches: [] }),
      },
    };
    const kb = createKnowledgeBase({ vectorize: {}, syncRetryMs: 30_000 });
    const { ns, objects, alarms } = namespaceOf(kb, env);
    env.KNOWLEDGE = ns;
    await kb.client(env).putDocument('acme', DOC);
    const name = JSON.stringify(['knowledge', 'acme']);
    alarms.delete(name);
    await objects.get(name)!.alarm();
    alarms.delete(name);
    await kb.client(env).listDocuments('acme');
    const at = alarms.get(name);
    expect(at).toBeDefined();
    expect(at!).toBeGreaterThan(Date.now() + 20_000);
  });
});
