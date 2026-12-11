export interface RestoreOptions {
  from: string;
  databaseUrl: string;
  force: boolean;
  createAccounts: boolean;
  uploadAttachments: boolean;
  allowNonEmptyBucket: boolean;
  supabase: { url: string; key: string } | null;
}
export function parseDatabaseUrl(value: string): URL;
export function describeTarget(databaseUrl: string): string;
export function checkServiceKey(value: string | undefined): string;
export function databaseProjectRef(databaseUrl: string): string | null;
export function serviceOrigin(value: string): string;
export function parseRestoreArgs(
  argv: string[],
  env: Record<string, string | undefined>,
): RestoreOptions;
