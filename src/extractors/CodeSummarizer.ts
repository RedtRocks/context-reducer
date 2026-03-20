/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { basename, dirname } from 'node:path';
import type {
  CodeSummary,
  SideEffectKind,
  ControlFlowPattern,
} from '../types.js';

// ── Side-effect detection regexes ────────────────────────────────────────────

const SIDE_EFFECT_RULES: Array<{ kind: SideEffectKind; pattern: RegExp }> = [
  {
    kind: 'db',
    pattern:
      /\b(?:knex|prisma|mongoose|sequelize|typeorm|drizzle)\b|\.(?:query|findOne|findMany|findAll|save|update|delete|insert|upsert|create|execute)\s*\(/gm,
  },
  {
    kind: 'network',
    pattern:
      /\b(?:fetch|axios|got|superagent|request|needle|undici)\s*[.(]|require\s*\(\s*['"](?:http|https|axios|got|node-fetch)['"]\s*\)|new\s+(?:XMLHttpRequest|WebSocket)\s*\(/gm,
  },
  {
    kind: 'filesystem',
    pattern:
      /\bfs\s*\.\s*(?:read|write|mkdir|unlink|rmdir|stat|rename|access|copy|open|close|append)\b|readFileSync|writeFileSync|appendFileSync|mkdirSync|unlinkSync/gm,
  },
  {
    kind: 'events',
    pattern:
      /\b(?:EventEmitter|pubsub|messageQueue)\b|\.(?:emit|on|once|subscribe|publish|addListener|removeListener)\s*\(/gm,
  },
  {
    kind: 'timers',
    pattern:
      /\b(?:setTimeout|setInterval|setImmediate|clearTimeout|clearInterval|clearImmediate)\s*\(/gm,
  },
];

// ── Control-flow pattern detection ───────────────────────────────────────────

const RETRY_RE =
  /\b(?:retry|retries|attempts|maxRetry|retryCount|retryOn|withRetry)\b/gm;
const FALLBACK_RE =
  /catch\s*\([^)]*\)\s*\{[^}]*\breturn\b/gm;
const SWITCH_RE = /\bswitch\s*\([^)]+\)/gm;
const CASE_RE = /^\s*case\s+/gm;
const RECURSION_RE =
  /\bfunction\s+(\w+)\s*(?:<[^>]*>)?\s*\([^)]*\)[^{]*\{([\s\S]*?)\}/gm;

// ── Purpose-inference regexes ─────────────────────────────────────────────────

const JSDOC_DESCRIPTION_RE =
  /\/\*\*[\s\S]*?@(?:description|summary)\s+([^\n@*]+)/m;
const JSDOC_FIRST_LINE_RE =
  /\/\*\*\s*\n\s*\*\s*([^@\n][^\n]{3,})/m;

// Splits camelCase, PascalCase, and snake_case identifiers into words.
function splitIdentifier(name: string): string[] {
  return name
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

// Common framework/framework-like suffixes that describe a file's role.
const ROLE_SUFFIXES = new Set([
  'service', 'controller', 'module', 'middleware', 'guard', 'interceptor',
  'resolver', 'handler', 'repository', 'store', 'util', 'utils', 'helper',
  'helpers', 'factory', 'provider', 'adapter', 'client', 'server',
  'manager', 'builder', 'validator', 'parser', 'formatter', 'serializer',
  'deserializer', 'transformer', 'pipeline', 'reducer', 'selector',
  'hook', 'context', 'config', 'constants', 'types', 'schema',
]);

/**
 * Derives a human-readable purpose string from a file's path and content.
 */
function inferPurpose(filePath: string, content: string): string {
  // 1. JSDoc @description or @summary
  const jsdocMatch = JSDOC_DESCRIPTION_RE.exec(content);
  if (jsdocMatch?.[1]) {
    const desc = jsdocMatch[1].trim().replace(/\*+$/, '').trim();
    if (desc.length >= 10) return desc;
  }

  // 2. First meaningful JSDoc line (file-level block comment)
  const firstLineMatch = JSDOC_FIRST_LINE_RE.exec(content);
  if (firstLineMatch?.[1]) {
    const line = firstLineMatch[1].trim().replace(/\*+$/, '').trim();
    if (line.length >= 10) return line;
  }

  // 3. Derive from file name (e.g. auth.service.ts → "Authentication service")
  const base = basename(filePath)
    .replace(/\.(ts|tsx|js|jsx|mts|mjs)$/, '')
    .replace(/\.(spec|test|stories)$/, '');

  if (base) {
    const parts = base.split('.').flatMap(splitIdentifier);
    if (parts.length > 0) {
      const role = parts.find((p) => ROLE_SUFFIXES.has(p));
      const subject = parts.filter((p) => !ROLE_SUFFIXES.has(p)).join(' ');
      const roleLabel = role
        ? role.charAt(0).toUpperCase() + role.slice(1)
        : '';

      if (subject && roleLabel) {
        const subjectLabel =
          subject.charAt(0).toUpperCase() + subject.slice(1);
        return `${subjectLabel} ${roleLabel}`;
      }
      if (roleLabel) return roleLabel;
      if (subject) {
        const subjectLabel =
          subject.charAt(0).toUpperCase() + subject.slice(1);
        return `${subjectLabel} module`;
      }
    }
  }

  // 4. Fall back to directory/basename
  const dir = basename(dirname(filePath));
  return dir ? `${dir}/${basename(filePath)} module` : `${basename(filePath)} module`;
}

/**
 * Detects side effects present in the source text.
 */
function detectSideEffects(content: string): SideEffectKind[] {
  const found = new Set<SideEffectKind>();
  for (const { kind, pattern } of SIDE_EFFECT_RULES) {
    pattern.lastIndex = 0;
    if (pattern.test(content)) {
      found.add(kind);
    }
  }
  return Array.from(found);
}

/**
 * Detects control-flow patterns in the source text.
 */
function detectControlFlow(content: string): ControlFlowPattern[] {
  const patterns: ControlFlowPattern[] = [];

  // Retry
  RETRY_RE.lastIndex = 0;
  if (RETRY_RE.test(content)) {
    patterns.push({ kind: 'retry' });
  }

  // Fallback (catch block that returns)
  FALLBACK_RE.lastIndex = 0;
  if (FALLBACK_RE.test(content)) {
    patterns.push({ kind: 'fallback' });
  }

  // Conditional dispatch (switch with ≥ 3 cases)
  SWITCH_RE.lastIndex = 0;
  if (SWITCH_RE.test(content)) {
    CASE_RE.lastIndex = 0;
    const caseMatches = content.match(CASE_RE);
    if (caseMatches && caseMatches.length >= 3) {
      patterns.push({ kind: 'conditional-dispatch' });
    }
  }

  // Recursion — named function that calls itself
  RECURSION_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = RECURSION_RE.exec(content)) !== null) {
    const fnName = m[1];
    const body = m[2] ?? '';
    if (fnName && new RegExp(`\\b${fnName}\\s*\\(`).test(body)) {
      patterns.push({ kind: 'recursion', location: fnName });
      break; // One detected is sufficient
    }
  }

  return patterns;
}

/**
 * Extracts key import identifiers used in the file (first 10 non-relative imports).
 */
function extractKeyDependencies(content: string): string[] {
  const deps: string[] = [];
  const importRe =
    /(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?['"]([^'"./][^'"]+)['"]/gm;
  let m: RegExpExecArray | null;
  while ((m = importRe.exec(content)) !== null && deps.length < 10) {
    const pkg = m[1];
    if (pkg) deps.push(pkg.split('/')[0] ?? pkg);
  }
  return [...new Set(deps)];
}

/**
 * Derives a static {@link CodeSummary} from a source file using regex-based
 * heuristics — no LLM inference, no TypeScript compiler API.
 *
 * Called by MultiResolutionRenderer when building summary-mode stubs (F3).
 */
export class CodeSummarizer {
  /**
   * Summarize a file.
   *
   * @param filePath - Absolute or repo-relative path (used for name heuristics).
   * @param content  - Full source text.
   */
  summarize(filePath: string, content: string): CodeSummary {
    return {
      purpose: inferPurpose(filePath, content),
      controlFlow: detectControlFlow(content),
      sideEffects: detectSideEffects(content),
      dependencies: extractKeyDependencies(content),
    };
  }
}
