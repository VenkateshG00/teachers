import type { SqlClient } from './dump.mjs';
export interface Account {
  id: string;
  email: string | null;
  emailConfirmed: boolean;
}
export function exportAccounts(client: SqlClient): Promise<Account[]>;
export function createAccounts(options: {
  accounts: Account[];
  url: string;
  key: string;
  fetch?: typeof fetch;
  onAttempt?: () => void;
}): Promise<{ created: string[]; existing: string[]; failed: { id: string; reason: string }[] }>;
