/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { readdirSync, statSync, existsSync, watch, type FSWatcher } from 'node:fs';
import { join, relative } from 'node:path';
import { ASTCache } from './cache/ASTCache.js';
import { GraphCache } from './cache/GraphCache.js';
import { CallGraphCache } from './cache/CallGraphCache.js';
import { EmbeddingCache } from './cache/EmbeddingCache.js';
import { SignatureExtractor } from './extractors/SignatureExtractor.js';
import { ImportExtractor } from './extractors/ImportExtractor.js';
import { CodeSummarizer } from './extractors/CodeSummarizer.js';
import { CallGraphExtractor } from './extractors/CallGraphExtractor.js';
import { StubGenerator } from './stub/StubGenerator.js';
import { MultiResolutionRenderer } from './stub/MultiResolutionRenderer.js';
import { GeminiContextConfig } from './config/GeminiContextConfig.js';
import { ReducerPipeline } from './reducers/ReducerPipeline.js';
import { PatternReducer } from './reducers/PatternReducer.js';
import { ManifestReducer } from './reducers/ManifestReducer.js';
import { ImportGraphReducer } from './reducers/ImportGraphReducer.js';
import { IntentClassifier } from './intent/IntentClassifier.js';
import { SemanticScorer } from './semantic/SemanticScorer.js';
import { FeedbackStore } from './feedback/FeedbackStore.js';
import { WeightStore } from './feedback/WeightStore.js';
import type {
  FileNode,
  FileChange,
  ReductionContext,
  ReductionResult,
  ExportMap,
  NodeDirection,
  RenderMode,
} from './types.js';

const SUPPORTED_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx']);

const ALWAYS_SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.cache',
  '.gemini-cache',
  'coverage',
  '__pycache__',
  '.turbo',
  '.vercel',
]);

const EMPTY_EXPORTS: ExportMap = {
  functions: [],
  classes: [],
  types: [],
  constants: [],
};

/**
 * Main orchestrator for the context reduction pipeline.
 *
 * Usage:
 * ```ts
 * const engine = ContextReducerEngine.create('/path/to/repo');
 * const result = await engine.reduce({ entryFiles: [...], ... });
 * engine.close();
 * ```
 */
export class ContextReducerEngine {
  readonly stubGenerator: StubGenerator;
  private readonly cache: ASTCache;
  private readonly graphCache: GraphCache;
  private readonly feedbackStore: FeedbackStore;
  private readonly importExtractor: ImportExtractor;
  private readonly intentClassifier: IntentClassifier;
  private readonly pipeline: ReducerPipeline;

  /** In-memory snapshot of immutable file data (absolutePath, imports, exports).
   * Populated on first discoverFilesIncremental() call, reused on subsequent
   * calls within the same engine instance to skip the full filesystem walk.
   * Reset to null if the caller explicitly passes a new repoRoot (edge-case). */
  private fileListSnapshot: Array<{
    absolutePath: string;
    relativeFromRoot: string;
    tokenEstimate: number;
    imports: string[];
    exports: ExportMap;
  }> | null = null;
  private fileListSnapshotRoot: string | null = null;

  /** Active fs.watch() handle. Null when watcher is not enabled. */
  private fileWatcher: FSWatcher | null = null;
  /** Debounce timer: coalesces rapid OS events into one flush (300 ms quiet window). */
  private fileWatchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  /** File changes detected since the last reduce() call. Drained into ReductionResult. */
  private pendingChangesForGemini: FileChange[] = [];
  /** Raw watcher events queued for cache invalidation after debounce settles. */
  private pendingCacheInvalidations: Array<{ path: string; isRename: boolean }> = [];

