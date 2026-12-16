import type { CoreApp, CoreBackup, CoreBackupCoverage } from "./types";

export function backupCoverageLabel(coverage?: CoreBackupCoverage | null) {
  if (coverage?.mode === "groups") return ["Unclassified primary data", ...(coverage.groups ?? []).filter(g => g.backup === "include").map(g => g.id)].join(", ");
  return coverage?.mode === "settings-only" ? `Settings only (${coverage.files.join(", ")})` : "Primary data";
}

export function backupRestoreDescription(app: CoreApp, backup: CoreBackup) {
  const path = backup.coverage?.files.join(", ");
  const effect = backup.coverage?.mode === "settings-only"
    ? backup.fileCount === 0 ? `Remove ${path} if present to restore its previous absence.` : `Replace only ${path}.`
    : backup.coverage?.mode === "groups" ? `Restore the included groups and unclassified primary data. Preserve excluded directories.`
    : app.backupCoverage?.mode === "groups" ? "Restore primary data using the installed layout and preserve surviving excluded groups."
    : "Replace the app’s entire primary data directory.";
  const checkpoint = app.backupCoverage?.mode === "settings-only"
    ? `The pre-restore backup covers only ${app.backupCoverage.files.join(", ")}.`
    : "Core creates a pre-restore backup first.";
  return `${app.displayName} · ${backup.backupId}. ${effect} ${checkpoint}`;
}
