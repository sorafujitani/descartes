import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { IndexStorage } from "../apps/api/src/search-index.ts";

/**
 * Durable Object SQL storage stand-in on node:sqlite (with FTS5 trigram), so tests exercise the
 * real SQL. Like `ctx.storage.sql`, transaction statements are rejected outside transactionSync.
 */
export class SqliteStorage implements IndexStorage {
  readonly sqlite = new DatabaseSync(":memory:");
  /** Statements executed, to assert work that was skipped. */
  statements: string[] = [];
  private depth = 0;
  readonly sql = {
    exec: <T = Record<string, unknown>>(query: string, ...bindings: unknown[]) => {
      if (/^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE|PRAGMA)\b/i.test(query))
        throw new Error("Not allowed in Durable Object SQL: " + query.trim().split(/\s/)[0]);
      this.statements.push(query);
      const rows = this.sqlite
        .prepare(query)
        .all(...(bindings as SQLInputValue[]))
        .map((row) => ({ ...row }) as T);
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error("Expected exactly one row.");
          const row = rows[0];
          if (row === undefined) throw new Error("Expected exactly one row.");
          return row;
        },
      };
    },
  };
  transactionSync<T>(closure: () => T): T {
    // Savepoints nest, as transactionSync does.
    const name = "t" + this.depth++;
    this.sqlite.exec("SAVEPOINT " + name);
    try {
      const result = closure();
      this.sqlite.exec("RELEASE " + name);
      return result;
    } catch (error) {
      this.sqlite.exec("ROLLBACK TO " + name);
      this.sqlite.exec("RELEASE " + name);
      throw error;
    } finally {
      this.depth--;
    }
  }
  /** Rows of a table, for assertions. */
  count(table: string) {
    return this.sqlite.prepare("SELECT count(*) AS n FROM " + table).get()!.n as number;
  }
  close() {
    this.sqlite.close();
  }
}
