import type { ProviderEngine } from "@hosty/agent-provider-runtime";
import { CodexConnections, codexCapabilities, codexSettings } from "./connections.js";

import { startRetainedCacheMigration } from "./connections/retained-cache-migration.js";
import { codexDiscoveryCleanup } from "./connections/discovery-cleanup.js";
import { codexMarketplaceCleanup } from "./connections/marketplace-cleanup.js";
import { legacyProcessesDrained } from "./connections/legacy-processes.js";
import { openSpeech } from "./speech.js";

export const codexEngine: ProviderEngine<CodexConnections> = {
  openInterfaces: openSpeech,
  storageMaintenance: {
    runtimeName: "codex-provider",
    legacyDrained: legacyProcessesDrained,
    nativeContext: true,
    groups: (connections, context) => ({
      "codex-discovery": codexDiscoveryCleanup(connections, context),
      "codex-marketplace": codexMarketplaceCleanup(connections, context),
    }),
  },
  startRetainedStorage: startRetainedCacheMigration,
  managedNativeScopes: true,
  workspaceConnectorRouting: true,
  capabilities: codexCapabilities,
  gitSkillWorkflowTimeoutMs: 240_000,
  settings: codexSettings,
  createConnections: ({ data, cache, secrets }) => new CodexConnections(data, cache, secrets, "native"),
};
