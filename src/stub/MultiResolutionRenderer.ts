/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import type { CodeSummarizer } from '../extractors/CodeSummarizer.js';
import type { StubGenerator } from './StubGenerator.js';
import type { FileNode, ReductionContext, CallGraph } from '../types.js';

const TOKENS_PER_BYTE = 1 / 3.5;

/**
 * Estimate token count for a string.
 */
function estimateTokens(text: string): number {
  return Math.ceil(text.length * TOKENS_PER_BYTE);
}

/**
 * Extract balanced braces starting at `openBrace` index.
 */
function extractBody(src: string, openBrace: number): { body: string; end: number } {
  let depth = 0;
  let i = openBrace;
  while (i < src.length) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return { body: src.slice(openBrace, i + 1), end: i };
    }
    i++;
  }
  return { body: src.slice(openBrace), end: src.length - 1 };
}

// Matches exported function declarations
const EXPORT_FN_RE =
  /^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+(\w+)\s*(?:<[^>]*>)?\s*\(/gm;
// Matches exported arrow functions / const methods
const EXPORT_ARROW_RE =
  /^export\s+(?:const|let|var)\s+(\w+)\s*(?::\s*[^=\n]+)?\s*=\s*(?:async\s+)?\(/gm;

interface FunctionEntry {
  name: string;
  source: string;
  complexity: number; // crude branch count
}

function countBranches(body: string): number {
  // Count if/else/case/catch/ternary/&&/|| as branch points
  return (
    (body.match(/\bif\s*\(/g)?.length ?? 0) +
    (body.match(/\bcase\s+/g)?.length ?? 0) +
    (body.match(/\bcatch\s*\(/g)?.length ?? 0) +
    (body.match(/\?\s*[^:]/g)?.length ?? 0) +
    (body.match(/&&|\|\|/g)?.length ?? 0)
  );
}

/**
 * Extract exported function bodies from source text.
 * Returns entries sorted by importance (complexity × estimated call frequency).
 */
function extractFunctions(content: string): FunctionEntry[] {
  const entries: FunctionEntry[] = [];

  const tryCapture = (re: RegExp): void => {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      const name = m[1];
      if (!name) continue;
      const searchFrom = m.index + m[0].length;
      const braceIdx = content.indexOf('{', searchFrom);
      if (braceIdx === -1) continue;
      const { body } = extractBody(content, braceIdx);
      const fullFn = content.slice(m.index, braceIdx + body.length);
      entries.push({
        name,
        source: fullFn,
        complexity: countBranches(body),
      });
    }
  };

  tryCapture(EXPORT_FN_RE);
  tryCapture(EXPORT_ARROW_RE);

  // Sort descending by complexity (most complex = most important to include)
  entries.sort((a, b) => b.complexity - a.complexity);
  return entries;
}

/**
 * Multi-resolution context renderer (F9).
 *
 * Handles the two non-trivial render levels that go beyond what StubGenerator
 * already provides:
 *
 * - `summary`: AST-derived summary block + standard stub signatures
 * - `partial`: top-K exported functions by importance (bodies included)
 *
 * Delegates `stub` rendering to the existing StubGenerator.
 */
export class MultiResolutionRenderer {
  constructor(
    private readonly summarizer: CodeSummarizer,
    private readonly stubGenerator: StubGenerator,
  ) {}

  /**
   * Render a file according to its assigned renderMode.
   * Sets `node.stubContent` for summary and partial modes.
   * For `stub` mode, delegates to StubGenerator.generate().
   * For `full` and `omit`, does nothing.
   */
  render(node: FileNode, ctx: ReductionContext, callGraph?: CallGraph): void {
    switch (node.renderMode) {
      case 'summary':
        node.stubContent = this.generateSummary(node);
        break;
      case 'partial':
        node.stubContent = this.generatePartial(node, node.tokenAllocation ?? 1000);
        break;
      case 'stub':
        this.stubGenerator.generate(node, callGraph);
        break;
      // 'full' and 'omit' are handled by the engine
    }
  }

  /**
   * Generate a summary-mode representation:
   * structured comment block (purpose, side effects, control flow) + stubs.
   */
  generateSummary(node: FileNode): string {
    let content = '';
    try {
      content = readFileSync(node.absolutePath, 'utf-8');
    } catch {
      // Fall back to stub-only if file unreadable
      return this.stubGenerator.generate(node);
    }

    const summary = this.summarizer.summarize(node.absolutePath, content);
    node.codeSummary = summary;

    const lines: string[] = [];
    lines.push(`// === SUMMARY: ${node.relativeFromRoot} ===`);
    lines.push(`// Purpose: ${summary.purpose}`);

    if (summary.sideEffects.length > 0) {
      lines.push(`// Side effects: [${summary.sideEffects.join(', ')}]`);
    }
    if (summary.controlFlow.length > 0) {
      lines.push(
        `// Control flow: [${summary.controlFlow.map((c) => c.kind).join(', ')}]`,
      );
    }
    if (summary.dependencies.length > 0) {
      lines.push(`// Key deps: ${summary.dependencies.slice(0, 5).join(', ')}`);
    }
    lines.push('//');

    // Append standard export signatures
    const stubLines = this.stubGenerator.generate(node).split('\n');
    // Skip the outer === STUB === wrapper lines but keep the body
    const stubBody = stubLines.slice(2, stubLines.length - 1);
    lines.push(...stubBody);
    lines.push(`// === END SUMMARY: ${node.relativeFromRoot} ===`);

    return lines.join('\n');
  }

  /**
   * Generate a partial-mode representation:
   * top-K exported functions by complexity, truncated to `tokenBudget`.
   */
  generatePartial(node: FileNode, tokenBudget: number): string {
    let content = '';
    try {
      content = readFileSync(node.absolutePath, 'utf-8');
    } catch {
      return this.stubGenerator.generate(node);
    }

    const functions = extractFunctions(content);
    const lines: string[] = [];
    lines.push(`// === PARTIAL: ${node.relativeFromRoot} (top functions by importance) ===`);

    let tokensUsed = estimateTokens(lines.join('\n'));
    let included = 0;

    for (const fn of functions) {
      const fnTokens = estimateTokens(fn.source);
      if (tokensUsed + fnTokens > tokenBudget) break;
      lines.push('');
      lines.push(fn.source);
      tokensUsed += fnTokens;
      included++;
    }

    const omittedCount = functions.length - included;
    if (omittedCount > 0) {
      lines.push(`// ... ${omittedCount} more exported function(s) omitted`);
    }

    lines.push(`// === END PARTIAL: ${node.relativeFromRoot} ===`);
    return lines.join('\n');
  }
}
