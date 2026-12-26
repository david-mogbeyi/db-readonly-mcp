<div align="center">

# db-readonly-mcp

**Let an AI assistant query your Postgres database without letting it change anything.**

[![M8ven Score](https://m8ven.ai/badge/mcp/david-mogbeyi-db-readonly-mcp-1wuvzv?v=38f4d0332b81617aa0e1c8bd3fb3cf08)](https://m8ven.ai/mcp/david-mogbeyi/db-readonly-mcp)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
![Node.js 20.6+](https://img.shields.io/badge/node-20.6%2B-339933?logo=nodedotjs&logoColor=white)
![Postgres only](https://img.shields.io/badge/database-Postgres-4169E1?logo=postgresql&logoColor=white)

[Quick start](#quick-start) · [Tools](#tools) · [Safety](#safety) · [Configuration](#configuration) · [Troubleshooting](#troubleshooting)

</div>

An [MCP](https://modelcontextprotocol.io) server for Claude Code, Claude Desktop and any other
client that runs MCP servers over stdio. Ask a question in plain English, and the assistant
writes the SQL and runs it through this server:

> **You:** How many customers signed up yesterday?
>
> **Assistant** runs `SELECT count(*) FROM customers WHERE created_at >= current_date - 1 AND created_at < current_date`

```mermaid
flowchart LR
    A["AI assistant"] -->|SQL| B["db-readonly-mcp"]
    B -->|"read-only transaction,<br/>row limit, timeout"| C[("Postgres<br/>SELECT-only role")]
```

> [!WARNING]
> Use it with development, test or staging databases, not production. Whatever the role can
> read, the assistant can read too, including personal data.

## Quick start

You need Node.js 20.6 or newer, and a Postgres database where you can create a role.

### 1. Install and build

```bash
git clone https://github.com/david-mogbeyi/db-readonly-mcp.git
cd db-readonly-mcp
npm install
npm run build
```

### 2. Create a read-only role

Run this on your database, with your own names and password:

```sql
CREATE ROLE myapp_readonly WITH LOGIN PASSWORD '<choose-a-password>';
GRANT CONNECT ON DATABASE myapp TO myapp_readonly;
GRANT USAGE ON SCHEMA public TO myapp_readonly;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO myapp_readonly;

-- Makes tables created later readable too
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO myapp_readonly;
```

> [!NOTE]
> The last line only covers tables created by the role that runs it. If your migrations use
> another role, add it: `ALTER DEFAULT PRIVILEGES FOR ROLE <migration_role> IN SCHEMA ...`

<details>
<summary>Using a schema other than <code>public</code></summary>

<br/>

Repeat the `GRANT USAGE`, `GRANT SELECT` and `ALTER DEFAULT PRIVILEGES` lines for each schema.
`query_readonly` can read any schema the role can. `list_tables` and `describe_table` only cover
`public`.

</details>

### 3. Add the connection string

```bash
cp .env.example .env
```

Set `DATABASE_URL` in `.env` to the new role:

```bash
DATABASE_URL=postgresql://myapp_readonly:<password>@localhost:5432/myapp
```

### 4. Connect your client

**Claude Code**

```bash
claude mcp add db-readonly -- node \
  --env-file=/absolute/path/to/db-readonly-mcp/.env \
  /absolute/path/to/db-readonly-mcp/dist/index.js
```

This adds it to the current project. Use `--scope user` before the name to have it in every
project. See the [Claude Code MCP docs](https://code.claude.com/docs/en/mcp) for more.

**Claude Desktop and other clients**

Add this to the client's MCP config, which is `claude_desktop_config.json` for Claude Desktop:

```json
{
  "mcpServers": {
    "db-readonly": {
      "command": "node",
      "args": [
        "--env-file=/absolute/path/to/db-readonly-mcp/.env",
        "/absolute/path/to/db-readonly-mcp/dist/index.js"
      ]
    }
  }
}
```

Restart the client, then ask it to list your tables.

## Tools

| Tool | What it does |
| --- | --- |
| `list_tables` | Lists the tables in the `public` schema. |
| `describe_table` | Shows a table's columns, types, defaults, and whether each can be null. |
| `query_readonly` | Runs one `SELECT` or `WITH ... SELECT` query, with an optional `limit`. |

An example `query_readonly` call and its result:

```json
{ "sql": "SELECT id, name, joined_on FROM customers ORDER BY id", "limit": 2 }
```

```json
{
  "rowCount": 2,
  "truncated": true,
  "rows": [
    { "id": 1, "name": "Ada", "joined_on": "2026-12-25" },
    { "id": 2, "name": "Tunde", "joined_on": "2026-12-26" }
  ]
}
```

- **`truncated`** is `true` when the query had more rows than the limit, so `rowCount` isn't the total.
- **Dates:** `date` and `timestamp` values are returned as stored. `timestamptz` values are ISO strings in UTC.
- **Repeated column names:** the last column keeps the name, and earlier ones get a suffix such as `id_1`.

## Safety

An assistant can get a query wrong, or be tricked into writing a harmful one. Several layers
stand in the way:

| Layer | What it does |
| --- | --- |
| **`SELECT`-only role** | The role has no permission to write. This is the layer to rely on. |
| **Read-only transaction** | Postgres refuses writes, including from functions a query calls. Every query is rolled back, which also undoes any setting it changed. |
| **One statement at a time** | Postgres refuses more than one statement, so a query can't end its own transaction. |
| **Row limit** | Every query gets a `LIMIT`, never above `MAX_LIMIT`. |
| **Timeout** | Postgres stops a query that runs longer than `STATEMENT_TIMEOUT_MS`. |
| **Startup log** | Prints the connected user and database, so you can see where it points. |

> [!IMPORTANT]
> Don't skip the `SELECT`-only role. A superuser can still call functions that read server files
> or open other connections, and a read-only transaction doesn't stop those.

## Configuration

Set these in `.env`, or in the `env` block of your client's config.

| Variable | Default | Description |
| --- | :---: | --- |
| `DATABASE_URL` | required | Connection string for the read-only role. |
| `DEFAULT_LIMIT` | `100` | Row limit when a query doesn't ask for one. |
| `MAX_LIMIT` | `1000` | The most rows a query can return. |
| `STATEMENT_TIMEOUT_MS` | `5000` | How long a query can run, in milliseconds. |

## Troubleshooting

| What you see | What to do |
| --- | --- |
| `DATABASE_URL environment variable is required` | Check that `.env` exists and that the `--env-file` path is right. |
| The client says the connection closed | The server couldn't reach the database. Run `npm start` in this folder to see the error. |
| The startup log shows the wrong database or user | Correct `DATABASE_URL`, then restart the client. |
| `Query rejected: ...` | The query must start with `SELECT` or `WITH`. |
| `cannot execute ... in a read-only transaction` | The query, or a function it calls, tried to write. It was blocked on purpose. |
| `permission denied for table ...` | The role can't read that table. Run the grants in [step 2](#2-create-a-read-only-role) again. |
| `canceling statement due to statement timeout` | Make the query faster, or raise `STATEMENT_TIMEOUT_MS`. |

## Development

```bash
npm run dev   # run from source, using .env
npm test      # run the tests; those that need a database are skipped
```

To run every test, use a disposable Postgres server and a role that can create databases and
roles. The tests create their own database and role, and drop both afterwards.

```bash
TEST_ADMIN_DATABASE_URL=postgresql://postgres@localhost:5432/postgres npm test
```

<details>
<summary>Project structure</summary>

```
src/
  index.ts     starts the server
  server.ts    defines the three tools
  db.ts        connects to Postgres and runs queries in a read-only transaction
  sqlGuard.ts  checks the input is a query, and adds the LIMIT
  config.ts    reads the environment variables
test/          unit tests, plus integration.test.ts for a real Postgres
```

</details>

## Contributing

Issues and pull requests are welcome. The aim is to stay small enough that you can read all of
the code before trusting it with a database. See the [changelog](CHANGELOG.md) for what's new.

## License

[MIT](LICENSE)
