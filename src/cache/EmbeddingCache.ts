/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Database as BetterSQLite3Database } from 'better-sqlite3';

const CREATE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS embeddings (
  content_hash TEXT NOT NULL PRIMARY KEY,
  vector BLOB NOT NULL,
  model_version TEXT NOT NULL,
  created_at INTEGER DEFAULT (strftime('%s', 'now'))
);
`;

/**
 * SQLite table for semantic embedding vectors (F1).
 *
 * Stores Float32Array vectors as raw BLOB bytes alongside a model version
 * tag. Cache entries are automatically invalidated on model version change.
 * Shared via ASTCache.getDb().
 */
export class EmbeddingCache {
  private readonly stmtGet: ReturnType<BetterSQLite3Database['prepare']>;
  private readonly stmtSet: ReturnType<BetterSQLite3Database['prepare']>;

  constructor(private readonly db: BetterSQLite3Database) {
    this.db.exec(CREATE_TABLE_SQL);
    this.stmtGet = this.db.prepare(
      'SELECT vector FROM embeddings WHERE content_hash = ? AND model_version = ?',
    );
    this.stmtSet = this.db.prepare(
      'INSERT OR REPLACE INTO embeddings (content_hash, vector, model_version) VALUES (?, ?, ?)',
    );
  }

  /**
   * Retrieve a cached embedding vector. Returns null on miss or version mismatch.
   * The `modelVersion` parameter ensures stale vectors from prior model versions
   * are not returned.
   */
  get(contentHash: string, modelVersion: string): Float32Array | null {
    const row = this.stmtGet.get([contentHash, modelVersion]) as
      | { vector: Buffer }
      | undefined;
    if (!row) return null;
    try {
      return new Float32Array(
        row.vector.buffer,
        row.vector.byteOffset,
        row.vector.byteLength / 4,
      );
    } catch {
      return null;
    }
  }

  /**
   * Persist an embedding vector with its model version.
   * Float32Array is stored as raw bytes (4 bytes per float).
   */
  set(
    contentHash: string,
    modelVersion: string,
    vector: Float32Array,
  ): void {
    const buf = Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
    this.stmtSet.run([contentHash, modelVersion, buf]);
  }
}
