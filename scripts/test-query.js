#!/usr/bin/env node
/**
 * Manual test harness for ContextReducerEngine.
 *
 * Usage:
 *   node scripts/test-query.js [options]
 *
 * Options:
 *   --repo    <path>   Repo root (default: REPO_ROOT env or cwd)
 *   --entry   <path>   Entry file, relative to repo root. Repeatable.
 *   --query   <text>   Query / task description (affects semantic scoring)
 *   --depth   <n>      Max BFS depth (default: 1)
 *   --budget  <n>      Token budget (default: 28000)
 *   --files   <n>      Max files in scope (default: 80)
 *   --full             Print full reduced context to stdout (default: off)
 *
 * Examples:
 *   node scripts/test-query.js \
 *     --repo "c:/path/to/Rocket.Chat" \
 *     --entry "apps/meteor/server/main.ts" \
 *     --query "How does DDP subscription work?" \
 *     --depth 1
 *
 *   node scripts/test-query.js \
 *     --repo "c:/path/to/Rocket.Chat" \
 *     --entry "apps/meteor/client/views/room/body/RoomBody.tsx" \
 *     --query "How is the room UI rendered?" \
 *     --depth 2 --budget 64000 --full
 */

import { ContextReducerEngine } from '../dist/engine.js';
import { join, resolve } from 'node:path';

// ── Argument parsing ───────────────────────────────────────────────────────

function parseArgs(argv) {
  const args = argv.slice(2);
  const opts = {
    repo: process.env['REPO_ROOT'] ?? process.cwd(),
    entries: [],
    query: '',
    depth: 1,
    budget: 28000,
    files: 80,
    full: false,
  };

  for (let i = 0; i < args.length; i++) {
    switch (args[i]) {
      case '--repo':   opts.repo   = args[++i]; break;
      case '--entry':  opts.entries.push(args[++i]); break;
      case '--query':  opts.query  = args[++i]; break;
      case '--depth':  opts.depth  = parseInt(args[++i], 10); break;
      case '--budget': opts.budget = parseInt(args[++i], 10); break;
      case '--files':  opts.files  = parseInt(args[++i], 10); break;
      case '--full':   opts.full   = true; break;
    }
  }

  opts.repo = resolve(opts.repo);
  return opts;
}

// ── Helpers ────────────────────────────────────────────────────────────────

function hr(ch = '─', width = 70) {
  return ch.repeat(width);
}

