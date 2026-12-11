/**
 * The export and import halves of backup/restore, taking any client with a
 * `query(sql, params)` method so the tests run this code and not a copy of it.
 *
 * Postgres does the serialising and parsing, not the driver. `pg` turns a
 * `date` into a JavaScript Date at LOCAL midnight, so on an India-time laptop
 * 12 January was written as 2026-01-11T18:30Z and restored as 11 January.
 */
import { TABLES } from './tables.mjs';

export const FORMAT_VERSION = 2;

export async function exportTable(client, table) {
  const { rows } = await client.query(
    `select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb)::text as rows from ${table} t`,
  );
  return JSON.parse(rows[0].rows);
}

/**
 * Format 1 wrote a `date` as the instant of local midnight on the backup
 * machine. Rounding to the nearest UTC midnight recovers the day for any
 * offset from UTC-12 to just under UTC+12.
 */
export function repairLegacyDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return value;
  return new Date(Date.parse(value) + 12 * 3600 * 1000).toISOString().slice(0, 10);
}

async function columnInfo(client) {
  const { rows } = await client.query(
    `select table_name, column_name, data_type, identity_generation
       from information_schema.columns
      where table_schema = 'public'`,
  );
  const all = new Map();
  const dates = new Map();
  const identity = new Map();
  const add = (map, table, column) => map.set(table, [...(map.get(table) ?? []), column]);
  for (const row of rows) {
    add(all, row.table_name, row.column_name);
    if (row.data_type === 'date') add(dates, row.table_name, row.column_name);
    if (row.identity_generation === 'ALWAYS') add(identity, row.table_name, row.column_name);
  }
  return { all, dates, identity };
}

/**
 * Replaces the contents of every backed-up table, in one transaction.
 * `load(table)` returns that table's rows, or null if the backup has no file.
 */
export async function importTables(client, load, report = () => {}) {
  const { all, dates, identity } = await columnInfo(client);
  let restored = 0;

  await client.query('begin');
  try {
    // A restore writes rows as they were; triggers (0023 stamps a term, for one)
    // would rewrite them. Foreign keys still apply, and a rollback re-enables.
    for (const table of TABLES) await client.query(`alter table ${table} disable trigger user`);

    // Children first, so foreign keys never block the clear.
    for (const table of [...TABLES].reverse()) {
      await client.query(`delete from ${table}`);
    }

    for (const table of TABLES) {
      let rows = await load(table);
      if (rows === null) {
        report(table, null);
        continue;
      }

      for (const row of rows) {
        for (const column of dates.get(table) ?? []) {
          // An absent column must stay absent, so the target's default applies.
          if (column in row) row[column] = repairLegacyDate(row[column]);
        }
      }

      // Migration 0037 deleted these and now rejects them.
      if (table === 'teacher_ai_keys') rows = rows.filter((row) => row.provider === 'groq');

      if (rows.length > 0) {
        // Columns both sides know: one added since keeps its default, one dropped is reported.
        const known = new Set(all.get(table));
        const dropped = Object.keys(rows[0]).filter((c) => !known.has(c));
        if (dropped.length > 0) report(table, rows.length, dropped);
        const columns = Object.keys(rows[0])
          .filter((c) => known.has(c))
          .map((c) => `"${c.replaceAll('"', '""')}"`)
          .join(', ');
        // `audit_events.id` is GENERATED ALWAYS; Postgres rejects the clause on other tables.
        const overriding = identity.has(table) ? ' overriding system value' : '';
        for (let i = 0; i < rows.length; i += 200) {
          await client.query(
            `insert into ${table} (${columns})${overriding}
             select ${columns} from jsonb_populate_recordset(null::${table}, $1::jsonb)`,
            [JSON.stringify(rows.slice(i, i + 200))],
          );
        }
      }

      restored += rows.length;
      report(table, rows.length);
    }

    // Otherwise the first write after a recovery collides with a restored id.
    // `setval` rather than ALTER, which would need ownership of the table.
    for (const [table, columns] of identity) {
      if (!TABLES.includes(table)) continue;
      for (const column of columns) {
        await client.query(
          `select setval(
             pg_get_serial_sequence($1, $2),
             (select coalesce(max("${column}"), 0) + 1 from ${table}),
             false
           )`,
          [table, column],
        );
      }
    }

    for (const table of TABLES) await client.query(`alter table ${table} enable trigger user`);

    await client.query('commit');
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  }
  return restored;
}
