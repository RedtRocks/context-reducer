/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Context Reducer MCP Server — Codified Context Extension.
 *
 * Exposes 11 on-demand tools implementing the three-tier Codified Context
 * architecture and William Liu's code analysis tools:
 *
 *   Tier 3 Knowledge Base:
 *     list_subsystems            — enumerate .gemini/specs/ docs
 *     get_files_for_subsystem    — extract file refs from a spec doc
 *     search_context_documents   — full-text search across spec docs
 *     find_relevant_context      — embedding-based semantic retrieval
 *
 *   Tier 1 Constitution:
 *     suggest_agent              — trigger-table agent routing
 *
 *   Code Analysis (Liu):
 *     get_code_skeleton          — signature-only stub for a file
 *     find_references            — BFS reverse-dep traversal
 *     search_symbol              — 3-phase AST→grep→verify search
 *     get_context_scope          — BFS reduction scope summary
 *     check_spec_drift           — git diff vs spec doc cross-reference
 *
 *   Bootstrapping:
 *     bootstrap_specs            — auto-generate .gemini/specs/ docs
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { ContextReducerEngine } from '../engine.js';
import { ASTCache } from '../cache/ASTCache.js';
import { GraphCache } from '../cache/GraphCache.js';
import { EmbeddingCache } from '../cache/EmbeddingCache.js';
import { SignatureExtractor } from '../extractors/SignatureExtractor.js';
import { WordVectorScorer } from '../semantic/WordVectorScorer.js';
import { CodeSummarizer } from '../extractors/CodeSummarizer.js';
import type { FileNode } from '../types.js';
import {
  listSubsystems,
  getFilesForSubsystem,
  searchContextDocuments,
} from './tools/knowledge-base.js';
import { parseTriggerTable, suggestAgent } from './tools/constitution.js';
import {
  warmSpecEmbeddings,
  findRelevantContext,
} from './tools/semantic-search.js';
import {
  getCodeSkeleton,
  findReferences,
  searchSymbol,
  getContextScope,
  checkSpecDrift,
} from './tools/code-analysis.js';
import { bootstrapSpecs } from './tools/bootstrap.js';

// ────────────────────────────────────────────────────────────────────────────
// Tool definitions (JSON Schema)
// ────────────────────────────────────────────────────────────────────────────

const TOOLS = [
  {
    name: 'list_subsystems',
    description:
      'List all subsystem spec documents in .gemini/specs/. Returns name, title, and path for each doc.',
    inputSchema: { type: 'object', properties: {}, required: [] as string[] },
  },
  {
    name: 'get_files_for_subsystem',
    description:
      'Read a subsystem spec doc and return all referenced source file paths.',
    inputSchema: {
      type: 'object',
      properties: {
        key: {
          type: 'string',
          description: 'Subsystem doc name (without .md extension)',
        },
      },
      required: ['key'],
    },
  },
  {
    name: 'search_context_documents',
    description:
      'Full-text search across all spec docs in .gemini/specs/. Returns matching snippets with line numbers.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query (all terms must appear on a single line)',
        },
        max_hits: {
          type: 'number',
          description: 'Maximum results to return (default 20)',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'find_relevant_context',
    description:
      'Semantic retrieval of spec docs most relevant to a task description. Uses Gemini text-embedding-004 when available, falls back to TF-IDF.',
    inputSchema: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description: 'Task or question description to match against spec docs',
        },
        top_k: {
          type: 'number',
          description: 'Number of results (default 5)',
        },
      },
      required: ['task'],
    },
  },
  {
    name: 'suggest_agent',
    description:
      'Match a task description against the Trigger Table in GEMINI.md to suggest the best specialist agent.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Task description to classify' },
      },
      required: ['task'],
    },
  },
  {
    name: 'get_code_skeleton',
    description:
      'Return a signature-only stub (exports without implementation) for a source file.',
    inputSchema: {
      type: 'object',
      properties: {
        file_path: {
          type: 'string',
          description: 'Relative or absolute path to the source file',
        },
      },
      required: ['file_path'],
    },
  },
  {
    name: 'find_references',
    description:
      'BFS traversal of the import graph to find all files that import or transitively depend on a symbol.',
    inputSchema: {
      type: 'object',
      properties: {
        symbol: {
          type: 'string',
          description: 'Exported symbol name to find references for',
        },
        max_depth: {
          type: 'number',
          description: 'Maximum BFS traversal depth (default 3)',
        },
      },
      required: ['symbol'],
    },
  },
  {
    name: 'search_symbol',
    description:
      'Find where a symbol is exported: checks AST cache first, falls back to ripgrep, then AST-verifies results. Handles object literal methods.',
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Symbol name (function, class, type, or constant)',
        },
      },
      required: ['name'],
    },
  },
  {
    name: 'get_context_scope',
    description:
      'Run BFS import-graph analysis on entry files and return the scope summary.',
    inputSchema: {
      type: 'object',
      properties: {
        files: {
          type: 'array',
          items: { type: 'string' },
          description: 'List of entry file paths (relative or absolute)',
        },
        token_budget: {
          type: 'number',
          description: 'Token budget (default 28000)',
        },
      },
      required: ['files'],
    },
  },
  {
    name: 'check_spec_drift',
    description:
      'Cross-reference recently git-changed source files against .gemini/specs/ docs.',
    inputSchema: {
      type: 'object',
      properties: {
        last_n_commits: {
          type: 'number',
          description: 'Number of recent commits to check (default 5)',
        },
      },
      required: [] as string[],
    },
  },
  {
    name: 'bootstrap_specs',
    description:
      'Auto-generate .gemini/specs/<subsystem>.md spec documents from the import graph. Idempotent — skips existing files.',
    inputSchema: {
      type: 'object',
      properties: {},
      required: [] as string[],
    },
  },
];

