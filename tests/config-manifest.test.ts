/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GeminiContextConfig } from '../src/config/GeminiContextConfig.js';
import { ManifestReducer } from '../src/reducers/ManifestReducer.js';
import type { FileNode, ReductionContext } from '../src/types.js';

function node(repoRoot: string, rel: string): FileNode {
  const abs = join(repoRoot, rel).replace(/\\/g, '/');
  return {
    absolutePath: abs,
    relativeFromRoot: rel.replace(/\\/g, '/'),
    depth: 999,
    direction: 'outward',
    renderMode: 'omit',
    tokenEstimate: 100,
    imports: [],
    exports: { functions: [], classes: [], types: [], constants: [] },
  };
}

describe('GeminiContextConfig + ManifestReducer', () => {
  let repoRoot = '';

  beforeEach(() => {
    repoRoot = mkdtempSync(join(tmpdir(), 'config-manifest-'));
    GeminiContextConfig.clearCache();
  });

  afterEach(() => {
    GeminiContextConfig.clearCache();
    rmSync(repoRoot, { recursive: true, force: true });
  });

  it('parses nested budget and autoScope domain/depth', () => {
    writeFileSync(
      join(repoRoot, '.gemini-context'),
      [
        'version: 1',
        'budget:',
        '  tokens: 42000',
        '  maxOutwardDepth: 2',
        '  maxTotalFiles: 150',
        'domains:',
        '  - name: server',
        '    entryPatterns:',
        '      - "src/server/**/*.ts"',
        'autoScope:',
        '  - pattern: "src/server/**"',
        '    domain: server',
        '    depth: 3',
      ].join('\n'),
      'utf8',
    );

    const config = GeminiContextConfig.load(repoRoot);
    expect(config).toBeTruthy();
    expect(config?.budget).toBe(42000);
    expect(config?.maxOutwardDepth).toBe(2);
    expect(config?.maxTotalFiles).toBe(150);

    const auto = config?.detectAutoScope(['src/server/main.ts']);
    expect(auto?.domain).toBe('server');
    expect(auto?.depth).toBe(3);
    expect(config?.detectDomain(['src/server/main.ts'])).toBe('server');
  });

  it('supports legacy flat numeric format', () => {
    writeFileSync(
      join(repoRoot, '.gemini-context'),
      [
        'version: "1"',
        'budget: 35000',
        'maxOutwardDepth: 4',
        'maxTotalFiles: 77',
      ].join('\n'),
      'utf8',
    );

    const config = GeminiContextConfig.load(repoRoot);
    expect(config).toBeTruthy();
    expect(config?.budget).toBe(35000);
    expect(config?.maxOutwardDepth).toBe(4);
    expect(config?.maxTotalFiles).toBe(77);
  });

  it('pins alwaysInclude files and applies autoScope depth override in reducer', async () => {
    writeFileSync(
      join(repoRoot, '.gemini-context'),
      [
        'version: 1',
        'budget:',
        '  tokens: 28000',
        'domains:',
        '  - name: server',
        '    entryPatterns:',
        '      - "src/**/*.ts"',
        '    alwaysInclude:',
        '      - "src/disconnected.ts"',
        'autoScope:',
        '  - pattern: "src/**"',
        '    domain: server',
        '    depth: 3',
      ].join('\n'),
      'utf8',
    );

    const reducer = new ManifestReducer(GeminiContextConfig.load(repoRoot));
    const files = [node(repoRoot, 'src/entry.ts'), node(repoRoot, 'src/disconnected.ts')];
    const ctx: ReductionContext = {
      repoRoot,
      entryFiles: [join(repoRoot, 'src/entry.ts').replace(/\\/g, '/')],
      tokenBudget: 28000,
      maxOutwardDepth: 1,
      maxTotalFiles: 80,
    };

    const reduced = await reducer.reduce(files, ctx);
    const pinned = reduced.find((f) => f.relativeFromRoot === 'src/disconnected.ts');
    expect(pinned).toBeTruthy();
    expect(pinned?.isPinned).toBe(true);
    expect(ctx.maxOutwardDepth).toBe(3);
  });
});
