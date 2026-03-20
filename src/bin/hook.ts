#!/usr/bin/env node
/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * BeforeModel command hook entry point for the Gemini CLI extension system.
 *
 * Wraps GeminiCliHook in the stdin/stdout wire protocol used by HookRunner.
 * Wire format (packages/core/src/hooks/hookTranslator.ts):
 *
 *   STDIN:  BeforeModelInput JSON
 *     { session_id, transcript_path, cwd, hook_event_name, timestamp,
 *       llm_request: { model, messages: [{role, content: string}][], config } }
 *     NOTE: HookTranslatorGenAIv1 strips all non-text parts before sending,
 *     so message.content is always a plain string.
 *
 *   STDOUT: HookOutput JSON (on modification)
 *     { hookSpecificOutput: { hookEventName: "BeforeModel",
 *       llm_request: { model, messages: [{role, content}][], config } } }
 *
 *   Exit 0  — success OR no-op (empty stdout = no modification)
 *   Exit 2  — blocked (emergency deny; hookRunner surfaces stderr as reason)
 *   Never exit non-zero for errors — always fail-open.
 */

import type { GenerateContentParameters } from '@google/genai';
import { GeminiCliHook } from '../hook/GeminiCliHook.js';

// ── Wire-format types (matches packages/core/src/hooks/hookTranslator.ts) ──

interface LLMMessage {
  role: 'user' | 'model' | 'system';
  content: string | Array<{ type: string; [key: string]: unknown }>;
}

interface LLMRequest {
  model: string;
  messages: LLMMessage[];
  config?: Record<string, unknown>;
}

interface BeforeModelInput {
  session_id: string;
  transcript_path: string;
  cwd: string;
  hook_event_name: string;
  timestamp: string;
  llm_request: LLMRequest;
}

// ── Helpers ──────────────────────────────────────────────────────────────────

async function readStdin(): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on('data', (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
    });
    process.stdin.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    process.stdin.on('error', reject);
  });
}

/**
 * Convert LLMRequest.messages (hook wire format) to GenerateContentParameters
 * so GeminiCliHook can process it via its standard extraction + BFS logic.
 */
function toGenerateContentParameters(req: LLMRequest): GenerateContentParameters {
  const contents = req.messages.map((msg) => {
    const text =
      typeof msg.content === 'string'
        ? msg.content
        : (msg.content as Array<{ type?: string; text?: string }>)
            .filter((p) => p.type === 'text' && typeof p.text === 'string')
            .map((p) => p.text as string)
            .join('');
    return {
      role: msg.role,
      parts: [{ text }],
    };
  });

  return {
    model: req.model,
    contents,
  };
}

/**
 * Convert modifiedContents (ContentListUnion returned by GeminiCliHook) back
 * to LLMMessage[] for the hook wire-format response.
 *
 * GeminiCliHook.buildModifiedContents() always returns an array of Content
 * objects { role, parts: Part[] }. Each Part may have a .text string.
 * Non-text parts (function calls etc.) are not injected by GeminiCliHook, but
 * we defensively skip them here to stay wire-format compliant.
 */
function toLLMMessages(
  modifiedContents: GenerateContentParameters['contents'],
): LLMMessage[] {
  const contentsArr = Array.isArray(modifiedContents)
    ? modifiedContents
    : [modifiedContents];

  const messages: LLMMessage[] = [];

  for (const item of contentsArr) {
    if (!item) continue;

    if (typeof item === 'string') {
      if (item.trim()) messages.push({ role: 'user', content: item });
      continue;
    }

    const c = item as { role?: string; parts?: unknown[] };
    const parts = Array.isArray(c.parts) ? c.parts : [];

    const text = parts
      .filter(
        (p): p is { text: string } =>
          p !== null &&
          typeof p === 'object' &&
          'text' in (p as object) &&
          typeof (p as { text: unknown }).text === 'string',
      )
      .map((p) => p.text)
      .join('');

    if (!text) continue; // skip function-call-only parts

    const role: 'user' | 'model' | 'system' =
      c.role === 'model' ? 'model' : c.role === 'system' ? 'system' : 'user';

    messages.push({ role, content: text });
  }

  return messages;
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  // 1. Read and parse stdin
  const raw = await readStdin();
  let input: BeforeModelInput;
  try {
    input = JSON.parse(raw) as BeforeModelInput;
  } catch (err) {
    process.stderr.write(
      `[context-reducer-hook] Failed to parse stdin JSON: ${String(err)}\n`,
    );
    process.exit(0); // fail-open: bad input → no-op
  }

  // 2. Resolve repo root
  const repoRoot =
    process.env['REPO_ROOT'] ??
    process.env['GEMINI_PROJECT_DIR'] ?? // injected by hookRunner
    input.cwd;

  // 3. Read optional settings (injected by extension-manager from user config)
  const domain = process.env['CONTEXT_DOMAIN'] || undefined;
  const tokenBudgetRaw = process.env['CONTEXT_TOKEN_BUDGET'];
  const tokenBudget =
    tokenBudgetRaw && /^\d+$/.test(tokenBudgetRaw)
      ? parseInt(tokenBudgetRaw, 10)
      : undefined;

  // 4. Build fake GenerateContentParameters from wire-format messages
  const fakeRequest = toGenerateContentParameters(input.llm_request);

  // 5. Run context reduction
  const hook = new GeminiCliHook({ repoRoot, domain, tokenBudget });

  try {
    await hook.initialize();
    const result = await hook.handler(fakeRequest);
    await hook.close(); // persists feedback weights; stops file watcher

    // 6. Blocked (dry-run or intentional deny)
    if (result.blocked) {
      process.stderr.write(
        `[context-reducer-hook] Blocked: ${result.reason ?? 'no reason given'}\n`,
      );
      process.exit(2); // hookRunner maps exit 2 to a blocking deny
    }

    // 7. No-op: no file refs found → pass request through unchanged
    if (!result.modifiedContents) {
      process.exit(0);
    }

    // 8. Convert modified contents back to wire-format messages
    const outMessages = toLLMMessages(result.modifiedContents);
    if (outMessages.length === 0) {
      process.exit(0); // nothing survived → no-op
    }

    // 9. Write hook output to stdout
    const hookOutput = {
      hookSpecificOutput: {
        hookEventName: 'BeforeModel',
        llm_request: {
          model: input.llm_request.model,   // must be preserved exactly
          messages: outMessages,
          config: input.llm_request.config, // must be preserved exactly
        },
      },
    };
    process.stdout.write(JSON.stringify(hookOutput));
    process.exit(0);
  } catch (err) {
    process.stderr.write(
      `[context-reducer-hook] Error (fail-open): ${String(err)}\n`,
    );
    try {
      await hook.close();
    } catch {
      // ignore close errors
    }
    process.exit(0); // always fail-open
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`[context-reducer-hook] Fatal: ${String(err)}\n`);
  process.exit(0); // top-level fail-open guard
});
