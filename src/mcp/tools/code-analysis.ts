/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Code analysis tools — merged from William Liu's rocket-chat MCP work.
 *
 *   get_code_skeleton(file_path)     — signature-only stub via StubGenerator
 *   find_references(symbol, depth)   — BFS topology traversal via GraphCache
 *   search_symbol(name)              — 3-phase: AST cache → grep → AST verify
 *   get_context_scope(files[])       — BFS reduction summary via engine.reduce()
 *   check_spec_drift()               — git diff vs .gemini/specs/ cross-reference
 *
 * Fixes for Liu's challenges:
 *   #1 Object literal methods — handled by upgraded SignatureExtractor
 *   #4 Alias resolution — handled by upgraded ImportExtractor
 *   #5 No grep fallback — search_symbol Phase 2 uses ripgrep fallback
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, extname } from 'node:path';
import { execSync } from 'node:child_process';
import type { GraphCache } from '../../cache/GraphCache.js';
import type { ASTCache } from '../../cache/ASTCache.js';
import type { SignatureExtractor } from '../../extractors/SignatureExtractor.js';
import type { StubGenerator } from '../../stub/StubGenerator.js';
import type { ContextReducerEngine } from '../../engine.js';
import type { FileNode } from '../../types.js';

// ────────────────────────────────────────────────────────────────────────────
// get_code_skeleton
// ────────────────────────────────────────────────────────────────────────────

export interface CodeSkeletonResult {
  filePath: string;
  stub: string;
}

/**
 * Return a signature-only skeleton for `filePath` using StubGenerator.
 * Returns null when the file is not found or cannot be parsed.
 */
export function getCodeSkeleton(
  filePath: string,
  repoRoot: string,
  allFiles: FileNode[],
  stubGenerator: StubGenerator,
): CodeSkeletonResult | null {
  // Normalise path
  const absPath = filePath.startsWith('/') || /^[A-Za-z]:/.test(filePath)
    ? filePath
    : join(repoRoot, filePath);
  const normPath = absPath.replace(/\\/g, '/');

  const node = allFiles.find(
    (f) => f.absolutePath === normPath || f.relativeFromRoot === filePath,
  );
  if (!node) return null;

  try {
    const stub = stubGenerator.generate(node);
    return stub ? { filePath: normPath, stub } : null;
  } catch {
    return null;
  }
}

// ────────────────────────────────────────────────────────────────────────────
// find_references
// ────────────────────────────────────────────────────────────────────────────

export interface ReferenceResult {
  symbol: string;
  definedIn: string[];
  importedBy: string[];
  bfsDepth: number;
}

/**
 * BFS traversal of the import topology graph to find all files that directly
 * or transitively reference `symbol`.
 *
 * @param symbol      The export name to look for (e.g., "ContextReducerEngine")
 * @param graphCache  GraphCache instance (provides allEntries for BFS)
 * @param maxDepth    Max BFS hops outward from defining files (default: 3)
 */
