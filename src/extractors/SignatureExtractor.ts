/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  ExportMap,
  FunctionSignature,
  ClassSignature,
  ClassMethodSignature,
  TypeAlias,
  ConstantSignature,
} from '../types.js';

// Matches: export [async] function name(params): returnType
const EXPORT_FN_RE =
  /export\s+(async\s+)?function\s+(\w+)\s*(?:<[^>]*>)?\s*\(([^)]*)\)(?:\s*:\s*([^{;]+?))?(?:\s*\{|;)/gm;

// Matches: export [abstract] class Name [extends X] [implements A, B]
const EXPORT_CLASS_RE =
  /export\s+(default\s+)?(abstract\s+)?class\s+(\w+)(?:\s+extends\s+(\w+))?(?:\s+implements\s+([^{]+))?/gm;

// Matches: export interface Name | export type Name
const EXPORT_TYPE_RE = /export\s+(interface|type)\s+(\w+)/gm;

// Matches: export const|let|var name[: type]
const EXPORT_CONST_RE =
  /export\s+(?:const|let|var)\s+(\w+)\s*(?::\s*([^=;\n]+?))?(?:\s*=|\s*;)/gm;

// Matches class method signatures (public methods)
const CLASS_METHOD_RE =
  /(?:^\s*)(?:(public|protected)\s+)?(?:(static)\s+)?(?:(async)\s+)?(?:(get|set)\s+)?(\w+)\s*\(([^)]*)\)(?:\s*:\s*([^{;]+?))?(?:\s*\{|;)/gm;

// Matches object literal method patterns like: Meteor.methods({ login() { ... } })
// Captures the call expression name (e.g. "Meteor.methods") and its content position.
const OBJECT_LITERAL_CALL_RE =
  /([\w.]+)\s*\(\s*\{/gm;

// Matches method/function shorthand inside object literals: name(params) { or name: function(params) {
const OBJ_METHOD_RE =
  /^\s+(\w+)\s*(?::\s*(?:async\s+)?function\s*)?\(([^)]*)\)(?:\s*:\s*([^{;,]+?))?\s*\{/gm;

/**
 * Regex-based export signature extractor for TypeScript/JavaScript files.
 * No external dependencies — all analysis is pure string processing.
 */
export class SignatureExtractor {
  /**
   * Extract all exported symbol signatures from file content.
   * Also scans for methods hidden inside object literals passed to call
   * expressions (e.g. Meteor.methods({ login() {} })).
   */
  extract(content: string): ExportMap {
    const functions = this.extractFunctions(content);
    // Merge object-literal methods into the functions list so search_symbol
    // resolves names like "login" from Meteor.methods({ login() {} }).
    const objectMethods = this.extractObjectLiteralMethods(content);
    return {
      functions: [...functions, ...objectMethods],
      classes: this.extractClasses(content),
      types: this.extractTypes(content),
      constants: this.extractConstants(content),
    };
  }

  private extractFunctions(content: string): FunctionSignature[] {
    const results: FunctionSignature[] = [];
    EXPORT_FN_RE.lastIndex = 0;

    let match: RegExpExecArray | null;
    while ((match = EXPORT_FN_RE.exec(content)) !== null) {
      const isAsync = Boolean(match[1]);
      const name = match[2];
      const parameters = (match[3] ?? '').trim();
      const returnType = (match[4] ?? 'void').trim();

      if (name) {
        results.push({ name, parameters, returnType, isExported: true, isAsync });
      }
    }
    return results;
  }

  private extractClasses(content: string): ClassSignature[] {
    const results: ClassSignature[] = [];
    EXPORT_CLASS_RE.lastIndex = 0;

    let match: RegExpExecArray | null;
    while ((match = EXPORT_CLASS_RE.exec(content)) !== null) {
      const isAbstract = Boolean(match[2]);
      const name = match[3];
      const extendsClass = match[4]?.trim();
      const implementsStr = match[5]?.trim();

      if (!name) continue;

      const implementsInterfaces = implementsStr
        ? implementsStr.split(',').map((s) => s.trim()).filter(Boolean)
        : [];

      // Find the class body and extract methods
      const bodyStart = content.indexOf('{', match.index + match[0].length - 1);
      const methods =
        bodyStart !== -1
          ? this.extractMethods(this.findClassBody(content, bodyStart))
          : [];

      results.push({
        name,
        isAbstract,
        extendsClass,
        implementsInterfaces,
        methods,
      });
    }
    return results;
  }

  /**
   * Find the balanced class body starting at `openBraceIndex`.
   */
  private findClassBody(content: string, openBraceIndex: number): string {
    let depth = 0;
    let i = openBraceIndex;
    const end = Math.min(content.length, openBraceIndex + 8000); // cap at 8KB per class

    for (; i < end; i++) {
      if (content[i] === '{') depth++;
      else if (content[i] === '}') {
        depth--;
        if (depth === 0) return content.slice(openBraceIndex + 1, i);
      }
    }
    // Class body not found within cap — return partial
    return content.slice(openBraceIndex + 1, end);
  }

  private extractMethods(classBody: string): ClassMethodSignature[] {
    const results: ClassMethodSignature[] = [];
    CLASS_METHOD_RE.lastIndex = 0;

    // Skip private methods, constructor, and decorators
    const SKIP_NAMES = new Set(['constructor', 'if', 'for', 'while', 'switch']);

    let match: RegExpExecArray | null;
    while ((match = CLASS_METHOD_RE.exec(classBody)) !== null) {
      const accessibility = match[1]; // public | protected | undefined
      const isStatic = Boolean(match[2]);
      const isAsync = Boolean(match[3]);
      const name = match[5];
      const parameters = (match[6] ?? '').trim();
      const returnType = (match[7] ?? 'void').trim();

      if (!name || SKIP_NAMES.has(name)) continue;
      // Only include public/explicitly public or unspecified access (default = public in TS)
      if (accessibility === 'protected') continue;

      results.push({
        name,
        parameters,
        returnType,
        isPublic: true,
        isStatic,
        isAsync,
      });
    }
    return results;
  }

  private extractTypes(content: string): TypeAlias[] {
    const results: TypeAlias[] = [];
    EXPORT_TYPE_RE.lastIndex = 0;

    let match: RegExpExecArray | null;
    while ((match = EXPORT_TYPE_RE.exec(content)) !== null) {
      const keyword = match[1]; // 'interface' | 'type'
      const name = match[2];
      if (name) {
        results.push({
          name,
          definition: '',
          isInterface: keyword === 'interface',
        });
      }
    }
    return results;
  }

  private extractConstants(content: string): ConstantSignature[] {
    const results: ConstantSignature[] = [];
    EXPORT_CONST_RE.lastIndex = 0;

    let match: RegExpExecArray | null;
    while ((match = EXPORT_CONST_RE.exec(content)) !== null) {
      const name = match[1];
      const typeAnnotation = match[2]?.trim();
      if (name) {
        results.push({ name, typeAnnotation });
      }
    }
    return results;
  }

  /**
   * Scan for methods defined inside object literals passed to call expressions.
   * Handles patterns like:
   *   Meteor.methods({ login(params) { ... } })
   *   Router.get('/path', { handler(req, res) { ... } })
   *
   * Each discovered method is returned as a FunctionSignature with
   * isExported: false (unlisted in module exports but visible to search_symbol).
   * The `name` is stored as "callee.methodName" for disambiguation.
   */
  private extractObjectLiteralMethods(content: string): FunctionSignature[] {
    const results: FunctionSignature[] = [];
    OBJECT_LITERAL_CALL_RE.lastIndex = 0;

    let callMatch: RegExpExecArray | null;
    while ((callMatch = OBJECT_LITERAL_CALL_RE.exec(content)) !== null) {
      const callee = callMatch[1]; // e.g. "Meteor.methods"
      // Find the balanced object body starting at position of `{`
      const braceStart = callMatch.index + callMatch[0].length - 1;
      const objectBody = this.findClassBody(content, braceStart); // reuse balanced-brace finder

      OBJ_METHOD_RE.lastIndex = 0;
      let methodMatch: RegExpExecArray | null;
      while ((methodMatch = OBJ_METHOD_RE.exec(objectBody)) !== null) {
        const methodName = methodMatch[1];
        const parameters = (methodMatch[2] ?? '').trim();
        const returnType = (methodMatch[3] ?? 'void').trim();
        if (methodName && methodName !== 'if' && methodName !== 'for') {
          results.push({
            name: `${callee}.${methodName}`,
            parameters,
            returnType,
            isExported: false,
            isAsync: false,
          });
          // Also register the bare method name for direct lookup
          results.push({
            name: methodName,
            parameters,
            returnType,
            isExported: false,
            isAsync: false,
          });
        }
      }
    }
    return results;
  }
}
