/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import { ASTCache } from '../cache/ASTCache.js';
import { WordVectorScorer } from './WordVectorScorer.js';
import type { EmbeddingCache } from '../cache/EmbeddingCache.js';
import type { WeightStore } from '../feedback/WeightStore.js';
import type { FileNode } from '../types.js';

/** Model version tag for the word-vector fallback. Cache entries are tied to this. */
const WORD_VECTOR_MODEL_VERSION = 'word-vector-v1';
/** Model version tag for xenova — update to bust the cache on model upgrade. */
const XENOVA_MODEL_VERSION = 'xenova-minilm-l6-v2';

/** Maximum bytes of source content to embed (first 4 KB captures header/exports). */
const MAX_CONTENT_BYTES = 4096;

/** Concurrency for parallel embedding computation. */
const EMBED_CONCURRENCY = 16;

interface EmbedderInterface {
  embed(text: string): Promise<Float32Array>;
  readonly modelVersion: string;
}

class WordVectorEmbedder implements EmbedderInterface {
  readonly modelVersion = WORD_VECTOR_MODEL_VERSION;
  private readonly scorer: WordVectorScorer;

  constructor(scorer: WordVectorScorer) {
    this.scorer = scorer;
    // Build a minimal 1-doc vocabulary (warm-up); real vocabulary is built per-batch
    this.scorer.buildVocabulary(['']);
  }

  async embed(text: string): Promise<Float32Array> {
    // TF-IDF: represent document as a 64-dim ASCII hash vector for consistency.
    // We directly store a "pseudo embedding" — a normalized term-frequency vector
    // packed into a Float32Array. Cosine similarity via WordVectorScorer.score()
    // operates on raw text so this path is mainly a no-op for storage purposes.
    //
    // For the word-vector scorer, score() is called directly on raw text and
    // does NOT use the stored Float32Array. The embedding is a 1-element array
    // that acts as a placeholder so EmbeddingCache.get() returns non-null.
    const placeholder = new Float32Array(1);
    placeholder[0] = text.length; // trivial hash to differentiate docs
    return placeholder;
  }
}

class XenovaEmbedder implements EmbedderInterface {
  readonly modelVersion = XENOVA_MODEL_VERSION;

  constructor(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private readonly pipeline: any,
  ) {}

  async embed(text: string): Promise<Float32Array> {
    const output = await this.pipeline(text, {
      pooling: 'mean',
      normalize: true,
    });
    // output.data is a Float32Array from @xenova/transformers
    return output.data as Float32Array;
  }
}

/**
 * Computes cosine similarity between two Float32Array vectors.
 */
function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    normA += a[i]! * a[i]!;
    normB += b[i]! * b[i]!;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * Process items in concurrent batches.
 */
async function batchProcess<T>(
  items: T[],
  fn: (item: T) => Promise<void>,
  concurrency: number,
): Promise<void> {
  for (let i = 0; i < items.length; i += concurrency) {
    await Promise.all(items.slice(i, i + concurrency).map(fn));
  }
}

/**
 * Orchestrates semantic similarity scoring for context reduction (F1).
 *
 * Strategy:
 * 1. Tries to load @xenova/transformers (384-dim sentence embeddings via WASM).
 * 2. Falls back to WordVectorScorer (pure-JS TF-IDF) if xenova unavailable.
 * 3. When beta = 0.0 (fallback activated or explicit), scoreFiles() is a no-op.
 *
 * Weights (α for graph score, β for semantic score) are loaded from WeightStore
 * and updated by the feedback loop (F7).
 */
export class SemanticScorer {
  private embedder: EmbedderInterface | null = null;
  private wordVectorScorer: WordVectorScorer | null = null;
  private useWordVector = false;

  /** Graph score weight [0,1]. α + β = 1. */
  alpha: number;
  /** Semantic score weight [0,1]. α + β = 1. */
  beta: number;

  /** True after initialize() succeeds. */
  isAvailable = false;

  constructor(weightStore: WeightStore) {
    // Load persisted weights; fall back to defaults
    this.alpha = weightStore.getAlpha() ?? 0.7;
    this.beta = weightStore.getBeta() ?? 0.3;
  }

