/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ContextReducer,
  FileNode,
  ReductionContext,
  NodeDirection,
} from '../types.js';
import type { ImportExtractor } from '../extractors/ImportExtractor.js';
import type { StubGenerator } from '../stub/StubGenerator.js';
import type { MultiResolutionRenderer } from '../stub/MultiResolutionRenderer.js';
import type { SemanticScorer } from '../semantic/SemanticScorer.js';
import type { EmbeddingCache } from '../cache/EmbeddingCache.js';

interface BFSQueueEntry {
  absolutePath: string;
  depth: number;
  direction: NodeDirection;
}

interface VisitedEntry {
  depth: number;
  direction: NodeDirection;
}

const SUMMARY_TOKENS = 200;
const STUB_TOKENS = 50;
const DEFAULT_PARTIAL_TOKENS = 400;

/**
 * BFS Ripple Scope Algorithm:
 *
 * Starting from seed (entry) files, traverses the import graph in two directions:
 * - OUTWARD: files that the seed imports (up to maxOutwardDepth)
 * - INWARD:  files that import the seed
 *
 * Render mode uses multi-level greedy budget allocation (F2+F9):
 * - importance = alpha*(1/(1+depth)) + beta*semanticScore
 * - Levels: full -> partial -> summary -> stub -> omit
 * - Seed files: never downgraded below stub
 */
export class ImportGraphReducer implements ContextReducer {
  readonly name = 'ImportGraphReducer';
  readonly priority = 50;

  private reverseIndex = new Map<string, string[]>();
  private semanticInitAttempted = false;
  private semanticInitPromise: Promise<void> | null = null;

  constructor(
    private readonly importExtractor: ImportExtractor,
    private readonly stubGenerator: StubGenerator,
    private readonly repoRoot: string,
    private readonly renderer?: MultiResolutionRenderer,
    private readonly semanticScorer?: SemanticScorer,
    private readonly embeddingCache?: EmbeddingCache,
  ) {}

  buildReverseIndex(nodes: Map<string, FileNode>): void {
    this.reverseIndex.clear();
    for (const node of nodes.values()) {
      if (!this.reverseIndex.has(node.absolutePath)) {
        this.reverseIndex.set(node.absolutePath, []);
      }
      for (const importedRelPath of node.imports) {
        const importedAbs = this.toAbsolute(importedRelPath);
        const list = this.reverseIndex.get(importedAbs) ?? [];
        list.push(node.absolutePath);
        this.reverseIndex.set(importedAbs, list);
      }
    }
  }

  async reduce(files: FileNode[], ctx: ReductionContext): Promise<FileNode[]> {
    const nodeMap = new Map(files.map((f) => [f.absolutePath, f]));
    this.buildReverseIndex(nodeMap);

    // F5: intent-driven BFS depth adjustment
    let effectiveOutwardDepth = ctx.maxOutwardDepth;
    const intent = ctx.intent;
    if (intent === 'feature') {
      effectiveOutwardDepth = Math.max(effectiveOutwardDepth + 1, 3);
    } else if (intent === 'refactoring') {
      effectiveOutwardDepth = effectiveOutwardDepth + 1;
    } else if (intent === 'debugging') {
      effectiveOutwardDepth = Math.max(effectiveOutwardDepth, 2);
    }

    for (const node of nodeMap.values()) {
      if (node.imports.length === 0) {
        node.imports = this.importExtractor.extractImports(node.absolutePath);
      }
    }
    this.buildReverseIndex(nodeMap);

    const visitedMap = this.ripple(
      ctx.entryFiles,
      nodeMap,
      effectiveOutwardDepth,
      ctx.maxTotalFiles,
    );

    const reachedFiles: FileNode[] = [];
    for (const [absPath, visit] of visitedMap.entries()) {
      const node = nodeMap.get(absPath);
      if (!node) continue;
      node.depth = visit.depth;
      node.direction = visit.direction;
      reachedFiles.push(node);
    }

    // Always include pinned files even if disconnected from BFS graph.
    for (const node of nodeMap.values()) {
      if (!node.isPinned || visitedMap.has(node.absolutePath)) continue;
      node.depth = effectiveOutwardDepth + 1;
      node.direction = 'outward';
      reachedFiles.push(node);
    }

    // F1: semantic scoring on BFS-surviving files
    if (this.semanticScorer && ctx.queryText) {
      await this.ensureSemanticScorerInitialized();
      await this.semanticScorer.scoreFiles(reachedFiles, ctx.queryText, this.embeddingCache);
    }

    // F1+F2: compute importance scores
    const alpha = this.semanticScorer?.alpha ?? 1.0;
    const beta = this.semanticScorer?.beta ?? 0.0;
    for (const file of reachedFiles) {
      const graphScore =
        file.direction === 'seed'
          ? 1.0
          : file.isPinned
            ? 0.95
            : 1 / (1 + file.depth);
      const semScore = file.semanticScore ?? 0;
      file.importanceScore = alpha * graphScore + beta * semScore;
    }

    // F2+F9: assign render modes with strict budget correction.
    this.assignRenderModesMultiLevel(reachedFiles, ctx);

    for (const node of reachedFiles) {
      if (node.renderMode === 'omit') continue;
      if (
        node.exports.functions.length === 0 &&
        node.exports.classes.length === 0 &&
        node.exports.types.length === 0 &&
        node.exports.constants.length === 0
      ) {
        node.exports = this.importExtractor.extractSignatures(node.absolutePath);
      }
    }

    // F9: render non-full/non-omit nodes
    for (const node of reachedFiles) {
      if (node.renderMode === 'full' || node.renderMode === 'omit') continue;
      if (this.renderer) {
        this.renderer.render(node, ctx);
      } else if (node.renderMode === 'stub' && !node.stubContent) {
        this.stubGenerator.generate(node);
      }
    }

    return reachedFiles;
  }

