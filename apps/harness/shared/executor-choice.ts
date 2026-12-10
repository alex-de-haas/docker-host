/** Settings and final reply reviewed together for the next operator message. */
export interface ExecutorChoice {
  connectionId: string;
  expectedBinding: string;
  profileId: string | null;
  profileRevision?: number | null;
  model: string | null;
  reasoningEffort: string | null;
  replySeq: number;
  expectedRevision: number;
}