export function findReferences(
  symbol: string,
  graphCache: GraphCache,
  allFiles: FileNode[],
  maxDepth = 3,
): ReferenceResult {
  const symbolLower = symbol.toLowerCase();

  // Phase 1: find files that export this symbol from FileNode export maps
  const definedIn: string[] = [];
  for (const file of allFiles) {
    const exps = file.exports;
    if (!exps) continue;
    const allNames = [
      ...exps.functions.map((f) => f.name),
      ...exps.classes.map((c) => c.name),
      ...exps.types.map((t) => t.name),
      ...exps.constants.map((c) => c.name),
    ];
    if (allNames.some((n) => n.toLowerCase() === symbolLower || n.toLowerCase().includes(symbolLower))) {
      definedIn.push(file.absolutePath);
    }
  }

  // Build reverse dep map from GraphCache entries
  const entries = graphCache.getAllEntries();
  const reverseMap = new Map<string, string[]>();
  for (const e of entries) {
    for (const dep of e.directDeps) {
      const list = reverseMap.get(dep) ?? [];
      list.push(e.path);
      reverseMap.set(dep, list);
    }
  }

  // BFS outward from definedIn set
  const visited = new Set<string>(definedIn);
  const frontier = new Set<string>(definedIn);

  for (let depth = 0; depth < maxDepth; depth++) {
    const next = new Set<string>();
    for (const node of frontier) {
      const callers = reverseMap.get(node) ?? [];
      for (const caller of callers) {
        if (!visited.has(caller)) {
          visited.add(caller);
          next.add(caller);
        }
      }
    }
    if (next.size === 0) break;
    frontier.clear();
    for (const n of next) frontier.add(n);
  }

  const importedBy = Array.from(visited).filter((p) => !definedIn.includes(p));

  return {
    symbol,
    definedIn,
    importedBy,
    bfsDepth: maxDepth,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// search_symbol
// ────────────────────────────────────────────────────────────────────────────

export interface SymbolSearchResult {
  name: string;
  found: boolean;
  locations: Array<{
    filePath: string;
    kind: 'function' | 'class' | 'type' | 'constant' | 'unknown';
    verified: boolean;
  }>;
  strategy: 'ast-cache' | 'grep-fallback' | 'not-found';
}

/**
 * 3-phase symbol search (Liu's hybrid grep+AST approach, fixed for monorepos):
 *
 *  Phase 1 — AST Cache: scan cached export maps in FileNode[].
 *  Phase 2 — Grep fallback: run ripgrep/grep when Phase 1 finds nothing.
 *  Phase 3 — AST verify: parse candidate files with SignatureExtractor.
 */
export function searchSymbol(
  name: string,
  allFiles: FileNode[],
  repoRoot: string,
  signatureExtractor: SignatureExtractor,
  astCache: ASTCache,
): SymbolSearchResult {
  const nameLower = name.toLowerCase();

  // Phase 1: AST cache scan
  const phase1Hits: SymbolSearchResult['locations'] = [];
  for (const file of allFiles) {
    const exps = file.exports;
    if (!exps) continue;
    for (const fn of exps.functions) {
      if (fn.name.toLowerCase() === nameLower || fn.name.toLowerCase().includes(nameLower)) {
        phase1Hits.push({ filePath: file.absolutePath, kind: 'function', verified: true });
      }
    }
    for (const cls of exps.classes) {
      if (cls.name.toLowerCase() === nameLower || cls.name.toLowerCase().includes(nameLower)) {
        phase1Hits.push({ filePath: file.absolutePath, kind: 'class', verified: true });
      }
    }
    for (const t of exps.types) {
      if (t.name.toLowerCase() === nameLower || t.name.toLowerCase().includes(nameLower)) {
        phase1Hits.push({ filePath: file.absolutePath, kind: 'type', verified: true });
      }
    }
    for (const c of exps.constants) {
      if (c.name.toLowerCase() === nameLower || c.name.toLowerCase().includes(nameLower)) {
        phase1Hits.push({ filePath: file.absolutePath, kind: 'constant', verified: true });
      }
    }
  }

  if (phase1Hits.length > 0) {
    return { name, found: true, locations: phase1Hits, strategy: 'ast-cache' };
  }

  // Phase 2: ripgrep/grep fallback
  const grepHits: string[] = [];
  try {
    const patterns = [
      `function ${name}`,
      `class ${name}`,
      `const ${name}`,
      `export ${name}`,
      `${name}\\s*[:=]\\s*(async\\s+)?function`,
    ].join('|');

    let grepOutput = '';
    try {
      // Try rg first (faster), fall back to grep
      grepOutput = execSync(
        `rg -l --max-count=1 -e "${patterns}" "${repoRoot}"`,
        { timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] },
      ).toString();
    } catch {
      grepOutput = execSync(
        `grep -rl "${name}" "${repoRoot}" --include="*.ts" --include="*.js" --include="*.tsx"`,
        { timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] },
      ).toString();
    }

    grepHits.push(
      ...grepOutput
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(0, 10),
    );
  } catch { /* ignore */ }

  if (grepHits.length === 0) {
    return { name, found: false, locations: [], strategy: 'not-found' };
  }

  // Phase 3: AST verify grep candidates
  const verifiedHits: SymbolSearchResult['locations'] = [];
  for (const filePath of grepHits) {
    if (!existsSync(filePath)) continue;
    try {
      let content = '';
      try { content = readFileSync(filePath, 'utf8'); } catch { continue; }
      const exports = signatureExtractor.extract(content);
      const allNames = [
        ...exports.functions.map((f) => f.name),
        ...exports.classes.map((c) => c.name),
        ...exports.types.map((t) => t.name),
        ...exports.constants.map((c) => c.name),
      ];
      const matched = allNames.some(
        (n) => n.toLowerCase() === nameLower || n.toLowerCase().includes(nameLower),
      );
      verifiedHits.push({
        filePath: filePath.replace(/\\/g, '/'),
        kind: 'unknown',
        verified: matched,
      });
    } catch { /* ignore */ }
  }

  return {
    name,
    found: verifiedHits.length > 0,
    locations: verifiedHits,
    strategy: 'grep-fallback',
  };
}