  private async ensureSemanticScorerInitialized(): Promise<void> {
    if (!this.semanticScorer || this.semanticInitAttempted) return;
    if (!this.semanticInitPromise) {
      this.semanticInitPromise = this.semanticScorer
        .initialize()
        .catch(() => {
          // Fail-open: semantic scorer can fall back to graph-only.
        })
        .finally(() => {
          this.semanticInitAttempted = true;
        });
    }
    await this.semanticInitPromise;
  }

  private ripple(
    entryFiles: string[],
    nodeMap: Map<string, FileNode>,
    maxOutwardDepth: number,
    maxTotalFiles: number,
  ): Map<string, VisitedEntry> {
    const visited = new Map<string, VisitedEntry>();
    const queue: BFSQueueEntry[] = [];

    for (const absPath of entryFiles) {
      if (nodeMap.has(absPath) && !visited.has(absPath)) {
        visited.set(absPath, { depth: 0, direction: 'seed' });
        queue.push({ absolutePath: absPath, depth: 0, direction: 'seed' });
      }
    }

    let head = 0;
    while (head < queue.length && visited.size < maxTotalFiles) {
      const current = queue[head++];
      if (!current) continue;
      const currentNode = nodeMap.get(current.absolutePath);
      if (!currentNode) continue;

      if (current.depth < maxOutwardDepth) {
        for (const relImport of currentNode.imports) {
          const importedAbs = this.toAbsolute(relImport);
          if (!nodeMap.has(importedAbs) || visited.has(importedAbs)) continue;
          if (visited.size >= maxTotalFiles) break;
          visited.set(importedAbs, { depth: current.depth + 1, direction: 'outward' });
          queue.push({ absolutePath: importedAbs, depth: current.depth + 1, direction: 'outward' });
        }
      }

      // Inward BFS: traverse reverse dependencies (files that import this file)
      // Add depth cap to prevent runaway caller chains
      const MAX_INWARD_DEPTH = 3;
      const importers = this.reverseIndex.get(current.absolutePath) ?? [];
      for (const importerAbs of importers) {
        if (!nodeMap.has(importerAbs) || visited.has(importerAbs)) continue;
        if (visited.size >= maxTotalFiles) break;
        
        const newDepth = current.depth + 1;
        // Skip if inward depth exceeds maximum
        if (current.direction === 'inward' && newDepth > MAX_INWARD_DEPTH) {
          continue;
        }
        
        visited.set(importerAbs, { depth: newDepth, direction: 'inward' });
        queue.push({ absolutePath: importerAbs, depth: newDepth, direction: 'inward' });
      }
    }

    return visited;
  }

