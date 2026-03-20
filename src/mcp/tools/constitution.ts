/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Constitution / Trigger Table tools.
 *
 * Parses the `## Trigger Table` section from GEMINI.md (or any project
 * constitution file) and scores a task description against each signal row.
 *
 * Implements the Tier 1 → Tier 2 routing described in "Codified Context":
 *   suggest_agent(task) → ranked list of { agent, score, reason }
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface TriggerRow {
  signals: string[];   // keywords from the Signal column
  agent: string;       // agent name from the Agent column
}

export interface AgentSuggestion {
  agent: string;
  score: number;       // 0-1, fraction of matched signals
  reason: string;      // human-readable explanation
  matchedSignals: string[];
}

/**
 * Read and parse the `## Trigger Table` from GEMINI.md.
 * Table expected format:
 *   | Signal                        | Agent                    |
 *   |-------------------------------|--------------------------|
 *   | network, sync, real-time      | network-protocol-designer|
 *
 * Returns an empty array when the file or section doesn't exist.
 */
export function parseTriggerTable(repoRoot: string): TriggerRow[] {
  const constitutionPath = join(repoRoot, 'GEMINI.md');
  let content: string;
  try {
    content = readFileSync(constitutionPath, 'utf8');
  } catch {
    return [];
  }

  // Find the ## Trigger Table section
  const triggerSectionRe = /^#{1,3}\s+Trigger\s+Table\b/im;
  const sectionMatch = triggerSectionRe.exec(content);
  if (!sectionMatch) return [];

  // Extract the table rows after the heading (stop at the next heading)
  const afterHeading = content.slice(sectionMatch.index + sectionMatch[0].length);
  const nextHeadingRe = /^#{1,3}\s/m;
  const nextHeadingMatch = nextHeadingRe.exec(afterHeading);
  const tableText = nextHeadingMatch
    ? afterHeading.slice(0, nextHeadingMatch.index)
    : afterHeading;

  const rows: TriggerRow[] = [];
  for (const line of tableText.split('\n')) {
    const trimmed = line.trim();
    // Skip separator rows and header row
    if (!trimmed.startsWith('|') || /^[|\s-]+$/.test(trimmed)) continue;

    const cells = trimmed
      .split('|')
      .map((c) => c.trim())
      .filter(Boolean);

    if (cells.length < 2) continue;

    // Skip the header row (Signal | Agent)
    if (/^signal$/i.test(cells[0]) && /^agent$/i.test(cells[1])) continue;

    const rawSignals = cells[0];
    const agent = cells[1];
    if (!rawSignals || !agent) continue;

    const signals = rawSignals
      .split(/[,;]/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

    if (signals.length > 0 && agent) {
      rows.push({ signals, agent });
    }
  }

  return rows;
}

/**
 * Score a task description against all parsed trigger rows.
 * Returns a ranked list of agent suggestions (score > 0).
 */
export function suggestAgent(
  repoRoot: string,
  task: string,
  triggerRows?: TriggerRow[],
): AgentSuggestion[] {
  const rows = triggerRows ?? parseTriggerTable(repoRoot);
  if (rows.length === 0) return [];

  const taskLower = task.toLowerCase();
  const suggestions: AgentSuggestion[] = [];

  for (const row of rows) {
    const matched = row.signals.filter((sig) => taskLower.includes(sig));
    if (matched.length === 0) continue;

    const score = matched.length / row.signals.length;
    suggestions.push({
      agent: row.agent,
      score,
      reason: `Matched signals: ${matched.join(', ')}`,
      matchedSignals: matched,
    });
  }

  // Sort by score descending, then agent name ascending
  suggestions.sort((a, b) => b.score - a.score || a.agent.localeCompare(b.agent));
  return suggestions;
}
