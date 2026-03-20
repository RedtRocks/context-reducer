#!/usr/bin/env node
/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * CLI entry point for the Context Reducer MCP server.
 *
 * Usage:
 *   node dist/bin/mcp-server.js [--repo /path/to/project] [--domain rocket-chat]
 *
 * Flags:
 *   --repo     Absolute path to the repo root. Defaults to REPO_ROOT env var or cwd.
 *   --domain   Domain hint for routing (e.g. 'rocket-chat'). Auto-detected if omitted.
 *
 * Rocket.chat setup — add to .gemini/settings.json in the rocket.chat repo:
 * {
 *   "mcpServers": {
 *     "context-reducer": {
 *       "command": "node",
 *       "args": ["/path/to/gemini-cli/packages/context-reducer/dist/bin/mcp-server.js",
 *                "--domain", "rocket-chat"],
 *       "env": { "REPO_ROOT": "/path/to/Rocket.Chat" }
 *     }
 *   }
 * }
 */

import { ContextReducerMcpServer } from '../mcp/server.js';
import { resolve } from 'node:path';

function parseArgs(argv: string[]): { repoRoot: string; domain: string } {
  let repoRoot = process.env['REPO_ROOT'] ?? process.cwd();
  let domain = process.env['CONTEXT_DOMAIN'] ?? '';

  const repoFlag = argv.indexOf('--repo');
  if (repoFlag !== -1 && argv[repoFlag + 1]) {
    repoRoot = argv[repoFlag + 1];
  }

  const domainFlag = argv.indexOf('--domain');
  if (domainFlag !== -1 && argv[domainFlag + 1]) {
    domain = argv[domainFlag + 1];
  }

  return { repoRoot: resolve(repoRoot), domain };
}

async function main(): Promise<void> {
  const { repoRoot, domain } = parseArgs(process.argv.slice(2));
  const server = new ContextReducerMcpServer(repoRoot, domain);

  process.on('SIGINT', async () => {
    await server.close();
    process.exit(0);
  });
  process.on('SIGTERM', async () => {
    await server.close();
    process.exit(0);
  });

  await server.start();
}

main().catch((err) => {
  process.stderr.write(`[context-reducer-mcp] Fatal error: ${String(err)}\n`);
  process.exit(1);
});
