/**
 * Helpers for writing to columns that a not-yet-applied migration adds.
 *
 * The project deploys code and SQL separately (migrations are run by hand in
 * the Supabase SQL editor), so new code must keep working against the old
 * schema: a write that names a missing column is retried without it. The
 * caller decides which columns are optional — anything essential stays
 * mandatory and surfaces the error.
 */

interface PgError {
  code?: string;
  message?: string;
}

/** True when PostgREST/Postgres reports an unknown column. */
export function isMissingColumnError(error: PgError | null | undefined): boolean {
  if (!error) return false;
  // 42703 = undefined_column (Postgres); PGRST204 = column not in schema cache (PostgREST).
  if (error.code === "42703" || error.code === "PGRST204") return true;
  return /column .* does not exist|could not find the .* column/i.test(error.message ?? "");
}

/** True when the referenced table doesn't exist (migration not applied). */
export function isMissingTableError(error: PgError | null | undefined): boolean {
  if (!error) return false;
  if (error.code === "42P01" || error.code === "PGRST205") return true;
  return /relation .* does not exist|could not find the table/i.test(error.message ?? "");
}

/** Removes the optional keys from a row (or every row of an array). */
export function withoutKeys<T extends Record<string, unknown>>(row: T | T[], keys: readonly string[]): T | T[] {
  const strip = (r: T) => Object.fromEntries(Object.entries(r).filter(([k]) => !keys.includes(k))) as T;
  return Array.isArray(row) ? row.map(strip) : strip(row);
}

/**
 * Runs `attempt(row)`; if it fails because one of `optional` columns is
 * missing, runs it once more without them. Returns the final result and
 * whether the optional columns were dropped.
 */
export async function writeWithOptionalColumns<R extends { error: PgError | null }, T extends Record<string, unknown>>(
  row: T | T[],
  optional: readonly string[],
  attempt: (row: T | T[]) => PromiseLike<R>,
): Promise<R & { droppedOptional: boolean }> {
  const first = await attempt(row);
  if (!first.error || !isMissingColumnError(first.error)) return { ...first, droppedOptional: false };
  const second = await attempt(withoutKeys(row, optional));
  return { ...second, droppedOptional: true };
}
