/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ContextReducer, FileNode, ReductionContext } from "../types.js";

/**
 * Chains multiple ContextReducers in descending priority order.
 * Each reducer receives the output of the previous one as its input.
 *
 * When ctx.profilingEnabled is true (F10), per-step elapsed time is written
 * to stderr so callers can identify bottlenecks.
 */
export class ReducerPipeline {
  private reducers: ContextReducer[] = [];

  add(reducer: ContextReducer): void {
    this.reducers.push(reducer);
    // Sort by priority descending after each add
    this.reducers.sort((a, b) => b.priority - a.priority);
  }

  async run(files: FileNode[], ctx: ReductionContext): Promise<FileNode[]> {
    let current = files;
    for (const reducer of this.reducers) {
      const t0 = ctx.profilingEnabled ? performance.now() : 0;
      current = await reducer.reduce(current, ctx);
      if (ctx.profilingEnabled) {
        const elapsed = (performance.now() - t0).toFixed(1);
        process.stderr.write(
          `[profile] ${reducer.name.padEnd(24)} ${elapsed}ms (${current.length} files remaining)
`,
        );
      }
    }
    return current;
  }

  getReducers(): readonly ContextReducer[] {
    return this.reducers;
  }
}
