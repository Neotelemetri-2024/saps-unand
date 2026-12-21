import { PrismaClient } from '@prisma/client'
import { PrismaMariaDb } from '@prisma/adapter-mariadb'
import 'dotenv/config'

const url = new URL(process.env.DATABASE_URL!)
const parsedPoolLimit = Number(process.env.DB_POOL_LIMIT)
const connectionLimit =
  Number.isFinite(parsedPoolLimit) && parsedPoolLimit >= 5
    ? Math.floor(parsedPoolLimit)
    : 25

const dbHost = url.hostname
const dbPort = Number(url.port || 3306)
const dbName = url.pathname.replace(/^\//, '')

const adapter = new PrismaMariaDb(
  {
    host: dbHost,
    port: dbPort,
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    database: dbName,
    charset: 'utf8mb4',
    connectionLimit,
    minimumIdle: Math.min(2, connectionLimit),
    acquireTimeout: 15000,
    connectTimeout: 10000,
    socketTimeout: 30000,
    idleTimeout: 60,
    keepAliveDelay: 10000,
    leakDetectionTimeout: 25000,
  },
  {
    onConnectionError: (err) => {
      console.error('[DB Connection Error]', {
        database: dbName,
        host: dbHost,
        port: dbPort,
        code: err.code,
        errno: err.errno,
        sqlState: err.sqlState,
        message: err.message,
      })
    },
  },
)

const prisma = new PrismaClient({ adapter })

/**
 * Tes koneksi awal saat server startup (non-fatal, hanya logging).
 */
export async function verifyDatabaseConnection(): Promise<void> {
  try {
    const rows = await prisma.$queryRaw<Array<{ version: string }>>`SELECT VERSION() AS version`
    const version = rows?.[0]?.version ?? 'unknown'
    console.log(
      `[DB] ✅ Koneksi database berhasil (${dbName} @ ${dbHost}:${dbPort}, version: ${version}, poolLimit: ${connectionLimit})`,
    )
  } catch (err: any) {
    console.error('[DB] ❌ Tes koneksi database awal gagal:', {
      database: dbName,
      host: dbHost,
      port: dbPort,
      code: err?.code,
      message: err?.message,
    })
  }
}

export default prisma
