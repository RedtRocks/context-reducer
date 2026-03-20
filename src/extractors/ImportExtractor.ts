/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve, relative, join } from 'node:path';
import { ASTCache } from '../cache/ASTCache.js';
import type { SignatureExtractor } from './SignatureExtractor.js';
import type { ExportMap } from '../types.js';

// Matches: import ... from '...', export ... from '...', require('...')
const TS_IMPORT_RE =
  /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|require\s*\(\s*['"]([^'"]+)['"]\s*\)/gm;

// Extensions to try when resolving relative imports (in order of preference)
const RESOLVE_EXTENSIONS = [
  '',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '/index.ts',
  '/index.tsx',
  '/index.js',
  '/index.jsx',
];

interface TsconfigPaths {
  [alias: string]: string[];
}

/**
 * Extracts import dependencies and export signatures from TypeScript/JavaScript
 * source files, backed by a content-hash SQLite cache.
 */
export class ImportExtractor {
  private readonly tsconfigPaths: TsconfigPaths;

  constructor(
    private readonly repoRoot: string,
    private readonly cache: ASTCache,
    private readonly signatureExtractor: SignatureExtractor,
    tsconfigPaths?: TsconfigPaths,
  ) {
    this.tsconfigPaths = tsconfigPaths ?? {};
  }

  /**
   * Load tsconfig.json compilerOptions.paths from the repo root, merging
   * paths from workspace package tsconfigs and package.json workspace
   * declarations for monorepo-aware alias resolution.
   *
   * Strategy:
   * 1. Root tsconfig.json `compilerOptions.paths`
   * 2. tsconfig.json files in immediate subdirectories (packages/*, apps/*)
   * 3. Workspace package aliases derived from package.json `workspaces` field
   */
  static loadTsconfigPaths(repoRoot: string): TsconfigPaths {
    const merged: TsconfigPaths = {};

    // 1. Root tsconfig
    ImportExtractor.mergeTsconfigAt(join(repoRoot, 'tsconfig.json'), merged);

    // 2. Scan common monorepo directories for tsconfig files
    const MONOREPO_DIRS = ['packages', 'apps', 'libs', 'services', 'modules'];
    for (const dir of MONOREPO_DIRS) {
      const dirPath = join(repoRoot, dir);
      if (!existsSync(dirPath)) continue;
      try {
        for (const entry of readdirSync(dirPath)) {
          const tsconfig = join(dirPath, entry, 'tsconfig.json');
          if (existsSync(tsconfig)) {
            ImportExtractor.mergeTsconfigAt(tsconfig, merged);
          }
        }
      } catch {
        // Unreadable directory — skip
      }
    }

    // 3. Workspace package.json alias map: "@scope/pkg" → "packages/pkg/src/index.ts"
    ImportExtractor.mergeWorkspaceAliases(repoRoot, merged);

    return merged;
  }

  /** Read a single tsconfig.json and merge its paths into `out`. */
  private static mergeTsconfigAt(tsconfigPath: string, out: TsconfigPaths): void {
    if (!existsSync(tsconfigPath)) return;
    try {
      const raw = JSON.parse(readFileSync(tsconfigPath, 'utf-8')) as {
        compilerOptions?: { paths?: TsconfigPaths };
      };
      const paths = raw.compilerOptions?.paths ?? {};
      for (const [alias, targets] of Object.entries(paths)) {
        if (!out[alias]) out[alias] = [];
        for (const t of targets) {
          if (!out[alias].includes(t)) out[alias].push(t);
        }
      }
    } catch {
      // Malformed tsconfig — skip
    }
  }

