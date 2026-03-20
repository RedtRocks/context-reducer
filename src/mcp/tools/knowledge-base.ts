/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Tier 3 Knowledge Base tools for the Codified Context MCP server.
 *
 * Implements on-demand retrieval from `.gemini/specs/` subsystem spec documents:
 *   list_subsystems()            — enumerate all spec docs
 *   get_files_for_subsystem(key) — extract file references from a spec doc
 *   search_context_documents(q)  — full-text search across all spec docs
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, basename, extname } from 'node:path';

export interface SubsystemEntry {
  key: string;           // filename without extension
  title: string;         // first h1/h2 heading or key
  filePath: string;      // absolute path to the spec doc
  mtime: number;         // last modified timestamp
}

export interface SearchHit {
  subsystem: string;
  filePath: string;
  snippet: string;
  lineNumber: number;
}

/**
 * Return the path to the `.gemini/specs/` directory for the given repo root.
 */
function specsDir(repoRoot: string): string {
  return join(repoRoot, '.gemini', 'specs');
}

/**
 * Read all `.md` files inside `.gemini/specs/` and return metadata entries.
 * Returns an empty array when the directory doesn't exist.
 */
export function listSubsystems(repoRoot: string): SubsystemEntry[] {
  const dir = specsDir(repoRoot);
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch {
    return [];
  }

  const entries: SubsystemEntry[] = [];
  for (const file of files) {
    if (extname(file) !== '.md') continue;
    const fullPath = join(dir, file);
    let mtime = 0;
    try {
      mtime = statSync(fullPath).mtimeMs;
    } catch { /* ignore */ }

    let title = basename(file, '.md');
    try {
      const content = readFileSync(fullPath, 'utf8');
      const headingMatch = /^#{1,2}\s+(.+)$/m.exec(content);
      if (headingMatch) title = headingMatch[1].trim();
    } catch { /* ignore */ }

    entries.push({
      key: basename(file, '.md'),
      title,
      filePath: fullPath,
      mtime,
    });
  }

  return entries.sort((a, b) => a.key.localeCompare(b.key));
}

/**
 * Read a subsystem spec doc and extract all file path references.
 * Looks for:
 *   - Markdown code-fence paths  (`` `src/foo/bar.ts` ``)
 *   - Bare paths that look like TS/JS source files
 *   - Bullet-list paths
 */
export function getFilesForSubsystem(
  repoRoot: string,
  subsystemKey: string,
): { specFile: string; referencedFiles: string[] } | null {
  const specFile = join(specsDir(repoRoot), `${subsystemKey}.md`);
  let content: string;
  try {
    content = readFileSync(specFile, 'utf8');
  } catch {
    return null;
  }

  const fileRe = /`([^`]+\.(?:ts|tsx|js|jsx|mts|mjs))`|(?:^|\s)([\w./\\-]+\.(?:ts|tsx|js|jsx|mts|mjs))(?=\s|$|[,;:])/gm;
  const found = new Set<string>();
  let m: RegExpExecArray | null;
  while ((m = fileRe.exec(content)) !== null) {
    const raw = (m[1] ?? m[2]).trim();
    if (raw) found.add(raw);
  }

  return {
    specFile,
    referencedFiles: Array.from(found).sort(),
  };
}

/**
 * Full-text search across all spec docs in `.gemini/specs/`.
 * Returns up to `maxHits` matches with filename, snippet, and line number.
 */
export function searchContextDocuments(
  repoRoot: string,
  query: string,
  maxHits = 20,
): SearchHit[] {
  const dir = specsDir(repoRoot);
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch {
    return [];
  }

  const terms = query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (terms.length === 0) return [];

  const hits: SearchHit[] = [];

  for (const file of files) {
    if (extname(file) !== '.md') continue;
    const fullPath = join(dir, file);
    let content: string;
    try {
      content = readFileSync(fullPath, 'utf8');
    } catch {
      continue;
    }

    const lines = content.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].toLowerCase();
      if (terms.every((t) => line.includes(t))) {
        hits.push({
          subsystem: basename(file, '.md'),
          filePath: fullPath,
          snippet: lines[i].slice(0, 200).trim(),
          lineNumber: i + 1,
        });
        if (hits.length >= maxHits) return hits;
      }
    }
  }

  return hits;
}