  private constructor(
    private readonly repoRoot: string,
    cache: ASTCache,
    graphCache: GraphCache,
    feedbackStore: FeedbackStore,
    importExtractor: ImportExtractor,
    stubGenerator: StubGenerator,
    intentClassifier: IntentClassifier,
    pipeline: ReducerPipeline,
  ) {
    this.cache = cache;
    this.graphCache = graphCache;
    this.feedbackStore = feedbackStore;
    this.importExtractor = importExtractor;
    this.stubGenerator = stubGenerator;
    this.intentClassifier = intentClassifier;
    this.pipeline = pipeline;
  }

  /**
   * Create a new ContextReducerEngine for the given repo root.
   * Loads tsconfig paths and .gemini-context config automatically.
   * Instantiates all subsystems sharing a single SQLite db handle (F4, F6, F1, F7).
   */
  static create(repoRoot: string): ContextReducerEngine {
    const tsconfigPaths = ImportExtractor.loadTsconfigPaths(repoRoot);
    const cache = new ASTCache(repoRoot);
    const db = cache.getDb();

    // Sub-caches sharing single SQLite connection (F4, F6, F1, F7)
    const graphCache = new GraphCache(db);
    const callGraphCache = new CallGraphCache(db);
    const embeddingCache = new EmbeddingCache(db);
    const weightStore = new WeightStore(db);
    const feedbackStore = new FeedbackStore(db, weightStore);

    const signatureExtractor = new SignatureExtractor();
    const importExtractor = new ImportExtractor(
      repoRoot,
      cache,
      signatureExtractor,
      tsconfigPaths,
    );
    const stubGenerator = new StubGenerator();

    // F3: code summarizer; F9: multi-resolution renderer
    const summarizer = new CodeSummarizer();
    const renderer = new MultiResolutionRenderer(summarizer, stubGenerator);

    // F6: call graph extractor
    const callGraphExtractor = new CallGraphExtractor(callGraphCache, repoRoot);
    void callGraphExtractor; // Reserved for future active use

    // F1: semantic scorer with persisted α/β weights
    const semanticScorer = new SemanticScorer(weightStore);

    // F5: intent classifier
    const intentClassifier = new IntentClassifier();

    const pipeline = new ReducerPipeline();
    pipeline.add(new PatternReducer());
    pipeline.add(new ManifestReducer());
    pipeline.add(
      new ImportGraphReducer(
        importExtractor,
        stubGenerator,
        repoRoot,
        renderer,        // F9
        semanticScorer,  // F1
        embeddingCache,  // F1
      ),
    );

    return new ContextReducerEngine(
      repoRoot,
      cache,
      graphCache,
      feedbackStore,
      importExtractor,
      stubGenerator,
      intentClassifier,
      pipeline,
    );
  }