type TextContent = { type: 'text'; text: string };
type ToolResult = { content: TextContent[]; isError?: boolean };

// ────────────────────────────────────────────────────────────────────────────
// Server class
// ────────────────────────────────────────────────────────────────────────────

export class ContextReducerMcpServer {
  private readonly server: Server;
  private engine: ContextReducerEngine | null = null;
  private graphCache: GraphCache | null = null;
  private astCache: ASTCache | null = null;
  private embeddingCache: EmbeddingCache | null = null;
  private readonly signatureExtractor = new SignatureExtractor();
  private readonly wordVectorScorer = new WordVectorScorer();
  private cachedAllFiles: FileNode[] = [];
  private triggerRows: ReturnType<typeof parseTriggerTable> = [];
  private readyPromise: Promise<void> | null = null;
  /** Explicit domain hint ('rocket-chat', 'gemini-cli', etc.) — auto-detected if empty. */
  private readonly domain: string;

  constructor(private readonly repoRoot: string, domain = '') {
    this.domain = domain || this.detectDomain();
    this.server = new Server(
      { name: 'context-reducer', version: '0.1.0' },
      { capabilities: { tools: {} } },
    );
    this.registerHandlers();
  }

  /**
   * Auto-detect the project domain by examining the repo structure.
   * Returns 'rocket-chat' if apps/meteor is present, otherwise empty string.
   */
  private detectDomain(): string {
    if (existsSync(join(this.repoRoot, 'apps', 'meteor'))) return 'rocket-chat';
    if (existsSync(join(this.repoRoot, '.meteor'))) return 'rocket-chat';
    return '';
  }

