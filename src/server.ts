import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Pool } from 'pg';
import type { AppConfig } from './config.js';
import { runReadonlyQuery } from './db.js';
import { UnsafeSqlError, validateReadOnlySql } from './sqlGuard.js';

export function createServer(pool: Pool, config: AppConfig): McpServer {
  const server = new McpServer({ name: 'db-readonly-mcp', version: '0.2.0' });

  server.registerTool(
    'list_tables',
    {
      title: 'List tables',
      description: 'List tables in the public schema.',
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const { rows } = await pool.query(
        `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' ORDER BY table_name`,
      );
      return { content: [{ type: 'text' as const, text: JSON.stringify(rows, null, 2) }] };
    },
  );

  server.registerTool(
    'describe_table',
    {
      title: 'Describe table',
      description: 'List columns, types, nullability, and defaults for a table in the public schema.',
      inputSchema: { table: z.string().min(1) },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ table }) => {
      const { rows } = await pool.query(
        `SELECT column_name, data_type, is_nullable, column_default
         FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1
         ORDER BY ordinal_position`,
        [table],
      );
      if (rows.length === 0) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `Table "${table}" was not found in the public schema, or this role cannot read it.`,
            },
          ],
          isError: true,
        };
      }
      return { content: [{ type: 'text' as const, text: JSON.stringify(rows, null, 2) }] };
    },
  );

  server.registerTool(
    'query_readonly',
    {
      title: 'Query (read-only)',
      description:
        `Run a single read-only SELECT (or WITH ... SELECT) query. Results are always capped at ` +
        `${config.maxLimit} rows regardless of the requested limit; "truncated" is true when rows were left ` +
        `out. Queries run in a read-only transaction, so writes fail at the database level.`,
      inputSchema: {
        sql: z
          .string()
          .min(1)
          .describe('A single SELECT (or WITH ... SELECT) statement. No trailing semicolon needed.'),
        limit: z.number().int().positive().max(config.maxLimit).optional(),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ sql, limit }) => {
      try {
        const safeSql = validateReadOnlySql(sql);
        const cappedLimit = Math.min(limit ?? config.defaultLimit, config.maxLimit);
        const result = await runReadonlyQuery(pool, safeSql, cappedLimit);
        return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
      } catch (err) {
        if (err instanceof UnsafeSqlError) {
          return {
            content: [{ type: 'text' as const, text: `Query rejected: ${err.message}` }],
            isError: true,
          };
        }
        throw err;
      }
    },
  );

  return server;
}
