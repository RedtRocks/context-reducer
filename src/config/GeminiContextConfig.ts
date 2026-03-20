/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import yaml from 'js-yaml';
import micromatch from 'micromatch';
import type {
  GeminiContextConfigData,
  DomainDefinition,
  AutoScopeRule,
} from '../types.js';

const CONFIG_FILE_NAME = '.gemini-context';

/**
 * Parses and provides access to a `.gemini-context` YAML configuration file.
 */
export class GeminiContextConfig {
  private static readonly loadCache = new Map<
    string,
    { mtimeMs: number | null; config: GeminiContextConfig | null }
  >();

  private constructor(private readonly data: GeminiContextConfigData) {}

  /**
   * Load a .gemini-context file from the repo root.
   * Returns null if the file doesn't exist or cannot be parsed.
   */
  static load(
    repoRoot: string,
    opts: { useCache?: boolean } = {},
  ): GeminiContextConfig | null {
    const useCache = opts.useCache ?? true;
    const configPath = join(repoRoot, CONFIG_FILE_NAME);
    if (!existsSync(configPath)) {
      if (useCache) {
        GeminiContextConfig.loadCache.set(repoRoot, { mtimeMs: null, config: null });
      }
      return null;
    }

    let mtimeMs: number | null = null;
    try {
      mtimeMs = statSync(configPath).mtimeMs;
    } catch {
      mtimeMs = null;
    }

    if (useCache) {
      const cached = GeminiContextConfig.loadCache.get(repoRoot);
      if (cached && cached.mtimeMs === mtimeMs) {
        return cached.config;
      }
    }

    try {
      const raw = readFileSync(configPath, 'utf-8');
      const parsed = yaml.load(raw);
      if (!parsed || typeof parsed !== 'object') return null;

      const data = GeminiContextConfig.normalize(parsed as Record<string, unknown>);
      const config = new GeminiContextConfig(data);
      if (useCache) {
        GeminiContextConfig.loadCache.set(repoRoot, { mtimeMs, config });
      }
      return config;
    } catch {
      // Malformed YAML or unexpected structure - fail open
      if (useCache) {
        GeminiContextConfig.loadCache.set(repoRoot, { mtimeMs, config: null });
      }
      return null;
    }
  }

  /**
   * Clear in-memory parse cache (mostly for tests).
   */
  static clearCache(): void {
    GeminiContextConfig.loadCache.clear();
  }

  /**
   * Normalize raw YAML into a strongly typed GeminiContextConfigData.
   */
  private static normalize(raw: Record<string, unknown>): GeminiContextConfigData {
    const defaults = {
      budget: 28000,
      maxOutwardDepth: 1,
      maxTotalFiles: 100,
    };

    const budgetObj = isRecord(raw['budget']) ? raw['budget'] : undefined;
    const budget =
      typeof budgetObj?.['tokens'] === 'number'
        ? budgetObj['tokens']
        : typeof raw['budget'] === 'number'
          ? raw['budget']
          : defaults.budget;
    const maxOutwardDepth =
      typeof budgetObj?.['maxOutwardDepth'] === 'number'
        ? budgetObj['maxOutwardDepth']
        : typeof raw['maxOutwardDepth'] === 'number'
          ? raw['maxOutwardDepth']
          : defaults.maxOutwardDepth;
    const maxTotalFiles =
      typeof budgetObj?.['maxTotalFiles'] === 'number'
        ? budgetObj['maxTotalFiles']
        : typeof raw['maxTotalFiles'] === 'number'
          ? raw['maxTotalFiles']
          : defaults.maxTotalFiles;

    const domains: DomainDefinition[] = [];
    if (Array.isArray(raw['domains'])) {
      for (const d of raw['domains'] as Record<string, unknown>[]) {
        if (!isRecord(d) || typeof d['name'] !== 'string') continue;
        domains.push({
          name: d['name'],
          entryPatterns: asStringArray(d['entryPatterns']),
          excludePatterns: asStringArray(d['excludePatterns']),
          alwaysInclude: asStringArray(d['alwaysInclude']),
        });
      }
    }

    const autoScope: AutoScopeRule[] = [];
    if (Array.isArray(raw['autoScope'])) {
      for (const r of raw['autoScope'] as Record<string, unknown>[]) {
        if (!isRecord(r) || typeof r['pattern'] !== 'string') continue;
        autoScope.push({
          pattern: r['pattern'],
          domain:
            typeof r['domain'] === 'string' && r['domain'].trim().length > 0
              ? r['domain']
              : undefined,
          depth: typeof r['depth'] === 'number' ? r['depth'] : undefined,
        });
      }
    }

    return {
      version:
        typeof raw['version'] === 'string'
          ? raw['version']
          : typeof raw['version'] === 'number'
            ? String(raw['version'])
            : '1',
      budget,
      maxOutwardDepth,
      maxTotalFiles,
      domains,
      autoScope,
    };
  }

  get budget(): number {
    return this.data.budget;
  }

  get maxOutwardDepth(): number {
    return this.data.maxOutwardDepth;
  }

  get maxTotalFiles(): number {
    return this.data.maxTotalFiles;
  }

  get domains(): DomainDefinition[] {
    return this.data.domains;
  }

  /**
   * Find the domain whose entryPatterns match any of the provided entry files.
   * Returns the first matching domain name, or undefined.
   */
  detectDomain(entryFiles: string[]): string | undefined {
    for (const domain of this.data.domains) {
      for (const file of entryFiles) {
        const posix = file.replace(/\\/g, '/');
        if (micromatch.isMatch(posix, domain.entryPatterns)) {
          return domain.name;
        }
      }
    }

    const autoRule = this.detectAutoScope(entryFiles);
    if (autoRule) {
      if (autoRule.domain) return autoRule.domain;
      // Legacy fallback for depth-only autoscope rules.
      return this.data.domains[0]?.name;
    }

    return undefined;
  }

  /**
   * Get the first autoScope rule that matches the provided entry files.
   */
  detectAutoScope(entryFiles: string[]): AutoScopeRule | undefined {
    for (const rule of this.data.autoScope) {
      for (const file of entryFiles) {
        const posix = file.replace(/\\/g, '/');
        if (micromatch.isMatch(posix, [rule.pattern])) {
          return rule;
        }
      }
    }
    return undefined;
  }

  /**
   * Get a domain definition by name. Returns undefined if not found.
   */
  getDomain(name: string): DomainDefinition | undefined {
    return this.data.domains.find((d) => d.name === name);
  }
}

function asStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val.filter((v): v is string => typeof v === 'string');
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null;
}
