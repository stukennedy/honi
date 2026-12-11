import { describe, expect, it } from 'bun:test';
import { createAgent } from '../src/agent.js';
import { routeToAgent } from '../src/multiagent.js';
import { SemanticMemory } from '../src/semantic.js';
import { TENANT_HEADER, THREAD_HEADER, agentObjectName, decodeHeaderId, vectorNamespace } from '../src/tenancy.js';
import { tool } from '../src/tool.js';
import { z } from 'zod';

function fakeStorage(): DurableObjectStorage {
  const values = new Map<string, unknown>();
  return {
    get: async <T>(key: string) => values.get(key) as T | undefined,
    put: async (key: string, value: unknown) => void values.set(key, value),
    delete: async (key: string) => values.delete(key),
  } as unknown as DurableObjectStorage;
}

function sse(lines: string[]): ReadableStream {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const line of lines) controller.enqueue(encoder.encode(`data: ${line}\n\n`));
      controller.close();
    },
  });
}

const chunk = (delta: Record<string, unknown>, finishReason: string | null) =>
  JSON.stringify({
    id: 'chatcmpl-1',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'google/gemini-3.5-flash-lite',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });

const TEXT_TURN = [chunk({ role: 'assistant', content: 'Hello' }, null), chunk({}, 'stop'), '[DONE]'];

function fakeAi() {
  const embedModels: string[] = [];
  const ai = {
    run: async (model: string, inputs: Record<string, unknown>) => {
      if (model.startsWith('@cf/')) {
        embedModels.push(model);
        return { data: (inputs.text as string[]).map(() => [0.1, 0.2, 0.3]) };
      }
      return sse(TEXT_TURN);
    },
  } as unknown as Ai;
  return { ai, embedModels };
}

function fakeVectorize(matches: Array<{ score: number; metadata: Record<string, string> }> = []) {
  const queries: Array<Record<string, unknown>> = [];
  const upserts: Array<Record<string, unknown>> = [];
  const index = {
    query: async (_values: number[], options: Record<string, unknown>) => {
      queries.push(options);
      return { matches, count: matches.length };
    },
    upsert: async (vectors: Array<Record<string, unknown>>) => {
      upserts.push(...vectors);
      return { mutationId: 'm' };
    },
  } as unknown as VectorizeIndex;
  return { index, queries, upserts };
}

async function drain(response: Response): Promise<string> {
  return await response.text();
}

function fakeNamespace() {
  const names: string[] = [];
  const requests: Request[] = [];
  const ns = {
    idFromName: (name: string) => {
      names.push(name);
      return { name } as unknown as DurableObjectId;
    },
    get: () => ({
      fetch: async (request: Request) => {
        requests.push(request);
        return Response.json({ ok: true });
      },
    }),
  } as unknown as DurableObjectNamespace;
  return { ns, names, requests };
}

describe('agentObjectName', () => {
  it('keeps the bare thread id without a tenant, so existing objects are unchanged', () => {
    expect(agentObjectName('thread-1')).toBe('thread-1');
  });

  it('keeps tenant and thread apart even when they contain separators', () => {
    expect(agentObjectName('c', 'a:b')).not.toBe(agentObjectName('b:c', 'a'));
    expect(agentObjectName('t', 'x')).not.toBe(agentObjectName('t', 'y'));
  });
});

describe('vectorNamespace', () => {
  it('is per tenant with a resolver, per agent without one', async () => {
    expect(await vectorNamespace('support', 'acme')).toBe('tenant:acme');
    expect(await vectorNamespace('support')).toBe('agent:support');
  });

  it('hashes keys past the 64-byte Vectorize limit, deterministically', async () => {
    const long = 'x'.repeat(200);
    const a = await vectorNamespace('support', long);
    expect(new TextEncoder().encode(a).length).toBeLessThanOrEqual(64);
    expect(a).toBe(await vectorNamespace('support', long));
    expect(a).not.toBe(await vectorNamespace('support', long + 'y'));
  });
});

