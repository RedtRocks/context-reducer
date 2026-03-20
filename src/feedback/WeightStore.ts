/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Database as BetterSQLite3Database } from 'better-sqlite3';

const CREATE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS weights (
  key TEXT NOT NULL PRIMARY KEY,
  value REAL NOT NULL,
  updated_at INTEGER DEFAULT (strftime('%s', 'now'))
);
`;

const KEY_ALPHA = 'alpha';
const KEY_BETA = 'beta';

/**
 * Persistent α/β weight storage for the feedback learning loop (F7).
 *
 * Weights are updated by FeedbackStore.computeWeights() and read at engine
 * startup by SemanticScorer. Shared via ASTCache.getDb().
 */
export class WeightStore {
  private readonly stmtGet: ReturnType<BetterSQLite3Database['prepare']>;
  private readonly stmtSet: ReturnType<BetterSQLite3Database['prepare']>;

  constructor(private readonly db: BetterSQLite3Database) {
    this.db.exec(CREATE_TABLE_SQL);
    this.stmtGet = this.db.prepare(
      'SELECT value FROM weights WHERE key = ?',
    );
    this.stmtSet = this.db.prepare(
      'INSERT OR REPLACE INTO weights (key, value) VALUES (?, ?)',
    );
  }

  getAlpha(): number | null {
    const row = this.stmtGet.get(KEY_ALPHA) as { value: number } | undefined;
    return row?.value ?? null;
  }

  getBeta(): number | null {
    const row = this.stmtGet.get(KEY_BETA) as { value: number } | undefined;
    return row?.value ?? null;
  }

  setAlpha(alpha: number): void {
    this.stmtSet.run([KEY_ALPHA, alpha]);
  }

  setBeta(beta: number): void {
    this.stmtSet.run([KEY_BETA, beta]);
  }
}
