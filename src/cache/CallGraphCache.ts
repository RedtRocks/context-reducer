/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Database as BetterSQLite3Database } from 'better-sqlite3';
import type { CallEdge } from '../types.js';

const CREATE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS call_graph (
  file_hash TEXT NOT NULL,
  fn_name TEXT NOT NULL,
  calls_json TEXT NOT NULL,
  updated_at INTEGER DEFAULT (strftime('%s', 'now')),
  PRIMARY KEY (file_hash, fn_name)
);
`;

/**
 * SQLite table for function-level call graph caching (F6).
 *
 * Keyed by (file_hash, fn_name) so entries are automatically invalidated
 * when the file content changes. Shared via ASTCache.getDb().
 */
export class CallGraphCache {
  private readonly stmtGet: ReturnType<BetterSQLite3Database['prepare']>;
  private readonly stmtSet: ReturnType<BetterSQLite3Database['prepare']>;
  private readonly stmtGetAll: ReturnType<BetterSQLite3Database['prepare']>;

  constructor(private readonly db: BetterSQLite3Database) {
    this.db.exec(CREATE_TABLE_SQL);
    this.stmtGet = this.db.prepare(
      'SELECT calls_json FROM call_graph WHERE file_hash = ? AND fn_name = ?',
    );
    this.stmtSet = this.db.prepare(
      'INSERT OR REPLACE INTO call_graph (file_hash, fn_name, calls_json) VALUES (?, ?, ?)',
    );
    this.stmtGetAll = this.db.prepare(
      'SELECT file_hash, fn_name, calls_json FROM call_graph',
    );
  }

  /** Retrieve call edges for a specific function, or null on miss. */
  get(fileHash: string, fnName: string): CallEdge[] | null {
    const row = this.stmtGet.get([fileHash, fnName]) as
      | { calls_json: string }
      | undefined;
    if (!row) return null;
    try {
      return JSON.parse(row.calls_json) as CallEdge[];
    } catch {
      return null;
    }
  }

  /** Persist call edges for a specific function. */
  set(fileHash: string, fnName: string, calls: CallEdge[]): void {
    this.stmtSet.run([fileHash, fnName, JSON.stringify(calls)]);
  }

  /**
   * Bulk-read all stored call edges — used to reconstruct the full call
   * graph without re-parsing source files on warm runs.
   */
  getAll(): Array<{ fileHash: string; fnName: string; calls: CallEdge[] }> {
    const rows = this.stmtGetAll.all([]) as Array<{
      file_hash: string;
      fn_name: string;
      calls_json: string;
    }>;
    const result: Array<{ fileHash: string; fnName: string; calls: CallEdge[] }> =
      [];
    for (const row of rows) {
      try {
        result.push({
          fileHash: row.file_hash,
          fnName: row.fn_name,
          calls: JSON.parse(row.calls_json) as CallEdge[],
        });
      } catch {
        // Skip corrupt entries
      }
    }
    return result;
  }
}
