/** Provider categories supported by Core. Task execution does not expose model/profile configuration. */
export type ProviderKind = "agent" | "speech-to-text" | "text-to-speech" | "assistant" | "translation" | "tasks" | "task-executor" | "conversation-history" | "agent-sessions" | "storage-maintenance";
export type ProviderDescriptor = {
  appId: string; displayName: string; kind: ProviderKind; key: string;
  version: number | null; capabilities: string[]; url: string | null; available: boolean;
  /** Declared browser surfaces for resolving assistant handoffs; absent on older Core versions. */
  uiSurfaces?: Array<{ endpoint: string | null; path: string; url: string | null;
    kind?: "panel" | "navigation" | "entrypoint"; panelId?: string | null }> | null;
  /** Opaque Core installation identity; compare for equality, never parse. */
  installationId?: string | null;
  /** Opaque provider-owned ID, scoped to this installation, kind and declared key. */
  implementationId?: string | null;
  implementationName?: string | null;
};
export type ProviderSelection = Pick<ProviderDescriptor, "appId" | "key" | "installationId" | "implementationId">;
export type ProviderImplementation = { id: string; displayName: string; available: boolean };
export type ProviderImplementationSnapshot = { revision: number; implementations: ProviderImplementation[] };
export type AppPermissionState = { required: string[]; optional: string[]; granted: string[]; reviewAvailable?: boolean; unsupportedRequired?: string[]; status?: string };
export type ProviderInvocation = { callerAppId: string; callerInstallation: string; userId: string | null; hostRole: string | null; kind: ProviderKind; key: string; implementationId?: string | null };
/** Core-mediated v2 invocations carry the original principal; direct clients have no app identity. */
export type MediatedProviderInvocation = {
  /** Present for exact session.workflow requests under retained admitted agent authority. */
  agentExecution?: import("./agent.js").AgentExecutionReference;
  taskWorkflow?: TaskWorkflowBinding;
  version: 2; callerAppId: string | null; callerInstallation: string | null; userId: string; hostRole: string;
  principalId: string; kind: ProviderKind; key: string; implementationId?: string | null; operation: string; resourceIds: string[];
  taskDispatch?: TaskDispatchRef | null;
  taskDelegation?: { dispatch: TaskDispatchRef; taskRef: import("./tasks.js").TaskRef; executionId: string | null } | null;
  export?: { grantId: string; revision: string; ownerUserId: string; provider: import("./agent-sessions.js").ProviderRef; conversationIds: string[] | null } | null;
};
/** The provider computes these values from the actual incoming request, never from unverified claims. */
export type MediatedProviderRequest = { operation: string; method: string; path: string; body: Uint8Array | string };
export type SpeechResult = { text: string; language?: string | null };
export type SpeechCapabilities = { version: 1; mediaTypes: string[]; maxBytes: number; maxDurationSeconds: number; backend: string; ready: boolean };
export type TextToSpeechCapabilities = {
  version: 1; mediaTypes: string[]; maxCharacters: number; backend: string; ready: boolean;
  supportsTranslation?: boolean;
  /** When omitted by a translation-capable provider, there is no advertised language restriction. */
  targetLanguages?: string[];
};
export type SpeechSynthesisRequest = { text: string; targetLanguage?: string };
export type SpeechLanguagePreferences = { preferredLanguage?: string | null; autoTranslateReadAloud?: boolean };
export type TranslationRequest = { text: string; targetLanguage: string; sourceLanguage?: string; format?: "text" | "markdown" };
export type TranslationResult = { text: string; targetLanguage: string; sourceLanguage: string };
export type TranslationCapabilities = { version: 1; formats: string[]; maxCharacters: number; maxSegmentCharacters: number; maxBytes: number; maxOutputBytes: number; timeoutSeconds: number; backend: string; ready: boolean; reason?: string };

/** Errors retain Core/provider codes so consumers can distinguish denial from unavailable service. */
export class ProviderError extends Error {
  constructor(public readonly code: string, message: string, public readonly status: number) { super(message); }
}

// Keep the language-tag grammar and casing aligned with the .NET SDK's LanguageTag.cs.
const languageTag = /^([a-z]{2,3}(?:-[a-z]{3}){0,3}|[a-z]{4,8})(-[a-z]{4})?(-(?:[a-z]{2}|[0-9]{3}))?((?:-(?:[a-z0-9]{5,8}|[0-9][a-z0-9]{3}))*)((?:-[0-9a-wy-z](?:-[a-z0-9]{2,8})+)*)(-x(?:-[a-z0-9]{1,8})+)?$/;