  /**
   * Run context reduction for the given entry files.
   * F5: classifies intent and mutates a ctx copy before passing to pipeline.
   * F4: uses incremental file discovery via GraphCache.
   * F7: fire-and-forget feedback logging after reduction.
   */
  async reduce(ctx: ReductionContext): Promise<ReductionResult> {
    // Drain watcher-accumulated changes accumulated before this query.
    // Must happen before any cache access so Gemini sees what changed.
    const recentChanges = this.pendingChangesForGemini.splice(0);

    // F5: classify intent and apply strategy mutations to a copy of ctx
    const enrichedCtx: ReductionContext = { ...ctx };
    if (ctx.queryText) {
      const intent = this.intentClassifier.classify(ctx.queryText);
      enrichedCtx.intent = intent;
      this.intentClassifier.applyIntent(intent, enrichedCtx);
    }

    // Step 1: Discover all source files, build FileNode map (F4: incremental)
    const allFiles = this.discoverFilesIncremental(enrichedCtx.repoRoot);

    const totalTokensBefore = allFiles.reduce((sum, f) => sum + f.tokenEstimate, 0);

    // Step 2: Run the reducer pipeline
    const reduced = await this.pipeline.run(allFiles, enrichedCtx);

    // Step 3: Separate into full+partial+summary / stub / omitted
    const included: FileNode[] = [];
    const stubbed: FileNode[] = [];
    const omitted: FileNode[] = [];

    for (const file of reduced) {
      if (
        file.renderMode === 'full' ||
        file.renderMode === 'partial' ||
        file.renderMode === 'summary'
      ) {
        included.push(file);
      } else if (file.renderMode === 'stub') {
        stubbed.push(file);
      } else {
        omitted.push(file);
      }
    }

    // Files not returned by pipeline at all are implicitly omitted
    const reducedPaths = new Set(reduced.map((f) => f.absolutePath));
    for (const file of allFiles) {
      if (!reducedPaths.has(file.absolutePath)) {
        file.renderMode = 'omit';
        omitted.push(file);
      }
    }

    // Entry files that didn't survive the pipeline: re-include as full
    for (const entryAbs of enrichedCtx.entryFiles) {
      const isAlreadyIncluded = included.some((f) => f.absolutePath === entryAbs);
      if (!isAlreadyIncluded) {
        const entryNode = allFiles.find((f) => f.absolutePath === entryAbs);
        if (entryNode) {
          entryNode.renderMode = 'full';
          entryNode.depth = 0;
          entryNode.direction = 'seed';
          // Remove from stubs/omitted if present
          const stubbedIdx = stubbed.findIndex((f) => f.absolutePath === entryAbs);
          if (stubbedIdx !== -1) stubbed.splice(stubbedIdx, 1);
          const omittedIdx = omitted.findIndex((f) => f.absolutePath === entryAbs);
          if (omittedIdx !== -1) omitted.splice(omittedIdx, 1);
          included.push(entryNode);
        }
      }
    }

    const totalTokensAfter =
      included.reduce((sum, f) => sum + f.tokenEstimate, 0) +
      stubbed.reduce((sum) => sum + 50, 0); // stubs ~50 tokens each

    const reductionPct =
      totalTokensBefore > 0
        ? Math.round((1 - totalTokensAfter / totalTokensBefore) * 100)
        : 0;

    const scopeLog = this.buildScopeLog(
      included,
      stubbed,
      omitted,
      totalTokensBefore,
      totalTokensAfter,
      reductionPct,
    );

    const systemAnnotation =
      `Context Reduction Active — ${included.length} files loaded in full, ` +
      `${stubbed.length} as signature-only stubs, ${omitted.length} files omitted as out-of-scope. ` +
      `If you need a stubbed or omitted file in full, use the read_file tool with the file path. ` +
      `Token reduction: ~${totalTokensBefore.toLocaleString()} → ~${totalTokensAfter.toLocaleString()} ` +
      `(~${reductionPct}% reduction).`;

    // F7: fire-and-forget feedback logging
    if (ctx.sessionId) {
      setImmediate(() => {
        try {
          this.feedbackStore.logFilesIncluded(
            ctx.sessionId!,
            [...included, ...stubbed],
          );
        } catch {
          // silent – feedback is best-effort
        }
      });
    }

    return {
      included,
      stubbed,
      omitted,
      totalTokensBefore,
      totalTokensAfter,
      scopeLog,
      systemAnnotation,
      recentChanges,
    };
  }

  /**
   * Walk the repo recursively and build FileNode objects for all source files.
   * F4: uses GraphCache for incremental discovery — cache-hit files skip file reads.
   * Warm path: if the engine has already walked this root, rebuild FileNode objects
   * from the in-memory snapshot without any filesystem I/O.
   */
  private discoverFilesIncremental(repoRoot: string): FileNode[] {
    // Warm path: rebuild FileNode objects from in-memory snapshot (no disk I/O)
    if (this.fileListSnapshot && this.fileListSnapshotRoot === repoRoot) {
      return this.fileListSnapshot.map((f) => ({
        ...f,
        depth: 999,
        direction: 'outward' as NodeDirection,
        renderMode: 'omit' as RenderMode,
      }));
    }
    // Cold path: full filesystem walk + SQLite cache
    const nodes: FileNode[] = [];
    this.walkDirIncremental(repoRoot, repoRoot, nodes);
    // Populate snapshot with immutable file data for future calls
    this.fileListSnapshot = nodes.map((n) => ({
      absolutePath: n.absolutePath,
      relativeFromRoot: n.relativeFromRoot,
      tokenEstimate: n.tokenEstimate,
      imports: n.imports,
      exports: n.exports,
    }));
    this.fileListSnapshotRoot = repoRoot;
    return nodes;
  }

