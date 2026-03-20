/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { IntentClassifier } from '../intent/IntentClassifier.js';
import type { UserIntent } from '../types.js';

export interface PromptRoutingPolicy {
  tokenBudget: number;
  maxOutwardDepth: number;
  maxTotalFiles: number;
  preferSummaryMode?: boolean;
  includeTestFiles?: boolean;
}

export interface PromptRouteDecision {
  intent: UserIntent;
  subsystem: string;
  entryHints: string[];
  policy: PromptRoutingPolicy;
}

interface SubsystemRule {
  subsystem: string;
  keywords: string[];
  entries: string[];
}

const BASE_POLICY: PromptRoutingPolicy = {
  tokenBudget: 28000,
  maxOutwardDepth: 1,
  maxTotalFiles: 80,
};

export const RC_SUBSYSTEM_MAP: SubsystemRule[] = [
  {
    subsystem: 'federation',
    keywords: ['federation', 'matrix', 'bridge', 'element', 'homeserver'],
    entries: ['apps/meteor/server/services/federation'],
  },
  {
    subsystem: 'ddp',
    keywords: ['ddp', 'subscription', 'publish', 'livedata', 'streamer', 'websocket', 'realtime'],
    entries: [
      'apps/meteor/server/modules/streamer/streamer.module.ts',
      'apps/meteor/app/notifications/server/lib/Notifications.ts',
      'apps/meteor/server/publications/subscription/index.ts',
    ],
  },
  {
    subsystem: 'authentication',
    keywords: ['ldap', 'saml', 'oauth', 'login', '2fa', 'totp', 'password', 'authentication', 'auth'],
    entries: [
      // Use substantial files instead of empty barrel export
      'apps/meteor/app/authentication/server/hooks/login.ts',
      'apps/meteor/server/lib/ldap/Manager.ts',
      'apps/meteor/server/services/ldap/service.ts',
      'apps/meteor/server/configuration/ldap.ts',
    ],
  },
  {
    subsystem: 'rooms',
    keywords: ['room', 'channel', 'message', 'thread', 'dm', 'direct', 'inbox', 'sendmessage', 'chat room', 'room management'],
    entries: [
      'apps/meteor/server/services/room/service.ts',
      'apps/meteor/app/lib/server/functions/sendMessage.ts',
      'apps/meteor/app/api/server/v1/rooms.ts',
      'apps/meteor/app/api/server/v1/channels.ts',
    ],
  },
  {
    subsystem: 'push',
    keywords: ['push notification', 'push message', 'mobile push', 'notification delivery', 'fcm', 'apns'],
    entries: [
      'apps/meteor/server/lib/pushConfig.ts',
      'apps/meteor/app/api/server/v1/push.ts',
      'apps/meteor/app/push-notifications/server/index.ts',
    ],
  },
  {
    subsystem: 'livechat',
    keywords: ['livechat', 'omnichannel', 'visitor', 'agent', 'queue'],
    entries: [
      'packages/livechat/src/entry.ts',
      'apps/meteor/server/services/omnichannel/service.ts',
      'apps/meteor/app/livechat/server/lib/routing/AutoSelection.ts',
    ],
  },
  {
    subsystem: 'admin',
    keywords: ['admin', 'permission', 'role', 'setting', 'configuration', 'license'],
    entries: [
      'apps/meteor/client/views/admin',
      'apps/meteor/server/settings',
    ],
  },
  {
    subsystem: 'apps-engine',
    keywords: ['apps', 'marketplace', 'integration', 'app-engine', 'plugin'],
    entries: ['apps/meteor/server/services/apps'],
  },
  {
    subsystem: 'uploads',
    keywords: ['upload', 'file', 'attachment', 'gridfs', 's3', 'blob'],
    entries: ['apps/meteor/app/file-upload/server'],
  },
  {
    subsystem: 'notifications',
    keywords: ['push', 'notification', 'email', 'alert', 'presence'],
    entries: [
      'apps/meteor/server/modules/notifications/notifications.module.ts',
      'apps/meteor/server/lib/pushConfig.ts',
    ],
  },
  {
    subsystem: 'models',
    keywords: ['mongo', 'collection', 'model', 'database', 'raw', 'cursor', 'aggregate'],
    entries: ['packages/models/src/index.ts'],
  },
  {
    subsystem: 'client-ui',
    keywords: ['ui', 'component', 'react', 'blaze', 'template', 'render', 'fuselage'],
    entries: ['apps/meteor/client/main.ts'],
  },
  {
    subsystem: 'core',
    keywords: ['meteor', 'rocketchat', 'server', 'startup', 'boot'],
    entries: [
      'apps/meteor/server/main.ts',
      'apps/meteor/client/main.ts',
    ],
  },
];

export class PromptRouter {
  private readonly intentClassifier = new IntentClassifier();

  route(query: string): PromptRouteDecision {
    const intent = this.intentClassifier.classify(query);
    const rule = this.matchSubsystem(query) ?? RC_SUBSYSTEM_MAP[RC_SUBSYSTEM_MAP.length - 1]!;
    return {
      intent,
      subsystem: rule.subsystem,
      entryHints: rule.entries,
      policy: this.computePolicy(intent, rule.subsystem),
    };
  }

  private matchSubsystem(query: string): SubsystemRule | undefined {
    const q = query.toLowerCase();
    const words = new Set(q.split(/[^a-z0-9]+/).filter(Boolean));

    return RC_SUBSYSTEM_MAP.find(({ keywords }) =>
      keywords.some((kw) => {
        // Single-token keywords are matched by token set for precision.
        if (!kw.includes(' ') && !kw.includes('-')) {
          return words.has(kw);
        }
        // Phrase and hyphenated keywords are matched via substring.
        return q.includes(kw);
      }),
    );
  }

  private computePolicy(intent: UserIntent, subsystem: string): PromptRoutingPolicy {
    const policy: PromptRoutingPolicy = { ...BASE_POLICY };

    switch (intent) {
      case 'debugging':
      case 'refactoring':
        policy.tokenBudget = 64000;
        policy.maxOutwardDepth = 2;
        policy.maxTotalFiles = 160;
        break;
      case 'feature':
        policy.tokenBudget = 48000;
        policy.maxOutwardDepth = 2;
        policy.maxTotalFiles = 120;
        break;
      case 'explanation':
        policy.tokenBudget = 20000;
        policy.maxOutwardDepth = 1;
        policy.maxTotalFiles = 60;
        policy.preferSummaryMode = true;
        break;
      case 'testing':
        policy.tokenBudget = 36000;
        policy.maxOutwardDepth = 2;
        policy.maxTotalFiles = 120;
        policy.includeTestFiles = true;
        break;
      case 'unknown':
      default:
        break;
    }

    // Subsystems with heavy dynamic wiring need a bit more context.
    if (subsystem === 'livechat' || subsystem === 'ddp' || subsystem === 'admin') {
      policy.tokenBudget = Math.max(policy.tokenBudget, 56000);
      policy.maxOutwardDepth = Math.max(policy.maxOutwardDepth, 2);
      policy.maxTotalFiles = Math.max(policy.maxTotalFiles, 140);
    }

    return policy;
  }
}
