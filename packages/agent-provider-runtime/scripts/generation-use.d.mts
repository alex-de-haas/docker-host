import type { DatabaseSync } from "node:sqlite";
export function withOtherGenerationsDrained(generation: string, action: () => Promise<void>): Promise<boolean>;
export function lockGenerationStore(store: string, timeoutMs?: number): Promise<() => Promise<void>>;
export function takeUnusedGeneration(directory: string): DatabaseSync | undefined;
