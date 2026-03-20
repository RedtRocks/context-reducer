/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Database as BetterSQLite3Database } from 'better-sqlite3';

const CREATE_TABLE_SQL = `
CREATE TABLE IF NOT EXISTS file_graph_cache (
  path TEXT NOT NULL PRIMARY KEY,
  mtime INTEGER NOT NULL,
  content_hash TEXT NOT NULL,
  direct_deps TEXT NOT NULL,
  reverse_deps TEXT NOT NULL,
  updated_at INTEGER DEFAULT (strftime('%s', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_fgc_hash ON file_graph_cache(path, content_hash);
`;

interface GraphCacheRow {
  path: string;
  mtime: number;
  content_hash: string;
  direct_deps: string;
  reverse_deps: string;
}

/**
 * SQLite table for incremental file graph caching (F4).
 *
 * Stores each file's mtime, content hash, and resolved dependency lists.
 * On a warm run with no file changes, the entire reverse index can be
 * reconstructed from SQLite without reading any source files.
 *
 * Shared with ASTCache via getDb() — no additional file handle required.
 */
export class GraphCache {
  private readonly stmtIsStale: ReturnType<BetterSQLite3Database['prepare']>;
  private readonly stmtGetDirect: ReturnType<BetterSQLite3Database['prepare']>;
  private readonly stmtSet: ReturnType<BetterSQLite3Database['prepare']>;
  private readonly stmtGetAll: ReturnType<BetterSQLite3Database['prepare']>;
  private readonly stmtInvalidate: ReturnType<BetterSQLite3Database['prepare']>;
  private readonly stmtGetHash: ReturnType<BetterSQLite3Database['prepare']>;

  private readonly stmtUpdateReverse: ReturnType<BetterSQLite3Database['prepare']>;

  constructor(private readonly db: BetterSQLite3Database) {
    this.db.exec(CREATE_TABLE_SQL);
    this.stmtIsStale = this.db.prepare(
      'SELECT mtime, content_hash FROM file_graph_cache WHERE path = ?',
    );
    this.stmtGetDirect = this.db.prepare(
      'SELECT direct_deps FROM file_graph_cache WHERE path = ? AND content_hash = ?',
    );
    this.stmtSet = this.db.prepare(
      `INSERT OR REPLACE INTO file_graph_cache
       (path, mtime, content_hash, direct_deps, reverse_deps)
       VALUES (?, ?, ?, ?, ?)`,
    );
    this.stmtGetAll = this.db.prepare(
      'SELECT path, direct_deps, reverse_deps FROM file_graph_cache',
    );
    this.stmtInvalidate = this.db.prepare(
      'DELETE FROM file_graph_cache WHERE path = ?',
    );
    this.stmtGetHash = this.db.prepare(
      'SELECT content_hash FROM file_graph_cache WHERE path = ? AND mtime = ?',
    );
    this.stmtUpdateReverse = this.db.prepare(
      'UPDATE file_graph_cache SET reverse_deps = ? WHERE path = ?',
    );
  }

  /**
   * Returns true if the cache entry for `filePath` is missing or stale.
   * Stale: content hash changed, or mtime changed (mtime change is a hint
   * of modification even if hash happens to match).
   * Returns true (treat as stale) on any SQLite error.
   */
  isStale(filePath: string, mtime: number, contentHash: string): boolean {
    try {
      const row = this.stmtIsStale.get(filePath) as
        | { mtime: number; content_hash: string }
        | undefined;
      if (!row) return true;
      if (row.content_hash !== contentHash) return true;
      if (row.mtime !== mtime) return true;
      return false;
    } catch {
      return true; // fail-open: treat as stale
    }
  }

  /**
   * Returns the stored content hash if the file's mtime still matches the
   * cached row, otherwise returns null.  Callers can use this to skip the
   * expensive file-read that would normally be needed to compute the hash:
   * if mtime is unchanged the file content is assumed unchanged too.
   */
  getStoredHash(filePath: string, mtime: number): string | null {
    try {
      const row = this.stmtGetHash.get([filePath, mtime]) as
        | { content_hash: string }
        | undefined;
      return row?.content_hash ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Return cached direct dependency list for a file that is not stale.
   * Returns null on miss or parse error.
   */
  getDirectDeps(filePath: string, contentHash: string): string[] | null {
    try {
      const row = this.stmtGetDirect.get([filePath, contentHash]) as
        | { direct_deps: string }
        | undefined;
      if (!row) return null;
      return JSON.parse(row.direct_deps) as string[];
    } catch {
      return null;
    }
  }

  /**
   * Persist a file's graph data. Called after slow-path extraction.
   * Silently skips on write error so a disk issue doesn't crash the server.
   */
  setFileGraph(
    filePath: string,
    mtime: number,
    contentHash: string,
    directDeps: string[],
    reverseDeps: string[],
  ): void {
    try {
      this.stmtSet.run([
        filePath,
        mtime,
        contentHash,
        JSON.stringify(directDeps),
        JSON.stringify(reverseDeps),
      ]);
    } catch (err) {
      process.stderr.write(`[GraphCache] setFileGraph error for ${filePath}: ${String(err)}\n`);
    }
  }

  /**
   * Bulk-read all entries. Used on warm path to reconstruct the full reverse
   * index from SQLite without any source file reads.
   * Returns empty array on error.
   */
  getAllEntries(): Array<{
    path: string;
    directDeps: string[];
    reverseDeps: string[];
  }> {
    try {
      const rows = this.stmtGetAll.all([]) as GraphCacheRow[];
      return rows.map((r) => ({
        path: r.path,
        directDeps: this.parseJson(r.direct_deps),
        reverseDeps: this.parseJson(r.reverse_deps),
      }));
    } catch (err) {
      process.stderr.write(`[GraphCache] getAllEntries error: ${String(err)}\n`);
      return [];
    }
  }

  /**
   * Persist the reverse dependency index for all known files.
   * Called after a full directory walk so every file's callers are stored.
   * Wrapped in a transaction for performance; safe to call when nothing changed.
   * Silently skips on transaction error.
   */
  updateAllReverseDeps(entries: Array<{ path: string; reverseDeps: string[] }>): void {
    try {
      const run = this.db.transaction(() => {
        for (const { path, reverseDeps } of entries) {
          this.stmtUpdateReverse.run([JSON.stringify(reverseDeps), path]);
        }
      });
      run();
    } catch (err) {
      process.stderr.write(`[GraphCache] updateAllReverseDeps error: ${String(err)}\n`);
    }
  }

  /**
   * Remove an entry so it is treated as stale on next access.
   */
  invalidate(filePath: string): void {
    try {
      this.stmtInvalidate.run(filePath);
    } catch (err) {
      process.stderr.write(`[GraphCache] invalidate error for ${filePath}: ${String(err)}\n`);
    }
  }

  private parseJson(text: string): string[] {
    try {
      return JSON.parse(text) as string[];
    } catch {
      return [];
    }
  }
}
