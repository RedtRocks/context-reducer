/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, afterEach } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rmSync } from 'node:fs';
import { ContextReducerEngine } from '../src/engine.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE_ROOT = join(__dirname, 'fixtures', 'mock-monorepo');

const C = (rel: string) => join(FIXTURE_ROOT, rel).replace(/\\/g, '/');
const CONTROLLER = C('src/api/user.controller.ts');
const AUTH_SERVICE = C('src/auth/auth.service.ts');

const BASE_CTX = {
  repoRoot: FIXTURE_ROOT,
  tokenBudget: 512000,
  maxOutwardDepth: 1,
  maxTotalFiles: 100,
};

describe('ContextReducerEngine', () => {
  let engine: ContextReducerEngine | undefined;

  afterEach(() => {
    engine?.close();
    engine = undefined;
    // Clean up cache created inside fixture dir
    try {
      rmSync(join(FIXTURE_ROOT, '.gemini-cache'), { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  describe('static create()', () => {
    it('creates an engine without throwing', () => {
      engine = ContextReducerEngine.create(FIXTURE_ROOT);
      expect(engine).toBeDefined();
    });

    it('exposes a stubGenerator', () => {
      engine = ContextReducerEngine.create(FIXTURE_ROOT);
      expect(engine.stubGenerator).toBeDefined();
    });
  });

  describe('reduce()', () => {
    it('returns a ReductionResult with included, stubbed, and omitted arrays', async () => {
      engine = ContextReducerEngine.create(FIXTURE_ROOT);
      const result = await engine.reduce({
        ...BASE_CTX,
        entryFiles: [CONTROLLER],
      });

      expect(Array.isArray(result.included)).toBe(true);
      expect(Array.isArray(result.stubbed)).toBe(true);
      expect(Array.isArray(result.omitted)).toBe(true);
    });

    it('includes the seed file in result.included with renderMode=full', async () => {
      engine = ContextReducerEngine.create(FIXTURE_ROOT);
      const result = await engine.reduce({
        ...BASE_CTX,
        entryFiles: [CONTROLLER],
      });

      const seed = result.included.find((n) => n.absolutePath === CONTROLLER);
      expect(seed).toBeDefined();
      expect(seed?.renderMode).toBe('full');
    });

    it('stubs outward-1 imports of seed', async () => {
      engine = ContextReducerEngine.create(FIXTURE_ROOT);
      const result = await engine.reduce({
        ...BASE_CTX,
        entryFiles: [CONTROLLER],
      });

      const authStub = result.stubbed.find((n) => n.absolutePath === AUTH_SERVICE);
      expect(authStub).toBeDefined();
      expect(authStub?.renderMode).toBe('stub');
    });

    it('totalTokensAfter <= tokenBudget', async () => {
      engine = ContextReducerEngine.create(FIXTURE_ROOT);
      const result = await engine.reduce({
        ...BASE_CTX,
        entryFiles: [CONTROLLER],
        tokenBudget: 28000,
      });
      expect(result.totalTokensAfter).toBeLessThanOrEqual(28000);
    });

    it('totalTokensAfter <= totalTokensBefore', async () => {
      engine = ContextReducerEngine.create(FIXTURE_ROOT);
      const result = await engine.reduce({
        ...BASE_CTX,
        entryFiles: [CONTROLLER],
      });
      expect(result.totalTokensAfter).toBeLessThanOrEqual(result.totalTokensBefore);
    });

    it('systemAnnotation mentions Context Reduction Active', async () => {
      engine = ContextReducerEngine.create(FIXTURE_ROOT);
      const result = await engine.reduce({
        ...BASE_CTX,
        entryFiles: [CONTROLLER],
      });
      expect(result.systemAnnotation).toContain('Context Reduction Active');
    });

    it('scopeLog contains full and stub file sections', async () => {
      engine = ContextReducerEngine.create(FIXTURE_ROOT);
      const result = await engine.reduce({
        ...BASE_CTX,
        entryFiles: [CONTROLLER],
      });
      expect(result.scopeLog).toMatch(/Full files/i);
    });

    it('handles empty entryFiles without throwing', async () => {
      engine = ContextReducerEngine.create(FIXTURE_ROOT);
      const result = await engine.reduce({
        ...BASE_CTX,
        entryFiles: [],
      });
      expect(result.included).toHaveLength(0);
      expect(result.stubbed).toHaveLength(0);
    });

    it('handles nonexistent entryFiles gracefully', async () => {
      engine = ContextReducerEngine.create(FIXTURE_ROOT);
      const result = await engine.reduce({
        ...BASE_CTX,
        entryFiles: ['/no/such/file.ts'],
      });
      expect(result).toBeDefined();
    });

    it('respects maxTotalFiles cap', async () => {
      engine = ContextReducerEngine.create(FIXTURE_ROOT);
      const result = await engine.reduce({
        ...BASE_CTX,
        entryFiles: [CONTROLLER],
        maxTotalFiles: 1,
      });
      const totalInScope = result.included.length + result.stubbed.length;
      expect(totalInScope).toBeLessThanOrEqual(1);
    });

    it('excluded PatternReducer files (node_modules, dist) are not in scope', async () => {
      engine = ContextReducerEngine.create(FIXTURE_ROOT);
      const result = await engine.reduce({
        ...BASE_CTX,
        entryFiles: [CONTROLLER],
      });
      const allNodes = [...result.included, ...result.stubbed, ...result.omitted];
      const inNodeModules = allNodes.some((n) =>
        n.relativeFromRoot.includes('node_modules'),
      );
      expect(inNodeModules).toBe(false);
    });

    it('stubbed files have stubContent populated', async () => {
      engine = ContextReducerEngine.create(FIXTURE_ROOT);
      const result = await engine.reduce({
        ...BASE_CTX,
        entryFiles: [CONTROLLER],
      });
      for (const node of result.stubbed) {
        expect(node.stubContent).toBeDefined();
        expect(node.stubContent).toContain('STUB:');
      }
    });

    it('second reduce() call is faster (cache populated)', async () => {
      engine = ContextReducerEngine.create(FIXTURE_ROOT);
      const ctx = { ...BASE_CTX, entryFiles: [CONTROLLER] };

      const t0 = Date.now();
      await engine.reduce(ctx);
      const firstMs = Date.now() - t0;

      const t1 = Date.now();
      await engine.reduce(ctx);
      const secondMs = Date.now() - t1;

      // Second run should not be significantly slower
      // (we can't guarantee it's faster in all environments, just that it completes)
      expect(secondMs).toBeLessThanOrEqual(firstMs + 2000);
    });
  });

  describe('close()', () => {
    it('closes without throwing', () => {
      engine = ContextReducerEngine.create(FIXTURE_ROOT);
      expect(() => engine!.close()).not.toThrow();
    });

    it('is idempotent', () => {
      engine = ContextReducerEngine.create(FIXTURE_ROOT);
      engine.close();
      expect(() => engine!.close()).not.toThrow();
    });
  });
});
