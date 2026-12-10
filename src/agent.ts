import { Hono } from 'hono';
import {
  createUIMessageStreamResponse,
  isStepCount,
  streamText,
  toUIMessageStream,
  type ModelMessage,
  type LanguageModel,
  type SystemModelMessage,
  type ToolCallRepairFunction,
  type ToolSet,
} from 'ai';
import { resolveModel } from './providers.js';
import { ThreadMemory } from './memory.js';
import { EpisodicMemory } from './episodic.js';
import { SemanticMemory } from './semantic.js';
import { TURN_CONTEXT_NOTE, defuseContextMarkers, defuseUserMessage, gatherContext } from './context.js';
import {
  TENANT_HEADER,
  THREAD_HEADER,
  agentObjectName,
  decodeHeaderId,
  forwardToAgent,
  isReservedThreadId,
  scopedThreadKey,
  vectorNamespace,
} from './tenancy.js';
import { GraphMemory } from './graph.js';
import { RecursiveMemory } from './recursive.js';
import { measurePhase, ObservabilityCollector } from './observability.js';
import { createMcpServer } from './mcp.js';
import { buildToolRuntime, formatToolError } from './tool-runtime.js';
import { normalizeModelSettings } from './types.js';
import type { AgentConfig, ModelSettings, ToolContext } from './types.js';

/**
 * Anthropic's cache marker. The provider accepts `cacheControl` or
 * `cache_control` under its own namespace; every other provider ignores a
 * namespace it doesn't recognise, so this is inert for them.
 */
const ANTHROPIC_CACHE_MARK = {
  anthropic: { cacheControl: { type: 'ephemeral' } },
} as const;

/** `cache: true` means both breakpoints; an object opts out per breakpoint. */
function resolveCache(cache: AgentConfig['cache']): {
  system: boolean;
  history: boolean;
} {
  if (!cache) return { system: false, history: false };
  if (cache === true) return { system: true, history: true };
  return { system: cache.system !== false, history: cache.history !== false };
}

/**
 * Assemble a turn's prompt, placing Anthropic cache breakpoints when asked.
 *
 * `system` is returned separately from `messages` and feeds the model call's
 * `instructions` option (the AI SDK rejects system messages inside `messages`
 * by default). Caching the system prompt upgrades it from a plain string to a
 * full system message: the provider reads cache control off `providerOptions`,
 * which a bare string has nowhere to carry.
 *
 * Exported for tests — the placement of breakpoints is the whole behaviour, and
 * it is worth asserting without standing up a Durable Object.
 */
export function buildPrompt(input: {
  systemPrompt: string;
  history: ModelMessage[];
  message: string;
  /** Per-turn context, sent ahead of the message in the same user turn and never persisted. */
  turnContext?: string;
  cache: AgentConfig['cache'];
}): { messages: ModelMessage[]; system: string | SystemModelMessage | undefined } {
  const cache = resolveCache(input.cache);

  const userMessage: ModelMessage = input.turnContext
    ? {
        role: 'user' as const,
        content: [
          { type: 'text' as const, text: input.turnContext },
          { type: 'text' as const, text: input.message },
        ],
      }
    : { role: 'user' as const, content: input.message };
  const turn: ModelMessage[] = [...input.history, userMessage];

  // Breakpoint 2 — the conversation prefix up to, but NOT including, this
  // turn's user message. Marking the last message of `history` is what makes
  // the cache compound: this turn reads what the previous turn wrote, and
  // writes one covering itself for the next. Marking the new user message
  // instead would write a cache nothing ever reads.
  if (cache.history && input.history.length > 0) {
    const prefixEnd = turn.length - 2;
    turn[prefixEnd] = {
      ...turn[prefixEnd],
      providerOptions: ANTHROPIC_CACHE_MARK,
    } as ModelMessage;
  }

  // Breakpoint 1 — tools + system, the stable bulk of the prompt. Anthropic
  // serialises tools ahead of system, so this single breakpoint covers both.
  if (input.systemPrompt && cache.system) {
    return {
      messages: turn,
      system: {
        role: 'system' as const,
        content: input.systemPrompt,
        providerOptions: ANTHROPIC_CACHE_MARK,
      },
    };
  }

  return { messages: turn, system: input.systemPrompt || undefined };
}

/**
 * Stop the tool loop after a step whose tool execution failed.
 *
 * AI SDK 5+ turns a tool handler throw into a `tool-error` part and keeps the
 * loop running — the model gets the error as a result and generates a
 * recovery. honidev 0.8.x treated a tool failure as fatal to the turn;
 * continuing to bill further model calls for a turn the agent will report as
 * failed (and not persist) would be pure waste.
 */
