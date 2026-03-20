/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { FileNode, ClassMethodSignature, CallGraph } from '../types.js';

const STUB_HEADER_COMMENT =
  '// Full source available in repository. Only exported signatures shown.';

/**
 * Generates signature-only stubs from a FileNode's exported symbols.
 * The stub replaces the full file content in the LLM context when the file
 * is within scope but the token budget is tight.
 *
 * When a CallGraph is provided (F8), each symbol gains optional inline
 * metadata comments (callers, side effects, complexity) for richer context.
 */
export class StubGenerator {
  /**
   * Generate a stub string for the given node and attach it to `node.stubContent`.
   * Returns the stub string.
   *
   * @param node      - FileNode to stub
   * @param callGraph - Optional call graph for F8 metadata annotations
   */
  generate(node: FileNode, callGraph?: CallGraph): string {
    const lines: string[] = [];
    const path = node.relativeFromRoot;

    lines.push(`// === STUB: ${path} ===`);
    lines.push(STUB_HEADER_COMMENT);

    const { functions, classes, types, constants } = node.exports;
    const hasExports =
      functions.length > 0 ||
      classes.length > 0 ||
      types.length > 0 ||
      constants.length > 0;

    if (!hasExports) {
      lines.push('// No exported symbols detected');
    } else {
      for (const fn of functions) {
        this.pushMetadataComments(lines, fn.name, node, callGraph);
        const asyncKw = fn.isAsync ? 'async ' : '';
        const sig = `export declare ${asyncKw}function ${fn.name}(${fn.parameters}): ${fn.returnType};`;
        lines.push(this.truncate(sig));
      }

      for (const cls of classes) {
        this.pushMetadataComments(lines, cls.name, node, callGraph);
        const abstractKw = cls.isAbstract ? 'abstract ' : '';
        const extendsPart = cls.extendsClass ? ` extends ${cls.extendsClass}` : '';
        const implementsPart =
          cls.implementsInterfaces.length > 0
            ? ` implements ${cls.implementsInterfaces.join(', ')}`
            : '';
        lines.push(
          `export declare ${abstractKw}class ${cls.name}${extendsPart}${implementsPart} {`,
        );
        for (const method of cls.methods) {
          lines.push(`  ${this.formatMethod(method)}`);
        }
        lines.push('}');
      }

      for (const type of types) {
        if (type.isInterface) {
          lines.push(`export interface ${type.name} {}`);
        } else {
          const def = type.definition ? ` = ${type.definition}` : '';
          lines.push(`export type ${type.name}${def};`);
        }
      }

      for (const constant of constants) {
        if (constant.typeAnnotation) {
          lines.push(
            this.truncate(`export declare const ${constant.name}: ${constant.typeAnnotation};`),
          );
        } else {
          lines.push(`export declare const ${constant.name};`);
        }
      }
    }

    lines.push(`// === END STUB: ${path} ===`);

    const stub = lines.join('\n');
    node.stubContent = stub;
    return stub;
  }

  /**
   * Emit up to 3 lines of F8 metadata comments before a symbol declaration.
   * Lines are conditionally emitted — no bloat when data is absent.
   */
  private pushMetadataComments(
    lines: string[],
    symbolName: string,
    node: FileNode,
    callGraph?: CallGraph,
  ): void {
    // Caller sites from call graph reverse lookup (max 3)
    if (callGraph) {
      const callers: string[] = [];
      for (const [, callNode] of callGraph.nodes) {
        for (const edge of callNode.calls) {
          if (
            edge.callee === symbolName &&
            edge.calleeFile === node.relativeFromRoot
          ) {
            const callerLabel = `${callNode.file}::${callNode.fnName}`;
            if (!callers.includes(callerLabel)) callers.push(callerLabel);
            if (callers.length >= 3) break;
          }
        }
        if (callers.length >= 3) break;
      }
      if (callers.length > 0) {
        lines.push(`// Used by: ${callers.join(', ')}`);
      }
    }

    // Side effects from CodeSummary (F3 + F8)
    if (node.codeSummary && node.codeSummary.sideEffects.length > 0) {
      lines.push(`// Side effects: ${node.codeSummary.sideEffects.join(', ')}`);
    }

    // Complexity hint — only emit for medium/high (F8)
    if (node.complexityHint && node.complexityHint.level !== 'low') {
      lines.push(
        `// Complexity: ${node.complexityHint.level} (${node.complexityHint.branches} branches)`,
      );
    }
  }

  private formatMethod(method: ClassMethodSignature): string {
    const staticKw = method.isStatic ? 'static ' : '';
    const asyncKw = method.isAsync ? 'async ' : '';
    const sig = `${staticKw}${asyncKw}${method.name}(${method.parameters}): ${method.returnType};`;
    return this.truncate(sig, 76); // 76 chars + 2-space indent = 78 total
  }

  /**
   * Truncate a string to maxLen chars, appending '...' if truncated.
   * Default limit is a comfortable line length for LLM context.
   */
  private truncate(line: string, maxLen = 120): string {
    if (line.length <= maxLen) return line;
    return line.slice(0, maxLen - 3) + '...';
  }
}
