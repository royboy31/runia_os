// The subset of the D1 API that Runia OS uses. D1Database satisfies it, and so does the
// node:sqlite shim used by the tests (tests/d1-shim.ts).

export interface Stmt {
  bind(...values: unknown[]): Stmt;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ meta: { changes: number } }>;
}

export interface Db {
  prepare(sql: string): Stmt;
  batch(statements: Stmt[]): Promise<unknown[]>;
}

export const nowIso = () => new Date().toISOString();
