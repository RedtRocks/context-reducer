/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ReductionContext, UserIntent } from '../types.js';

interface IntentRule {
  intent: UserIntent;
  pattern: RegExp;
}

// First-match wins. Order matters: more specific intents first.
const INTENT_RULES: IntentRule[] = [
  {
    intent: 'debugging',
    pattern:
      /\b(?:fix|bug|error|trace|debug|crash|exception|stack\s*trace|broken|failing|failure|not\s+working|doesn't\s+work|wrong\s+output)\b/i,
  },
  {
    intent: 'testing',
    pattern:
      /\b(?:test|spec|mock|stub|unit\s+test|integration\s+test|e2e|coverage|vitest|jest|describe|it\s+should|expect)\b/i,
  },
  {
    intent: 'refactoring',
    pattern:
      /\b(?:refactor|clean\s*up|restructure|extract|rename|move|simplify|decouple|split|reorganize|dry\s+up)\b/i,
  },
  {
    intent: 'explanation',
    pattern:
      /\b(?:explain|what\s+does|how\s+does|walk\s+me\s+through|describe|understand|summarize|overview|what\s+is|how\s+is|what\s+are)\b/i,
  },
  {
    intent: 'feature',
    pattern:
      /\b(?:add|implement|create|build|new\s+feature|integrate|extend|support|introduce|write\s+a|make\s+a)\b/i,
  },
];

/**
 * Keyword-regex–based intent classifier (F5).
 *
 * Classifies a user's query string into a {@link UserIntent} category and
 * applies corresponding strategy mutations to a {@link ReductionContext} copy.
 * No ML model or LLM calls — purely deterministic.
 */
export class IntentClassifier {
  /**
   * Classify the query text. Returns 'unknown' if no rule matches.
   * First-match wins among the ordered INTENT_RULES list.
   */
  classify(queryText: string): UserIntent {
    for (const rule of INTENT_RULES) {
      if (rule.pattern.test(queryText)) {
        return rule.intent;
      }
    }
    return 'unknown';
  }

  /**
   * Return a shallow copy of `ctx` with strategy flags adjusted for `intent`.
   * Never mutates the original context object.
   */
  applyIntent(intent: UserIntent, ctx: ReductionContext): ReductionContext {
    const modified: ReductionContext = { ...ctx, intent };

    switch (intent) {
      case 'debugging':
        // Include callers (inward) and more dependencies (outward)
        modified.maxOutwardDepth = Math.max(ctx.maxOutwardDepth, 2);
        break;

      case 'feature':
        // Widen outward to expose interfaces and extension points
        modified.maxOutwardDepth = Math.max(ctx.maxOutwardDepth + 1, 3);
        break;

      case 'refactoring':
        // Broad scope: more files, wider BFS
        modified.maxOutwardDepth = ctx.maxOutwardDepth + 1;
        modified.maxTotalFiles = Math.min(ctx.maxTotalFiles * 2, 300);
        break;

      case 'explanation':
        // Prefer human-readable summaries over raw stubs
        modified.preferSummaryMode = true;
        break;

      case 'testing':
        // Include test spec/fixture files normally excluded by PatternReducer
        modified.includeTestFiles = true;
        break;

      case 'unknown':
      default:
        // No modification
        break;
    }

    return modified;
  }
}