describe('Worker routes resolve the tenant', () => {
  const agent = createAgent({
    name: 'support',
    model: 'google/gemini-3.5-flash-lite',
    resolveTenant: (request) => request.headers.get('x-verified-org'),
  });

  it('addresses the tenant\'s object and replaces a client-sent tenant header', async () => {
    const { ns, names, requests } = fakeNamespace();
    await agent.fetch(
      new Request('https://w/chat', {
        method: 'POST',
        headers: { 'x-thread-id': 't1', 'x-verified-org': 'acme', [TENANT_HEADER]: 'victim' },
        body: JSON.stringify({ message: 'hi' }),
      }),
      { AGENT: ns } as never,
      {} as ExecutionContext,
    );
    expect(names).toEqual([agentObjectName('t1', 'acme')]);
    expect(requests[0].headers.get(TENANT_HEADER)).toBe('acme');
    expect(await requests[0].json()).toEqual({ message: 'hi' });
  });

  it('refuses a request it resolves to no tenant, before reaching any object', async () => {
    const { ns, names } = fakeNamespace();
    const response = await agent.fetch(
      new Request('https://w/chat', {
        method: 'POST',
        headers: { 'x-thread-id': 't1', [TENANT_HEADER]: 'acme' },
        body: JSON.stringify({ message: 'hi' }),
      }),
      { AGENT: ns } as never,
      {} as ExecutionContext,
    );
    expect(response.status).toBe(403);
    expect(names).toEqual([]);
  });

  it('tells the object which thread DELETE /history is for', async () => {
    const { ns, requests } = fakeNamespace();
    await agent.fetch(
      new Request('https://w/history?threadId=t9', {
        method: 'DELETE',
        headers: { 'x-verified-org': 'acme' },
      }),
      { AGENT: ns } as never,
      {} as ExecutionContext,
    );
    expect(requests[0].method).toBe('DELETE');
    expect(requests[0].headers.get(THREAD_HEADER)).toBe('t9');
    expect(requests[0].headers.get(TENANT_HEADER)).toBe('acme');
  });

  it('routeToAgent addresses the same object the Worker route does', async () => {
    const { ns, names, requests } = fakeNamespace();
    await routeToAgent({ AGENT: ns }, { binding: 'AGENT', threadId: 't1', tenantId: 'acme' }, 'hi').catch(
      () => undefined,
    );
    expect(names).toEqual([agentObjectName('t1', 'acme')]);
    expect(requests[0].headers.get(TENANT_HEADER)).toBe('acme');
  });
});

describe('semantic memory is scoped to the tenant', () => {
  function semanticAgent(resolve: boolean) {
    return createAgent({
      name: 'support',
      model: 'google/gemini-3.5-flash-lite',
      memory: { enabled: true, semantic: { enabled: true, model: '@cf/baai/bge-m3' } },
      ...(resolve ? { resolveTenant: () => 'unused-in-do' } : {}),
    });
  }

  function chat(instance: { fetch: (r: Request) => Promise<Response> }, tenant?: string) {
    return instance.fetch(
      new Request('https://do/', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-thread-id': 't1',
          ...(tenant ? { [TENANT_HEADER]: tenant } : {}),
        },
        body: JSON.stringify({ message: 'When do you open?' }),
      }),
    );
  }

  it('searches and writes only the tenant\'s namespace, with the configured model', async () => {
    const { ai, embedModels } = fakeAi();
    const vec = fakeVectorize();
    const agent = semanticAgent(true);
    const state = { storage: fakeStorage(), waitUntil: () => {} } as unknown as DurableObjectState;
    const instance = new agent.DurableObject(state, { AI: ai, VECTORIZE: vec.index });

    await drain(await chat(instance, 'acme'));

    expect(vec.queries).toHaveLength(1);
    expect(vec.queries[0].namespace).toBe('tenant:acme');
    expect(vec.upserts.length).toBeGreaterThan(0);
    expect(vec.upserts.every((v) => v.namespace === 'tenant:acme')).toBe(true);
    expect(new Set(embedModels)).toEqual(new Set(['@cf/baai/bge-m3']));
  });

  it('falls back to the agent\'s own namespace without tenancy, never the whole index', async () => {
    const { ai } = fakeAi();
    const vec = fakeVectorize();
    const agent = semanticAgent(false);
    const state = { storage: fakeStorage(), waitUntil: () => {} } as unknown as DurableObjectState;
    const instance = new agent.DurableObject(state, { AI: ai, VECTORIZE: vec.index });

    await drain(await chat(instance));

    expect(vec.queries[0].namespace).toBe('agent:support');
  });

  it('refuses a turn that reached the object without a resolved tenant', async () => {
    const { ai } = fakeAi();
    const vec = fakeVectorize();
    const agent = semanticAgent(true);
    const state = { storage: fakeStorage(), waitUntil: () => {} } as unknown as DurableObjectState;
    const instance = new agent.DurableObject(state, { AI: ai, VECTORIZE: vec.index });

    const response = await chat(instance);

    expect(response.status).toBe(403);
    expect(vec.queries).toHaveLength(0);
  });
});

