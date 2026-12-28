export type PostgresOptions = {
  /**
   * A connection pool, such as `Pool` from `pg`. Every call must be saved when
   * it resolves, so do not pass a client that is inside a transaction.
   */
  readonly pool: {
    query(text: string, values: (string | null)[]): Promise<{ readonly rows: readonly unknown[] }>;
  };
};

/** The code that Postgres gave the error, if it has one. */
export function codeOf(error: unknown): { code?: string } {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === "string" ? { code } : {};
}

/** Runs one query, and fails when the answer takes too long. */
export async function query<Row>(
  pool: PostgresOptions["pool"],
  text: string,
  values: (string | null)[],
  limitMs: number,
): Promise<readonly Row[]> {
  let limit: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    const error = new Error(`Postgres did not answer within ${limitMs / 1_000} seconds.`);
    limit = setTimeout(() => reject(error), limitMs);
  });
  try {
    return (await Promise.race([pool.query(text, values), late])).rows as readonly Row[];
  } finally {
    clearTimeout(limit);
  }
}
