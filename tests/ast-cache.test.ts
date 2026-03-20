/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir, join as osJoin } from 'node:os';
import { join } from 'node:path';
import { ASTCache } from '../src/cache/ASTCache.js';
import type { ExportMap } from '../src/types.js';

const EMPTY_EXPORTS: ExportMap = {
  functions: [],
  classes: [],
  types: [],
  constants: [],
};

describe('ASTCache', () => {
  let tempDir: string;
  let cache: ASTCache;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'ast-cache-test-'));
    cache = new ASTCache(tempDir);
  });

  afterEach(() => {
    cache.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe('constructor side-effects', () => {
    it('creates the .gemini-cache directory', () => {
      expect(existsSync(join(tempDir, '.gemini-cache'))).toBe(true);
    });

    it('creates a .gitignore inside .gemini-cache', () => {
      expect(existsSync(join(tempDir, '.gemini-cache', '.gitignore'))).toBe(true);
    });

    it('.gitignore ignores everything with wildcard', () => {
      const { readFileSync } = await import('node:fs');
      const content = readFileSync(join(tempDir, '.gemini-cache', '.gitignore'), 'utf-8');
      expect(content).toContain('*');
    });

    it('creates the ast.db SQLite file', () => {
      expect(existsSync(join(tempDir, '.gemini-cache', 'ast.db'))).toBe(true);
    });
  });

  describe('get()', () => {
    it('returns null for a cache miss (unknown file)', () => {
      expect(cache.get('/nonexistent/file.ts', 'abc123abc123abc1')).toBeNull();
    });

    it('returns null when hash does not match (stale cache)', () => {
      cache.set('/file.ts', 'hash1111hash1111', ['./dep.ts'], EMPTY_EXPORTS);
      expect(cache.get('/file.ts', 'hash2222hash2222')).toBeNull();
    });

    it('returns null for different file path with same hash', () => {
      cache.set('/file-a.ts', 'samehash1234abcd', [], EMPTY_EXPORTS);
      expect(cache.get('/file-b.ts', 'samehash1234abcd')).toBeNull();
    });
  });

  describe('set() and get() round-trip', () => {
    it('stores and retrieves a simple imports list', () => {
      const imports = ['../auth/auth.service.ts', '../models/user.model.ts'];
      cache.set('/app/api/user.controller.ts', 'deadbeefcafe0000', imports, EMPTY_EXPORTS);
      const result = cache.get('/app/api/user.controller.ts', 'deadbeefcafe0000');
      expect(result).not.toBeNull();
      expect(result!.imports).toEqual(imports);
    });

    it('stores and retrieves function export signatures', () => {
      const exports: ExportMap = {
        functions: [
          {
            name: 'generateToken',
            parameters: 'userId: string',
            returnType: 'string',
            isExported: true,
            isAsync: false,
          },
        ],
        classes: [],
        types: [],
        constants: [],
      };
      cache.set('/auth/jwt.util.ts', 'aaaa1111bbbb2222', [], exports);
      const result = cache.get('/auth/jwt.util.ts', 'aaaa1111bbbb2222');
      expect(result!.exports.functions[0]?.name).toBe('generateToken');
    });

    it('stores and retrieves class export signatures', () => {
      const exports: ExportMap = {
        functions: [],
        classes: [
          {
            name: 'AuthService',
            isAbstract: false,
            implementsInterfaces: [],
            methods: [
              {
                name: 'login',
                parameters: 'email: string, password: string',
                returnType: 'Promise<string>',
                isPublic: true,
                isStatic: false,
                isAsync: true,
              },
            ],
          },
        ],
        types: [],
        constants: [],
      };
      cache.set('/auth/auth.service.ts', 'cccc3333dddd4444', [], exports);
      const result = cache.get('/auth/auth.service.ts', 'cccc3333dddd4444');
      expect(result!.exports.classes[0]?.name).toBe('AuthService');
      expect(result!.exports.classes[0]?.methods[0]?.name).toBe('login');
    });

    it('overwrites an existing entry with the same primary key', () => {
      cache.set('/file.ts', 'hash0000hash0000', ['old-dep.ts'], EMPTY_EXPORTS);
      cache.set('/file.ts', 'hash0000hash0000', ['new-dep.ts'], EMPTY_EXPORTS);
      const result = cache.get('/file.ts', 'hash0000hash0000');
      expect(result!.imports).toEqual(['new-dep.ts']);
    });

    it('stores and retrieves empty imports and exports', () => {
      cache.set('/empty.ts', 'eeee5555ffff6666', [], EMPTY_EXPORTS);
      const result = cache.get('/empty.ts', 'eeee5555ffff6666');
      expect(result!.imports).toEqual([]);
      expect(result!.exports.functions).toHaveLength(0);
    });
  });

  describe('static computeHash()', () => {
    it('returns a 16-character hex string for a non-existent file (fallback)', () => {
      const hash = ASTCache.computeHash('/some/nonexistent/path.ts');
      expect(hash).toHaveLength(16);
      expect(hash).toMatch(/^[0-9a-f]{16}$/);
    });

    it('returns a consistent hash for the same non-existent path', () => {
      const h1 = ASTCache.computeHash('/no/such/file.ts');
      const h2 = ASTCache.computeHash('/no/such/file.ts');
      expect(h1).toBe(h2);
    });

    it('returns different hashes for different non-existent paths', () => {
      const h1 = ASTCache.computeHash('/path/a.ts');
      const h2 = ASTCache.computeHash('/path/b.ts');
      expect(h1).not.toBe(h2);
    });

    it('returns a content-derived hash for readable files', () => {
      const filePath = join(tempDir, 'sample.ts');
      writeFileSync(filePath, 'export const x = 1;\n');
      const hash = ASTCache.computeHash(filePath);
      expect(hash).toHaveLength(16);
      expect(hash).toMatch(/^[0-9a-f]{16}$/);
    });

    it('produces different hashes for files with different content', () => {
      const fileA = join(tempDir, 'a.ts');
      const fileB = join(tempDir, 'b.ts');
      writeFileSync(fileA, 'export const a = 1;');
      writeFileSync(fileB, 'export const b = 999;');
      expect(ASTCache.computeHash(fileA)).not.toBe(ASTCache.computeHash(fileB));
    });
  });

  describe('close()', () => {
    it('closes without throwing', () => {
      expect(() => cache.close()).not.toThrow();
    });

    it('is idempotent', () => {
      cache.close();
      expect(() => cache.close()).not.toThrow();
    });
  });

  describe('persistence across instantiations', () => {
    it('survives closing and re-opening the database', () => {
      cache.set('/persist.ts', 'persisted000000', ['dep.ts'], EMPTY_EXPORTS);
      cache.close();

      const cache2 = new ASTCache(tempDir);
      const result = cache2.get('/persist.ts', 'persisted000000');
      expect(result).not.toBeNull();
      expect(result!.imports).toEqual(['dep.ts']);
      cache2.close();
    });
  });
});