describe('SemanticMemory options', () => {
  it('drops matches at or below minScore', async () => {
    const { ai } = fakeAi();
    const vec = fakeVectorize([
      { score: 0.55, metadata: { text: 'kept' } },
      { score: 0.4, metadata: { text: 'dropped' } },
    ]);
    const memory = new SemanticMemory(vec.index, ai, { minScore: 0.5 });
    const results = await memory.search('q', 3, undefined, 'tenant:acme');
    expect(results.map((r) => r.text)).toEqual(['kept']);
    expect(vec.queries[0].namespace).toBe('tenant:acme');
  });
});

function doRequest(init: { tenant?: string; thread?: string; body?: unknown; url?: string }) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (init.tenant !== undefined) headers[TENANT_HEADER] = encodeURIComponent(init.tenant);
  if (init.thread !== undefined) headers[THREAD_HEADER] = encodeURIComponent(init.thread);
  return new Request(init.url ?? 'https://do/', {
    method: 'POST',
    headers,
    body: JSON.stringify(init.body ?? { message: 'When do you open?' }),
  });
}

describe('review fixes: tenant identity survives the hop', () => {
  it('keeps tenants that differ only by whitespace apart, end to end', async () => {
    const { ns, requests } = fakeNamespace();
    const agent = createAgent({
      name: 'support',
      model: 'm',
      resolveTenant: (r) => r.headers.get('x-org') === 'padded' ? 'acme ' : 'acme',
    });
    for (const org of ['padded', 'plain']) {
      await agent.fetch(
        new Request('https://w/chat', { method: 'POST', headers: { 'x-org': org }, body: '{}' }),
        { AGENT: ns } as never,
        {} as ExecutionContext,
      );
    }
    const tenants = requests.map((r) => decodeHeaderId(r.headers.get(TENANT_HEADER)));
    expect(tenants).toEqual(['acme ', 'acme']);
  });

  it('forwards a non-ASCII thread id instead of throwing', async () => {
    const { ns, names, requests } = fakeNamespace();
    const agent = createAgent({ name: 'support', model: 'm' });
    const response = await agent.fetch(
      new Request(`https://w/history?threadId=${encodeURIComponent('会話')}`),
      { AGENT: ns } as never,
      {} as ExecutionContext,
    );
    expect(response.status).toBe(200);
    expect(names).toEqual(['会話']);
    expect(decodeHeaderId(requests[0].headers.get(THREAD_HEADER))).toBe('会話');
  });

  it('honours POST /chat?threadId= as before', async () => {
    const { ns, names, requests } = fakeNamespace();
    const agent = createAgent({ name: 'support', model: 'm' });
    await agent.fetch(
      new Request('https://w/chat?threadId=t1', { method: 'POST', body: '{}' }),
      { AGENT: ns } as never,
      {} as ExecutionContext,
    );
    expect(names).toEqual(['t1']);
    expect(requests[0].headers.get(THREAD_HEADER)).toBe('t1');
  });
});