function formatMs(ms) {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms.toFixed(0)}ms`;
}

function renderMode(node) {
  switch (node.renderMode) {
    case 'full':    return '✅ full';
    case 'partial': return '🔶 partial';
    case 'summary': return '📄 summary';
    case 'stub':    return '🔲 stub';
    case 'omit':    return '❌ omit';
    default:        return node.renderMode;
  }
}

// ── Main ──────────────────────────────────────────────────────────────────

async function main() {
  const opts = parseArgs(process.argv);

  // Resolve entry files
  const entryFiles =
    opts.entries.length > 0
      ? opts.entries.map((e) => join(opts.repo, e).replace(/\\/g, '/'))
      : []; // if none provided, engine uses auto-discovery

  console.error('\n' + hr('═'));
  console.error('  Context Reducer – Test Query');
  console.error(hr('═'));
  console.error(`  Repo   : ${opts.repo}`);
  console.error(`  Entries: ${entryFiles.length > 0 ? entryFiles.join(', ') : '(auto-discover)'}`);
  console.error(`  Query  : ${opts.query || '(none)'}`);
  console.error(`  Depth  : ${opts.depth}  |  Budget: ${opts.budget.toLocaleString()} tokens  |  Max files: ${opts.files}`);
  console.error(hr('─'));

  // ── Engine setup ──────────────────────────────────────────────────────────
  const t0 = performance.now();
  const engine = ContextReducerEngine.create(opts.repo);
  const engineCreatedMs = performance.now() - t0;
  console.error(`  Engine created in ${formatMs(engineCreatedMs)}`);

  // ── Run reduction ─────────────────────────────────────────────────────────
  const t1 = performance.now();
  const result = await engine.reduce({
    repoRoot: opts.repo,
    entryFiles,
    tokenBudget: opts.budget,
    maxOutwardDepth: opts.depth,
    maxTotalFiles: opts.files,
    queryText: opts.query || undefined,
    profilingEnabled: true,
  });
  const reduceMs = performance.now() - t1;
  const totalMs  = performance.now() - t0;

  // ── Token stats ───────────────────────────────────────────────────────────
  console.error('\n' + hr('─'));
  console.error('  TOKEN STATS');
  console.error(hr('─'));
  const pct = ((1 - result.totalTokensAfter / result.totalTokensBefore) * 100).toFixed(1);
  console.error(`  Before reduction : ${result.totalTokensBefore.toLocaleString()} tokens`);
  console.error(`  After  reduction : ${result.totalTokensAfter.toLocaleString()} tokens`);
  console.error(`  Reduction        : ${pct}% smaller`);

  // ── Timing ────────────────────────────────────────────────────────────────
  console.error('\n' + hr('─'));
  console.error('  TIMING');
  console.error(hr('─'));
  console.error(`  Engine create    : ${formatMs(engineCreatedMs)}`);
  console.error(`  reduce() call    : ${formatMs(reduceMs)}`);
  console.error(`  Total wall time  : ${formatMs(totalMs)}`);

  // ── Scope summary ─────────────────────────────────────────────────────────
  console.error('\n' + hr('─'));
  console.error('  SCOPE SUMMARY');
  console.error(hr('─'));
  console.error(`  Included (full/partial/summary) : ${result.included.length} files`);
  console.error(`  Stubbed (signature only)        : ${result.stubbed.length} files`);
  console.error(`  Omitted                          : ${result.omitted.length} files`);

  // ── File list ─────────────────────────────────────────────────────────────
  console.error('\n' + hr('─'));
  console.error('  FILES IN CONTEXT');
  console.error(hr('─'));

  const allInContext = [...result.included, ...result.stubbed].sort(
    (a, b) => a.depth - b.depth || a.relativeFromRoot.localeCompare(b.relativeFromRoot),
  );

  for (const node of allInContext) {
    const tokens = node.tokenAllocation ?? node.tokenEstimate;
    console.error(
      `  [depth ${node.depth}] ${renderMode(node).padEnd(14)}  ${node.relativeFromRoot}  (${tokens.toLocaleString()} tok)`,
    );
  }

  if (result.omitted.length > 0) {
    console.error('\n  — omitted (out of budget / pattern-excluded) —');
    for (const node of result.omitted.slice(0, 10)) {
      console.error(`  [depth ${node.depth}] ❌ omit   ${node.relativeFromRoot}`);
    }
    if (result.omitted.length > 10) {
      console.error(`  ... and ${result.omitted.length - 10} more omitted`);
    }
  }

  // ── Scope log (engine narrative) ──────────────────────────────────────────
  if (result.scopeLog) {
    console.error('\n' + hr('─'));
    console.error('  SCOPE LOG');
    console.error(hr('─'));
    for (const line of result.scopeLog.split('\n')) {
      console.error('  ' + line);
    }
  }

  // ── Full context output to stdout ─────────────────────────────────────────
  if (opts.full) {
    console.error('\n' + hr('─'));
    console.error('  REDUCED CONTEXT (stdout) ↓');
    console.error(hr('═') + '\n');
    console.log(result.systemAnnotation);
  } else {
    console.error('\n' + hr('─'));
    console.error('  Run with --full to print the reduced context to stdout.');
    console.error(hr('═') + '\n');
  }

  engine.close();
}

main().catch((err) => {
  console.error('Error:', err);
  process.exit(1);
});
