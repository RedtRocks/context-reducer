/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { GenerateContentParameters } from '@google/genai';
import type { FileNode } from '../src/types.js';
import { GeminiCliHook } from '../src/hook/GeminiCliHook.js';

function makeNode(absPath: string, renderMode: FileNode['renderMode'], stubContent?: string): FileNode {
  return {
    absolutePath: absPath.replace(/\\/g, '/'),
    relativeFromRoot: absPath.split(/[\\/]/).slice(-1)[0] ?? absPath,
    depth: renderMode === 'full' ? 0 : 1,
    direction: renderMode === 'full' ? 'seed' : 'outward',
    renderMode,
    tokenEstimate: 120,
    imports: [],
    exports: { functions: [], classes: [], types: [], constants: [] },
    stubContent,
  };
}

class TestHook extends GeminiCliHook {
  constructor(
    private readonly fallbackEntry: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    fakeEngine: any,
  ) {
    super({ repoRoot: fallbackEntry.replace(/\\/g, '/').split('/').slice(0, -1).join('/') });
    // Inject fake engine for unit testing.
    (this as unknown as { engine: unknown }).engine = fakeEngine;
  }

  protected override detectFallbackEntries(): string[] {
    return [this.fallbackEntry];
  }

  async runForTest(request: GenerateContentParameters) {
    return this.runReduction(request);
  }
}

describe('GeminiCliHook content injection', () => {
  let repoRoot = '';

  beforeEach(() => {
    repoRoot = mkdtempSync(join(tmpdir(), 'hook-render-'));
  });

  afterEach(() => {
    rmSync(repoRoot, { recursive: true, force: true });
  });

  it('injects full files only for full renderMode and uses reduced content for summary/stub', async () => {
    const fullPath = join(repoRoot, 'full.ts');
    const summaryPath = join(repoRoot, 'summary.ts');
    const stubPath = join(repoRoot, 'stub.ts');

    writeFileSync(fullPath, 'export const FULL = true;\n', 'utf8');
    writeFileSync(summaryPath, 'export const SUMMARY = true;\n', 'utf8');
    writeFileSync(stubPath, 'export const STUB = true;\n', 'utf8');

    const fakeReduceResult = {
      included: [
        makeNode(fullPath, 'full'),
        makeNode(summaryPath, 'summary', '// summary content'),
      ],
      stubbed: [makeNode(stubPath, 'stub', '// stub content')],
      omitted: [],
      totalTokensBefore: 500,
      totalTokensAfter: 180,
      scopeLog: 'scope',
      systemAnnotation: 'annotation',
    };

    const fakeEngine = {
      reduce: async () => fakeReduceResult,
      updateFeedbackWeights: async () => {},
      close: () => {},
    };

    const hook = new TestHook(fullPath.replace(/\\/g, '/'), fakeEngine);
    const request: GenerateContentParameters = {
      contents: [{ role: 'user', parts: [{ text: 'Explain the flow' }] }],
    };

    const result = await hook.runForTest(request);
    expect(result.blocked).toBe(false);
    expect(result.modifiedContents).toBeTruthy();

    const parts = Array.isArray(result.modifiedContents) ? result.modifiedContents : [result.modifiedContents];
    const allText = parts
      .flatMap((c) => (c && typeof c === 'object' && 'parts' in c && Array.isArray(c.parts) ? c.parts : []))
      .map((p) => (p && typeof p === 'object' && 'text' in p && typeof p.text === 'string' ? p.text : ''))
      .join('\n');

    expect(allText).toContain('export const FULL = true;');
    expect(allText).toContain('// summary content');
    expect(allText).toContain('// stub content');
    expect(allText).not.toContain('export const SUMMARY = true;');
  });
});