// ────────────────────────────────────────────────────────────────────────────
// get_context_scope
// ────────────────────────────────────────────────────────────────────────────

export interface ContextScopeResult {
  scopeLog: string;
  systemAnnotation: string;
  includedCount: number;
  stubbedCount: number;
  omittedCount: number;
  totalTokensBefore: number;
  totalTokensAfter: number;
}

/**
 * Run BFS import reduction on `entryFiles` and return the scope summary.
 * Wraps engine.reduce() with a sensible default token budget.
 */
export async function getContextScope(
  entryFiles: string[],
  repoRoot: string,
  engine: ContextReducerEngine,
  tokenBudget = 28000,
): Promise<ContextScopeResult> {
  const result = await engine.reduce({
    repoRoot,
    entryFiles,
    tokenBudget,
    maxOutwardDepth: 2,
    maxTotalFiles: 50,
  });

  return {
    scopeLog: result.scopeLog,
    systemAnnotation: result.systemAnnotation,
    includedCount: result.included.length,
    stubbedCount: result.stubbed.length,
    omittedCount: result.omitted.length,
    totalTokensBefore: result.totalTokensBefore,
    totalTokensAfter: result.totalTokensAfter,
  };
}

// ────────────────────────────────────────────────────────────────────────────
// check_spec_drift
// ────────────────────────────────────────────────────────────────────────────

export interface DriftReport {
  changedSourceFiles: string[];
  unmaintainedFiles: string[];   // changed source files with no matching spec update
  specFiles: string[];           // all spec files found
  summary: string;
}

/**
 * Detect source files changed in the last N commits that don't have a
 * corresponding spec doc update in `.gemini/specs/`.
 */
export function checkSpecDrift(
  repoRoot: string,
  lastNCommits = 5,
): DriftReport {
  // Get recently changed source files
  let changedSourceFiles: string[] = [];
  try {
    const output = execSync(
      `git diff --name-only HEAD~${lastNCommits}..HEAD`,
      { cwd: repoRoot, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] },
    ).toString();
    changedSourceFiles = output
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => /\.(ts|tsx|js|jsx)$/.test(l))
      .slice(0, 50);
  } catch { /* repo might have fewer commits or no git */ }

  // Get all spec files
  const specsDir = join(repoRoot, '.gemini', 'specs');
  let specFiles: string[] = [];
  try {
    specFiles = readdirSync(specsDir)
      .filter((f) => extname(f) === '.md')
      .map((f) => join(specsDir, f));
  } catch { /* specs dir doesn't exist yet */ }

  // Read all spec docs and extract file references
  const specsContent = specFiles.map((sf) => {
    try { return readFileSync(sf, 'utf8'); } catch { return ''; }
  }).join('\n');

  // Find changed source files that are NOT mentioned in any spec doc
  const unmaintained = changedSourceFiles.filter((f) => {
    const base = f.replace(/\\/g, '/');
    return !specsContent.includes(base) &&
      // Also check just the filename component
      !specsContent.includes(base.split('/').pop() ?? base);
  });

  const summary = unmaintained.length === 0
    ? `No drift detected. ${changedSourceFiles.length} recently changed files are all covered in spec docs.`
    : `Drift detected: ${unmaintained.length} of ${changedSourceFiles.length} recently changed files are not mentioned in any spec doc.`;

  return {
    changedSourceFiles,
    unmaintainedFiles: unmaintained,
    specFiles,
    summary,
  };
}
