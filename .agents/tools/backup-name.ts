// Completed backup names written by backup-app.mjs (current .sqlite.gz and legacy .sqlite).
// Dependency-free so both Node ops scripts and the server bundle can share it.
export const backupName =
  /^agent-interface-\d{4}-\d{2}-\d{2}T[\d.-]+Z-[a-f0-9-]{36}\.sqlite(\.gz)?$/;

export function isCompletedBackupName(name: string): boolean {
  return backupName.test(name);
}