  private walkDirIncremental(repoRoot: string, dir: string, out: FileNode[]): void {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = join(dir, entry);

      let stat: ReturnType<typeof statSync> | null = null;
      try {
        stat = statSync(fullPath);
      } catch {
        continue;
      }

      if (stat.isDirectory()) {
        if (ALWAYS_SKIP_DIRS.has(entry)) continue;
        this.walkDirIncremental(repoRoot, fullPath, out);
      } else if (stat.isFile()) {
        const dotIdx = entry.lastIndexOf('.');
        if (dotIdx === -1) continue;
        const ext = entry.slice(dotIdx);
        if (!SUPPORTED_EXTENSIONS.has(ext)) continue;

        const relPath = relative(repoRoot, fullPath).replace(/\\/g, '/');
        const tokenEstimate = Math.ceil(stat.size / 3.5);
        const mtime = stat.mtimeMs;

        // F4: check cache staleness; fast-path from GraphCache if warm.
        // On warm runs, getStoredHash() avoids opening the file entirely —
        // if mtime matches the cached row the content is assumed unchanged.
        const absNorm = fullPath.replace(/\\/g, '/');
        const storedHash = this.graphCache.getStoredHash(absNorm, mtime);
        const hash = storedHash ?? ASTCache.computeHash(fullPath);

        let imports: string[];
        let exports: ExportMap;

        if (!this.graphCache.isStale(absNorm, mtime, hash)) {
          // Warm path: load deps from GraphCache (no file read)
          imports = this.graphCache.getDirectDeps(absNorm, hash) ?? [];
          const astCached = this.cache.get(fullPath, hash);
          exports = astCached?.exports ?? EMPTY_EXPORTS;
        } else {
          // Cold path: extract from AST and update both caches
          const astCached = this.cache.get(fullPath, hash);
          imports = astCached?.imports ?? [];
          exports = astCached?.exports ?? EMPTY_EXPORTS;
          this.graphCache.setFileGraph(absNorm, mtime, hash, imports, []);
        }

        out.push({
          absolutePath: absNorm,
          relativeFromRoot: relPath,
          depth: 999, // Will be assigned by ImportGraphReducer
          direction: 'outward', // Will be updated
          renderMode: 'omit', // Will be updated
          tokenEstimate,
          imports,
          exports,
        });
      }
    }
  }

  /**
   * Force-populate imports for a file (used when cache miss during discovery).
   */
  extractImportsForNode(node: FileNode): void {
    if (node.imports.length === 0 && existsSync(node.absolutePath)) {
      node.imports = this.importExtractor.extractImports(node.absolutePath);
    }
  }

  private buildScopeLog(
    included: FileNode[],
    stubbed: FileNode[],
    omitted: FileNode[],
    before: number,
    after: number,
    reductionPct: number,
  ): string {
    const lines: string[] = [];
    lines.push('Context Reduction Scope Log');
    lines.push(
      `  Token reduction: ~${before.toLocaleString()} -> ~${after.toLocaleString()} (~${reductionPct}% reduction)`,
    );
    lines.push(`  Full files (${included.length}):`);
    for (const f of included.slice(0, 20)) {
      const reason =
        f.direction === 'seed' ? 'seed' : `depth ${f.depth}, ${f.direction}`;
      const modeTag = f.renderMode !== 'full' ? ` [${f.renderMode}]` : '';
      lines.push(`    [full]  ${f.relativeFromRoot}  (~${f.tokenEstimate} tok)  [${reason}]${modeTag}`);
    }
    if (included.length > 20) lines.push(`    ... and ${included.length - 20} more`);

    lines.push(`  Stub files (${stubbed.length}):`);
    for (const f of stubbed.slice(0, 20)) {
      lines.push(
        `    [stub]  ${f.relativeFromRoot}  (~50 tok)  [depth ${f.depth}, ${f.direction}]`,
      );
    }
    if (stubbed.length > 20) lines.push(`    ... and ${stubbed.length - 20} more`);

    lines.push(`  Omitted files: ${omitted.length}`);
    const config = GeminiContextConfig.load(this.repoRoot);
    if (config) {
      lines.push(`  .gemini-context: loaded (budget=${config.budget} tokens)`);
    }
    return lines.join('\n');
  }

  /**
   * Register an additional custom reducer in the pipeline.
   */
  registerReducer(reducer: import('./types.js').ContextReducer): void {
    this.pipeline.add(reducer);
  }

  /**
   * Persist EMA-updated α/β weights from the current session's feedback (F7).
   * Called by GeminiCliHook.close() before engine.close().
   */
  async updateFeedbackWeights(): Promise<void> {
    try {
      await this.feedbackStore.computeAndPersistWeights();
    } catch {
      // silent – feedback is best-effort
    }
  }

  /**
   * Start watching the repo for file changes.
   * - 'rename' events (add/delete/rename): mark FileChange as added/deleted,
   *   queue cache invalidation, and reset the file-list snapshot so the next
   *   reduce() re-walks the directory.
   * - 'change' events (content edits): mark FileChange as modified and queue
   *   AST/graph cache invalidation only — no need to re-walk the directory.
   * All cache writes are debounced 300 ms to coalesce rapid OS bursts.
   * Fail-silent: if watch() is unavailable the TTL-based cache still works.
   */
  enableFileWatcher(repoRoot: string): void {
    try {
      this.fileWatcher?.close();
      this.fileWatcher = watch(repoRoot, { recursive: true }, (eventType, filename) => {
        if (!filename) return;
        const relPath = filename.toString().replace(/\\/g, '/');
        const absPath = join(repoRoot, relPath).replace(/\\/g, '/');

        // Ignore noisy dirs
        if (
          relPath.includes('node_modules/') ||
          relPath.startsWith('.git/') ||
          relPath.includes('/.gemini-cache/')
        ) {
          return;
        }

        const isRename = eventType === 'rename';
        const type = isRename
          ? existsSync(absPath) ? 'added' : 'deleted'
          : 'modified';

        // Capture for Gemini context injection immediately (before debounce)
        this.pendingChangesForGemini.push({ path: relPath, type, detectedAt: Date.now() });

        // Defer expensive SQLite writes until the burst settles
        this.pendingCacheInvalidations.push({ path: absPath, isRename });
        if (this.fileWatchDebounceTimer) clearTimeout(this.fileWatchDebounceTimer);
        this.fileWatchDebounceTimer = setTimeout(() => {
          this.flushCacheInvalidations();
          this.fileWatchDebounceTimer = null;
        }, 300);
      });
    } catch {
      // fs.watch unavailable (e.g. Docker volume, CI) — TTL fallback still active
    }
  }

  private flushCacheInvalidations(): void {
    let needsListReset = false;
    for (const { path, isRename } of this.pendingCacheInvalidations.splice(0)) {
      this.cache.invalidate(path);
      this.graphCache.invalidate(path);
      if (isRename) needsListReset = true;
    }
    if (needsListReset) {
      this.fileListSnapshot = null;
      this.fileListSnapshotRoot = null;
    }
  }

  /**
   * Close the cache database connection and stop the file watcher.
   */
  close(): void {
    if (this.fileWatchDebounceTimer) {
      clearTimeout(this.fileWatchDebounceTimer);
      this.fileWatchDebounceTimer = null;
    }
    this.fileWatcher?.close();
    this.fileWatcher = null;
    this.cache.close();
  }
}