  private registerHandlers(): void {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: TOOLS.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      })),
    }));

    this.server.setRequestHandler(CallToolRequestSchema, async (req) => {
      const { name, arguments: args } = req.params;
      const a = (args ?? {}) as Record<string, unknown>;
      try {
        return await this.dispatch(name, a);
      } catch (err) {
        return {
          content: [{ type: 'text', text: `Error: ${String(err)}` }],
          isError: true,
        };
      }
    });
  }

  private toResult(v: unknown): ToolResult {
    return {
      content: [
        {
          type: 'text',
          text:
            typeof v === 'string' ? v : JSON.stringify(v, null, 2),
        },
      ],
    };
  }

  private async dispatch(
    name: string,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    // list_subsystems is always available — it only reads .gemini/specs/
    if (name !== 'list_subsystems') {
      await this.ensureReady();
    }

    switch (name) {
      // ── Tier 3 Knowledge Base ──────────────────────────────────────────────
      case 'list_subsystems':
        return this.toResult(listSubsystems(this.repoRoot));

      case 'get_files_for_subsystem': {
        const key = String(args['key'] ?? '');
        const result = getFilesForSubsystem(this.repoRoot, key);
        if (!result)
          return this.toResult(`Subsystem "${key}" not found in .gemini/specs/`);
        return this.toResult(result);
      }

      case 'search_context_documents': {
        const query = String(args['query'] ?? '');
        const maxHits =
          typeof args['max_hits'] === 'number' ? args['max_hits'] : 20;
        return this.toResult(
          searchContextDocuments(this.repoRoot, query, maxHits),
        );
      }

      case 'find_relevant_context': {
        const task = String(args['task'] ?? '');
        const topK =
          typeof args['top_k'] === 'number' ? args['top_k'] : 5;
        const hits = await findRelevantContext(
          this.repoRoot,
          task,
          this.embeddingCache!,
          this.wordVectorScorer,
          topK,
        );
        return this.toResult(hits);
      }

      // ── Tier 1 Constitution ────────────────────────────────────────────────
      case 'suggest_agent': {
        const task = String(args['task'] ?? '');
        const suggestions = suggestAgent(
          this.repoRoot,
          task,
          this.triggerRows,
        );
        if (suggestions.length === 0)
          return this.toResult(
            'No matching agents found. Check the Trigger Table in GEMINI.md.',
          );
        return this.toResult(suggestions);
      }

      // ── Code Analysis (Liu) ────────────────────────────────────────────────
      case 'get_code_skeleton': {
        const filePath = String(args['file_path'] ?? '');
        const result = getCodeSkeleton(
          filePath,
          this.repoRoot,
          this.cachedAllFiles,
          this.engine!.stubGenerator,
        );
        if (!result)
          return this.toResult(`File not found in index: ${filePath}`);
        return this.toResult(`\`\`\`typescript\n${result.stub}\n\`\`\``);
      }

      case 'find_references': {
        const symbol = String(args['symbol'] ?? '');
        const maxDepth =
          typeof args['max_depth'] === 'number' ? args['max_depth'] : 3;
        return this.toResult(
          findReferences(
            symbol,
            this.graphCache!,
            this.cachedAllFiles,
            maxDepth,
          ),
        );
      }

      case 'search_symbol': {
        const symName = String(args['name'] ?? '');
        return this.toResult(
          searchSymbol(
            symName,
            this.cachedAllFiles,
            this.repoRoot,
            this.signatureExtractor,
            this.astCache!,
          ),
        );
      }

      case 'get_context_scope': {
        const files = Array.isArray(args['files'])
          ? (args['files'] as string[])
          : [];
        const tokenBudget =
          typeof args['token_budget'] === 'number'
            ? args['token_budget']
            : 28000;
        return this.toResult(
          await getContextScope(
            files,
            this.repoRoot,
            this.engine!,
            tokenBudget,
          ),
        );
      }

      case 'check_spec_drift': {
        const lastN =
          typeof args['last_n_commits'] === 'number'
            ? args['last_n_commits']
            : 5;
        return this.toResult(checkSpecDrift(this.repoRoot, lastN));
      }

      case 'bootstrap_specs': {
        const codeSummarizer = new CodeSummarizer();
        return this.toResult(
          bootstrapSpecs(
            this.repoRoot,
            this.cachedAllFiles,
            codeSummarizer,
            this.engine!.stubGenerator,
          ),
        );
      }

      default:
        return {
          content: [{ type: 'text', text: `Unknown tool: ${name}` }],
          isError: true,
        };
    }
  }

  /**
   * Lazily initialize the engine and warm up caches.
   * A single promise ensures concurrent calls don't double-initialize.
   */
  private ensureReady(): Promise<void> {
    if (!this.readyPromise) {
      this.readyPromise = this.initialize().catch((err) => {
        process.stderr.write(
          `[context-reducer-mcp] Init error (fail-open): ${String(err)}\n`,
        );
      });
    }
    return this.readyPromise;
  }

  private async initialize(): Promise<void> {
    this.engine = ContextReducerEngine.create(this.repoRoot);

    // Create a dedicated SQLite connection for MCP-side caches.
    // (The engine uses its own internal ASTCache connection — sharing the
    // same file is safe with SQLite WAL mode.)
    this.astCache = new ASTCache(this.repoRoot);
    const db = this.astCache.getDb();
    this.graphCache = new GraphCache(db);
    this.embeddingCache = new EmbeddingCache(db);

    // Warm the word vector scorer from existing spec docs
    const specEntries = listSubsystems(this.repoRoot);
    if (specEntries.length > 0) {
      const docs = specEntries
        .map((e) => {
          try {
            return readFileSync(e.filePath, 'utf8');
          } catch {
            return '';
          }
        })
        .filter(Boolean);
      if (docs.length > 0) this.wordVectorScorer.buildVocabulary(docs);
    }

    // Parse trigger table
    this.triggerRows = parseTriggerTable(this.repoRoot);

    // Discover all files via a high-budget reduce pass
    const entryFiles = this.findRootEntryFiles();
    if (entryFiles.length > 0) {
      process.stderr.write(
        `[context-reducer-mcp] Seeding from ${entryFiles.length} entry files (domain: ${this.domain || 'auto'})\n`,
      );
      const result = await this.engine.reduce({
        repoRoot: this.repoRoot,
        entryFiles,
        tokenBudget: 100_000_000, // effectively unlimited — just discover
        maxOutwardDepth: 99,
        maxTotalFiles: 10_000,
        domain: this.domain || undefined,
      });
      this.cachedAllFiles = [
        ...result.included,
        ...result.stubbed,
        ...result.omitted,
      ];
    }

    // Warm spec embeddings asynchronously (don't block tool calls)
    warmSpecEmbeddings(this.repoRoot, this.embeddingCache).catch(() => {
      /* ignore */
    });
  }

  /** Find seed entry files to kick off the initial file discovery walk. */
  private findRootEntryFiles(): string[] {
    // For rocket-chat (Meteor monorepo): scan apps/ + packages/ sub-packages
    if (this.domain === 'rocket-chat') {
      return this.findMonorepoEntryFiles(['apps', 'packages'], 30);
    }

    // Generic monorepo detection: if apps/ or packages/ directories exist, scan them
    const hasMono = ['apps', 'packages', 'libs', 'services'].some((d) =>
      existsSync(join(this.repoRoot, d)),
    );
    if (hasMono) {
      return this.findMonorepoEntryFiles(['apps', 'packages', 'libs', 'services'], 20);
    }

    // Single-package fallback
    const candidates = [
      'src/index.ts',
      'index.ts',
      'src/index.js',
      'index.js',
    ];
    for (const c of candidates) {
      const fullPath = join(this.repoRoot, c);
      if (existsSync(fullPath)) {
        return [fullPath.replace(/\\/g, '/')];
      }
    }
    return [];
  }

  /**
   * Scan workspace directories for sub-package entry files.
   * Returns up to `limit` absolute paths so the discovery walk covers all packages.
   * For rocket-chat specifically, also includes apps/meteor/server/main.ts if present.
   */
  private findMonorepoEntryFiles(workspaceDirs: string[], limit: number): string[] {
    const found: string[] = [];

    // rocket-chat specific: apps/meteor has a server entry
    const meteorServer = join(this.repoRoot, 'apps', 'meteor', 'server', 'main.ts');
    const meteorClient = join(this.repoRoot, 'apps', 'meteor', 'client', 'main.tsx');
    for (const special of [meteorServer, meteorClient]) {
      if (existsSync(special)) found.push(special.replace(/\\/g, '/'));
    }

    const indexCandidates = [
      'src/index.ts',
      'index.ts',
      'src/index.js',
      'src/server/index.ts',
    ];

    for (const wsDir of workspaceDirs) {
      const wsPath = join(this.repoRoot, wsDir);
      if (!existsSync(wsPath)) continue;

      let pkgDirs: string[];
      try {
        pkgDirs = readdirSync(wsPath);
      } catch {
        continue;
      }

      for (const pkg of pkgDirs) {
        if (found.length >= limit) break;
        const pkgPath = join(wsPath, pkg);
        for (const idx of indexCandidates) {
          const fullPath = join(pkgPath, idx);
          if (existsSync(fullPath)) {
            const norm = fullPath.replace(/\\/g, '/');
            if (!found.includes(norm)) found.push(norm);
            break;
          }
        }
      }
      if (found.length >= limit) break;
    }

    return found.slice(0, limit);
  }

  /** Start the MCP server on stdio. */
  async start(): Promise<void> {
    // Kick off initialization eagerly but don't wait on it here
    this.ensureReady().catch(() => {
      /* error already logged in initialize() */
    });

    const transport = new StdioServerTransport();
    await this.server.connect(transport);
    const domainSuffix = this.domain ? ` | domain: ${this.domain}` : '';
    process.stderr.write(
      `[context-reducer-mcp] Server started. Repo: ${this.repoRoot}${domainSuffix}\n`,
    );
  }

  async close(): Promise<void> {
    this.engine?.close();
    this.astCache?.close();
    await this.server.close();
  }
}
