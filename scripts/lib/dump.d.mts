export interface SqlClient {
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
}
export type Row = Record<string, unknown>;
export const FORMAT_VERSION: number;
export function exportTable(client: SqlClient, table: string): Promise<Row[]>;
export function repairLegacyDate(value: unknown): unknown;
export function importTables(
  client: SqlClient,
  load: (table: string) => Row[] | null,
  report?: (table: string, count: number | null, dropped?: string[]) => void,
): Promise<number>;
