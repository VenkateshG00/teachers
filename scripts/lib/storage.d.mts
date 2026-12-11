export interface ObjectRow {
  storage_path: string;
  content_type?: string;
}
export interface ObjectFailure {
  path: string;
  reason: string;
}
interface Target {
  url: string;
  key: string;
  fetch?: typeof fetch;
}
export function isSafeObjectPath(path: unknown): boolean;
export function parseAcceptMissing(argv: string[]): Set<string>;
export function applyAccepted(
  failed: ObjectFailure[],
  names: Set<string>,
): { accepted: ObjectFailure[]; failed: ObjectFailure[]; unused: string[] };
export function downloadObjects(
  options: Target & { rows: ObjectRow[]; dir: string },
): Promise<{ downloaded: string[]; failed: ObjectFailure[] }>;
export function bucketIsEmpty(options: Target): Promise<boolean>;
export function uploadObjects(
  options: Target & { rows: ObjectRow[]; dir: string },
): Promise<{ uploaded: string[]; existing: string[]; failed: ObjectFailure[] }>;
