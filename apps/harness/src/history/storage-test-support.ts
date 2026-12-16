import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export function withHistoryDatabase<T>(root: string, run: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path.join(root, "history.sqlite"));
  try { return run(db); } finally { db.close(); }
}

export function corruptFirstEntry(root: string, conversation: string): void {
  withHistoryDatabase(root, db => {
    const changed = db.prepare("UPDATE history_entries SET body = ? WHERE conversation = ? AND id = 'event-1'").run("{damaged", conversation);
    if (changed.changes !== 1) throw new Error("Missing test entry");
  });
}
