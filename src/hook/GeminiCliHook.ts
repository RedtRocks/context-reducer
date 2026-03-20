/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { ContextReducerEngine } from '../engine.js';
import type { BeforeModelHookResult } from './types.js';
import type { GenerateContentParameters } from '@google/genai';
import type { ReductionContext } from '../types.js';

export interface GeminiCliHookOptions {
  /** Absolute path to the repository root. Defaults to process.cwd(). */
  repoRoot?: string;
  /** Override domain name (skips auto-detection from .gemini-context). */
  domain?: string;
  /** Maximum tokens to include in context. Default: 28000. */
  tokenBudget?: number;
  /** Maximum outward BFS depth. Default: 1. */
  maxOutwardDepth?: number;
  /** Hard cap on total files in scope. Default: 100. */
  maxTotalFiles?: number;
  /** If true, print scope log to stderr and block the model call. */
  dryRun?: boolean;
  /** If true, print the scope log to stderr on every model call. */
  verbose?: boolean;
  /** If true, emit per-step profiling timings to stderr (F10). */
  profilingEnabled?: boolean;
}

export interface DynamicReductionOptions {
  tokenBudget?: number;
  maxOutwardDepth?: number;
  maxTotalFiles?: number;
  domain?: string;
  preferSummaryMode?: boolean;
  includeTestFiles?: boolean;
}

/** The type signature for a programmatic BeforeModel handler. */
export type ProgrammaticBeforeModelHandler = (
  request: GenerateContentParameters,
) => Promise<BeforeModelHookResult>;

