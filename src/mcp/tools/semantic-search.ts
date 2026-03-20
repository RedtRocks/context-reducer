/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Embedding-based semantic search for Codified Context.
 *
 * Uses Gemini `text-embedding-004` to embed spec docs and query text,
 * then computes cosine similarity for ranked retrieval.
 * Falls back to `WordVectorScorer` when GEMINI_API_KEY is absent.
 *
 * Persists embeddings in `EmbeddingCache` (SQLite) for incremental updates —
 * only re-embeds docs whose mtime has changed.
 */

import { readFileSync, statSync, readdirSync } from 'node:fs';
import { join, basename, extname } from 'node:path';
import type { EmbeddingCache } from '../../cache/EmbeddingCache.js';
import type { WordVectorScorer } from '../../semantic/WordVectorScorer.js';

export interface SemanticHit {
  subsystem: string;   // spec doc key (filename without .md)
  filePath: string;
  score: number;       // cosine similarity 0-1
  snippet: string;     // first 300 chars of the doc
}

function specsDir(repoRoot: string): string {
  return join(repoRoot, '.gemini', 'specs');
}

/** Compute cosine similarity between two float arrays. */
function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0, magA = 0, magB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    magA += a[i] * a[i];
    magB += b[i] * b[i];
  }
  const denom = Math.sqrt(magA) * Math.sqrt(magB);
  return denom === 0 ? 0 : dot / denom;
}

/**
 * Embed a single text string using the Gemini text-embedding-004 model.
 * Returns null on any error (missing key, network failure, etc.).
 */
async function embedText(text: string): Promise<number[] | null> {
  const apiKey = process.env['GEMINI_API_KEY'];
  if (!apiKey) return null;

  try {
    // Dynamically import to avoid making @google/genai a hard dependency
    const { GoogleGenAI } = await import('@google/genai');
    const ai = new GoogleGenAI({ apiKey });
    const result = await ai.models.embedContent({
      model: 'text-embedding-004',
      contents: text,
    });
    // The API returns { embedding: { values: number[] } }
    const values =
      (result as unknown as { embedding?: { values?: number[] } })
        ?.embedding?.values;
    return Array.isArray(values) ? values : null;
  } catch {
    return null;
  }
}

/**
 * Pre-warm embeddings for all `.md` files in `.gemini/specs/`.
 * Skips files whose mtime-keyed cache entry is still valid.
 */
export async function warmSpecEmbeddings(
  repoRoot: string,
  embeddingCache: EmbeddingCache,
): Promise<void> {
  const dir = specsDir(repoRoot);
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch {
    return;
  }

  for (const file of files) {
    if (extname(file) !== '.md') continue;
    const fullPath = join(dir, file);
    let mtime = 0;
    try {
      mtime = statSync(fullPath).mtimeMs;
    } catch {
      continue;
    }

    // Cache key encodes mtime so stale entries are automatically missed
    const cacheKey = `spec:${fullPath}:${mtime}`;
    const cached = embeddingCache.get(cacheKey, 'text-embedding-004');
    if (cached) continue; // up-to-date

    let content: string;
    try {
      content = readFileSync(fullPath, 'utf8');
    } catch {
      continue;
    }

    const embedding = await embedText(content.slice(0, 8000)); // truncate for API
    if (!embedding) continue;

    embeddingCache.set(cacheKey, 'text-embedding-004', new Float32Array(embedding));
  }
}

/**
 * Find spec docs most relevant to `task` using cosine similarity.
 *
 * Falls back to WordVectorScorer when:
 *  - GEMINI_API_KEY is not set
 *  - Gemini embedding fails
 *  - No cached embeddings exist yet
 */
export async function findRelevantContext(
  repoRoot: string,
  task: string,
  embeddingCache: EmbeddingCache,
  fallbackScorer?: WordVectorScorer,
  topK = 5,
): Promise<SemanticHit[]> {
  const dir = specsDir(repoRoot);
  let files: string[];
  try {
    files = readdirSync(dir);
  } catch {
    return [];
  }

  const mdFiles = files.filter((f) => extname(f) === '.md');
  if (mdFiles.length === 0) return [];

  // Attempt Gemini embedding path
  const queryVec = await embedText(task);

  const hits: SemanticHit[] = [];

  for (const file of mdFiles) {
    const fullPath = join(dir, file);
    const key = basename(file, '.md');

    let mtime = 0;
    try {
      mtime = statSync(fullPath).mtimeMs;
    } catch {
      continue;
    }

    let snippet = '';
    try {
      snippet = readFileSync(fullPath, 'utf8').slice(0, 300);
    } catch {
      continue;
    }

    let score = 0;

    if (queryVec) {
      // Embedding path
      const cacheKey = `spec:${fullPath}:${mtime}`;
      const docVecF32 = embeddingCache.get(cacheKey, 'text-embedding-004');
      if (docVecF32) {
        score = cosineSimilarity(Array.from(docVecF32), queryVec);
      }
    }

    if (score === 0 && fallbackScorer) {
      // Fallback: word-vector scorer
      let content = '';
      try {
        content = readFileSync(fullPath, 'utf8');
      } catch {
        continue;
      }
      score = fallbackScorer.score(task, content);
    }

    if (score > 0) {
      hits.push({ subsystem: key, filePath: fullPath, score, snippet });
    }
  }

  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, topK);
}