  private assignRenderModesMultiLevel(files: FileNode[], ctx: ReductionContext): void {
    const budget = ctx.tokenBudget;

    files.sort((a, b) => {
      if (a.direction === 'seed' && b.direction !== 'seed') return -1;
      if (b.direction === 'seed' && a.direction !== 'seed') return 1;
      if (a.isPinned && !b.isPinned) return -1;
      if (b.isPinned && !a.isPinned) return 1;
      return (b.importanceScore ?? 0) - (a.importanceScore ?? 0);
    });

    const totalImportance = files.reduce((s, f) => s + (f.importanceScore ?? 0), 0);
    let tokensUsed = 0;

    for (const file of files) {
      const isSeed = file.direction === 'seed';
      const isPinned = file.isPinned === true;
      const mustKeep = isSeed || isPinned;
      const importance = file.importanceScore ?? 0;
      const remaining = budget - tokensUsed;

      if (isSeed) {
        if (remaining >= file.tokenEstimate) {
          file.renderMode = 'full';
        } else if (remaining >= DEFAULT_PARTIAL_TOKENS) {
          file.renderMode = 'partial';
          file.tokenAllocation = Math.min(file.tokenEstimate, remaining);
        } else if (remaining >= SUMMARY_TOKENS) {
          file.renderMode = 'summary';
        } else {
          file.renderMode = 'stub';
        }
      } else if (remaining >= file.tokenEstimate) {
        file.renderMode = 'full';
      } else {
        const proportional = totalImportance > 0 ? budget * (importance / totalImportance) : 0;
        file.tokenAllocation = Math.floor(proportional);

        if (remaining >= SUMMARY_TOKENS && file.tokenAllocation >= file.tokenEstimate * 0.5) {
          file.renderMode = 'partial';
          file.tokenAllocation = Math.max(
            SUMMARY_TOKENS,
            Math.min(file.tokenEstimate, Math.min(file.tokenAllocation, remaining)),
          );
        } else if (
          remaining >= SUMMARY_TOKENS &&
          (file.tokenAllocation >= SUMMARY_TOKENS || ctx.preferSummaryMode)
        ) {
          file.renderMode = 'summary';
        } else if (remaining >= STUB_TOKENS || mustKeep) {
          file.renderMode = 'stub';
        } else {
          file.renderMode = 'omit';
        }
      }

      tokensUsed += this.estimateRenderTokens(file);
    }

    if (tokensUsed > budget) {
      this.enforceBudget(files, budget, tokensUsed);
    }
  }

  private enforceBudget(files: FileNode[], budget: number, currentTokens: number): void {
    let tokensUsed = currentTokens;

    const sortedForDowngrade = (): FileNode[] => {
      return files
        .filter((f) => f.renderMode !== 'omit')
        .sort((a, b) => {
          const aSeed = a.direction === 'seed';
          const bSeed = b.direction === 'seed';
          if (aSeed !== bSeed) return aSeed ? 1 : -1;

          const aPinned = a.isPinned === true;
          const bPinned = b.isPinned === true;
          if (aPinned !== bPinned) return aPinned ? 1 : -1;

          return (a.importanceScore ?? 0) - (b.importanceScore ?? 0);
        });
    };

    for (const file of sortedForDowngrade()) {
      while (tokensUsed > budget) {
        const prev = this.estimateRenderTokens(file);
        const next = this.downgradeOneStep(file);
        if (!next) break;
        const nextTokens = this.estimateRenderTokens(file);
        tokensUsed -= Math.max(0, prev - nextTokens);
      }
      if (tokensUsed <= budget) break;
    }
  }

  private downgradeOneStep(file: FileNode): boolean {
    const isSeed = file.direction === 'seed';
    const isPinned = file.isPinned === true;

    switch (file.renderMode) {
      case 'full': {
        file.renderMode = 'partial';
        file.tokenAllocation = Math.min(DEFAULT_PARTIAL_TOKENS, file.tokenEstimate);
        return true;
      }
      case 'partial':
        file.renderMode = 'summary';
        file.tokenAllocation = undefined;
        return true;
      case 'summary':
        file.renderMode = 'stub';
        file.tokenAllocation = undefined;
        return true;
      case 'stub':
        if (isSeed || isPinned) return false;
        file.renderMode = 'omit';
        return true;
      case 'omit':
      default:
        return false;
    }
  }

  private estimateRenderTokens(file: FileNode): number {
    switch (file.renderMode) {
      case 'full':
        return file.tokenEstimate;
      case 'partial':
        return Math.max(SUMMARY_TOKENS, Math.min(file.tokenEstimate, file.tokenAllocation ?? DEFAULT_PARTIAL_TOKENS));
      case 'summary':
        return SUMMARY_TOKENS;
      case 'stub':
        return STUB_TOKENS;
      case 'omit':
      default:
        return 0;
    }
  }

  private toAbsolute(repoRelPath: string): string {
    const normalized = repoRelPath.replace(/\\/g, '/');
    const root = this.repoRoot.replace(/\\/g, '/');
    return (root + '/' + normalized).replace(/\/\//g, '/');
  }
}
