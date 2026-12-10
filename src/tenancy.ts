/**
 * Header the Worker sets on every request it forwards to an agent Durable
 * Object. The Worker strips any client-sent copy first, so inside the DO it
 * is the resolved tenant and nothing else.
 */
export const TENANT_HEADER = 'x-honi-tenant';

/** The thread id as the Worker resolved it, set beside the tenant on every forwarded request. */
export const THREAD_HEADER = 'x-honi-thread';

/**
 * Header values are trimmed and must be ASCII, so ids cross the Worker → DO
 * hop percent-encoded: `"acme "` and `"acme"` stay two tenants, and a
 * thread id like `会話` survives.
 */
export function encodeHeaderId(id: string): string {
  return encodeURIComponent(id);
}

export function decodeHeaderId(value: string | null): string | undefined {
  if (value === null) return undefined;
  try {
    return decodeURIComponent(value);
  } catch {
    return undefined;
  }
}

/**
 * The key a thread's rows are stored under in shared stores (D1 episodic
 * memory): the same string as its Durable Object name, so two tenants'
 * threads with the same id never share rows.
 */
export const scopedThreadKey = (threadId: string, tenantId?: string): string =>
  agentObjectName(threadId, tenantId);

export type TenantResolver = (
  request: Request,
  env: Record<string, unknown>,
) => string | null | undefined | Promise<string | null | undefined>;

/**
 * The Durable Object name for a thread. Without a tenant it is the bare
 * thread id, so agents that never configure tenancy keep their existing
 * objects. With one, the JSON encoding keeps `("a:b", "c")` and
 * `("a", "b:c")` apart.
 */
export function agentObjectName(threadId: string, tenantId?: string): string {
  return tenantId === undefined ? threadId : JSON.stringify(['tenant', tenantId, threadId]);
}

/**
 * Thread ids shaped like a tenant object name. Refused when no tenant is
 * set, so a caller cannot choose a thread id that addresses a tenant's
 * object or episodic rows.
 */
export function isReservedThreadId(threadId: string): boolean {
  return threadId.startsWith('["tenant",');
}

const VECTORIZE_NAMESPACE_MAX_BYTES = 64;

/**
 * A Vectorize namespace for a tenant (or, without tenancy, for the agent).
 * Vectorize caps namespace names at 64 bytes; longer keys are hashed.
 */
export async function vectorNamespace(agentName: string, tenantId?: string): Promise<string> {
  const key = tenantId === undefined ? `agent:${agentName}` : `tenant:${tenantId}`;
  if (new TextEncoder().encode(key).length <= VECTORIZE_NAMESPACE_MAX_BYTES) return key;
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `h:${hex.slice(0, VECTORIZE_NAMESPACE_MAX_BYTES - 2)}`;
}

/**
 * Copy of `request` addressed to an agent DO: the client's tenant header is
 * dropped and replaced by the resolved one, and the thread id is set so the
 * DO never falls back to "default" for a request that named a thread.
 */
export function forwardToAgent(
  request: Request,
  init: { threadId: string; tenantId?: string; url?: string; method?: string; body?: BodyInit | null },
): Request {
  const headers = new Headers(request.headers);
  headers.delete(TENANT_HEADER);
  headers.delete(THREAD_HEADER);
  if (init.tenantId !== undefined) headers.set(TENANT_HEADER, encodeHeaderId(init.tenantId));
  headers.set(THREAD_HEADER, encodeHeaderId(init.threadId));
  const method = init.method ?? request.method;
  const body =
    init.body !== undefined ? init.body : method === 'GET' || method === 'HEAD' ? null : request.body;
  return new Request(init.url ?? request.url, { method, headers, body });
}