  /**
   * Initialize the embedder. Must be called before scoreFiles().
   * Fail-open: on any error, sets beta=0 (pure graph scoring).
   */
  async initialize(): Promise<void> {
    // Try xenova first (best quality)
    try {
      const { pipeline } = await import('@xenova/transformers' as string);
      const pipe = await (pipeline as Function)(
        'feature-extraction',
        'Xenova/all-MiniLM-L6-v2',
      );
      this.embedder = new XenovaEmbedder(pipe);
      this.isAvailable = true;
      return;
    } catch {
      // xenova unavailable — fall back to word vectors
    }

    // Fall back to TF-IDF word vectors
    try {
      this.wordVectorScorer = new WordVectorScorer();
      this.embedder = new WordVectorEmbedder(this.wordVectorScorer);
      this.useWordVector = true;
      this.isAvailable = true;
    } catch {
      // Complete failure — disable semantic scoring
      this.beta = 0;
      this.alpha = 1;
    }
  }

  /**
   * Score a set of files against the query text.
   *
   * Sets `node.semanticScore` on each file in place.
   * No-op if beta === 0, embedder is null, or queryText is empty.
   */
  async scoreFiles(
    files: FileNode[],
    queryText: string | undefined,
    embeddingCache?: EmbeddingCache,
  ): Promise<void> {
    if (this.beta === 0 || !this.embedder || !queryText?.trim()) return;

    const modelVersion = this.embedder.modelVersion;

    if (this.useWordVector && this.wordVectorScorer) {
      // Build vocabulary from all file contents (TF-IDF requires corpus IDF)
      const texts = files.map((f) => {
        try {
          return readFileSync(f.absolutePath, 'utf-8').slice(0, MAX_CONTENT_BYTES);
        } catch {
          return '';
        }
      });
      this.wordVectorScorer.buildVocabulary([queryText, ...texts]);

      // Score each file directly (no embedding cache needed for word vectors)
      for (let i = 0; i < files.length; i++) {
        files[i]!.semanticScore = this.wordVectorScorer.score(
          queryText,
          texts[i] ?? '',
        );
      }
      return;
    }

    // Xenova path: embed query once, then embed each file (with cache)
    const queryEmbedding = await this.embedder.embed(queryText);

    await batchProcess(
      files,
      async (file) => {
        const contentHash = ASTCache.computeHash(file.absolutePath);
        let fileEmbedding = embeddingCache?.get(contentHash, modelVersion) ?? null;

        if (!fileEmbedding) {
          let content = '';
          try {
            content = readFileSync(file.absolutePath, 'utf-8').slice(
              0,
              MAX_CONTENT_BYTES,
            );
          } catch {
            // Unreadable — score stays undefined
            return;
          }
          fileEmbedding = await this.embedder!.embed(content);
          embeddingCache?.set(contentHash, modelVersion, fileEmbedding);
        }

        file.semanticScore = cosineSimilarity(queryEmbedding, fileEmbedding);
      },
      EMBED_CONCURRENCY,
    );
  }

  /**
   * Precompute and cache embeddings for a set of files in the background.
   * Called after a reduction completes to warm up the cache for future queries.
   */
  async precomputeEmbeddings(
    files: FileNode[],
    embeddingCache: EmbeddingCache,
  ): Promise<void> {
    if (!this.embedder || this.useWordVector) return;
    const modelVersion = this.embedder.modelVersion;

    await batchProcess(
      files.slice(0, 200),
      async (file) => {
        const contentHash = ASTCache.computeHash(file.absolutePath);
        if (embeddingCache.get(contentHash, modelVersion)) return; // already cached
        try {
          const content = readFileSync(file.absolutePath, 'utf-8').slice(
            0,
            MAX_CONTENT_BYTES,
          );
          const vec = await this.embedder!.embed(content);
          embeddingCache.set(contentHash, modelVersion, vec);
        } catch {
          // Ignore errors during background precompute
        }
      },
      4, // lower concurrency for background work
    );
  }
}
