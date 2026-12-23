/** Reserved as a unit by the app's configuration validator and the storage owner. */
export function modelsConfigStoragePaths(path: string): readonly string[] {
  const db = `${path}.sqlite`;
  return [path, db, `${db}-journal`, `${db}-wal`, `${db}-shm`, `${path}.v3.bak`, `${path}.lock`, `${path}.lock.recovery`];
}