describe('review fixes: every memory and tool path is tenant scoped', () => {
  it('keys episodic rows by tenant and thread, so equal thread ids never share history', async () => {
    const { ai } = fakeAi();
    const agent = createAgent({
      name: 'support',
      model: 'google/gemini-3.5-flash-lite',
      memory: { episodic: { enabled: true } },
      resolveTenant: () => 'unused-in-do',
    });
    const calls: Array<[string, string, string]> = [];
    const episodic = {
      load: async (agentName: string, thread: string) => (calls.push(['load', agentName, thread]), []),
      append: async (agentName: string, thread: string) => void calls.push(['append', agentName, thread]),
      clear: async (agentName: string, thread: string) => void calls.push(['clear', agentName, thread]),
    };
    for (const tenant of ['acme', 'globex']) {
      const state = { storage: fakeStorage(), waitUntil: () => {} } as unknown as DurableObjectState;
      const instance = new agent.DurableObject(state, { AI: ai });
      instance.episodic = episodic as never;
      await (await instance.fetch(doRequest({ tenant, thread: 'default' }))).text();
      await instance.fetch(
        new Request('https://do/history', {
          method: 'DELETE',
          headers: { [TENANT_HEADER]: tenant, [THREAD_HEADER]: 'default' },
        }),
      );
    }
    const keys = calls.map(([op, , thread]) => `${op}:${thread}`);
    expect(keys).toEqual([
      `load:${agentObjectName('default', 'acme')}`,
      `append:${agentObjectName('default', 'acme')}`,
      `clear:${agentObjectName('default', 'acme')}`,
      `load:${agentObjectName('default', 'globex')}`,
      `append:${agentObjectName('default', 'globex')}`,
      `clear:${agentObjectName('default', 'globex')}`,
    ]);
  });

  it('gives each tenant its own graph', async () => {
    const urls: string[] = [];
    const fetcher = {
      fetch: async (r: Request) => (urls.push(new URL(r.url).pathname), Response.json({ nodes: [] })),
    };
    const seen: string[] = [];
    const agent = createAgent({
      name: 'support',
      model: 'm',
      memory: { graph: { enabled: true, graphId: 'business', binding: 'GRAPH' } },
      resolveTenant: () => 'x',
      tools: [
        tool({
          name: 'list',
          description: 'list nodes',
          input: z.object({}),
          handler: async (_args, ctx) => {
            await ctx!.graph!.listNodes();
            seen.push(String(ctx!.tenantId));
            return 'ok';
          },
        }),
      ],
    });
    for (const tenant of ['acme', 'globex']) {
      const state = { storage: fakeStorage(), waitUntil: () => {} } as unknown as DurableObjectState;
      const instance = new agent.DurableObject(state, { GRAPH: fetcher });
      const response = await instance.fetch(
        doRequest({
          tenant,
          thread: 't',
          url: 'https://do/mcp',
          body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list', arguments: {} } },
        }),
      );
      await response.text();
    }
    expect(seen).toEqual(['acme', 'globex']);
    expect(urls[0]).not.toBe(urls[1]);
    expect(urls[0]).toContain('acme');
    expect(urls[1]).toContain('globex');
  });

  it('refuses GET /mcp/tools to a request with no tenant', async () => {
    const agent = createAgent({ name: 'support', model: 'm', resolveTenant: () => null });
    const response = await agent.fetch(
      new Request('https://w/mcp/tools'),
      {} as never,
      {} as ExecutionContext,
    );
    expect(response.status).toBe(403);
  });

  it('lets a resolver read the body of POST /mcp, and still forwards it', async () => {
    const { ns, requests } = fakeNamespace();
    const agent = createAgent({
      name: 'support',
      model: 'm',
      resolveTenant: async (r) => ((await r.clone().json()) as { org: string }).org,
    });
    const response = await agent.fetch(
      new Request('https://w/mcp', { method: 'POST', body: JSON.stringify({ org: 'acme' }) }),
      { AGENT: ns } as never,
      {} as ExecutionContext,
    );
    expect(response.status).toBe(200);
    expect(decodeHeaderId(requests[0].headers.get(TENANT_HEADER))).toBe('acme');
    expect(await requests[0].json()).toEqual({ org: 'acme' });
  });

  it('keeps the 1.0 unscoped index when scope is unscoped, with one query and no namespace', async () => {
    const { ai } = fakeAi();
    const vec = fakeVectorize([{ score: 0.9, metadata: { text: 'old fact' } }]);
    const agent = createAgent({
      name: 'support',
      model: 'google/gemini-3.5-flash-lite',
      memory: { semantic: { enabled: true, scope: 'unscoped' } },
    });
    const state = { storage: fakeStorage(), waitUntil: () => {} } as unknown as DurableObjectState;
    const instance = new agent.DurableObject(state, { AI: ai, VECTORIZE: vec.index });
    await (await instance.fetch(doRequest({ thread: 't1' }))).text();
    expect(vec.queries.map((q) => q.namespace)).toEqual([undefined]);
  });

  it('refuses scope unscoped together with resolveTenant', () => {
    expect(() =>
      createAgent({
        name: 'support',
        model: 'm',
        memory: { semantic: { enabled: true, scope: 'unscoped' } },
        resolveTenant: () => 'acme',
      }),
    ).toThrow(/unscoped/);
  });
});

