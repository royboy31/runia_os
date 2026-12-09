// A minimal D1 look-alike on node:sqlite, so the business logic is tested against the real
// migration SQL without Cloudflare. Implements only what src/lib/db.ts declares.

import { DatabaseSync } from "node:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import type { Db, Stmt } from "../src/lib/db.ts";

const MIGRATIONS = new URL("../migrations/", import.meta.url);

// (No constructor parameter properties: Node's built-in TypeScript support does not allow them.)
class ShimStmt implements Stmt {
  sqlite: DatabaseSync;
  sql: string;
  values: unknown[];
  constructor(sqlite: DatabaseSync, sql: string, values: unknown[] = []) {
    this.sqlite = sqlite;
    this.sql = sql;
    this.values = values;
  }
  bind(...values: unknown[]): Stmt {
    return new ShimStmt(this.sqlite, this.sql, values);
  }
  private params() {
    return this.values.map((v) => (typeof v === "boolean" ? Number(v) : v ?? null)) as never[];
  }
  async first<T>(): Promise<T | null> {
    return ((this.sqlite.prepare(this.sql).get(...this.params()) as T) ?? null);
  }
  async all<T>(): Promise<{ results: T[] }> {
    return { results: this.sqlite.prepare(this.sql).all(...this.params()) as T[] };
  }
  async run() {
    const r = this.sqlite.prepare(this.sql).run(...this.params());
    return { meta: { changes: Number(r.changes) } };
  }
}

export function createTestDb(): Db {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("PRAGMA foreign_keys = ON;"); // D1 enforces foreign keys
  for (const f of readdirSync(MIGRATIONS).filter((n) => n.endsWith(".sql")).sort()) {
    sqlite.exec(readFileSync(new URL(f, MIGRATIONS), "utf8"));
  }
  return {
    prepare: (sql: string) => new ShimStmt(sqlite, sql),
    async batch(statements: Stmt[]) {
      // D1 runs a batch as one transaction.
      sqlite.exec("BEGIN");
      try {
        const out = [];
        for (const s of statements) out.push(await s.run());
        sqlite.exec("COMMIT");
        return out;
      } catch (e) {
        sqlite.exec("ROLLBACK");
        throw e;
      }
    },
  };
}
