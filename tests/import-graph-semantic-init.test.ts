/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import type { FileNode, ReductionContext } from '../src/types.js';
import { ImportGraphReducer } from '../src/reducers/ImportGraphReducer.js';

const EMPTY_EXPORTS = {
  functions: [],
  classes: [],
  types: [],
  constants: [],
};

function makeNode(absPath: string): FileNode {
  return {
    absolutePath: absPath,
    relativeFromRoot: absPath.replace('/repo/', ''),
    depth: 999,
    direction: 'outward',
    renderMode: 'omit',
    tokenEstimate: 100,
    imports: [],
    exports: EMPTY_EXPORTS,
  };
}

describe('ImportGraphReducer semantic initialization', () => {
  it('initializes semantic scorer only once across multiple reduce calls', async () => {
    const initialize = vi.fn(async () => {});
    const scoreFiles = vi.fn(async (files: FileNode[]) => {
      for (const f of files) f.semanticScore = 0.2;
    });

    const reducer = new ImportGraphReducer(
      {
        extractImports: () => [],
        extractSignatures: () => EMPTY_EXPORTS,
      } as never,
      {
        generate: (node: FileNode) => {
          node.stubContent = '// stub';
          return node.stubContent;
        },
      } as never,
      '/repo',
      undefined,
      {
        alpha: 0.7,
        beta: 0.3,
        isAvailable: false,
        initialize,
        scoreFiles,
      } as never,
      undefined,
    );

    const ctx: ReductionContext = {
      repoRoot: '/repo',
      entryFiles: ['/repo/a.ts'],
      tokenBudget: 200,
      maxOutwardDepth: 1,
      maxTotalFiles: 10,
      queryText: 'debug auth flow',
    };

    await reducer.reduce([makeNode('/repo/a.ts')], { ...ctx });
    await reducer.reduce([makeNode('/repo/a.ts')], { ...ctx });

    expect(initialize).toHaveBeenCalledTimes(1);
    expect(scoreFiles).toHaveBeenCalledTimes(2);
  });
});
