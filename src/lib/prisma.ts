import { PrismaClient } from '@prisma/client'
import { PrismaMariaDb } from '@prisma/adapter-mariadb'
import 'dotenv/config'

const url = new URL(process.env.DATABASE_URL!)
const parsedPoolLimit = Number(process.env.DB_POOL_LIMIT)
const connectionLimit =
  Number.isFinite(parsedPoolLimit) && parsedPoolLimit >= 5
    ? Math.floor(parsedPoolLimit)
    : 25

const adapter = new PrismaMariaDb({
  host: url.hostname,
  port: Number(url.port || 3306),
  user: decodeURIComponent(url.username),
  password: decodeURIComponent(url.password),
  database: url.pathname.replace(/^\//, ''),
  connectionLimit,
  minimumIdle: Math.min(2, connectionLimit),
  acquireTimeout: 15000,
  connectTimeout: 10000,
  socketTimeout: 30000,
  queryTimeout: 30000,
  idleTimeout: 60,
  keepAliveDelay: 10000,
})

const prisma = new PrismaClient({ adapter })

export default prisma
