export class UnsafeSqlError extends Error {}

const LEADING_COMMENT_PATTERN = /^(\s*(--[^\n]*\n|\/\*[\s\S]*?\*\/))*\s*/;

function stripLeadingComments(sql: string): string {
  return sql.replace(LEADING_COMMENT_PATTERN, '');
}

// Only gives a clear message for input that is not a query. Postgres does the
// enforcing: see runReadonlyQuery in db.ts.
export function validateReadOnlySql(sql: string): string {
  const trimmed = sql.trim();
  if (!trimmed) {
    throw new UnsafeSqlError('SQL query must not be empty.');
  }

  const withoutTrailingSemicolon = trimmed.endsWith(';') ? trimmed.slice(0, -1) : trimmed;
  const body = stripLeadingComments(withoutTrailingSemicolon);
  if (!/^(SELECT|WITH)\b/i.test(body)) {
    throw new UnsafeSqlError('Only SELECT (or WITH ... SELECT) statements are allowed.');
  }

  return withoutTrailingSemicolon;
}

export function wrapWithLimit(sql: string, limit: number): string {
  // The newline stops a trailing "--" comment from swallowing the LIMIT.
  return `SELECT * FROM (${sql}\n) AS _guarded_sub LIMIT ${limit}`;
}
