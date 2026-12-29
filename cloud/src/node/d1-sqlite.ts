import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import type { Result, Statement } from '../core';

class Query implements Statement {
  constructor(
    readonly db: DatabaseSync,
    private readonly stmt: StatementSync,
    private readonly args: SQLInputValue[] = [],
  ) {}

  bind(...args: SQLInputValue[]) {
    return new Query(this.db, this.stmt, args);
  }

  async first<T = Record<string, unknown>>(column?: string) {
    const row = this.stmt.get(...this.args);
    if (!row) return null;
    if (column !== undefined && !Object.hasOwn(row, column))
      throw Error('Unknown column: ' + column);
    return (column === undefined ? row : row[column]) as T;
  }

  execute<T>(): Result<T> {
    if (!this.stmt.columns().length) {
      const { changes } = this.stmt.run(...this.args);
      return { results: [], meta: { changes: Number(changes) } };
    }
    const results = this.stmt.all(...this.args) as T[];
    return {
      results,
      meta: { changes: this.stmt.sourceSQL.match(/^\s*SELECT/i) ? 0 : results.length },
    };
  }

  async all<T = Record<string, unknown>>() {
    return this.execute<T>();
  }
  async run<T = Record<string, unknown>>() {
    return this.execute<T>();
  }
}

export class SQLite {
  private readonly db: DatabaseSync;

  constructor(dir: string) {
    const db = (this.db = new DatabaseSync(join(dir, 'cloud.sqlite')));
    try {
      db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON');
      this.transaction(() => {
        const version = db.prepare('PRAGMA user_version').get()!.user_version;
        if (version === 1) return;
        if (version !== 0) throw Error('Unsupported database version: ' + version);
        db.exec(readFileSync(join(__dirname, '0001_init.sql'), 'utf8'));
        db.exec('PRAGMA user_version=1');
      });
    } catch (error) {
      db.close();
      throw error;
    }
  }

  // Never yield during a transaction. Concurrent requests share this connection.
  private transaction<T>(work: () => T) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  prepare(query: string) {
    return new Query(this.db, this.db.prepare(query));
  }

  async batch<T>(statements: Statement[]) {
    return this.transaction(() =>
      statements.map((statement) => {
        if (!(statement instanceof Query) || statement.db !== this.db)
          throw Error('Foreign statement');
        return statement.execute<T>();
      }),
    );
  }

  close() {
    this.db.close();
  }
}