/** @internal Shared language-tag validation for provider client and transport. */
export function normalizeLanguageTag(value: unknown): { tag: string; withoutRegion: string } | undefined {
  if (typeof value !== "string") return undefined;
  // Match .NET's Unicode whitespace trimming, which retains a BOM for validation to reject.
  const tag = value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
  if (tag.length > 63 || !/^[A-Za-z0-9-]+$/.test(tag)) return undefined;
  const match = languageTag.exec(tag.toLowerCase());
  if (!match) return undefined;

  const [, language = "", script = "", region = "", variants = "", extensions = "", privateUse = ""] = match;
  const variantTags = variants.split("-").slice(1);
  const extensionKeys = extensions.split("-").filter(part => part.length === 1);
  if (new Set(variantTags).size !== variantTags.length || new Set(extensionKeys).size !== extensionKeys.length)
    return undefined;

  const prefix = script ? language + "-" + script[1]!.toUpperCase() + script.slice(2) : language;
  const suffix = variants + extensions + privateUse;
  return { tag: prefix + region.toUpperCase() + suffix, withoutRegion: prefix + suffix };
}

/** Resolve the language once for playback using the selected implementation's capabilities. */
export function resolveSpeechTargetLanguage(
  requested: string | undefined,
  preferences: SpeechLanguagePreferences | undefined,
  capabilities: Pick<TextToSpeechCapabilities, "supportsTranslation" | "targetLanguages">,
): string | undefined {
  const explicit = requested !== undefined;
  const preferred = preferences?.autoTranslateReadAloud === true ? preferences.preferredLanguage : undefined;
  const language = normalizeLanguageTag(explicit ? requested : preferred);
  if (!language) {
    if (explicit) throw new ProviderError("speech_target_language_invalid", "Provide a valid target language tag.", 400);
    return undefined;
  }

  const targets = capabilities.targetLanguages;
  if (capabilities.supportsTranslation === true && (targets == null ||
      Array.isArray(targets) && targets.some(target => {
        const advertised = normalizeLanguageTag(target)?.tag;
        return advertised === language.tag || advertised === language.withoutRegion;
      }))) return language.tag;
  if (explicit)
    throw new ProviderError("speech_target_language_unsupported", "The selected speech provider does not support this target language.", 400);
  return undefined;
}

/** Non-secret receipt reference. Only its reviewed source and executor installations can use it. */
export type TaskDispatchRef = { userId: string; principalId: string; requestId: string };
export type TaskDispatchScope = { taskRef: import("./tasks.js").TaskRef; executor: import("./tasks.js").TaskProviderRef;
  inputRevision: number; inputHash: string; selection: import("./tasks.js").TaskSelection | null; executionId: string | null; workspaceId?: string | null; executionHash?: string | null };
export type TaskDispatchRequest = { dispatch: TaskDispatchRef; executor: import("./tasks.js").TaskProviderRef;
  operation: "options" | "get" | "accept" | "cancel"; executionId?: string; input?: import("./tasks.js").TaskExecutionInput; requestId?: string };

/** Executor-only access to the workspace already selected by an immutable task attempt. */
export type TaskSourceReference = { rootDispatch: TaskDispatchRef; contextId: string; contextRevision: number; workspaceId: string };
export type TaskWorkspaceRequest = {
  dispatch: TaskDispatchRef; executionId: string; sessionId: string; leaseId: string;
  kind: "observe" | "attach" | "lease" | "activity" | "associate_history" | "history_observe";
  source?: TaskSourceReference; taskRef?: import("./tasks.js").TaskRef;
  requestId?: string; expectedRevision?: number; title?: string; navigationPath?: string;
  activity?: { status: string; leaseId: string; stopped?: boolean; title?: string; sequence?: number };
};

/** Exact current coordinator identity, constructed by Core rather than a model argument. */
export type TaskWorkflowBinding = {
  rootDispatch: TaskDispatchRef; rootTaskRef: import("./tasks.js").TaskRef;
  parentTaskRef: import("./tasks.js").TaskRef; parentExecutionId: string;
  coordinatorEpoch: number; rootGeneration: number;
};
export type TaskWorkflowRequest = Omit<TaskWorkflowBinding, "rootTaskRef"> & {
  requestId: string; operation: "create_child" | "edit" | "read" | "action" | "observe" | "bind_session" | "prepare_source" | "bind_source" | "observe_source";
  payload: Record<string, unknown>;
};

/** Core-mediated storage-maintenance v1 request and result shapes for an owning app. */
export type StorageCleanupMode = "cache" | "recoverable" | "optional";
export type StorageCleanupPreviewRequest = { installationId: string; groupId: string; mode: StorageCleanupMode };
export type StorageCleanupApplyRequest = StorageCleanupPreviewRequest & { planDigest: string; requestId: string };
export type StorageCleanupPreview = { groupId: string; planDigest: string; eligibleBytes: number; eligibleFiles: number };
export type StorageCleanupResult = { groupId: string; requestId: string; removedBytes: number; removedFiles: number; skippedFiles: number };

export type { StorageMaintenancePolicy, StorageMaintenanceTrigger, StoragePolicyCandidate, StoragePolicyObservation,
  StoragePolicyApplyRequest, StoragePolicyPreviewRequest, StoragePolicyPreview } from "./storage-policy.js";
export { isStorageMaintenancePolicy, selectStoragePolicyCandidates } from "./storage-policy.js";
