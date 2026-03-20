/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Benchmark: large monorepo context reduction
 *
 * Usage:
 *   cd packages/context-reducer
 *   BENCH_REPO=/path/to/rocketchat npx vitest bench --reporter=verbose
 *
 * The environment variable BENCH_REPO should point to the root of a large
 * TypeScript monorepo (e.g. a local clone of Rocket.Chat).  If the variable
 * is not set the benchmark uses the small mock-monorepo fixture so the CI
 * suite never fails due to a missing external repo.
 */

import { bench, describe } from 'vitest';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ContextReducerEngine } from '../src/engine.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const REPO_ROOT =
  process.env['BENCH_REPO'] ??
  join(__dirname, 'tests', 'fixtures', 'mock-monorepo');

const ENTRY_CANDIDATES = [
  // Rocket.Chat paths (if BENCH_REPO is set)
  join(REPO_ROOT, 'apps/meteor/server/main.ts'),
  join(REPO_ROOT, 'apps/meteor/server/models.ts'),
  join(REPO_ROOT, 'apps/meteor/client/main.ts'),
  join(REPO_ROOT, 'apps/meteor/client/views/room/body/RoomBody.tsx'),
  // Fallback for mock-monorepo fixture
  join(REPO_ROOT, 'src/api/user.controller.ts'),
].map((p) => p.replace(/\\/g, '/'));

// Filter to paths that actually exist (checked at bench time)
import { existsSync } from 'node:fs';
const entryFiles = ENTRY_CANDIDATES.filter(existsSync);

// --- Engine is created once, reused across benchmark iterations -----------

let engine: ContextReducerEngine;

function getEngine(): ContextReducerEngine {
  engine ??= ContextReducerEngine.create(REPO_ROOT);
  return engine;
}

// Cleanup after all benches in this file finish
import { afterAll } from 'vitest';
afterAll(() => {
  engine?.close();
});

// -------------------------------------------------------------------------

describe('ContextReducerEngine – reduction throughput', () => {
  bench(
    'cold reduce() – first call (no cache)',
    async () => {
      // Create a fresh engine each time so the in-memory cache is cold
      const e = ContextReducerEngine.create(REPO_ROOT);
      try {
        await e.reduce({
          repoRoot: REPO_ROOT,
          entryFiles,
          tokenBudget: 28000,
          maxOutwardDepth: 1,
          maxTotalFiles: 80,
        });
      } finally {
        e.close();
      }
    },
    { iterations: 3, warmupIterations: 1 },
  );

  bench(
    'warm reduce() – subsequent calls (SQLite cache populated)',
    async () => {
      await getEngine().reduce({
        repoRoot: REPO_ROOT,
        entryFiles,
        tokenBudget: 28000,
        maxOutwardDepth: 1,
        maxTotalFiles: 80,
      });
    },
    { iterations: 5, warmupIterations: 1 },
  );

  bench(
    'warm reduce() – generous budget (512k tokens)',
    async () => {
      await getEngine().reduce({
        repoRoot: REPO_ROOT,
        entryFiles,
        tokenBudget: 512000,
        maxOutwardDepth: 2,
        maxTotalFiles: 200,
      });
    },
    { iterations: 5, warmupIterations: 1 },
  );

  bench(
    'warm reduce() – depth-0 (seed-only, fastest path)',
    async () => {
      await getEngine().reduce({
        repoRoot: REPO_ROOT,
        entryFiles,
        tokenBudget: 28000,
        maxOutwardDepth: 0,
        maxTotalFiles: 10,
      });
    },
    { iterations: 5, warmupIterations: 1 },
  );
});
