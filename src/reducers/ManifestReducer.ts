/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import micromatch from 'micromatch';
import type { ContextReducer, FileNode, ReductionContext } from '../types.js';
import { GeminiContextConfig } from '../config/GeminiContextConfig.js';

/**
 * Domain-aware reducer that applies include/exclude patterns from .gemini-context.
 * Runs after PatternReducer (priority 75).
 * If no config is present, passes all files through unchanged.
 */
export class ManifestReducer implements ContextReducer {
  readonly name = 'ManifestReducer';
  readonly priority = 75;

  constructor(private readonly loadedConfig: GeminiContextConfig | null = null) {}

  async reduce(files: FileNode[], ctx: ReductionContext): Promise<FileNode[]> {
    const config = this.loadedConfig ?? GeminiContextConfig.load(ctx.repoRoot);
    if (!config || config.domains.length === 0) {
      return files;
    }

    const entryFilesRel = ctx.entryFiles.map(toRelative(ctx.repoRoot));

    if (!ctx.domain) {
      const autoRule = config.detectAutoScope(entryFilesRel);
      if (autoRule?.depth !== undefined && Number.isFinite(autoRule.depth)) {
        ctx.maxOutwardDepth = Math.max(0, Math.floor(autoRule.depth));
      }
    }

    // Detect domain from entry files or use override
    const domainName = ctx.domain ?? config.detectDomain(entryFilesRel);

    if (!domainName) {
      return files;
    }

    const domain = config.getDomain(domainName);
    if (!domain) {
      return files;
    }

    // Collect and mark alwaysInclude files across all domains.
    // Marking on FileNode lets downstream reducers enforce "never omit".
    const alwaysIncludePatterns = config.domains.flatMap((d) => d.alwaysInclude);
    for (const file of files) {
      const posix = file.relativeFromRoot.replace(/\\/g, '/');
      file.isPinned = alwaysIncludePatterns.some((pattern) =>
        micromatch.isMatch(posix, [pattern]),
      );
    }

    return files.filter((file) => {
      // alwaysInclude files pass regardless
      if (file.isPinned) return true;

      const posix = file.relativeFromRoot.replace(/\\/g, '/');

      // Must match at least one include pattern if specified
      if (
        domain.entryPatterns.length > 0 &&
        !micromatch.isMatch(posix, domain.entryPatterns)
      ) {
        return false;
      }

      // Must not match any exclude pattern
      if (
        domain.excludePatterns.length > 0 &&
        micromatch.isMatch(posix, domain.excludePatterns)
      ) {
        return false;
      }

      return true;
    });
  }
}

function toRelative(repoRoot: string) {
  return (absPath: string): string => {
    const prefix = repoRoot.replace(/\\/g, '/');
    const normalized = absPath.replace(/\\/g, '/');
    if (normalized.startsWith(prefix)) {
      return normalized.slice(prefix.length).replace(/^\//, '');
    }
    return normalized;
  };
}
