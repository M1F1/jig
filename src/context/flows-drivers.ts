// Which database a SQL sink writes to, by the driver its file imports (docs/specs/context-flows-tuning.md,
// "Datastores by driver"). An embedded store is the repo's own; a server-side one is shared. Pure.

export type Driver = { store: "sqlite" | "duckdb" | "leveldb" | "lmdb" | "postgres" | "mysql"; embedded?: true; name?: string /* the embedded store's file */ };

const embedded = (store: Driver["store"]): Driver => ({ store, embedded: true });
const server = (store: Driver["store"]): Driver => ({ store });

const MODULES: [RegExp, Driver][] = [
  [/^(sqlite3|aiosqlite|better-sqlite3|sqlite|bun:sqlite|node:sqlite)(\.|$)/, embedded("sqlite")],
  [/^(duckdb|duckdb-async)(\.|$)/, embedded("duckdb")],
  [/^(plyvel|level|leveldown|classic-level)(\.|$)/, embedded("leveldb")],
  [/^lmdb(\.|$)/, embedded("lmdb")],
  [/^(psycopg2?|asyncpg|pg|postgres|pg-promise|sqlalchemy\.dialects\.postgresql)(\.|\/|$)/, server("postgres")],
  [/^(pymysql|MySQLdb|aiomysql|mysql2?|mariadb|sqlalchemy\.dialects\.mysql)(\.|\/|$)/, server("mysql")],
];
const SQLALCHEMY_URL = /["'`](sqlite|postgresql|postgres|mysql|mariadb)(?:\+\w+)?:/g;
const OF_SCHEME: Record<string, Driver> = { sqlite: embedded("sqlite"), postgres: server("postgres"), postgresql: server("postgres"), mysql: server("mysql"), mariadb: server("mysql") };
// how a line names a driver's module, where a file imports several
const NAMED: Record<Driver["store"], string> = { sqlite: "sqlite3|aiosqlite", duckdb: "duckdb", leveldb: "plyvel|level", lmdb: "lmdb", postgres: "psycopg2?|asyncpg", mysql: "pymysql|mysql" };

/** Pure: the drivers a file names: by its imports (`importsOf`), and, for SQLAlchemy, by the URLs it holds. */
export function driversOf(imports: string[], text: string): Driver[] {
  const found = imports.flatMap((s) => MODULES.filter(([re]) => re.test(s)).map(([, d]) => d));
  if (imports.some((s) => /^(sqlalchemy|sqlmodel)(\.|$)/.test(s))) found.push(...[...text.matchAll(SQLALCHEMY_URL)].map((m) => OF_SCHEME[m[1]]));
  return [...new Map(found.map((d) => [d.store, d])).values()];
}

/** Pure: the driver of one sink: the file's only one; among several, the one the line names; else none (unknown). */
export function driverOfLine(drivers: Driver[], line: string): Driver | undefined {
  if (drivers.length === 1) return drivers[0];
  const named = drivers.filter((d) => new RegExp(`\\b(${NAMED[d.store]})\\.`).test(line));
  return named.length === 1 ? named[0] : undefined;
}

/** Pure: the file name of an embedded store a source file holds as a literal, when it holds exactly one. */
export function storeFileOf(text: string): string | undefined {
  const names = [...text.matchAll(/["'`]([^"'`\n]*\.(?:sqlite3?|db|duckdb|lmdb))["'`]/g)].map((m) => m[1].split("/").pop()!);
  const unique = [...new Set(names.filter((n) => /^[\w.-]*\w\.\w+$/.test(n)))];
  return unique.length === 1 ? unique[0] : undefined;
}
