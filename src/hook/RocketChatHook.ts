/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { GeminiCliHook, type GeminiCliHookOptions } from './GeminiCliHook.js';

/**
 * Maps query keywords to the most relevant Rocket.Chat entry files.
 * When the user asks a question with no file references, the hook uses
 * these to pick the right BFS starting point automatically.
 *
 * Order matters — first match wins.
 * All paths are relative to the repo root and have been verified against
 * Rocket.Chat @ main (2025-03).
 */
const RC_SUBSYSTEM_MAP: Array<{
  keywords: string[];
  entries: string[];
}> = [
  {
    keywords: ['federation', 'matrix', 'bridge', 'element', 'homeserver'],
    entries: ['apps/meteor/server/services/federation'],
  },
  {
    // Server-side DDP streamer & publication system.
    // streamer.module.ts is the actual _publish() handler that processes
    // DDP 'sub' messages; Notifications.ts is the Meteor.publish bridge.
    // Do NOT seed from client/lib/streamer/ddp.ts — that is a schema parser.
    keywords: ['ddp', 'subscription', 'publish', 'livedata', 'streamer', 'websocket', 'realtime'],
    entries: [
      'apps/meteor/server/modules/streamer/streamer.module.ts',
      'apps/meteor/app/notifications/server/lib/Notifications.ts',
      'apps/meteor/server/publications/subscription/index.ts',
    ],
  },
  {
    keywords: ['ldap', 'saml', 'oauth', 'login', '2fa', 'totp', 'password', 'authentication'],
    entries: [
      // configuration/ldap.ts is the true entry: Accounts.registerLoginHandler('ldap', ...)
      // Missing this caused Gemini to describe manager logic but not the entry point.
      'apps/meteor/server/configuration/ldap.ts',
      'apps/meteor/app/authentication/server/index.ts',
      'apps/meteor/server/services/ldap/service.ts',
    ],
  },
  {
    keywords: ['room', 'channel', 'message', 'thread', 'dm', 'direct', 'inbox', 'sendmessage'],
    entries: [
      'apps/meteor/server/services/room/service.ts',
      'apps/meteor/app/lib/server/functions/sendMessage.ts',
    ],
  },
  {
    keywords: ['livechat', 'omnichannel', 'visitor', 'agent', 'queue'],
    entries: [
      'packages/livechat/src/entry.ts',
      'apps/meteor/server/services/omnichannel/service.ts',
      // AutoSelection.ts is in the routing/ dir — dynamically imported, never statically
      // reachable from queue.ts or service.ts, so BFS won't find it without explicit seeding.
      'apps/meteor/app/livechat/server/lib/routing/AutoSelection.ts',
    ],
  },
  {
    keywords: ['admin', 'permission', 'role', 'setting', 'configuration', 'license'],
    entries: [
      'apps/meteor/client/views/admin',
      'apps/meteor/server/settings',
    ],
  },
  {
    keywords: ['apps', 'marketplace', 'integration', 'app-engine', 'plugin'],
    entries: ['apps/meteor/server/services/apps'],
  },
  {
    keywords: ['upload', 'file', 'attachment', 'gridfs', 's3', 'blob'],
    entries: ['apps/meteor/app/file-upload/server'],
  },
  {
    keywords: ['push', 'notification', 'email', 'alert', 'presence'],
    entries: [
      'apps/meteor/server/modules/notifications/notifications.module.ts',
      'apps/meteor/server/lib/pushConfig.ts',
    ],
  },
  {
    keywords: ['mongo', 'collection', 'model', 'database', 'raw', 'cursor', 'aggregate'],
    entries: ['packages/models/src/index.ts'],
  },
  {
    keywords: ['ui', 'component', 'react', 'blaze', 'template', 'render', 'fuselage'],
    entries: ['apps/meteor/client/main.ts'],
  },
  {
    // catch-all: general Rocket.Chat questions
    keywords: ['meteor', 'rocketchat', 'server', 'startup', 'boot'],
    entries: [
      'apps/meteor/server/main.ts',
      'apps/meteor/client/main.ts',
    ],
  },
];

/**
 * Rocket.Chat-specific Gemini CLI BeforeModel hook.
 *
 * Extends GeminiCliHook with automatic entry-file detection: when the user's
 * message contains no explicit file paths, this hook matches query text against
 * known Rocket.Chat subsystem keywords and picks the right BFS entry files.
 *
 * Usage (in gemini.tsx or settings):
 *   const hook = new RocketChatHook({ repoRoot: '/path/to/Rocket.Chat' });
 *   await hook.initialize();
 *   config.getHookSystem()?.registerProgrammaticBeforeModelHook(hook.handler);
 */
export class RocketChatHook extends GeminiCliHook {
  private readonly rcRepoRoot: string;

  constructor(opts: GeminiCliHookOptions = {}) {
    super({
      domain: 'rocket-chat',
      tokenBudget: 28000,
      maxOutwardDepth: 1,
      maxTotalFiles: 80,
      ...opts,
    });
    this.rcRepoRoot = opts.repoRoot ?? process.cwd();
  }

  /**
   * Override: detect BFS entry files from free-text query when the user's
   * message contained no explicit file path references.
   * Returns [] if no keyword match (hook becomes a no-op — safe fail-open).
   *
   * Uses word-boundary matching so 'channel' does not match 'omnichannel',
   * 'room' does not match 'roomba', etc.
   */
  protected override detectFallbackEntries(query: string): string[] {
    const q = query.toLowerCase();
    // Pre-tokenise into words for fast membership check.
    // Fall back to regex for multi-word keywords (e.g. 'app-engine').
    const words = new Set(q.split(/[^a-z0-9]+/).filter(Boolean));

    for (const { keywords, entries } of RC_SUBSYSTEM_MAP) {
      if (keywords.some((kw) => words.has(kw) || (kw.includes('-') && q.includes(kw)))) {
        const resolved = entries
          .map((e) => join(this.rcRepoRoot, e).replace(/\\/g, '/'))
          .filter(existsSync);
        if (resolved.length > 0) {
          process.stderr.write(
            `[rc-context] Matched subsystem from query keywords. Entry: ${resolved[0]}\n`,
          );
          return resolved;
        }
      }
    }
    return [];
  }
}
