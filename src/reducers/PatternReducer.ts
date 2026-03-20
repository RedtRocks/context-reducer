/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import micromatch from 'micromatch';
import type { ContextReducer, FileNode, ReductionContext } from '../types.js';

/**
 * Patterns that should always be excluded regardless of configuration.
 * This reducer runs first (highest priority) and is the fastest filter.
 */
const ALWAYS_EXCLUDE_PATTERNS = [
  '**/node_modules/**',
  '**/.git/**',
  '**/dist/**',
  '**/build/**',
  '**/.next/**',
  '**/.cache/**',
  '**/coverage/**',
  '**/__pycache__/**',
  '**/*.min.js',
  '**/*.bundle.js',
  '**/*.d.ts',
  '**/*.stories.tsx',
  '**/*.stories.ts',
  '**/*.spec.ts',
  '**/*.spec.tsx',
  '**/*.test.ts',
  '**/*.test.tsx',
  '**/jest.config.*',
  '**/vitest.config.*',
  '**/webpack.config.*',
  '**/rollup.config.*',
  '**/vite.config.*',
  '**/.eslintrc*',
  '**/.prettierrc*',
  '**/CHANGELOG.md',
  '**/LICENSE*',
];

/** Subset of ALWAYS_EXCLUDE_PATTERNS that relate to test files (F5). */
const TEST_FILE_PATTERNS = new Set([
  '**/*.spec.ts',
  '**/*.spec.tsx',
  '**/*.test.ts',
  '**/*.test.tsx',
  '**/jest.config.*',
  '**/vitest.config.*',
]);

/**
 * Fastest reducer — pure glob matching against hardcoded exclusion patterns.
 * Always runs first in the pipeline (priority 100).
 *
 * When ctx.includeTestFiles is true (F5 testing intent), test file patterns
 * are removed from the exclusion list so test files survive into BFS.
 */
export class PatternReducer implements ContextReducer {
  readonly name = 'PatternReducer';
  readonly priority = 100;

  async reduce(files: FileNode[], ctx: ReductionContext): Promise<FileNode[]> {
    const exclusions = ctx.includeTestFiles
      ? ALWAYS_EXCLUDE_PATTERNS.filter((p) => !TEST_FILE_PATTERNS.has(p))
      : ALWAYS_EXCLUDE_PATTERNS;

    return files.filter((file) => {
      const path = file.relativeFromRoot;
      // micromatch works with forward-slash paths
      const posixPath = path.replace(/\\/g, '/');
      return !micromatch.isMatch(posixPath, exclusions);
    });
  }
}
