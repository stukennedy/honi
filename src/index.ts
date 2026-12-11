export { createAgent } from './agent.js';
export { tool } from './tool.js';
export { EpisodicMemory } from './episodic.js';
export { SemanticMemory } from './semantic.js';
export type { SemanticResult, SemanticMemoryOptions } from './semantic.js';
export { TENANT_HEADER, agentObjectName, vectorNamespace } from './tenancy.js';
export type { TenantResolver } from './tenancy.js';
export { GraphMemory } from './graph.js';
export type {
  GraphNode,
  GraphEdge,
  TraversalResult,
  TraversalNode,
  PathResult,
  SubgraphResult,
  GraphMemoryOptions,
} from './graph.js';
export { RecursiveMemory } from './recursive.js';
export { KnowledgeStore, ftsQuery } from './knowledge.js';
export type {
  KnowledgeStorage,
  KnowledgeVectors,
  KnowledgeStoreOptions,
  KnowledgeDocument,
  KnowledgeHit,
  KnowledgeSearchOptions,
  DocumentStatus,
  SyncResult,
} from './knowledge.js';
export { createKnowledgeBase, formatKnowledgeHits, DEFAULT_KNOWLEDGE_TENANT } from './knowledge-base.js';
export type { KnowledgeBaseConfig, KnowledgeClient, KnowledgeProviderOptions } from './knowledge-base.js';
export { chunkText } from './chunk.js';
export type { ChunkOptions, TextChunk } from './chunk.js';
export { gatherContext, formatContextBlock } from './context.js';
export type { RlmResult } from './recursive.js';
export { z } from 'zod';
export type {
  AgentConfig,
  ToolDefinition,
  ToolContext,
  MemoryConfig,
  EpisodicConfig,
  SemanticConfig,
  GraphConfig,
  RecursiveConfig,
  CacheConfig,
  ContextProvider,
  ContextRequest,
} from './types.js';

// Providers
export { resolveModel } from './providers.js';
export type { ProviderOptions, AiGatewayConfig } from './providers.js';

// Phase 3 — Workflows
export { workflow, step } from './workflow.js';
export type { WorkflowStepDef, HoniWorkflowConfig, StepConfig } from './workflow.js';

// Phase 5 — Observability
export { ObservabilityCollector, createObservability } from './observability.js';
export type { ObservabilityConfig, HoniEvent, HoniEventType } from './observability.js';

// MCP Server
export { createMcpServer, toolsToMcp, MCP_ERRORS } from './mcp.js';
export type { McpServer, McpRequest, McpResponse, McpToolInfo } from './mcp.js';

// Multi-Agent Orchestration
export {
  routeToAgent,
  getAgentHistory,
  clearAgentHistory,
  callAgentTool,
  listAgentTools,
  parseUiMessageStreamText,
} from './multiagent.js';
export type { AgentReference, AgentMessage, AgentResponse } from './multiagent.js';