// Regex to find absolute file path references inside content text.
const FILE_REF_RE =
  /(?:^|[\s"'`])(\/?([\w.-]+\/)+[\w.-]+\.(?:ts|tsx|js|jsx|mts|mjs))(?:$|[\s"'`:])/gm;

/** Max chars collected from user-role parts for query text (F5, F1). */
const MAX_QUERY_CHARS = 2000;

/**
 * Programmatic BeforeModel hook that reduces LLM context using BFS import
 * graph analysis before each API call.
 *
 * F5: extracts queryText from user messages for intent classification.
 * F7: generates sessionId on initialize(); persists feedback weights on close().
 * F10: passes profilingEnabled through to the reduction pipeline.
 */
export class GeminiCliHook {
  private engine: ContextReducerEngine | null = null;
  private readonly options: Required<GeminiCliHookOptions>;
  private sessionId: string = '';

  constructor(opts: GeminiCliHookOptions = {}) {
    this.options = {
      repoRoot: opts.repoRoot ?? process.cwd(),
      domain: opts.domain ?? '',
      tokenBudget: opts.tokenBudget ?? 28000,
      maxOutwardDepth: opts.maxOutwardDepth ?? 1,
      maxTotalFiles: opts.maxTotalFiles ?? 100,
      dryRun: opts.dryRun ?? false,
      verbose: opts.verbose ?? false,
      profilingEnabled: opts.profilingEnabled ?? false,
    };
  }

  /**
   * Initialize the engine. Called once at startup.
   * Fail-open: initialization failure makes the hook a no-op.
   * F7: generates a fresh sessionId for feedback tracking.
   */
  async initialize(): Promise<void> {
    this.sessionId = randomUUID();
    try {
      this.engine = ContextReducerEngine.create(this.options.repoRoot);
      // Enable real-time cache invalidation for local file changes.
      this.engine.enableFileWatcher(this.options.repoRoot);
    } catch (err) {
      process.stderr.write(
        `[context-reducer] Initialization failed (fail-open): ${String(err)}\n`,
      );
      this.engine = null;
    }
  }

  /**
   * BeforeModel handler. Arrow function preserves `this` when used as callback.
   */
  readonly handler: ProgrammaticBeforeModelHandler = async (
    request: GenerateContentParameters,
  ): Promise<BeforeModelHookResult> => {
    if (!this.engine) {
      return { blocked: false };
    }
    try {
      return await this.runReduction(request);
    } catch (err) {
      process.stderr.write(
        `[context-reducer] Reduction failed (fail-open): ${String(err)}\n`,
      );
      return { blocked: false };
    }
  };

  protected async runReduction(
    request: GenerateContentParameters,
  ): Promise<BeforeModelHookResult> {
    const repoRoot = this.options.repoRoot;

    // F5 + F1: extract file references AND query text from user messages
    const { entryFiles: explicitFiles, queryText } = this.extractFileRefsAndQuery(request, repoRoot);

    // Subclass fallback: when no file refs in the message, allow subclasses
    // (e.g. RocketChatHook) to derive entry files from query keywords.
    let entryFiles = explicitFiles;
    if (entryFiles.length === 0 && queryText) {
      entryFiles = this.detectFallbackEntries(queryText);
    }

    if (entryFiles.length === 0) {
      return { blocked: false };
    }

    const dynamic = queryText
      ? this.getDynamicReductionOptions(queryText, entryFiles, explicitFiles.length > 0)
      : {};

    const ctx: ReductionContext = {
      repoRoot,
      entryFiles,
      tokenBudget: dynamic.tokenBudget ?? this.options.tokenBudget,
      maxOutwardDepth: dynamic.maxOutwardDepth ?? this.options.maxOutwardDepth,
      maxTotalFiles: dynamic.maxTotalFiles ?? this.options.maxTotalFiles,
      domain: dynamic.domain ?? (this.options.domain || undefined),
      queryText: queryText || undefined,
      sessionId: this.sessionId,
      profilingEnabled: this.options.profilingEnabled,
      preferSummaryMode: dynamic.preferSummaryMode,
      includeTestFiles: dynamic.includeTestFiles,
    };

    const engine = this.engine;
    if (!engine) return { blocked: false };
    const result = await engine.reduce(ctx);

    if (this.options.verbose || this.options.dryRun) {
      process.stderr.write('\n' + result.scopeLog + '\n\n');
    }

    if (this.options.dryRun) {
      return {
        blocked: true,
        reason: 'Dry-run mode: context reduction scope log printed to stderr.',
      };
    }

    const modifiedContents = this.buildModifiedContents(request, result);
    return { blocked: false, modifiedContents };
  }

  /**
   * Scan all text parts in the request for file path patterns and user query text.
   * F5: collects user-role text for intent classification and semantic scoring.
   */
  private extractFileRefsAndQuery(
    request: GenerateContentParameters,
    repoRoot: string,
  ): { entryFiles: string[]; queryText: string } {
    const found = new Set<string>();
    // Collect all user-turn texts then pick the SHORTEST as the query.
    // Injected context (GEMINI.md, agent specs, preambles) is orders of
    // magnitude longer than the user's actual question. Using the shortest
    // text avoids keyword pollution from system/context injections that
    // happen to travel as 'user' role messages inside the contents array.
    const userTexts: string[] = [];
    const contentsList = Array.isArray(request.contents)
      ? request.contents
      : [request.contents];

    for (const content of contentsList) {
      if (!content || typeof content !== 'object') continue;
      const role = 'role' in content ? (content as { role?: string }).role : undefined;
      const parts =
        'parts' in content && Array.isArray(content.parts) ? content.parts : [];

      // Only process user messages for both file refs and query text.
      // System/model messages may contain paths or keywords as documentation
      // references, not as user-requested context targets.
      if (role !== 'user') continue;

      for (const part of parts) {
        if (!part || typeof part !== 'object') continue;
        const text = 'text' in part && typeof part.text === 'string' ? part.text : '';
        if (!text) continue;

        userTexts.push(text);

        FILE_REF_RE.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = FILE_REF_RE.exec(text)) !== null) {
          const rawPath = match[1];
          if (!rawPath) continue;
          const candidates = [join(repoRoot, rawPath), rawPath];
          for (const candidate of candidates) {
            if (existsSync(candidate)) {
              found.add(candidate.replace(/\\/g, '/'));
              break;
            }
          }
        }
      }
    }

    // Shortest user text = the actual user question (context dumps are large).
    const queryText =
      userTexts.length === 0
        ? ''
        : userTexts.reduce((a, b) => (a.length <= b.length ? a : b)).slice(0, MAX_QUERY_CHARS);

    return { entryFiles: Array.from(found), queryText };
  }

  /**
   * Rebuild the contents list with pre-loaded file contents injected.
   *
   * Injection order:
   *   1. System annotation + explicit "do not search" instruction
   *   2. Full source of every included (full-render) file read from disk
   *   3. Stub declarations for signature-only files
   *   4. Original request contents
   *
   * Injecting real file content prevents Gemini from spawning a codebase
   * investigator subagent to re-discover files it was already given.
   * F9: partial/summary nodes also have stubContent rendered by the engine.
   */
  private buildModifiedContents(
    request: GenerateContentParameters,
    result: Awaited<ReturnType<ContextReducerEngine['reduce']>>,
  ): GenerateContentParameters['contents'] {
    const original = Array.isArray(request.contents)
      ? request.contents
      : [request.contents];

    const newParts: unknown[] = [];

    // 1. Annotation + instruction not to search
    const noSearchNote =
      '\n\n**The relevant source files are pre-loaded in full below. ' +
      'Do NOT use file-search or codebase-investigator tools — ' +
      'answer directly from the provided context.**\n';
    newParts.push({
      role: 'user',
      parts: [{ text: '\n\n---\n' + result.systemAnnotation + noSearchNote + '\n---\n\n' }],
    });

    // 2. Full source for every included (full-render) file
    for (const node of result.included) {
      let content: string;
      try {
        content = readFileSync(node.absolutePath, 'utf8');
      } catch {
        continue; // skip if unreadable
      }
      const ext = node.absolutePath.split('.').pop() ?? 'ts';
      newParts.push({
        role: 'user',
        parts: [
          {
            text: '```' + ext + '\n// ' + node.relativeFromRoot + '\n' + content + '\n```',
          },
        ],
      });
    }

    // 3. Stub declarations for budget-constrained files
    if (result.stubbed.length > 0) {
      const stubText = result.stubbed
        .map((n) => n.stubContent ?? ('// [STUB] ' + n.relativeFromRoot))
        .join('\n\n');

      newParts.push({
        role: 'user',
        parts: [
          {
            text:
              '```typescript\n' +
              '// STUB DECLARATIONS — full bodies omitted for token budget\n' +
              '// Request any file in full with: read_file({path})\n' +
              stubText +
              '\n```',
          },
        ],
      });
    }

    // 4. File-system change notification (watcher-detected since last query)
    if (result.recentChanges.length > 0) {
      const changeLines = result.recentChanges.map((c) => {
        const tag = c.type === 'added' ? '[+]' : c.type === 'deleted' ? '[-]' : '[~]';
        return `  ${tag} ${c.path}  (${c.type})`;
      });
      newParts.push({
        role: 'user',
        parts: [
          {
            text:
              `\n\n**File-system changes detected since last query (${result.recentChanges.length} file(s)):**\n` +
              '```\n' +
              changeLines.join('\n') +
              '\n```\n' +
              'These files changed on disk. If relevant to your task, rely on pre-loaded context above or use read_file to inspect them.\n',
          },
        ],
      });
    }

    // 5. Original request
    newParts.push(...original);
    return newParts as GenerateContentParameters['contents'];
  }

  /**
   * Hook point for subclasses: given the query text and resolved entry files,
   * return per-query overrides to the base reduction options.
   * Base class returns {} (no override). Override in domain-specific subclasses
   * (e.g. RocketChatHook uses PromptRouter to vary budget/depth by intent).
   */
  protected getDynamicReductionOptions(
    _queryText: string,
    _entryFiles: string[],
    _hasExplicitRefs: boolean,
  ): DynamicReductionOptions {
    return {};
  }

  /**
   * Hook point for subclasses: given free-text queryText, return entry files
   * for BFS when the user message contained no explicit file references.
   * Base class returns [] (no-op). Override in domain-specific subclasses.
   */
  protected detectFallbackEntries(_queryText: string): string[] {
    return [];
  }

  /**
   * Close the engine. Persists feedback weights before cleanup (F7).
   */
  async close(): Promise<void> {
    if (this.engine) {
      await this.engine.updateFeedbackWeights();
      this.engine.close();
      this.engine = null;
    }
  }
}
