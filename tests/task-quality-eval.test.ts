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

const PATHS = {
  userController: C('src/api/user.controller.ts'),
  productController: C('src/api/product.controller.ts'),
  authService: C('src/auth/auth.service.ts'),
  jwtUtil: C('src/auth/jwt.util.ts'),
  userModel: C('src/models/user.model.ts'),
  productModel: C('src/models/product.model.ts'),
};

type QualityTask = {
  name: string;
  queryText: string;
  entryFiles: string[];
  requiredFiles: string[];
  forbiddenFiles?: string[];
  tokenBudget?: number;
  maxOutwardDepth?: number;
  maxTotalFiles?: number;
};

type EvalResult = {
  taskName: string;
  requiredCoverage: number;
  hitRequired: string[];
  missedRequired: string[];
  forbiddenIncluded: string[];
  tokenReductionPct: number;
};

const BASE_CTX = {
  repoRoot: FIXTURE_ROOT,
  tokenBudget: 28000,
  maxOutwardDepth: 1,
  maxTotalFiles: 80,
};

const TASKS: QualityTask[] = [
  {
    name: 'Login flow debugging',
    queryText: 'Why does login fail for valid credentials in user API?',
    entryFiles: [PATHS.userController],
    requiredFiles: [PATHS.userController, PATHS.authService, PATHS.userModel],
    forbiddenFiles: [PATHS.productController, PATHS.productModel],
  },
  {
    name: 'Token validation investigation',
    queryText: 'Investigate invalid JWT token validation path',
    entryFiles: [PATHS.authService],
    requiredFiles: [PATHS.authService, PATHS.jwtUtil, PATHS.userModel],
    forbiddenFiles: [PATHS.productController, PATHS.productModel],
  },
  {
    name: 'User model refactor impact analysis',
    queryText: 'What code is impacted if we change UserModel fields?',
    entryFiles: [PATHS.userModel],
    requiredFiles: [PATHS.userModel, PATHS.authService, PATHS.userController],
    forbiddenFiles: [PATHS.productController, PATHS.productModel],
  },
  {
    name: 'Product endpoint feature task',
    queryText: 'Add sorting support to product list endpoint',
    entryFiles: [PATHS.productController],
    requiredFiles: [PATHS.productController, PATHS.productModel],
    forbiddenFiles: [PATHS.authService, PATHS.jwtUtil, PATHS.userController],
  },
  {
    name: 'Low-budget resilience',
    queryText: 'Quickly inspect auth login path under strict context budget',
    entryFiles: [PATHS.authService],
    requiredFiles: [PATHS.authService],
    forbiddenFiles: [PATHS.productController],
    tokenBudget: 200,
    maxOutwardDepth: 1,
    maxTotalFiles: 20,
  },
];

function evaluateTask(task: QualityTask, includedPaths: Set<string>, reductionPct: number): EvalResult {
  const hitRequired = task.requiredFiles.filter((p) => includedPaths.has(p));
  const missedRequired = task.requiredFiles.filter((p) => !includedPaths.has(p));
  const forbiddenIncluded = (task.forbiddenFiles ?? []).filter((p) => includedPaths.has(p));
  const requiredCoverage =
    task.requiredFiles.length === 0 ? 1 : hitRequired.length / task.requiredFiles.length;

  return {
    taskName: task.name,
    requiredCoverage,
    hitRequired,
    missedRequired,
    forbiddenIncluded,
    tokenReductionPct: reductionPct,
  };
}

describe('Task Quality Evaluation (reproducible)', () => {
  let engine: ContextReducerEngine | undefined;

  afterEach(() => {
    engine?.close();
    engine = undefined;
    try {
      rmSync(join(FIXTURE_ROOT, '.gemini-cache'), { recursive: true, force: true });
    } catch {
      // Ignore cleanup failures.
    }
  });

  it('maintains high required-file coverage across representative development tasks', async () => {
    engine = ContextReducerEngine.create(FIXTURE_ROOT);

    const results: EvalResult[] = [];

    for (const task of TASKS) {
      const res = await engine.reduce({
        ...BASE_CTX,
        queryText: task.queryText,
        entryFiles: task.entryFiles,
        tokenBudget: task.tokenBudget ?? BASE_CTX.tokenBudget,
        maxOutwardDepth: task.maxOutwardDepth ?? BASE_CTX.maxOutwardDepth,
        maxTotalFiles: task.maxTotalFiles ?? BASE_CTX.maxTotalFiles,
      });

      const inScope = new Set<string>([
        ...res.included.map((n) => n.absolutePath),
        ...res.stubbed.map((n) => n.absolutePath),
      ]);

      const reductionPct =
        res.totalTokensBefore > 0
          ? (1 - res.totalTokensAfter / res.totalTokensBefore) * 100
          : 0;

      results.push(evaluateTask(task, inScope, reductionPct));
    }

    const avgCoverage =
      results.reduce((sum, r) => sum + r.requiredCoverage, 0) / results.length;
    const minCoverage = Math.min(...results.map((r) => r.requiredCoverage));
    const avgReduction =
      results.reduce((sum, r) => sum + r.tokenReductionPct, 0) / results.length;
    const totalForbiddenIncluded = results.reduce(
      (sum, r) => sum + r.forbiddenIncluded.length,
      0,
    );

    // Maintainer-facing quality gates.
    // Baseline threshold reflects current reducer behavior on this fixture.
    expect(avgCoverage).toBeGreaterThanOrEqual(0.85);
    expect(minCoverage).toBeGreaterThanOrEqual(0.5);
    expect(avgReduction).toBeGreaterThan(0);
    expect(totalForbiddenIncluded).toBe(0);

    // Emit reproducible metrics for maintainers and future regressions.
    console.info('[task-quality-eval] summary', {
      avgCoverage,
      minCoverage,
      avgReduction,
      totalForbiddenIncluded,
    });
    for (const r of results) {
      console.info('[task-quality-eval] task', {
        task: r.taskName,
        requiredCoverage: r.requiredCoverage,
        tokenReductionPct: r.tokenReductionPct,
        missedRequired: r.missedRequired,
        forbiddenIncluded: r.forbiddenIncluded,
      });
    }

    // A failure should make debugging immediate by printing per-task misses.
    for (const r of results) {
      expect(
        r.requiredCoverage,
        `${r.taskName}: missed required files -> ${r.missedRequired.join(', ')}`,
      ).toBeGreaterThanOrEqual(0.5);
    }
  });
});
