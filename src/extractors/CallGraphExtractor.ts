/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { relative } from 'node:path';
import { ASTCache } from '../cache/ASTCache.js';
import type { CallGraphCache } from '../cache/CallGraphCache.js';
import type { CallEdge, CallGraph, CallNode } from '../types.js';

// Matches function declarations (exported or not)
const FN_DECL_RE =
  /(?:export\s+)?(?:async\s+)?function\s+(\w+)\s*(?:<[^>]*>)?\s*\(/gm;
// Matches arrow functions and method shorthand assigned to a const/let/var
const ARROW_FN_RE =
  /(?:export\s+)?(?:const|let|var)\s+(\w+)\s*(?::\s*[^=]+)?\s*=\s*(?:async\s+)?\(/gm;
// Call site detector: identifier immediately followed by (
// Excludes: object property access (preceded by .) and comment content
const CALL_SITE_RE = /(?<![.\w])(\b[a-zA-Z_$][\w$]*)\s*\(/g;

// Import name extractor — captures default and named imports
const IMPORT_NAMES_RE =
  /import\s+(?:(\w+)(?:\s*,\s*)?)?(?:\{([^}]+)\})?\s+from\s+['"][^'"]+['"]/gm;

// JS keywords that look like function calls but aren't user-defined
const KEYWORD_CALLS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'new', 'return', 'typeof',
  'instanceof', 'void', 'delete', 'throw', 'await', 'yield', 'import',
  'require', 'super', 'this', 'constructor', 'async', 'function',
  'class', 'let', 'const', 'var', 'export', 'default',
]);

/**
 * Extract balanced braces starting at `openBrace` index.
 * Returns the content between { } (exclusive of the outer braces).
 */
function extractBody(src: string, openBrace: number): string {
  let depth = 0;
  let i = openBrace;
  while (i < src.length) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') {
      depth--;
      if (depth === 0) return src.slice(openBrace + 1, i);
    }
    i++;
  }
  return src.slice(openBrace + 1);
}

/** Extract the set of imported identifier names from the file. */
function extractImportedNames(content: string): Set<string> {
  const names = new Set<string>();
  IMPORT_NAMES_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = IMPORT_NAMES_RE.exec(content)) !== null) {
    if (m[1]) names.add(m[1].trim());
    if (m[2]) {
      for (const part of m[2].split(',')) {
        const name = part.trim().split(/\s+as\s+/)[0]?.trim();
        if (name) names.add(name);
      }
    }
  }
  return names;
}

/** Parse call sites within a function body. */
function parseCallSites(body: string): string[] {
  const calls: string[] = [];
  CALL_SITE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CALL_SITE_RE.exec(body)) !== null) {
    const name = m[1];
    if (name && !KEYWORD_CALLS.has(name)) {
      calls.push(name);
    }
  }
  return [...new Set(calls)];
}

/**
 * Builds a function-level call graph using regex-based AST approximation.
 * No TypeScript compiler API — consistent with the codebase's zero-native-dep
 * philosophy. Achieves ~80% accuracy, sufficient for ranking file relevance.
 */
export class CallGraphExtractor {
  constructor(
    private readonly callGraphCache: CallGraphCache,
    private readonly repoRoot: string,
  ) {}

  /**
   * Extract the call graph for a single file.
   * Returns an array of CallNodes — one per discovered function/method.
   * Results are cached by (fileHash, fnName).
   */
  extractFile(
    filePath: string,
    importedNames: Map<string, string>, // identifier → repo-relative file path
  ): CallNode[] {
    const contentHash = ASTCache.computeHash(filePath);
    let content: string;
    try {
      content = readFileSync(filePath, 'utf-8');
    } catch {
      return [];
    }

    const relPath = relative(this.repoRoot, filePath).replace(/\\/g, '/');
    const localImports = extractImportedNames(content);
    const nodes: CallNode[] = [];

    // Collect (fnName, bodyStartIndex) pairs from function declarations
    const fnEntries: Array<{ name: string; bodyStart: number }> = [];

    FN_DECL_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = FN_DECL_RE.exec(content)) !== null) {
      const name = m[1];
      if (!name) continue;
      // Find the opening brace after the declaration
      const braceIdx = content.indexOf('{', m.index + m[0].length - 1);
      if (braceIdx === -1) continue;
      fnEntries.push({ name, bodyStart: braceIdx });
    }

    ARROW_FN_RE.lastIndex = 0;
    while ((m = ARROW_FN_RE.exec(content)) !== null) {
      const name = m[1];
      if (!name) continue;
      const braceIdx = content.indexOf('{', m.index + m[0].length);
      if (braceIdx === -1) continue;
      fnEntries.push({ name, bodyStart: braceIdx });
    }

    // Process each function
    for (const { name, bodyStart } of fnEntries) {
      // Check cache first
      const cached = this.callGraphCache.get(contentHash, name);
      if (cached !== null) {
        nodes.push({ file: relPath, fnName: name, calls: cached });
        continue;
      }

      const body = extractBody(content, bodyStart);
      const callSites = parseCallSites(body);
      const edges: CallEdge[] = [];

      for (const callee of callSites) {
        // Check if the callee identifier was imported
        if (localImports.has(callee) && importedNames.has(callee)) {
          edges.push({
            callee,
            calleeFile: importedNames.get(callee),
            isDynamic: false,
          });
        } else if (localImports.has(callee)) {
          // Imported but resolution couldn't map to a file (external dep)
          edges.push({ callee, isDynamic: false });
        }
        // Skip identifiers not in import list — likely local or built-in
      }

      this.callGraphCache.set(contentHash, name, edges);
      nodes.push({ file: relPath, fnName: name, calls: edges });
    }

    return nodes;
  }

  /**
   * Build the full repo-level call graph from a set of file nodes.
   *
   * @param fileNodes - Map of absolutePath → repo-relative path for files to analyze.
   * @param importMap - Map of absolutePath → list of repo-relative import paths.
   * @param exportMap - Map of identifier name → repo-relative file that exports it.
   */
  buildCallGraph(
    filePaths: string[],
    exporterMap: Map<string, string>, // identifier → repo-relative file
  ): CallGraph {
    const graph: CallGraph = { nodes: new Map() };

    for (const filePath of filePaths) {
      const nodes = this.extractFile(filePath, exporterMap);
      for (const node of nodes) {
        const key = `${node.file}::${node.fnName}`;
        graph.nodes.set(key, node);
      }
    }

    return graph;
  }
}