  /**
   * Build path aliases from workspace package declarations.
   * Reads root package.json `workspaces` field, finds each package directory,
   * reads each package's package.json `name` field, and creates an alias
   * mapping that name to the package's source entry point.
   */
  private static mergeWorkspaceAliases(repoRoot: string, out: TsconfigPaths): void {
    const rootPkg = join(repoRoot, 'package.json');
    if (!existsSync(rootPkg)) return;

    let workspaces: string[] = [];
    try {
      const raw = JSON.parse(readFileSync(rootPkg, 'utf-8')) as {
        workspaces?: string[] | { packages?: string[] };
      };
      if (Array.isArray(raw.workspaces)) {
        workspaces = raw.workspaces;
      } else if (raw.workspaces?.packages) {
        workspaces = raw.workspaces.packages;
      }
    } catch {
      return;
    }

    // Expand simple glob patterns like "packages/*"
    for (const pattern of workspaces) {
      const parts = pattern.split('/');
      if (parts.length !== 2 || parts[1] !== '*') continue; // only handle "dir/*"
      const dir = join(repoRoot, parts[0]);
      if (!existsSync(dir)) continue;
      try {
        for (const entry of readdirSync(dir)) {
          const pkgJsonPath = join(dir, entry, 'package.json');
          if (!existsSync(pkgJsonPath)) continue;
          try {
            const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf-8')) as {
              name?: string;
              main?: string;
              exports?: unknown;
            };
            const pkgName = pkgJson.name;
            if (!pkgName) continue;

            // Derive entry candidates
            const pkgDir = join(dir, entry);
            const candidates = [
              join(pkgDir, 'src', 'index.ts'),
              join(pkgDir, 'src', 'index.tsx'),
              join(pkgDir, 'index.ts'),
              join(pkgDir, 'index.tsx'),
              join(pkgDir, 'lib', 'index.ts'),
            ];
            const mainEntry = candidates.find(existsSync);
            if (mainEntry) {
              const relEntry = relative(repoRoot, mainEntry).replace(/\\/g, '/');
              if (!out[pkgName]) out[pkgName] = [];
              if (!out[pkgName].includes(relEntry)) out[pkgName].push(relEntry);

              // Also add wildcard alias for deep imports: "@scope/pkg/*" → "src/*"
              const srcDir = join(pkgDir, 'src');
              if (existsSync(srcDir)) {
                const wildcard = `${pkgName}/*`;
                const relSrc = relative(repoRoot, srcDir).replace(/\\/g, '/') + '/*';
                if (!out[wildcard]) out[wildcard] = [];
                if (!out[wildcard].includes(relSrc)) out[wildcard].push(relSrc);
              }
            }
          } catch {
            // Malformed package.json — skip
          }
        }
      } catch {
        // Unreadable directory — skip
      }
    }
  }

  /**
   * Extract resolved import paths from a file.
   * Returns repo-relative paths (e.g., 'src/auth/auth.service.ts').
   * Checks the cache first; extracts and stores on miss.
   */
  extractImports(filePath: string): string[] {
    const hash = ASTCache.computeHash(filePath);
    const cached = this.cache.get(filePath, hash);
    if (cached) return cached.imports;

    const content = this.readFile(filePath);
    if (content === null) return [];

    const imports = this.parseImports(filePath, content);
    const exports = this.signatureExtractor.extract(content);
    this.cache.set(filePath, hash, imports, exports);
    return imports;
  }

  /**
   * Extract export signatures from a file.
   * Checks cache first.
   */
  extractSignatures(filePath: string): ExportMap {
    const hash = ASTCache.computeHash(filePath);
    const cached = this.cache.get(filePath, hash);
    if (cached) return cached.exports;

    const content = this.readFile(filePath);
    if (content === null) {
      return { functions: [], classes: [], types: [], constants: [] };
    }

    const imports = this.parseImports(filePath, content);
    const exports = this.signatureExtractor.extract(content);
    this.cache.set(filePath, hash, imports, exports);
    return exports;
  }

  private readFile(filePath: string): string | null {
    try {
      return readFileSync(filePath, 'utf-8');
    } catch {
      return null;
    }
  }

  private parseImports(filePath: string, content: string): string[] {
    TS_IMPORT_RE.lastIndex = 0;
    const resolved = new Set<string>();

    let match: RegExpExecArray | null;
    while ((match = TS_IMPORT_RE.exec(content)) !== null) {
      const specifier = match[1] ?? match[2];
      if (!specifier) continue;

      const resolvedPath = this.resolveSpecifier(filePath, specifier);
      if (resolvedPath) resolved.add(resolvedPath);
    }

    return Array.from(resolved);
  }

  /**
   * Resolve a module specifier to a repo-relative path.
   * Returns null for package imports that cannot be mapped to a file.
   */
  resolveSpecifier(sourceFile: string, specifier: string): string | null {
    // Relative imports: starts with '.' or '..'
    if (specifier.startsWith('.')) {
      return this.resolveRelative(dirname(sourceFile), specifier);
    }

    // tsconfig path aliases: try each alias
    for (const [alias, targets] of Object.entries(this.tsconfigPaths)) {
      const normalizedAlias = alias.replace(/\*$/, '');
      if (specifier.startsWith(normalizedAlias)) {
        const suffix = specifier.slice(normalizedAlias.length);
        for (const target of targets) {
          const normalizedTarget = target.replace(/\*$/, '');
          const candidate = join(this.repoRoot, normalizedTarget + suffix);
          const resolved = this.resolveRelative(this.repoRoot, candidate);
          if (resolved) return resolved;
        }
      }
    }

    // Package import — cannot map to a file in this repo
    return null;
  }

  /**
   * Try resolving a path with multiple extensions.
   * Returns a repo-relative path (e.g. 'src/auth/auth.service.ts') or null.
   *
   * Handles NodeNext convention where `.js` is written in imports but the
   * actual source file is `.ts` — so `./auth.service.js` resolves to
   * `./auth.service.ts` when the `.ts` file exists.
   */
  private resolveRelative(baseDir: string, specifier: string): string | null {
    // If specifier is already absolute (e.g. from alias resolution), use it as-is
    const base = specifier.startsWith('/') ? specifier : resolve(baseDir, specifier);

    // Build a list of candidate bases to try.
    // For NodeNext `.js` imports that are actually `.ts` files:
    const bases: string[] = [base];
    if (base.endsWith('.js')) {
      bases.push(base.slice(0, -3) + '.ts');
      bases.push(base.slice(0, -3) + '.tsx');
    } else if (base.endsWith('.jsx')) {
      bases.push(base.slice(0, -4) + '.tsx');
    }

    for (const b of bases) {
      // Try exact path first
      if (existsSync(b)) {
        return relative(this.repoRoot, b).replace(/\\/g, '/');
      }
      // Then try with extension suffixes (for extensionless imports)
      for (const ext of RESOLVE_EXTENSIONS) {
        if (ext === '') continue; // already tried above
        const candidate = b + ext;
        if (existsSync(candidate)) {
          return relative(this.repoRoot, candidate).replace(/\\/g, '/');
        }
      }
    }
    return null;
  }
}
