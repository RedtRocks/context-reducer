/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ContextReducerEngine } from '../src/engine.js';
import { GeminiContextConfig } from '../src/config/GeminiContextConfig.js';

describe('Pinned files and budget hardening', () => {
  let repoRoot = '';
  let engine: ContextReducerEngine | null = null;

  beforeEach(() => {
    repoRoot = mkdtempSync(join(tmpdir(), 'pinned-budget-'));
    GeminiContextConfig.clearCache();
    mkdirSync(join(repoRoot, 'src'), { recursive: true });

    writeFileSync(
      join(repoRoot, 'src', 'entry.ts'),
      'export function run() { return 1; }\n',
      'utf8',
    );
    writeFileSync(
      join(repoRoot, 'src', 'disconnected.ts'),
      'export const DISCONNECTED = true;\n',
      'utf8',
    );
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
      ].join('\n'),
      'utf8',
    );
  });

  afterEach(() => {
    engine?.close();
    engine = null;
    GeminiContextConfig.clearCache();
    rmSync(repoRoot, { recursive: true, force: true });
  });

  it('keeps alwaysInclude files in scope even when disconnected from entry graph', async () => {
    engine = ContextReducerEngine.create(repoRoot);
    const entry = join(repoRoot, 'src', 'entry.ts').replace(/\\/g, '/');
    const result = await engine.reduce({
      repoRoot,
      entryFiles: [entry],
      tokenBudget: 120,
      maxOutwardDepth: 0,
      maxTotalFiles: 10,
    });

    const pinnedInScope = [...result.included, ...result.stubbed].some(
      (f) => f.relativeFromRoot === 'src/disconnected.ts',
    );
    const pinnedOmitted = result.omitted.some(
      (f) => f.relativeFromRoot === 'src/disconnected.ts',
    );

    expect(pinnedInScope).toBe(true);
    expect(pinnedOmitted).toBe(false);
    expect(result.totalTokensAfter).toBeLessThanOrEqual(120);
  });
});
