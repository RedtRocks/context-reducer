/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Per-step timing profiler for context reduction (F10).
 *
 * Used when `ctx.profilingEnabled = true` to record elapsed time per pipeline
 * step and emit a formatted summary to stderr / scopeLog.
 */
export class ReductionProfiler {
  private timings = new Map<string, { start: number; elapsed?: number }>();

  startStep(name: string): void {
    this.timings.set(name, { start: performance.now() });
  }

  endStep(name: string): void {
    const entry = this.timings.get(name);
    if (entry) {
      entry.elapsed = performance.now() - entry.start;
    }
  }

  /** Format the collected timings as a human-readable block. */
  format(): string {
    const lines: string[] = ['[context-reducer profiling]'];
    let total = 0;
    for (const [name, t] of this.timings) {
      const ms = t.elapsed ?? 0;
      total += ms;
      lines.push(`  ${name.padEnd(32)} ${ms.toFixed(1)}ms`);
    }
    lines.push(`  ${'TOTAL'.padEnd(32)} ${total.toFixed(1)}ms`);
    return lines.join('\n');
  }

  /**
   * Process a list of items with bounded concurrency.
   *
   * Each item is passed to `processor` and up to `concurrency` processors
   * run simultaneously. This improves throughput for I/O-bound operations
   * (file reads, embedding computation) without spawning unbounded tasks.
   *
   * @param items       - Items to process.
   * @param processor   - Async function called for each item.
   * @param concurrency - Maximum simultaneous processor invocations.
   */
  static async batchProcess<T, R>(
    items: T[],
    processor: (item: T) => Promise<R>,
    concurrency = 32,
  ): Promise<R[]> {
    const results: R[] = [];
    for (let i = 0; i < items.length; i += concurrency) {
      const batch = items.slice(i, i + concurrency);
      const batchResults = await Promise.all(batch.map(processor));
      results.push(...batchResults);
    }
    return results;
  }
}
