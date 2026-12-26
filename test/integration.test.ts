// Runs against a real Postgres. Set TEST_ADMIN_DATABASE_URL to a role that can
// create databases and roles on a disposable server; skipped otherwise.
// Creates its own database and role, and drops both afterwards.
process.env.TZ = 'Africa/Lagos'; // UTC+1, so any timezone shift in dates shows up

import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { Client as PgClient, type Pool } from 'pg';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { AppConfig } from '../src/config.js';
import { createReadonlyPool } from '../src/db.js';
import { createServer } from '../src/server.js';

const adminUrl = process.env.TEST_ADMIN_DATABASE_URL;
const NAME = `db_readonly_mcp_test_${process.pid}`;
const PASSWORD = 'test-only';

interface QueryPayload {
  rowCount: number;
  truncated: boolean;
  rows: Array<Record<string, unknown>>;
}

describe('against a real Postgres', { skip: adminUrl ? false : 'TEST_ADMIN_DATABASE_URL is not set' }, () => {
  let root: PgClient;
  let owner: PgClient;
  let pool: Pool;
  let client: Client;
  let databaseUrl: string;

  async function call(name: string, args: Record<string, unknown>): Promise<{ isError: boolean; text: string }> {
    const result = await client.callTool({ name, arguments: args });
    const [content] = result.content as Array<{ text: string }>;
    return { isError: result.isError === true, text: content.text };
  }

  async function query(sql: string, limit?: number): Promise<QueryPayload> {
    const { isError, text } = await call('query_readonly', limit === undefined ? { sql } : { sql, limit });
    assert.equal(isError, false, text);
    return JSON.parse(text) as QueryPayload;
  }

  async function queryError(sql: string): Promise<string> {
    const { isError, text } = await call('query_readonly', { sql });
    assert.equal(isError, true, `expected an error, got: ${text.slice(0, 200)}`);
    return text;
  }

  async function count(table: string): Promise<number> {
    const { rows } = await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`);
    return rows[0].n;
  }

  before(async () => {
    root = new PgClient({ connectionString: adminUrl });
    await root.connect();
    await root.query(`CREATE DATABASE ${NAME}`);
    await root.query(`CREATE ROLE ${NAME} LOGIN PASSWORD '${PASSWORD}'`);

    const url = new URL(adminUrl!);
    url.pathname = `/${NAME}`;
    owner = new PgClient({ connectionString: url.toString() });
    await owner.connect();
    await owner.query(`
      CREATE TABLE numbers AS SELECT g AS id FROM generate_series(1, 500) g;
      CREATE TABLE orders (id int, status text, "set" text, day date, local_at timestamp, at timestamptz, days date[]);
      INSERT INTO orders VALUES
        (1, 'update; x', 'y', '2026-12-26', '2026-12-26 10:00', '2026-12-26 10:00+01', '{2026-12-26,2026-12-27}');
      CREATE TABLE audit (note text);
      CREATE FUNCTION log_it(t text) RETURNS text LANGUAGE plpgsql SECURITY DEFINER
        AS $$ BEGIN INSERT INTO audit VALUES (t); RETURN t; END $$;
      GRANT USAGE ON SCHEMA public TO ${NAME};
      GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${NAME};
    `);

    url.username = NAME;
    url.password = PASSWORD;
    databaseUrl = url.toString();
    const config: AppConfig = {
      databaseUrl,
      defaultLimit: 100,
      maxLimit: 1000,
      statementTimeoutMs: 1000,
    };
    pool = createReadonlyPool(config);
    client = new Client({ name: 'test-client', version: '0.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(clientTransport), createServer(pool, config).connect(serverTransport)]);
  });

  after(async () => {
    await client?.close();
    await pool?.end();
    await owner?.end();
    await root?.query(`DROP DATABASE IF EXISTS ${NAME} WITH (FORCE)`);
    await root?.query(`DROP ROLE IF EXISTS ${NAME}`);
    await root?.end();
  });

  describe('row limit', () => {
    for (const sql of [
      'SELECT * FROM numbers) AS a --',
      'SELECT * FROM numbers) AS a /*',
      'SELECT * FROM numbers) AS a LIMIT 500 --',
      'SELECT * FROM numbers) AS a, (SELECT 1 AS z',
    ]) {
      test(`cannot be escaped with: ${sql}`, async () => {
        const { isError, text } = await call('query_readonly', { sql });
        assert.ok(isError || (JSON.parse(text) as QueryPayload).rows.length <= 100, 'returned more than the limit');
      });
    }

    test('says when rows were left out', async () => {
      const result = await query('SELECT id FROM numbers ORDER BY id', 3);
      assert.deepEqual(result, { rowCount: 3, truncated: true, rows: [{ id: 1 }, { id: 2 }, { id: 3 }] });
    });

    test('does not report truncation when the result exactly fits', async () => {
      const result = await query('SELECT id FROM numbers WHERE id <= 3', 3);
      assert.equal(result.rowCount, 3);
      assert.equal(result.truncated, false);
    });
  });

  describe('read-only transaction', () => {
    test('blocks a SELECT that calls a writing function', async () => {
      assert.match(await queryError(`SELECT log_it('x')`), /read-only transaction/);
      assert.equal(await count('audit'), 0);
    });

    test('cannot be switched to read-write from inside a query', async () => {
      await queryError(`SELECT set_config('transaction_read_only', 'off', true), log_it('x')`);
      assert.equal(await count('audit'), 0);
    });

    for (const sql of [
      'SELECT 1; DROP TABLE orders',
      'SELECT 1) AS a; COMMIT; SELECT log_it($$x$$) --',
      'SELECT 1) AS a; COMMIT; SELECT log_it($$x$$) FROM (SELECT 1',
      'WITH d AS (DELETE FROM orders RETURNING *) SELECT * FROM d',
    ]) {
      test(`refuses: ${sql}`, async () => {
        await queryError(sql);
        assert.equal(await count('orders'), 1);
        assert.equal(await count('audit'), 0);
      });
    }
  });

  test('a query cannot switch the timeout off for later queries', async () => {
    await query(`SELECT set_config('statement_timeout', '0', false)`);
    assert.match(await queryError('SELECT pg_sleep(2)'), /statement timeout/);
  });

  describe('values', () => {
    test('dates and plain timestamps keep the value stored in the database', async () => {
      const { rows } = await query('SELECT day, local_at, days FROM orders');
      assert.deepEqual(rows, [
        { day: '2026-12-26', local_at: '2026-12-26 10:00:00', days: ['2026-12-26', '2026-12-27'] },
      ]);
    });

    test('timestamps with a time zone are still ISO strings in UTC', async () => {
      const { rows } = await query('SELECT at FROM orders');
      assert.deepEqual(rows, [{ at: '2026-12-26T09:00:00.000Z' }]);
    });

    test('columns with the same name are all returned, and the last keeps the name', async () => {
      const { rows } = await query('SELECT 1 AS id, 2 AS id_1, 3 AS id, 4 AS id');
      assert.deepEqual(rows, [{ id_2: 1, id_1: 2, id_3: 3, id: 4 }]);
    });
  });

  describe('valid queries that used to be rejected', () => {
    for (const sql of [
      `SELECT id FROM orders WHERE status = 'update; x'`,
      `SELECT id FROM orders WHERE "set" = 'y'`,
      'SELECT id FROM orders -- the only one',
      'SELECT id FROM orders;',
    ]) {
      test(sql, async () => {
        assert.deepEqual((await query(sql)).rows, [{ id: 1 }]);
      });
    }
  });

  test('describe_table reports a table that does not exist', async () => {
    const { isError, text } = await call('describe_table', { table: 'nope' });
    assert.equal(isError, true);
    assert.match(text, /"nope"/);
  });

  // Runs the real server process, because the failure being tested is a crash.
  describe('dropped connections', () => {
    let serverClient: Client;

    const drop = () => owner.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = $1', [NAME]);
    const run = (sql: string) => serverClient.callTool({ name: 'query_readonly', arguments: { sql } });

    beforeEach(async () => {
      serverClient = new Client({ name: 'test-client', version: '0.0.0' });
      await serverClient.connect(
        new StdioClientTransport({
          command: process.execPath,
          args: ['--import', 'tsx', 'src/index.ts'],
          env: { ...getDefaultEnvironment(), DATABASE_URL: databaseUrl },
          stderr: 'ignore',
        }),
      );
    });

    afterEach(() => serverClient.close());

    test('an idle connection being closed does not stop the server', async () => {
      await run('SELECT 1 AS a');
      await drop();
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.notEqual((await run('SELECT 1 AS a')).isError, true);
    });

    test('a connection closed in the middle of a query fails only that query', async () => {
      const running = run('SELECT pg_sleep(3)');
      await new Promise((resolve) => setTimeout(resolve, 200));
      await drop();
      assert.equal((await running).isError, true);
      assert.notEqual((await run('SELECT 1 AS a')).isError, true);
    });
  });
});
