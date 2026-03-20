/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { StubGenerator } from '../src/stub/StubGenerator.js';
import type { FileNode, ExportMap } from '../src/types.js';

const EMPTY_EXPORTS: ExportMap = {
  functions: [],
  classes: [],
  types: [],
  constants: [],
};

function makeNode(
  exports: ExportMap,
  relPath = 'src/auth/auth.service.ts',
): FileNode {
  return {
    absolutePath: `/repo/${relPath}`,
    relativeFromRoot: relPath,
    depth: 1,
    direction: 'outward',
    renderMode: 'stub',
    tokenEstimate: 500,
    imports: [],
    exports,
  };
}

describe('StubGenerator', () => {
  let generator: StubGenerator;

  beforeEach(() => {
    generator = new StubGenerator();
  });

  describe('always includes header and footer', () => {
    it('includes STUB: header comment with file path', () => {
      const stub = generator.generate(makeNode(EMPTY_EXPORTS));
      expect(stub).toContain('=== STUB: src/auth/auth.service.ts ===');
    });

    it('includes END STUB: footer comment with file path', () => {
      const stub = generator.generate(makeNode(EMPTY_EXPORTS));
      expect(stub).toContain('=== END STUB: src/auth/auth.service.ts ===');
    });

    it('includes explanatory comment about full source availability', () => {
      const stub = generator.generate(makeNode(EMPTY_EXPORTS));
      expect(stub).toContain('Full source available in repository');
    });
  });

  describe('sets node.stubContent', () => {
    it('mutates node.stubContent with the generated stub string', () => {
      const node = makeNode(EMPTY_EXPORTS);
      const result = generator.generate(node);
      expect(node.stubContent).toBeDefined();
      expect(node.stubContent).toBe(result);
    });
  });

  describe('empty exports', () => {
    it('includes a no-exports comment when nothing is exported', () => {
      const stub = generator.generate(makeNode(EMPTY_EXPORTS));
      expect(stub).toContain('No exported symbols detected');
    });
  });

  describe('function stubs', () => {
    it('generates export declare function for an exported function', () => {
      const stub = generator.generate(
        makeNode({
          ...EMPTY_EXPORTS,
          functions: [
            {
              name: 'login',
              parameters: 'email: string, password: string',
              returnType: 'Promise<string>',
              isExported: true,
              isAsync: true,
            },
          ],
        }),
      );
      expect(stub).toContain('export declare');
      expect(stub).toContain('function login');
      expect(stub).toContain('email: string, password: string');
      expect(stub).toContain('Promise<string>');
    });

    it('includes async keyword for async functions', () => {
      const stub = generator.generate(
        makeNode({
          ...EMPTY_EXPORTS,
          functions: [
            {
              name: 'fetchData',
              parameters: 'url: string',
              returnType: 'Promise<Response>',
              isExported: true,
              isAsync: true,
            },
          ],
        }),
      );
      expect(stub).toContain('async');
    });

    it('omits async keyword for sync functions', () => {
      const stub = generator.generate(
        makeNode({
          ...EMPTY_EXPORTS,
          functions: [
            {
              name: 'formatName',
              parameters: 'first: string, last: string',
              returnType: 'string',
              isExported: true,
              isAsync: false,
            },
          ],
        }),
      );
      expect(stub).toContain('function formatName');
      expect(stub).not.toContain('async function formatName');
    });

    it('handles multiple functions', () => {
      const stub = generator.generate(
        makeNode({
          ...EMPTY_EXPORTS,
          functions: [
            {
              name: 'fn1',
              parameters: '',
              returnType: 'void',
              isExported: true,
              isAsync: false,
            },
            {
              name: 'fn2',
              parameters: 'x: number',
              returnType: 'number',
              isExported: true,
              isAsync: false,
            },
          ],
        }),
      );
      expect(stub).toContain('fn1');
      expect(stub).toContain('fn2');
    });
  });

  describe('class stubs', () => {
    it('generates declare class header', () => {
      const stub = generator.generate(
        makeNode({
          ...EMPTY_EXPORTS,
          classes: [
            {
              name: 'AuthService',
              isAbstract: false,
              implementsInterfaces: [],
              methods: [],
            },
          ],
        }),
      );
      expect(stub).toContain('declare class AuthService');
    });

    it('includes abstract keyword for abstract classes', () => {
      const stub = generator.generate(
        makeNode({
          ...EMPTY_EXPORTS,
          classes: [
            {
              name: 'BaseService',
              isAbstract: true,
              implementsInterfaces: [],
              methods: [],
            },
          ],
        }),
      );
      expect(stub).toContain('abstract class BaseService');
    });

    it('includes extends clause when class extends another', () => {
      const stub = generator.generate(
        makeNode({
          ...EMPTY_EXPORTS,
          classes: [
            {
              name: 'UserService',
              isAbstract: false,
              extendsClass: 'BaseService',
              implementsInterfaces: [],
              methods: [],
            },
          ],
        }),
      );
      expect(stub).toContain('extends BaseService');
    });

    it('includes implements clause with multiple interfaces', () => {
      const stub = generator.generate(
        makeNode({
          ...EMPTY_EXPORTS,
          classes: [
            {
              name: 'AuthService',
              isAbstract: false,
              implementsInterfaces: ['IAuthService', 'IDisposable'],
              methods: [],
            },
          ],
        }),
      );
      expect(stub).toContain('implements IAuthService, IDisposable');
    });

    it('generates method signatures inside class body', () => {
      const stub = generator.generate(
        makeNode({
          ...EMPTY_EXPORTS,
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
        }),
      );
      expect(stub).toContain('login');
      expect(stub).toContain('Promise<string>');
    });

    it('includes static keyword for static methods', () => {
      const stub = generator.generate(
        makeNode({
          ...EMPTY_EXPORTS,
          classes: [
            {
              name: 'UserModel',
              isAbstract: false,
              implementsInterfaces: [],
              methods: [
                {
                  name: 'findById',
                  parameters: 'id: string',
                  returnType: 'Promise<User>',
                  isPublic: true,
                  isStatic: true,
                  isAsync: true,
                },
              ],
            },
          ],
        }),
      );
      expect(stub).toContain('static');
      expect(stub).toContain('findById');
    });
  });

  describe('type stubs', () => {
    it('generates export type alias', () => {
      const stub = generator.generate(
        makeNode({
          ...EMPTY_EXPORTS,
          types: [{ name: 'UserId', definition: 'string', isInterface: false }],
        }),
      );
      expect(stub).toContain('export type UserId');
    });

    it('generates export interface with empty body', () => {
      const stub = generator.generate(
        makeNode({
          ...EMPTY_EXPORTS,
          types: [{ name: 'IAuthService', definition: '', isInterface: true }],
        }),
      );
      expect(stub).toContain('export interface IAuthService');
      expect(stub).toContain('{');
      expect(stub).toContain('}');
    });
  });

  describe('constant stubs', () => {
    it('generates export declare const with type annotation', () => {
      const stub = generator.generate(
        makeNode({
          ...EMPTY_EXPORTS,
          constants: [{ name: 'MAX_RETRIES', typeAnnotation: 'number' }],
        }),
      );
      expect(stub).toContain('export declare const MAX_RETRIES: number;');
    });

    it('generates export declare const without type when annotation is absent', () => {
      const stub = generator.generate(
        makeNode({
          ...EMPTY_EXPORTS,
          constants: [{ name: 'DEFAULT_TIMEOUT' }],
        }),
      );
      expect(stub).toContain('export declare const DEFAULT_TIMEOUT');
    });
  });
});
