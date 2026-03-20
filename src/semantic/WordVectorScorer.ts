/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/** Common English stop words that carry no semantic signal for code search. */
const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from',
  'has', 'he', 'in', 'is', 'it', 'its', 'of', 'on', 'that', 'the',
  'to', 'was', 'were', 'will', 'with', 'this', 'but', 'or', 'not',
  'so', 'if', 'do', 'me', 'my', 'up', 'out', 'we', 'us', 'had',
  'have', 'all', 'can', 'get', 'has', 'him', 'his', 'how', 'into',
  'let', 'may', 'no', 'nor', 'now', 'own', 'she', 'some', 'such',
  'than', 'then', 'there', 'they', 'too', 'very', 'you', 'your', 'what',
]);

/**
 * Tokenize text: split on non-alphanumeric, lowercase, filter short/stop words.
 */
function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 2 && !STOPWORDS.has(t));
}

/**
 * Pure-JavaScript TF-IDF cosine similarity scorer (F1 fallback).
 *
 * Requires no native dependencies or WASM. Used when @xenova/transformers
 * is unavailable. Achieves reasonable ranking for identifier-rich code text
 * (function names, class names, module paths) that share vocabulary with the
 * user's query.
 *
 * Usage pattern:
 *   1. Build vocabulary once per reduce() cycle: buildVocabulary(allTexts)
 *   2. Call score(query, document) for each file
 */
export class WordVectorScorer {
  /** IDF weight per term: term → log((N+1)/(df+1)) */
  private vocabulary = new Map<string, number>();
  private docCount = 0;

  /**
   * Build the TF-IDF vocabulary from a corpus of document texts.
   * Must be called once before calling score().
   */
  buildVocabulary(texts: string[]): void {
    this.docCount = texts.length;
    const df = new Map<string, number>();

    for (const text of texts) {
      const terms = new Set(tokenize(text));
      for (const term of terms) {
        df.set(term, (df.get(term) ?? 0) + 1);
      }
    }

    this.vocabulary.clear();
    for (const [term, freq] of df) {
      // Smoothed IDF (avoids divide-by-zero, reduces weight of ubiquitous terms)
      this.vocabulary.set(
        term,
        Math.log((this.docCount + 1) / (freq + 1)) + 1,
      );
    }
  }

  /**
   * Compute cosine similarity between query and document text.
   * Returns a value in [0, 1]; higher = more similar.
   * Returns 0 if vocabulary is empty or vectors are zero.
   */
  score(query: string, document: string): number {
    if (this.vocabulary.size === 0) return 0;
    const qVec = this.tfidfVector(query);
    const dVec = this.tfidfVector(document);
    return this.cosine(qVec, dVec);
  }

  private tfidfVector(text: string): Map<string, number> {
    const tokens = tokenize(text);
    const tf = new Map<string, number>();

    for (const token of tokens) {
      tf.set(token, (tf.get(token) ?? 0) + 1);
    }

    const vec = new Map<string, number>();
    const total = tokens.length || 1;

    for (const [term, count] of tf) {
      const idf = this.vocabulary.get(term);
      if (idf !== undefined) {
        vec.set(term, (count / total) * idf);
      }
    }

    return vec;
  }

  private cosine(a: Map<string, number>, b: Map<string, number>): number {
    let dot = 0;
    let normA = 0;
    let normB = 0;

    for (const [term, w] of a) {
      normA += w * w;
      const wb = b.get(term);
      if (wb !== undefined) dot += w * wb;
    }
    for (const [, w] of b) normB += w * w;

    if (normA === 0 || normB === 0) return 0;
    return dot / (Math.sqrt(normA) * Math.sqrt(normB));
  }
}
