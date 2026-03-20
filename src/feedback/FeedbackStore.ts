/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Database as BetterSQLite3Database } from 'better-sqlite3';
import type { WeightStore } from './WeightStore.js';
import type { FileNode } from '../types.js';

const CREATE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS feedback_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  timestamp INTEGER DEFAULT (strftime('%s', 'now')),
  file_path TEXT NOT NULL,
  was_included INTEGER NOT NULL,
  render_mode TEXT NOT NULL,
  was_edited INTEGER DEFAULT 0,
  follow_up_query TEXT
);
CREATE INDEX IF NOT EXISTS idx_fl_session ON feedback_log(session_id);
CREATE INDEX IF NOT EXISTS idx_fl_ts ON feedback_log(timestamp DESC);
`;

interface FeedbackRow {
  was_included: number;
  was_edited: number;
  render_mode: string;
}

/**
 * Feedback learning loop store (F7).
 *
 * Records which files were included in each reduction, whether the user
 * subsequently edited them, and adjusts α/β weights via EMA.
 *
 * Privacy: only repo-relative file paths and truncated query text are stored.
 * No source file content is ever written.
 */
export class FeedbackStore {
  private readonly stmtLog: ReturnType<BetterSQLite3Database['prepare']>;
  private readonly stmtAll: ReturnType<BetterSQLite3Database['prepare']>;

  constructor(
    private readonly db: BetterSQLite3Database,
    private readonly weightStore: WeightStore,
  ) {
    this.db.exec(CREATE_TABLE_SQL);
    this.stmtLog = this.db.prepare(
      `INSERT INTO feedback_log (session_id, file_path, was_included, render_mode)
       VALUES (?, ?, ?, ?)`,
    );
    this.stmtAll = this.db.prepare(
      `SELECT was_included, was_edited, render_mode
       FROM feedback_log
       ORDER BY timestamp DESC
       LIMIT 1000`,
    );
  }

  /**
   * Log a set of FileNodes that were included in the reduction result.
   * Called fire-and-forget via setImmediate() to avoid blocking reduce().
   */
  logFilesIncluded(sessionId: string, files: FileNode[]): void {
    const insert = this.db.transaction(() => {
      for (const file of files) {
        this.stmtLog.run([
            sessionId,
            file.relativeFromRoot, // repo-relative only — no content
            file.renderMode !== 'omit' ? 1 : 0,
            file.renderMode,
          ]);
      }
    });
    try {
      insert();
    } catch {
      // Feedback logging is best-effort; never throw
    }
  }

  /**
   * Recompute and persist α/β weights using an exponential moving average
   * of the positive feedback hit rate from the last 1000 logged rows.
   *
   * Called once at session close (GeminiCliHook.close()).
   */
  computeAndPersistWeights(): { alpha: number; beta: number } {
    const rows = this.stmtAll.all([]) as FeedbackRow[];

    if (rows.length === 0) {
      // Not enough data — return current values unchanged
      return {
        alpha: this.weightStore.getAlpha() ?? 0.7,
        beta: this.weightStore.getBeta() ?? 0.3,
      };
    }

    const hitCount = rows.filter(
      (r) => r.was_included === 1 && r.was_edited === 1,
    ).length;
    const hitRate = hitCount / rows.length;

    const currentBeta = this.weightStore.getBeta() ?? 0.3;

    // Target: if hit rate is high, semantic scoring is helping — increase beta
    const targetBeta =
      hitRate > 0.6
        ? Math.min(0.5, currentBeta + 0.02)
        : Math.max(0.0, currentBeta - 0.01);

    // EMA update (gamma = 0.9): slow convergence, noise-resistant
    const newBeta = 0.9 * currentBeta + 0.1 * targetBeta;
    const newAlpha = 1.0 - newBeta;

    this.weightStore.setAlpha(newAlpha);
    this.weightStore.setBeta(newBeta);

    return { alpha: newAlpha, beta: newBeta };
  }
}
