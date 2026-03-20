/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ContextReducerEngine } from '../src/engine.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FIXTURE_ROOT = join(__dirname, 'fixtures', 'mock-monorepo');

// Absolute paths for fixture files
const C = (rel: string) => join(FIXTURE_ROOT, rel).replace(/\\/g, '/');
const CONTROLLER = C('src/api/user.controller.ts');
const AUTH_SERVICE = C('src/auth/auth.service.ts');
const USER_MODEL = C('src/models/user.model.ts');
const JWT_UTIL = C('src/auth/jwt.util.ts');
const PRODUCT_CONTROLLER = C('src/api/product.controller.ts');

const BASE_CTX = {
  repoRoot: FIXTURE_ROOT,
  tokenBudget: 512000,
  maxOutwardDepth: 1,
  maxTotalFiles: 100,
};

describe('Ripple Scope BFS (ImportGraphReducer via ContextReducerEngine)', () => {
  let engine: ContextReducerEngine;
  let tempCache: string;

  beforeEach(() => {
    // Use a temp dir for cache so tests don't pollute each other
    tempCache = mkdtempSync(join(tmpdir(), 'ripple-test-'));
    // Override repoRoot to point at fixture; cache is created inside fixture
    // We use the actual fixture root so real file resolution works
    engine = ContextReducerEngine.create(FIXTURE_ROOT);
  });

  afterEach(() => {
    engine.close();
    rmSync(tempCache, { recursive: true, force: true });
    // Clean up the cache created in the fixture root during tests
    rmSync(join(FIXTURE_ROOT, '.gemini-cache'), { recursive: true, force: true });
  });

  describe('seed file handling', () => {
    it('always includes seed files with renderMode=full and depth=0', async () => {
      const result = await engine.reduce({
        ...BASE_CTX,
        entryFiles: [CONTROLLER],
      });

      const seed = result.included.find((n) => n.absolutePath === CONTROLLER);
      expect(seed).toBeDefined();
      expect(seed?.depth).toBe(0);
      expect(seed?.direction).toBe('seed');
      expect(seed?.renderMode).toBe('full');
    });
  });

  describe('outward traversal (seed imports)', () => {
    it('includes direct imports of seed as outward-1 stubs', async () => {
      const result = await engine.reduce({
        ...BASE_CTX,
        entryFiles: [CONTROLLER],
      });

      const allNodes = [...result.included, ...result.stubbed];
      // user.controller imports auth.service and user.model
      const authInScope = allNodes.some((n) => n.absolutePath === AUTH_SERVICE);
      const modelInScope = allNodes.some((n) => n.absolutePath === USER_MODEL);
      expect(authInScope).toBe(true);
      expect(modelInScope).toBe(true);
    });

    it('assigns direction=outward to imported dependencies', async () => {
      const result = await engine.reduce({
        ...BASE_CTX,
        entryFiles: [CONTROLLER],
      });

      const allNodes = [...result.included, ...result.stubbed];
      const authNode = allNodes.find((n) => n.absolutePath === AUTH_SERVICE);
      expect(authNode?.direction).toBe('outward');
    });

    it('assigns renderMode=stub to outward-1 nodes (not seed)', async () => {
      const result = await engine.reduce({
        ...BASE_CTX,
        entryFiles: [CONTROLLER],
      });

      // auth.service and user.model are outward-1, should be stubs
      const authStub = result.stubbed.find((n) => n.absolutePath === AUTH_SERVICE);
      expect(authStub).toBeDefined();
      expect(authStub?.renderMode).toBe('stub');
    });

    it('does NOT traverse outward beyond maxOutwardDepth=1', async () => {
      const result = await engine.reduce({
        ...BASE_CTX,
        entryFiles: [CONTROLLER],
        maxOutwardDepth: 1,
      });

      // jwt.util is a depth-2 outward dependency (controller → auth.service → jwt.util)
      // It should NOT be in scope
      const allNodes = [...result.included, ...result.stubbed];
      const jwtInScope = allNodes.some((n) => n.absolutePath === JWT_UTIL);
      expect(jwtInScope).toBe(false);
    });

    it('respects maxOutwardDepth=0: no outward traversal', async () => {
      const result = await engine.reduce({
        ...BASE_CTX,
        entryFiles: [CONTROLLER],
        maxOutwardDepth: 0,
      });

      // With no outward traversal, only the seed should appear
      const allNodes = [...result.included, ...result.stubbed];
      const authInScope = allNodes.some((n) => n.absolutePath === AUTH_SERVICE);
      expect(authInScope).toBe(false);
    });
  });

  describe('inward traversal (consumers of seed)', () => {
    it('includes files that import the seed', async () => {
      // Seed = user.model; user.controller and auth.service both import it
      const result = await engine.reduce({
        ...BASE_CTX,
        entryFiles: [USER_MODEL],
      });

      const allNodes = [...result.included, ...result.stubbed];
      const controllerInScope = allNodes.some((n) => n.absolutePath === CONTROLLER);
      const authInScope = allNodes.some((n) => n.absolutePath === AUTH_SERVICE);
      expect(controllerInScope).toBe(true);
      expect(authInScope).toBe(true);
    });

    it('assigns direction=inward to direct importers', async () => {
      const result = await engine.reduce({
        ...BASE_CTX,
        entryFiles: [USER_MODEL],
      });

      const allNodes = [...result.included, ...result.stubbed];
      const authNode = allNodes.find((n) => n.absolutePath === AUTH_SERVICE);
      expect(authNode?.direction).toBe('inward');
    });

    it('assigns renderMode=full to inward-1 nodes when budget is ample', async () => {
      const result = await engine.reduce({
        ...BASE_CTX,
        entryFiles: [USER_MODEL],
        tokenBudget: 512000,
      });

      const controllerFull = result.included.find(
        (n) => n.absolutePath === CONTROLLER || n.absolutePath === AUTH_SERVICE,
      );
      expect(controllerFull).toBeDefined();
    });

    it('traverses inward chain beyond depth 1', async () => {
      // Seed = jwt.util
      // inward chain: auth.service (depth 1) → user.controller (depth 2)
      const result = await engine.reduce({
        ...BASE_CTX,
        entryFiles: [JWT_UTIL],
        tokenBudget: 512000,
      });

      const allNodes = [...result.included, ...result.stubbed];
      // auth.service imports jwt.util → should be inward-1
      const authInScope = allNodes.some((n) => n.absolutePath === AUTH_SERVICE);
      // user.controller imports auth.service → should be inward-2
      const controllerInScope = allNodes.some((n) => n.absolutePath === CONTROLLER);
      expect(authInScope).toBe(true);
      expect(controllerInScope).toBe(true);
    });

    it('assigns renderMode=stub to inward-2+ nodes', async () => {
      const result = await engine.reduce({
        ...BASE_CTX,
        entryFiles: [JWT_UTIL],
        tokenBudget: 512000,
      });

      // user.controller is inward-2 → should be stub
      const controllerNode = result.stubbed.find(
        (n) => n.absolutePath === CONTROLLER,
      );
      expect(controllerNode).toBeDefined();
      expect(controllerNode?.depth).toBeGreaterThanOrEqual(2);
      expect(controllerNode?.renderMode).toBe('stub');
    });
  });

  describe('disconnected files', () => {
    it('omits files with no import graph connection to seeds', async () => {
      const result = await engine.reduce({
        ...BASE_CTX,
        entryFiles: [CONTROLLER],
      });

      // product graph is completely disconnected from user auth graph
      const allNodes = [...result.included, ...result.stubbed];
      const productInScope = allNodes.some(
        (n) => n.absolutePath === PRODUCT_CONTROLLER,
      );
      expect(productInScope).toBe(false);
    });
  });

  describe('maxTotalFiles safety cap', () => {
    it('does not exceed maxTotalFiles in scope', async () => {
      const result = await engine.reduce({
        ...BASE_CTX,
        entryFiles: [CONTROLLER],
        maxTotalFiles: 2,
      });

      const totalInScope = result.included.length + result.stubbed.length;
      expect(totalInScope).toBeLessThanOrEqual(2);
    });
  });

  describe('result metadata', () => {
    it('populates totalTokensBefore and totalTokensAfter', async () => {
      const result = await engine.reduce({
        ...BASE_CTX,
        entryFiles: [CONTROLLER],
      });
      expect(result.totalTokensBefore).toBeGreaterThan(0);
      expect(result.totalTokensAfter).toBeGreaterThan(0);
    });

    it('totalTokensAfter <= totalTokensBefore (no token inflation)', async () => {
      const result = await engine.reduce({
        ...BASE_CTX,
        entryFiles: [CONTROLLER],
      });
      expect(result.totalTokensAfter).toBeLessThanOrEqual(result.totalTokensBefore);
    });

    it('scopeLog contains reduction statistics', async () => {
      const result = await engine.reduce({
        ...BASE_CTX,
        entryFiles: [CONTROLLER],
      });
      expect(result.scopeLog).toContain('Token reduction');
    });

    it('systemAnnotation mentions Context Reduction Active', async () => {
      const result = await engine.reduce({
        ...BASE_CTX,
        entryFiles: [CONTROLLER],
      });
      expect(result.systemAnnotation).toContain('Context Reduction Active');
    });
  });
});