export const stopOnToolError = ({
  steps,
}: {
  steps: Array<{ content: Array<{ type: string }> }>;
}): boolean => steps.at(-1)?.content.some((part) => part.type === 'tool-error') ?? false;

/** Assemble cache-sensitive stream inputs without cloning their stable references. */
export function buildAgentStreamOptions<TOOLS extends ToolSet>(input: {
  model: LanguageModel;
  system: string | SystemModelMessage | undefined;
  messages: ModelMessage[];
  tools: TOOLS | undefined;
  repairToolCall: ToolCallRepairFunction<TOOLS> | undefined;
  maxSteps: number;
  modelSettings?: ModelSettings;
}) {
  return {
    ...normalizeModelSettings(input.modelSettings),
    model: input.model,
    ...(input.system === undefined ? {} : { instructions: input.system }),
    messages: input.messages,
    // Persisted history is exactly the "persisted chats" case this opt-in
    // exists for: a consumer can legally have seeded a system row through
    // EpisodicMemory.append (its role round-trip supports it explicitly), and
    // without the flag one such row throws InvalidPromptError on every
    // subsequent turn of the thread.
    allowSystemInMessages: true,
    tools: input.tools,
    stopWhen: [isStepCount(input.maxSteps), stopOnToolError],
    repairToolCall: input.repairToolCall,
  };
}

/**
 * The concatenated text of an assistant response message. AI SDK 5+ response
 * messages always carry content as a parts ARRAY (never a bare string), so
 * any consumer that string-matches `content` sees nothing.
 */
export function assistantMessageText(message: ModelMessage): string {
  if (message.role !== 'assistant') return '';
  if (typeof message.content === 'string') return message.content;
  return message.content
    .map((part) => (part.type === 'text' ? part.text : ''))
    .join('');
}

/**
 * Stream part types that represent PROVIDER OUTPUT. AI SDK 5+ invokes
 * `onChunk` for every part including the synthetic `start`/`start-step`
 * bookkeeping enqueued before any provider I/O — latching time-to-first-token
 * on those reports ~0ms pipeline latency instead of TTFT.
 */
const CONTENT_CHUNK_TYPES: ReadonlySet<string> = new Set([
  'text-delta',
  'reasoning-delta',
  'tool-input-start',
  'tool-input-delta',
  'tool-call',
  'tool-result',
  'file',
  'source',
]);

/**
 * Return an error safe to hand to `controller.error()` across a structured-clone
 * boundary. The original is preserved whenever it can be cloned; only an
 * unclonable one (functions or other non-serialisable values hanging off the
 * instance) is flattened to a plain Error carrying the same name and message.
 */
function toClonableError(error: unknown): unknown {
  try {
    structuredClone(error);
    return error;
  } catch {
    const reason = error instanceof Error ? error : new Error(String(error));
    const safe = new Error(reason.message);
    safe.name = reason.name;
    return safe;
  }
}