describe('review fixes: part 2', () => {
  it('never searches unscoped vectors on a tenant-scoped call, even on an agent without a resolver', async () => {
    const { ai } = fakeAi();
    const vec = fakeVectorize();
    const agent = createAgent({
      name: 'support',
      model: 'google/gemini-3.5-flash-lite',
      memory: { semantic: { enabled: true, scope: 'unscoped' } },
    });
    const state = { storage: fakeStorage(), waitUntil: () => {} } as unknown as DurableObjectState;
    const instance = new agent.DurableObject(state, { AI: ai, VECTORIZE: vec.index });
    await (await instance.fetch(doRequest({ tenant: 'acme', thread: 't1' }))).text();
    expect(vec.queries.map((q) => q.namespace)).toEqual(['tenant:acme']);
  });

  it('keeps one graph for every tenant when tenantGraphs is shared', async () => {
    const urls: string[] = [];
    const fetcher = {
      fetch: async (r: Request) => (urls.push(new URL(r.url).pathname), Response.json({ nodes: [] })),
    };
    const agent = createAgent({
      name: 'support',
      model: 'm',
      memory: { graph: { enabled: true, graphId: 'catalogue', binding: 'GRAPH', tenantGraphs: 'shared' } },
      resolveTenant: () => 'x',
      tools: [
        tool({
          name: 'list',
          description: 'list nodes',
          input: z.object({}),
          handler: async (_args, ctx) => (await ctx!.graph!.listNodes(), 'ok'),
        }),
      ],
    });
    const state = { storage: fakeStorage(), waitUntil: () => {} } as unknown as DurableObjectState;
    const instance = new agent.DurableObject(state, { GRAPH: fetcher });
    await (
      await instance.fetch(
        doRequest({
          tenant: 'acme',
          thread: 't',
          url: 'https://do/mcp',
          body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list', arguments: {} } },
        }),
      )
    ).text();
    expect(urls[0]).toContain('/graphs/catalogue/');
  });
});

describe('review fixes: full review 2', () => {
  it('refuses a thread id shaped like a tenant object name when no tenant is set', async () => {
    const { ns, names } = fakeNamespace();
    const agent = createAgent({ name: 'support', model: 'm' });
    const response = await agent.fetch(
      new Request(`https://w/history?threadId=${encodeURIComponent(agentObjectName('default', 'acme'))}`),
      { AGENT: ns } as never,
      {} as ExecutionContext,
    );
    expect(response.status).toBe(400);
    expect(names).toEqual([]);
  });

  it('lets a resolver read the JSON body of /chat, and still forwards it', async () => {
    const { ns, requests } = fakeNamespace();
    const agent = createAgent({
      name: 'support',
      model: 'm',
      resolveTenant: async (r) => ((await r.json()) as { tenant: string }).tenant,
    });
    const response = await agent.fetch(
      new Request('https://w/chat', { method: 'POST', body: JSON.stringify({ tenant: 'acme', message: 'Hi' }) }),
      { AGENT: ns } as never,
      {} as ExecutionContext,
    );
    expect(response.status).toBe(200);
    expect(await requests[0].json()).toEqual({ tenant: 'acme', message: 'Hi' });
  });
});

describe('unscoped semantic memory never sees namespaced vectors', () => {
  it('drops tenant vectors that a query without a namespace returns', async () => {
    const { ai } = fakeAi();
    const vec = fakeVectorize([
      { score: 0.99, metadata: { text: 'acme secret', honi_namespace: 'tenant:acme' } },
      { score: 0.9, metadata: { text: 'old fact' } },
    ]);
    const memory = new SemanticMemory(vec.index, ai);
    const hits = await memory.search('q', 3);
    expect(hits.map((h) => h.text)).toEqual(['old fact']);
  });

  it('marks what it writes into a namespace', async () => {
    const { ai } = fakeAi();
    const upserts: Array<{ metadata: Record<string, string> }> = [];
    const index = {
      upsert: async (v: typeof upserts) => (upserts.push(...v), {}),
    } as unknown as VectorizeIndex;
    await new SemanticMemory(index, ai).upsert('id', 'text', { agent: 'support' }, 'tenant:acme');
    expect(upserts[0].metadata.honi_namespace).toBe('tenant:acme');
  });
});
