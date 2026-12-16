import { SessionStorageError, type SessionRecord, type SessionStore } from "./store.js";

/** Read-only summaries. The store filters owners before validating journals. */
export class SessionListReader {
  constructor(
    private readonly store: Pick<SessionStore, "listRecords" | "readProviderExecution" | "recoveryIssueFor">,
    private readonly isRemoving: (id: string) => boolean,
    private readonly hasProviderState: (id: string) => boolean,
    private readonly executionMode?: SessionRecord["executionMode"],
  ) {}

  async list(owner?: string): Promise<SessionRecord[]> {
    const records = (await this.store.listRecords(owner)).filter(record => !record.handoffPending && !this.isRemoving(record.id));
    // On a cold read the start outbox can be newer than the conversation checkpoint.
    const cold = records.filter(record => record.selection && record.sourceAdmission && !record.storageRecovery && !this.hasProviderState(record.id));
    await Promise.all(cold.map(async record => {
      try { record.providerExecution = await this.store.readProviderExecution(record.id) ?? record.providerExecution; }
      catch (error) { if (!(error instanceof SessionStorageError)) throw error; }
    }));

    // A removal can be accepted while a different conversation's outbox is in flight.
    const result: SessionRecord[] = [];
    for (const record of records) {
      const summary = this.project(record);
      if (summary) result.push(summary);
    }
    return result;
  }

  project(record: SessionRecord): SessionRecord | null {
    if (this.isRemoving(record.id)) return null;
    const issue = this.store.recoveryIssueFor(record.id);
    if (this.executionMode === undefined && !issue) return record;
    return { ...record, ...(this.executionMode === undefined ? {} : { executionMode: this.executionMode }),
      ...(issue ? { storageRecovery: { state: "required" as const, ...issue } } : {}) };
  }
}