export function createAgent(config: AgentConfig) {
  const binding = config.binding ?? 'AGENT';
  if (config.memory?.semantic?.scope === 'unscoped' && config.resolveTenant) {
    throw new Error('[honi] semantic.scope "unscoped" cannot be combined with resolveTenant: it would share memory across tenants.');
  }
  const legacyUnscopedSemantic = config.memory?.semantic?.scope === 'unscoped';
  const maxSteps = config.maxSteps ?? 10;

  class AgentDO implements DurableObject {
    /** @internal */ memory: ThreadMemory;
    /** @internal */ state: DurableObjectState;
    /** @internal */ episodic: EpisodicMemory | null = null;
    /** @internal */ semantic: SemanticMemory | null = null;
    /** Graph memory — also accessible from tool handlers via ToolContext. */
    graph: GraphMemory | null = null;
    /** @internal */ recursive: RecursiveMemory | null = null;
    /** @internal */ graphOptions: Omit<ConstructorParameters<typeof GraphMemory>[0], 'graphId'> | null = null;
    /** @internal */ env: Record<string, unknown>;
    /** @internal */ collector: ObservabilityCollector | undefined;

    constructor(ctx: DurableObjectState, env: unknown) {
      this.state = ctx;
      this.env = env as Record<string, unknown>;
      this.memory = new ThreadMemory(ctx.storage);
      this.collector = config.observability
        ? new ObservabilityCollector(config.observability, (task) => ctx.waitUntil(task))
        : undefined;

      // Initialize episodic memory if configured
      if (config.memory?.episodic?.enabled) {
        const dbBinding = config.memory.episodic.binding ?? 'DB';
        const db = this.env[dbBinding] as D1Database | undefined;
        if (db) {
          this.episodic = new EpisodicMemory(db);
        } else {
          console.warn(
            `[honi] Episodic memory enabled but D1 binding "${dbBinding}" not found. Falling back to DO-only memory.`,
          );
        }
      }

      // Initialize semantic memory if configured
      if (config.memory?.semantic?.enabled) {
        const vecBinding = config.memory.semantic.binding ?? 'VECTORIZE';
        const aiBinding = config.memory.semantic.aiBinding ?? 'AI';
        const vec = this.env[vecBinding] as VectorizeIndex | undefined;
        const ai = this.env[aiBinding] as Ai | undefined;
        if (vec && ai) {
          this.semantic = new SemanticMemory(vec, ai, {
            model: config.memory.semantic.model,
            minScore: config.memory.semantic.minScore,
          });
        } else {
          console.warn(
            `[honi] Semantic memory enabled but bindings "${vecBinding}" and/or "${aiBinding}" not found. Falling back to DO-only memory.`,
          );
        }
      }

      // Initialize graph memory if configured
      if (config.memory?.graph?.enabled) {
        const graphCfg = config.memory.graph;
        const apiKey = graphCfg.apiKeyEnvVar
          ? (this.env[graphCfg.apiKeyEnvVar] as string | undefined)
          : undefined;

        if (graphCfg.binding) {
          // Service binding: CF-internal, zero-latency
          const fetcher = this.env[graphCfg.binding] as
            { fetch: (req: Request) => Promise<Response> } | undefined;
          if (fetcher) {
            this.graphOptions = { fetcher, apiKey };
            this.graph = new GraphMemory({ graphId: graphCfg.graphId, ...this.graphOptions });
          } else {
            console.warn(
              `[honi] Graph memory enabled but service binding "${graphCfg.binding}" not found.`,
            );
          }
        } else if (graphCfg.urlEnvVar) {
          // HTTP transport
          const url = this.env[graphCfg.urlEnvVar] as string | undefined;
          if (url) {
            this.graphOptions = { url, apiKey };
            this.graph = new GraphMemory({ graphId: graphCfg.graphId, ...this.graphOptions });
          } else {
            console.warn(
              `[honi] Graph memory enabled but env var "${graphCfg.urlEnvVar}" not found.`,
            );
          }
        } else {
          console.warn(
            '[honi] Graph memory enabled but neither "binding" nor "urlEnvVar" is configured.',
          );
        }
      }

      // Initialize recursive (RLM) memory if configured
      // Uses DO storage directly — no extra binding needed.
      if (config.memory?.recursive?.enabled) {
        this.recursive = new RecursiveMemory(ctx.storage, config.memory.recursive);
      }
    }

    async fetch(request: Request): Promise<Response> {
      const threadId =
        decodeHeaderId(request.headers.get(THREAD_HEADER)) ??
        request.headers.get('x-thread-id') ??
        new URL(request.url).searchParams.get('threadId') ??
        'default';
      const tenantId = decodeHeaderId(request.headers.get(TENANT_HEADER));
      if (tenantId === undefined && isReservedThreadId(threadId)) {
        return new Response(JSON.stringify({ error: 'Reserved thread id' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      const threadKey = scopedThreadKey(threadId, tenantId);
      const graph =
        tenantId === undefined || !this.graph || !this.graphOptions || config.memory?.graph?.tenantGraphs === 'shared'
          ? this.graph
          : new GraphMemory({
              graphId: `${config.memory!.graph!.graphId}:tenant:${encodeURIComponent(tenantId)}`,
              ...this.graphOptions,
            });
      if (config.resolveTenant && tenantId === undefined) {
        return new Response(JSON.stringify({ error: 'Tenant not resolved' }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (request.method === 'GET') {
        const messages = await this.memory.load();
        return new Response(JSON.stringify({ messages }), {
          headers: { 'content-type': 'application/json' },
        });
      }

      if (request.method === 'DELETE') {
        await this.memory.clear();
        if (this.episodic) {
          await this.episodic.clear(config.name, threadKey);
        }
        // Recursive memory uses DO storage — cleared automatically with memory.clear()
        return new Response(JSON.stringify({ ok: true }), {
          headers: { 'content-type': 'application/json' },
        });
      }

      // POST /mcp — MCP server endpoint
      const url = new URL(request.url);
      if (request.method === 'POST' && url.pathname.endsWith('/mcp')) {
        const mcpServer = createMcpServer(config.tools ?? [], {
          graph: graph ?? undefined,
          recursive: this.recursive ?? undefined,
          env: this.env,
          tenantId,
          threadId,
        });
        return mcpServer.handleHttp(request);
      }

      // POST — chat
      const collector = this.collector;
      const requestStart = Date.now();
      let firstChunkEmitted = false;
      let stepIndex = 0;
      let terminalEmitted = false;
      const emitTerminal = (error?: unknown): void => {
        if (terminalEmitted) return;
        terminalEmitted = true;
        collector?.emit({
          type: 'agent.turn.complete',
          agentName: config.name,
          threadId,
          timestamp: requestStart,
          durationMs: Math.max(0, Date.now() - requestStart),
          metadata: error
            ? {
                outcome: 'failed',
                errorType: error instanceof Error ? error.name : 'UnknownError',
                stepCount: stepIndex,
                firstChunkEmitted,
              }
            : { outcome: 'completed', stepCount: stepIndex, firstChunkEmitted },
        });
      };

      try {
        const body = (await request.json()) as { message: string };

        if (collector) {
          collector.emit({
            type: 'agent.request',
            agentName: config.name,
            threadId,
            timestamp: requestStart,
            metadata: { messageLength: body.message.length },
          });
        }

        // Route through Cloudflare AI Gateway if configured.
        // Top-level aiGateway wins over the legacy observability.aiGateway shape.
        const gateway = config.aiGateway ?? config.observability?.aiGateway;
        const model = await measurePhase(
          collector,
          {
            type: 'agent.phase',
            agentName: config.name,
            threadId,
            metadata: { phase: 'model.resolve', model: config.model },
          },
          () =>
            resolveModel(config.model, {
              env: this.env,
              gateway,
              headers: config.providerHeaders,
            }),
        );

        // Build tool context (graph + recursive + env available to all tool handlers)
        const toolCtx: ToolContext = {
          graph: graph ?? undefined,
          recursive: this.recursive ?? undefined,
          env: this.env,
          tenantId,
          threadId,
        };
        const semanticNamespace =
          !this.semantic || (legacyUnscopedSemantic && tenantId === undefined)
            ? undefined
            : await vectorNamespace(config.name, tenantId);
        const toolRuntime = config.tools?.length
          ? await measurePhase(
              collector,
              {
                type: 'agent.phase',
                agentName: config.name,
                threadId,
                metadata: {
                  phase: 'tools.build',
                  toolCount: config.tools.length,
                },
              },
              () =>
                buildToolRuntime({
                  definitions: config.tools!,
                context: toolCtx,
                model,
                modelSettings: config.modelSettings,
                  collector,
                  agentName: config.name,
                  threadId,
                }),
            )
          : undefined;
        const tools = toolRuntime?.tools;

        const contextStartedAt = Date.now();
        const contextPromise = config.context?.length
          ? gatherContext(config.context, { message: body.message, threadId, tenantId, env: this.env })
          : undefined;

        // Load history: prefer episodic (D1) if available, else DO storage
        const episodicLimit = config.memory?.episodic?.limit ?? 50;
        let history: ModelMessage[] = [];
        if (this.episodic) {
          history = await measurePhase(
            collector,
            {
              type: 'memory.load',
              agentName: config.name,
              threadId,
              metadata: {
                phase: 'history.load',
                source: 'episodic',
                limit: episodicLimit,
              },
            },
            () => this.episodic!.load(config.name, threadKey, episodicLimit),
          );
        } else if (config.memory?.enabled) {
          history = await measurePhase(
            collector,
            {
              type: 'memory.load',
              agentName: config.name,
              threadId,
              metadata: { phase: 'history.load', source: 'durable-object' },
            },
            () => this.memory.load(),
          );
        }

        // Build system prompt with layered memory context
        let systemPrompt = config.system ?? '';

        // Semantic context: embed user message and search for relevant past episodes
        let semanticEntityIds: string[] = [];
        if (this.semantic) {
          const topK = config.memory?.semantic?.topK ?? 3;
          const results = await measurePhase(
            collector,
            {
              type: 'agent.phase',
              agentName: config.name,
              threadId,
              metadata: { phase: 'memory.semantic.search', topK },
            },
            () => this.semantic!.search(body.message, topK, undefined, semanticNamespace),
          );
          if (results.length > 0) {
            const contextLines = results.map(
              (r) => `- ${r.text} (similarity: ${r.score.toFixed(2)})`,
            );
            const contextBlock = [
              '[Relevant context from past conversations:]',
              ...contextLines,
              '[End of context]',
              '',
            ].join('\n');
            systemPrompt = contextBlock + systemPrompt;

            // Collect entity IDs from semantic result metadata for graph expansion
            semanticEntityIds = results
              .flatMap((r) => [r.metadata?.entityId, r.metadata?.nodeId])
              .filter((id): id is string => typeof id === 'string');
          }
        }

        // Recursive (RLM) memory: run the REPL loop if enabled.
        // The loop runs before the final streamText call and injects its
        // reasoned answer as additional context into the system prompt.
        if (this.recursive) {
          const recursiveCfg = config.memory?.recursive;
          try {
            const rlmResult = await measurePhase(
              collector,
              {
                type: 'agent.phase',
                agentName: config.name,
                threadId,
                metadata: { phase: 'memory.recursive.run' },
              },
              () =>
                this.recursive!.runLoop(
                  body.message,
                  model,
                  systemPrompt,
                recursiveCfg?.maxDepth,
                recursiveCfg?.timeoutMs,
                config.modelSettings,
              ),
            );
            if (rlmResult.answer) {
              const rlmContext = [
                '[Document research result — ' +
                  rlmResult.iterations +
                  ' iterations, ' +
                  rlmResult.chunksRead.length +
                  ' chunks read:]',
                rlmResult.answer,
                '[End of research]',
                '',
              ].join('\n');
              systemPrompt = rlmContext + systemPrompt;
            }
          } catch (err) {
            console.warn(
              '[honi] RLM loop failed — falling back to direct response:',
              (err as Error).message,
            );
          }
        }

        // Graph context: expand semantic hits + any entity IDs in the user message metadata
        // Graph context is prepended before semantic context so it appears earliest in the prompt
        if (graph) {
          const graphCfg = config.memory?.graph;
          const maxEntities = graphCfg?.maxContextEntities ?? 5;
          const contextDepth = graphCfg?.contextDepth ?? 1;

          // Limit how many entities we expand to avoid token blowout
          const entityIds = semanticEntityIds.slice(0, maxEntities);
          if (entityIds.length > 0) {
            const graphContext = await measurePhase(
              collector,
              {
                type: 'agent.phase',
                agentName: config.name,
                threadId,
                metadata: {
                  phase: 'memory.graph.context',
                  entityCount: entityIds.length,
                  contextDepth,
                },
              },
              () => graph.toContext(entityIds, contextDepth),
            );
            if (graphContext) {
              systemPrompt = graphContext + '\n\n' + systemPrompt;
            }
          }
        }

        const hasTurnContext = config.context?.some((p) => (p.placement ?? 'turn') === 'turn') ?? false;
        let turnContext = '';
        if (contextPromise) {
          const gathered = await contextPromise;
          for (const o of gathered.outcomes) {
            if (o.outcome === 'error' || o.outcome === 'timeout') {
              console.warn(
                `[honi] Context provider "${o.name}" ${o.outcome === 'timeout' ? 'timed out' : 'failed'}; turn continues without it.`,
                o.error instanceof Error ? o.error.message : '',
              );
            }
            collector?.emit({
              type: 'agent.phase',
              agentName: config.name,
              threadId,
              timestamp: contextStartedAt,
              durationMs: o.durationMs,
              metadata: {
                phase: 'context.provide',
                provider: o.name,
                placement: o.placement,
                outcome: o.outcome,
                ...(o.text ? { chars: o.text.length } : {}),
              },
            });
          }
          if (hasTurnContext) {
            systemPrompt = systemPrompt ? `${systemPrompt}\n\n${TURN_CONTEXT_NOTE}` : TURN_CONTEXT_NOTE;
          }
          if (gathered.system) systemPrompt = systemPrompt ? `${systemPrompt}\n\n${gathered.system}` : gathered.system;
          turnContext = gathered.turn;
        }

        const { messages, system } = await measurePhase(
          collector,
          {
            type: 'agent.phase',
            agentName: config.name,
            threadId,
            metadata: {
              phase: 'prompt.build',
              historyMessageCount: history.length,
            },
          },
          () =>
            buildPrompt({
              systemPrompt,
              history: hasTurnContext ? history.map(defuseUserMessage) : history,
              message: hasTurnContext ? defuseContextMarkers(body.message) : body.message,
              turnContext,
              cache: config.cache,
            }),
        );

        const providerStartedAt = Date.now();
        let stepStartedAt = providerStartedAt;
        // The turn's fatal error, when the AI SDK would otherwise report
        // success: a tool handler throw (a `tool-error` part in v5+ — the
        // loop continues and onError never fires) or a persistence failure
        // inside onEnd (whose errors the SDK swallows). Recorded here;
        // surfaced by erroring the response body INSTEAD of releasing its
        // held terminal frame, so the client never finalizes the turn.
        let turnFailure: unknown;
        const result = await measurePhase(
          collector,
          {
            type: 'agent.phase',
            agentName: config.name,
            threadId,
            metadata: { phase: 'provider.stream.create', model: config.model },
          },
          () =>
            streamText({
              ...buildAgentStreamOptions({
                model,
                system,
                messages,
                tools,
              repairToolCall: toolRuntime?.repairToolCall,
              maxSteps,
              modelSettings: config.modelSettings,
            }),
              onChunk: ({ chunk }) => {
                if (firstChunkEmitted || !collector) return;
                if (!CONTENT_CHUNK_TYPES.has(chunk.type)) return;
                firstChunkEmitted = true;
                collector.emit({
                  type: 'agent.stream.first_chunk',
                  agentName: config.name,
                  threadId,
                  timestamp: providerStartedAt,
                  durationMs: Math.max(0, Date.now() - providerStartedAt),
                  metadata: { outcome: 'first_output', model: config.model },
                });
              },
              onStepEnd: ({ content, finishReason, usage }) => {
                // A tool handler throw is a `tool-error` part in v5+, not a
                // stream error: onError never fires and the loop would keep
                // going. Recording it here is what makes the turn FAIL — the
                // stop condition ends the loop, onEnd skips persistence, and
                // the response body surfaces the error to the client.
                const toolError = content.find((part) => part.type === 'tool-error');
                if (toolError && turnFailure === undefined) turnFailure = toolError.error;
                const finishedAt = Date.now();
                collector?.emit({
                  type: 'agent.step',
                  agentName: config.name,
                  threadId,
                  timestamp: stepStartedAt,
                  durationMs: Math.max(0, finishedAt - stepStartedAt),
                  metadata: {
                    outcome: 'completed',
                    stepIndex,
                    finishReason,
                    inputTokens: usage.inputTokens,
                    outputTokens: usage.outputTokens,
                  },
                });
                stepIndex += 1;
                stepStartedAt = finishedAt;
              },
              onError: ({ error }) => emitTerminal(error),
              onEnd: async ({ responseMessages, usage, finalStep }) => {
                try {
                  // 0.8.x parity: a failed tool aborted the turn before
                  // anything was persisted or reported as a response. The
                  // broken turn must not enter memory — replaying it every
                  // subsequent turn would teach the model the failure is
                  // normal, and the user message it answers got no answer.
                  if (turnFailure !== undefined) {
                    emitTerminal(turnFailure);
                    return;
                  }
                  if (collector) {
                    collector.emit({
                      type: 'agent.response',
                      agentName: config.name,
                      threadId,
                      timestamp: Date.now(),
                      durationMs: Date.now() - requestStart,
                      // Token usage for cost telemetry. `usage` is the AI SDK's
                      // inputTokens/outputTokens (aggregated across steps, with
                      // cache reads/writes in inputTokenDetails); the final step's
                      // providerMetadata carries any remaining provider-specific
                      // buckets. Without these the agent's spend is invisible to
                      // the consumer.
                      metadata: {
                        model: config.model,
                        usage,
                        finishReason: finalStep.finishReason,
                        providerMetadata: finalStep.providerMetadata,
                      },
                    });
                  }

                  const newMessages: ModelMessage[] = [
                    { role: 'user' as const, content: body.message },
                    ...(responseMessages as ModelMessage[]),
                  ];

                  // Save to DO working memory
                  if (config.memory?.enabled) {
                    await measurePhase(
                      collector,
                      {
                        type: 'memory.save',
                        agentName: config.name,
                        threadId,
                        metadata: {
                          phase: 'working_memory.save',
                          messageCount: newMessages.length,
                        },
                      },
                      () => this.memory.append(newMessages),
                    );
                  }

                  // Save to D1 episodic memory
                  if (this.episodic) {
                    await measurePhase(
                      collector,
                      {
                        type: 'memory.save',
                        agentName: config.name,
                        threadId,
                        metadata: {
                          phase: 'episodic.save',
                          messageCount: newMessages.length,
                        },
                      },
                      () => this.episodic!.append(config.name, threadKey, newMessages),
                    );
                  }

                  // Upsert to Vectorize semantic memory
                  if (this.semantic) {
                    await measurePhase(
                      collector,
                      {
                        type: 'memory.save',
                        agentName: config.name,
                        threadId,
                        metadata: {
                          phase: 'semantic.save',
                          messageCount: newMessages.length,
                        },
                      },
                      async () => {
                        // Index the user message
                        await this.semantic!.upsert(
                          crypto.randomUUID(),
                          body.message,
                          { agent: config.name, thread: threadId, role: 'user' },
                          semanticNamespace,
                        );
                        // Index assistant responses. v5+ response messages
                        // carry content as a parts ARRAY, never a bare
                        // string — string-matching indexes nothing.
                        for (const msg of responseMessages) {
                          const text = assistantMessageText(msg);
                          if (text) {
                            await this.semantic!.upsert(
                              crypto.randomUUID(),
                              text,
                              { agent: config.name, thread: threadId, role: 'assistant' },
                              semanticNamespace,
                            );
                          }
                        }
                      },
                    );
                  }

                  // Recursive memory stores its documents in DO storage;
                  // no per-turn bookkeeping needed in onEnd.
                } catch (error) {
                  turnFailure = error;
                  emitTerminal(error);
                  throw error;
                } finally {
                  emitTerminal();
                }
              },
            }),
        );

        // Hold the terminal `finish` part until the turn's fate is known.
        // The SDK produces `finish` BEFORE running onEnd (where persistence
        // failures are recorded) but closes the stream only AFTER onEnd
        // settles — so by flush time `turnFailure` is authoritative. On a
        // failed turn the client gets a formatted `error` frame and never a
        // `finish` frame; without this guard it would render a completed
        // message and only then see an inexplicable abort.
        type StreamPart = { type: string; [key: string]: unknown };
        let heldFinish: StreamPart | undefined;
        const guardedStream = (result.stream as unknown as ReadableStream<StreamPart>).pipeThrough(
          new TransformStream<StreamPart, StreamPart>({
            transform(part, controller) {
              if (part.type === 'finish') {
                heldFinish = part;
                return;
              }
              controller.enqueue(part);
            },
            flush(controller) {
              if (turnFailure !== undefined) {
                controller.enqueue({ type: 'error', error: turnFailure });
                return;
              }
              if (heldFinish !== undefined) controller.enqueue(heldFinish);
            },
          }),
        );

        const response = createUIMessageStreamResponse({
          stream: toUIMessageStream({
            stream: guardedStream as never,
            onError: formatToolError,
            // v4's data protocol sent token usage in its finish frame by
            // default; the UI message stream sends only what messageMetadata
            // supplies. Without this, clients that account spend off the
            // stream silently read zero after the upgrade.
            messageMetadata: ({ part }) =>
              part.type === 'finish'
                ? { usage: part.totalUsage, finishReason: part.finishReason }
                : undefined,
          }),
        });
        if (!response.body) return response;

        // AI SDK/provider adapters do not consistently invoke `onError` for an
        // underlying stream failure. Observe the actual response body as the
        // final lifecycle boundary so every consumed turn gets one terminal
        // event — and reject the body outright on a recorded turn failure,
        // for consumers that await the whole response rather than frames.
        const reader = response.body.getReader();
        const monitoredBody = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const next = await reader.read();
              if (next.done) {
                if (turnFailure !== undefined) {
                  emitTerminal(turnFailure);
                  controller.error(toClonableError(turnFailure));
                  return;
                }
                emitTerminal();
                controller.close();
              } else {
                controller.enqueue(next.value);
              }
            } catch (error) {
              emitTerminal(error);
              // The error crosses the DO -> Worker fetch boundary, where workerd
              // structured-clones it. A rich error graph throws DataCloneError
              // at the consumer's read() and masks the real failure — observed
              // live with a ZodError carrying its issue-pusher closure
              // `(sub) => { this.issues = [...] }` as an own property.
              //
              // Only DEGRADE when we have to: probe clonability first and pass
              // the original through when it survives, so ordinary errors keep
              // their class (a consumer catching TypeError/RangeError still
              // sees one). Errors are exceptional, so the probe costs nothing
              // on the happy path.
              controller.error(toClonableError(error));
            }
          },
          async cancel(reason) {
            emitTerminal(reason ?? new DOMException('Stream cancelled', 'AbortError'));
            await reader.cancel(reason);
          },
        });
        return new Response(monitoredBody, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      } catch (error) {
        emitTerminal(error);
        throw error;
      }
    }
  }

  // Hono app for HTTP routing
  const app = new Hono();

  /**
   * The agent DO for a thread, and the request to send it, or the response
   * that refuses it. Tenancy is resolved here in the Worker, the trust
   * boundary: the DO only ever sees the tenant this resolved.
   */
  const routeToThread = async (
    request: Request,
    env: Record<string, unknown>,
    threadId: string,
    init: { url?: string; method?: string; body?: BodyInit | null } = {},
  ): Promise<{ stub: DurableObjectStub; request: Request } | Response> => {
    const ns = env[binding] as DurableObjectNamespace | undefined;
    if (!ns) {
      return Response.json({ error: `Missing Durable Object binding: "${binding}"` }, { status: 500 });
    }
    let tenantId: string | undefined;
    if (config.resolveTenant) {
      tenantId = (await config.resolveTenant(request.clone() as Request, env)) ?? undefined;
      if (!tenantId) return Response.json({ error: 'Tenant not resolved' }, { status: 403 });
    } else if (isReservedThreadId(threadId)) {
      return Response.json({ error: 'Reserved thread id' }, { status: 400 });
    }
    const stub = ns.get(ns.idFromName(agentObjectName(threadId, tenantId)));
    return { stub, request: forwardToAgent(request, { ...init, threadId, tenantId }) };
  };

  const send = async (
    routed: { stub: DurableObjectStub; request: Request } | Response,
  ): Promise<Response> => (routed instanceof Response ? routed : routed.stub.fetch(routed.request));

  app.post('/chat', async (c) => {
    const threadId = c.req.header('x-thread-id') ?? c.req.query('threadId') ?? 'default';
    return send(await routeToThread(c.req.raw, c.env as Record<string, unknown>, threadId));
  });

  app.get('/history', async (c) => {
    const threadId = c.req.query('threadId') ?? 'default';
    return send(
      await routeToThread(c.req.raw, c.env as Record<string, unknown>, threadId, {
        url: 'https://do/history',
        method: 'GET',
      }),
    );
  });

  app.delete('/history', async (c) => {
    const threadId = c.req.query('threadId') ?? 'default';
    return send(
      await routeToThread(c.req.raw, c.env as Record<string, unknown>, threadId, {
        url: 'https://do/history',
        method: 'DELETE',
        body: null,
      }),
    );
  });

  /**
   * Constant-time string equality for the bearer check. `!==` short-circuits
   * on the first differing byte, letting response timing narrow the secret
   * one character at a time. (A length mismatch still returns early — the
   * secret's length is not treated as confidential.)
   */
  const timingSafeEqual = (a: string, b: string): boolean => {
    const encoder = new TextEncoder();
    const left = encoder.encode(a);
    const right = encoder.encode(b);
    if (left.length !== right.length) return false;
    let diff = 0;
    for (let i = 0; i < left.length; i++) diff |= left[i] ^ right[i];
    return diff === 0;
  };

  /** Bearer check shared by every MCP surface (POST /mcp AND GET /mcp/tools). */
  const mcpUnauthorized = (env: Record<string, unknown>, authHeader: string): boolean => {
    if (!config.mcp?.secretEnvVar) return false;
    const secret = env[config.mcp.secretEnvVar] as string | undefined;
    if (!secret) {
      console.warn(
        `[honi] mcp.secretEnvVar "${config.mcp.secretEnvVar}" is set but env var not found — MCP endpoint is unauthenticated`,
      );
      return false;
    }
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    return !timingSafeEqual(token, secret);
  };

  // MCP Server endpoint — exposes agent tools to MCP clients
  app.post('/mcp', async (c) => {
    if (mcpUnauthorized(c.env as Record<string, unknown>, c.req.header('Authorization') ?? '')) {
      return c.json({ error: 'Unauthorized' }, 401);
    }

    const threadId = c.req.header('x-thread-id') ?? c.req.query('threadId') ?? 'default';
    return send(
      await routeToThread(c.req.raw, c.env as Record<string, unknown>, threadId, {
        url: 'https://do/mcp',
        method: 'POST',
      }),
    );
  });

  // MCP tools list (convenience GET endpoint). Guarded by the same bearer
  // check as POST /mcp — tool names, descriptions, and schemas are a map of
  // the agent's capabilities, not public metadata.
  app.get('/mcp/tools', async (c) => {
    if (mcpUnauthorized(c.env as Record<string, unknown>, c.req.header('Authorization') ?? '')) {
      return c.json({ error: 'Unauthorized' }, 401);
    }
    if (config.resolveTenant && !(await config.resolveTenant(c.req.raw.clone() as Request, c.env as Record<string, unknown>))) {
      return c.json({ error: 'Tenant not resolved' }, 403);
    }
    const mcpServer = createMcpServer(config.tools ?? []);
    return c.json({ tools: mcpServer.tools });
  });

  const fetchHandler: ExportedHandlerFetchHandler = (req, env, ctx) => app.fetch(req, env, ctx);

  return { fetch: fetchHandler, DurableObject: AgentDO };
}
