/**
 * src/config/db.ts
 * Asella Organic — MySQL Pool Configuration with In-Memory Preview Fallback
 */
import mysql from 'mysql2/promise';
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config();
dotenv.config({ path: path.resolve(__dirname, "../../.env") });
dotenv.config({ path: path.resolve(__dirname, "../../../.env") });
import { executeMockQuery } from "./mockDb.js";

const hasExplicitDbConfig = Boolean(process.env.DATABASE_URL || process.env.DB_HOST);
let useMockDb = !hasExplicitDbConfig || process.env.USE_MOCK_DB === "true";

const realPool = hasExplicitDbConfig
  ? mysql.createPool({
      host: process.env.DB_HOST || 'localhost',
      user: process.env.DB_USER || 'root',
      password: process.env.DB_PASSWORD || '',
      database: process.env.DB_NAME || 'asella_organic',
      port: parseInt(process.env.DB_PORT || '3306', 10),
      charset: 'utf8mb4_unicode_ci',
      waitForConnections: true,
      connectionLimit: 10,
      queueLimit: 0,
      enableKeepAlive: true,
      keepAliveInitialDelay: 10000,
      connectTimeout: 3000,
    })
  : null;

function isConnectionError(err: any): boolean {
  const code = err?.code || "";
  return (
    code === "ECONNREFUSED" ||
    code === "ENOTFOUND" ||
    code === "ETIMEDOUT" ||
    code === "PROTOCOL_CONNECTION_LOST" ||
    code === "ER_ACCESS_DENIED_ERROR" ||
    code === "ER_BAD_DB_ERROR"
  );
}

async function runQuery(sql: string, values?: any): Promise<[any, any]> {
  const params = Array.isArray(values) ? values : values !== undefined ? [values] : [];
  if (useMockDb || !realPool) {
    return executeMockQuery(sql, params);
  }
  try {
    return (await realPool.query(sql, params)) as [any, any];
  } catch (err) {
    if (isConnectionError(err)) {
      console.warn("[db] MySQL connection unavailable, switching to in-memory Asella Organic mock database.");
      useMockDb = true;
      return executeMockQuery(sql, params);
    }
    throw err;
  }
}

const mockConnection = {
  query: (sql: string, values?: any) => runQuery(sql, values),
  execute: (sql: string, values?: any) => runQuery(sql, values),
  beginTransaction: async () => {},
  commit: async () => {},
  rollback: async () => {},
  release: () => {},
};

const pool = {
  query: (sql: string, values?: any) => runQuery(sql, values),
  execute: (sql: string, values?: any) => runQuery(sql, values),
  getConnection: async () => {
    if (useMockDb || !realPool) {
      return mockConnection as any;
    }
    try {
      const conn = await realPool.getConnection();
      return conn;
    } catch (err) {
      if (isConnectionError(err)) {
        console.warn("[db] MySQL connection unavailable, switching to in-memory Asella Organic mock database.");
        useMockDb = true;
        return mockConnection as any;
      }
      throw err;
    }
  },
  end: async () => {
    if (realPool && !useMockDb) {
      await realPool.end().catch(() => {});
    }
  },
};

/**
 * Columns the API reads that an older database will not have. Each one
 * turns every order page into a bare "Internal server error": the query
 * fails, the route catches it, and the dashboard shows zeros. The fix is
 * a migration, not a code change, so name it at startup.
 */
const REQUIRED_ORDER_COLUMNS: Array<{ column: string; migration: string }> = [
  { column: "tracking_token", migration: "070_order_tracking_token.sql" },
  { column: "stock_status", migration: "071_order_stock_status.sql" },
  { column: "backorder_items", migration: "071_order_stock_status.sql" },
];

/** Say loudly which migration the connected database is missing. */
export async function warnOnMissingOrderColumns(): Promise<void> {
  if (useMockDb) return;
  try {
    const [rows] = await pool.query(
      `SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'orders'`
    ) as [Array<{ name: string }>, unknown];

    // No orders table at all: a fresh database, the migrations run next.
    if (!rows.length) return;

    const present = new Set(rows.map((row) => row.name));
    const missing = REQUIRED_ORDER_COLUMNS.filter((entry) => !present.has(entry.column));
    if (!missing.length) return;

    const columns = missing.map((entry) => entry.column).join(", ");
    const migrations = [...new Set(missing.map((entry) => entry.migration))].join(", ");
    console.error(
      `[db] the orders table is missing ${columns} (${migrations}).\n` +
        `     Order pages will answer 500 until the migration runs: npm run db:migrate`
    );
  } catch (error) {
    console.warn("[db] could not check the order schema:", (error as Error)?.message ?? error);
  }
}
export const testConnection = async (): Promise<void> => {
  try {
    const connection = await pool.getConnection();
    console.log(
      useMockDb
        ? 'Using in-memory Asella Organic mock database.'
        : 'Successfully connected to the MySQL database server.'
    );
    connection.release();
  } catch (error) {
    console.warn('MySQL connection failed, falling back to in-memory mock database:', error);
    useMockDb = true;
  }
};

export default pool as unknown as mysql.Pool;