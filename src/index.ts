/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @google/gemini-cli-context-reducer
 *
 * Domain-specific context reduction for gemini-cli.
 * Reduces LLM context from ~1.8M tokens to ~28K using static BFS import-graph
 * analysis before any API call. Zero additional LLM inference.
 */

// --- Core Types ---
export type {
  FileNode,
  ExportMap,
  FunctionSignature,
  ClassSignature,
  ClassMethodSignature,
  TypeAlias,
  ConstantSignature,
  CacheEntry,
  NodeDirection,
  RenderMode,
  ReductionContext,
  ReductionResult,
  ContextReducer,
  DomainDefinition,
  AutoScopeRule,
  GeminiContextConfigData,
  // F5
  UserIntent,
  // F3
  SideEffectKind,
  ControlFlowPattern,
  CodeSummary,
  // F6
  CallEdge,
  CallNode,
  CallGraph,
  // F8
  ComplexityLevel,
  ComplexityHint,
  // F10
  ReductionProfile,
} from './types.js';

// --- Engine ---
export { ContextReducerEngine } from './engine.js';

// --- Hook ---
export { GeminiCliHook } from './hook/GeminiCliHook.js';
export type { GeminiCliHookOptions } from './hook/GeminiCliHook.js';
export type { ProgrammaticBeforeModelHandler } from './hook/GeminiCliHook.js';
export { RocketChatHook } from './hook/RocketChatHook.js';

// --- Cache ---
export { ASTCache } from './cache/ASTCache.js';
export { GraphCache } from './cache/GraphCache.js';
export { CallGraphCache } from './cache/CallGraphCache.js';
export { EmbeddingCache } from './cache/EmbeddingCache.js';

// --- Extractors ---
export { ImportExtractor } from './extractors/ImportExtractor.js';
export { SignatureExtractor } from './extractors/SignatureExtractor.js';
export { CodeSummarizer } from './extractors/CodeSummarizer.js';
export { CallGraphExtractor } from './extractors/CallGraphExtractor.js';

// --- Stub Generator ---
export { StubGenerator } from './stub/StubGenerator.js';
export { MultiResolutionRenderer } from './stub/MultiResolutionRenderer.js';

// --- Config ---
export { GeminiContextConfig } from './config/GeminiContextConfig.js';

// --- Reducers ---
export { ReducerPipeline } from './reducers/ReducerPipeline.js';
export { PatternReducer } from './reducers/PatternReducer.js';
export { ManifestReducer } from './reducers/ManifestReducer.js';
export { ImportGraphReducer } from './reducers/ImportGraphReducer.js';

// --- Intent ---
export { IntentClassifier } from './intent/IntentClassifier.js';

// --- Semantic ---
export { SemanticScorer } from './semantic/SemanticScorer.js';
export { WordVectorScorer } from './semantic/WordVectorScorer.js';

// --- Feedback ---
export { FeedbackStore } from './feedback/FeedbackStore.js';
export { WeightStore } from './feedback/WeightStore.js';

// --- Profiling ---
export { ReductionProfiler } from './profiling/ReductionProfiler.js';

// --- MCP Server ---
export { ContextReducerMcpServer } from './mcp/server.js';

// --- MCP Tools (for programmatic use) ---
export {
  listSubsystems,
  getFilesForSubsystem,
  searchContextDocuments,
} from './mcp/tools/knowledge-base.js';
export type {
  SubsystemEntry,
  SearchHit,
} from './mcp/tools/knowledge-base.js';

export {
  parseTriggerTable,
  suggestAgent,
} from './mcp/tools/constitution.js';
export type {
  TriggerRow,
  AgentSuggestion,
} from './mcp/tools/constitution.js';

export {
  findRelevantContext,
  warmSpecEmbeddings,
} from './mcp/tools/semantic-search.js';
export type { SemanticHit } from './mcp/tools/semantic-search.js';

export {
  getCodeSkeleton,
  findReferences,
  searchSymbol,
  getContextScope,
  checkSpecDrift,
} from './mcp/tools/code-analysis.js';
export type {
  CodeSkeletonResult,
  ReferenceResult,
  SymbolSearchResult,
  ContextScopeResult,
  DriftReport,
} from './mcp/tools/code-analysis.js';

export { bootstrapSpecs } from './mcp/tools/bootstrap.js';
export type { BootstrapResult } from './mcp/tools/bootstrap.js';
