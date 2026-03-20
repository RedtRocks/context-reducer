/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ContentListUnion,
  GenerateContentConfig,
  GenerateContentResponse,
} from '@google/genai';

/**
 * Result returned by a programmatic BeforeModel handler.
 * Shape is compatible with HookSystem.BeforeModelHookResult in
 * packages/core/src/hooks/hookSystem.ts.
 */
export interface BeforeModelHookResult {
  /** Whether the model call should be blocked. */
  blocked: boolean;
  /** Whether execution should stop entirely. */
  stopped?: boolean;
  /** Reason for blocking (if blocked). */
  reason?: string;
  /** Synthetic response to return instead of calling the model. */
  syntheticResponse?: GenerateContentResponse;
  /** Modified GenerateContentConfig. */
  modifiedConfig?: GenerateContentConfig;
  /** Modified contents (reduced context). */
  modifiedContents?: ContentListUnion;
}
