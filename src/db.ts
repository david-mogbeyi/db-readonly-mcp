import { Pool, types, type CustomTypesConfig, type QueryArrayConfig } from 'pg';
import type { AppConfig } from './config.js';
import { wrapWithLimit } from './sqlGuard.js';

const { DATE, TIMESTAMP } = types.builtins;
const DATE_ARRAY = 1182;
const TIMESTAMP_ARRAY = 1115;
const TEXT_ARRAY = 1009 as number;

// These types carry no time zone. pg would read them in this machine's zone and
// JSON would then print them in UTC, which can move a date to the day before.
const typesWithRawDates: CustomTypesConfig = {
  getTypeParser(oid: number, format?: 'text' | 'binary') {
    if (oid === DATE || oid === TIMESTAMP) return (value: string) => value;
    if (oid === DATE_ARRAY || oid === TIMESTAMP_ARRAY) return types.getTypeParser(TEXT_ARRAY, format);
    return types.getTypeParser(oid, format);
  },
};

function logConnectionError(err: Error): void {
  console.error(`[db-readonly-mcp] database connection lost: ${err.message}`);
}

export function createReadonlyPool(config: AppConfig): Pool {
  const pool = new Pool({
    connectionString: config.databaseUrl,
    statement_timeout: config.statementTimeoutMs,
    max: 5,
    types: typesWithRawDates,
  });
  // Without a listener, a dropped idle connection would crash the process.
  pool.on('error', logConnectionError);
  return pool;
}

export interface ReadonlyResult {
  readonly rowCount: number;
  readonly truncated: boolean;
  readonly rows: ReadonlyArray<Record<string, unknown>>;
}

export async function runReadonlyQuery(pool: Pool, sql: string, limit: number): Promise<ReadonlyResult> {
  const client = await pool.connect();
  client.on('error', logConnectionError);
  let connectionError: Error | undefined;
  try {
    await client.query('BEGIN READ ONLY');
    // The extended protocol makes Postgres refuse more than one statement, so a
    // query cannot end the transaction. One extra row shows if any were left out.
    const query: QueryArrayConfig & { queryMode: 'extended' } = {
      text: wrapWithLimit(sql, limit + 1),
      queryMode: 'extended',
      rowMode: 'array',
    };
    const { fields, rows } = await client.query<unknown[]>(query);
    const names = uniqueColumnNames(fields.map((field) => field.name));
    const kept = rows.slice(0, limit);
    return {
      rowCount: kept.length,
      truncated: rows.length > limit,
      rows: kept.map((row) => Object.fromEntries(names.map((name, i) => [name, row[i]]))),
    };
  } finally {
    // Also undoes any setting the query changed, such as statement_timeout.
    await client.query('ROLLBACK').catch((err: Error) => {
      connectionError = err;
    });
    client.off('error', logConnectionError);
    client.release(connectionError);
  }
}

// The last column with a given name keeps it, as it did when pg built the row
// objects. Earlier ones get a free suffix instead of being overwritten.
function uniqueColumnNames(names: readonly string[]): string[] {
  const taken = new Set(names);
  return names.map((name, i) => {
    if (names.lastIndexOf(name) === i) return name;
    let suffix = 1;
    while (taken.has(`${name}_${suffix}`)) suffix += 1;
    const unique = `${name}_${suffix}`;
    taken.add(unique);
    return unique;
  });
}
