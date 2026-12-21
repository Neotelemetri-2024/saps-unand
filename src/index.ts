import express, { Request, Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import jwt from 'jsonwebtoken';
import dotenv from 'dotenv';
import swaggerUi from 'swagger-ui-express';
import YAML from 'yamljs';
import path from 'path';

// Fix BigInt serialization in JSON
(BigInt.prototype as any).toJSON = function () {
  return this.toString();
};

// Import Routes
import authRoutes from './routes/auth.routes';
import kurikulumRoutes from './routes/kurikulum.routes';
import matriksRoutes from './routes/matriks.routes';
import kegiatanRoutes from './routes/kegiatan.routes';
import klaimRoutes from './routes/klaim.routes';
import umumRoutes from './routes/umum.routes';
import organisasiRoutes from './routes/organisasi.routes';
import organisasiFakultasRoutes from './routes/organisasi_fakultas.routes';
import pesertaRoutes from './routes/peserta.routes';
import { getPublicCvOgPage, getPublicCvImage } from './controllers/mahasiswa/cv.controller';
import { getValidasiSertifikat } from './controllers/mahasiswa/sertifikat.controller';
import { linkedinCallback } from './controllers/mahasiswa/linkedin.controller';
import { initializeFirebase } from './lib/fcm';
import prisma, { verifyDatabaseConnection } from './lib/prisma';
import { initSiaScheduler, stopSiaScheduler } from './services/sia/siaScheduler.service';
import { JWT_SECRET } from './middlewares/auth.middleware';

dotenv.config();

// Inisialisasi Firebase Cloud Messaging (Push Notification)
initializeFirebase();

const app = express();
const port = process.env.PORT || 3000;

// Di balik proxy/ngrok, header X-Forwarded-For dipakai rate-limit untuk IP client
app.set('trust proxy', 1);

// ==================== SECURITY MIDDLEWARES ====================
app.use(helmet());

app.use(cors({
  origin: function (origin, callback) {
    callback(null, true); // Allow all origins during development & testing
  },
  credentials: true
}));

const isProduction = process.env.NODE_ENV === 'production';
const parsePositiveInt = (raw: string | undefined, fallback: number): number => {
  const n = Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : fallback;
};

const verifiedUserCache = new WeakMap<Request, string | null>();
const getVerifiedUserId = (req: Request): string | null => {
  if (verifiedUserCache.has(req)) {
    return verifiedUserCache.get(req) ?? null;
  }
  const authHeader = req.headers.authorization;
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;
  let userId: string | null = null;
  if (token) {
    try {
      const decoded = jwt.verify(token, JWT_SECRET) as { id?: string | number };
      if (decoded?.id != null) userId = String(decoded.id);
    } catch {
      userId = null;
    }
  }
  verifiedUserCache.set(req, userId);
  return userId;
};

// User login dibatasi per akun (JWT terverifikasi) agar Wi-Fi kampus (1 IP NAT bersama)
// tidak saling memblokir; request belum login memakai kuota IP terpisah.
const userRateLimitMax = parsePositiveInt(process.env.RATE_LIMIT_USER_MAX, isProduction ? 500 : 2000);
const ipRateLimitMax = parsePositiveInt(process.env.RATE_LIMIT_IP_MAX, isProduction ? 1000 : 2000);

const limiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: (req) => (getVerifiedUserId(req) ? userRateLimitMax : ipRateLimitMax),
  message: {
    success: false,
    message: 'Terlalu banyak permintaan. Silakan coba lagi setelah beberapa saat.',
  },
  standardHeaders: true,
  legacyHeaders: false,
  validate: false,
  skip: (req) => req.path === '/health',
  keyGenerator: (req) => {
    const userId = getVerifiedUserId(req);
    if (userId) return `user:${userId}`;
    const rawIp = req.ip || req.socket.remoteAddress || '127.0.0.1';
    return `ip:${rawIp.replace(/:\d+$/, '')}`;
  },
});
app.use('/api/', limiter);

// Mencegah hacker mengirim payload raksasa yang membuat server down (DoS)
app.use(express.json({ limit: '10kb' }));

// Serve uploaded files statically (boleh diakses lintas origin dari SPA)
app.use('/uploads', (_req, res, next) => {
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  next();
}, express.static(path.join(__dirname, '../uploads')));

// ==================== ROUTES ====================
// Health Check
app.get('/', (_req: Request, res: Response) => {
  res.status(200).json({ status: 'ok' });
});

app.get('/health', (_req: Request, res: Response) => {
  res.status(200).send('OK');
});

app.get('/api/health', (_req: Request, res: Response) => {
  res.status(200).send('OK');
});

// Validasi QR sertifikat harus publik dan didaftarkan sebelum router berautentikasi.
app.get('/api/umum/sertifikat/validasi/:token', getValidasiSertifikat);

// Halaman "og-page" CV publik — target link share LinkedIn (lihat cv.controller.ts).
// Didaftarkan di root (bukan /api) karena URL ini yang di-crawl LinkedIn/Facebook/dll
// dan dibagikan langsung ke pengguna. Bot dilayani HTML + meta OG; manusia di-redirect ke SPA.
app.get('/cv/public/:token', getPublicCvOgPage);
// Gambar kartu ringkasan CV (og:image) yang dirujuk dari halaman og-page di atas.
app.get('/cv/public/:token/image.png', getPublicCvImage);

// OAuth callback LinkedIn — publik, karena LinkedIn redirect browser tidak membawa JWT.
app.get('/api/mahasiswa/linkedin/callback', linkedinCallback);

// ==================== SWAGGER API DOCS ====================
// Nonaktifkan Swagger di production agar struktur rute internal tidak terekspos ke publik
if (process.env.NODE_ENV !== 'production' || process.env.ENABLE_SWAGGER === 'true') {
  try {
    const swaggerDocument = YAML.load(path.join(__dirname, 'swagger.yaml'));
    app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument));
  } catch (err) {
    console.warn('[Swagger] Gagal memuat dokumentasi swagger:', err);
  }
}

// Auth (Login — Publik, tanpa middleware)
app.use('/api/auth', authRoutes);

// Kurikulum & Matriks Poin (Pimpinan Ditmawa)
app.use('/api/kurikulum', kurikulumRoutes);
app.use('/api/matriks', matriksRoutes);

// Kegiatan & Approval (UKM/UKMF, Admin, Pimpinan)
app.use('/api/kegiatan', kegiatanRoutes);

// Manajemen Peserta Kegiatan (UKM/UKMF, Admin)
app.use('/api/kegiatan', pesertaRoutes);

// Manajemen Organisasi & Akun UKM (Admin)
app.use('/api/organisasi', organisasiRoutes);
app.use('/api/organisasi-fakultas', organisasiFakultasRoutes);

// (Rute partisipasi telah dipindahkan ke dosen.routes.ts dan mahasiswa.routes.ts)

import mahasiswaRoutes from './routes/mahasiswa.routes';
import dosenRoutes from './routes/dosen.routes';
import ukmRoutes from './routes/ukm.routes';
import staffRoutes from './routes/staff.routes';

// Klaim Poin & Perolehan (Mahasiswa, Validator, Admin)
app.use('/api/klaim', klaimRoutes);

// Manajemen Akun Staff (Pimpinan)
app.use('/api/staff', staffRoutes);

// Khusus Mahasiswa
app.use('/api/mahasiswa', mahasiswaRoutes);

// Khusus Dosen PA
app.use('/api/dosen', dosenRoutes);

// Khusus Operator UKM
app.use('/api/ukm', ukmRoutes);

// Umum: Notifikasi, Audit Log, Dashboard, Portofolio
app.use('/api/umum', umumRoutes);

// Laporan & Evaluasi Pimpinan (Excel, PDF, Preview)
import laporanRoutes from './routes/laporan.routes';
app.use('/api/pimpinan/laporan', laporanRoutes);

// Monitoring IKU 3 Kemdiktisaintek Berdampak 2026
import iku3Routes from './routes/iku3.routes';
app.use('/api/iku3', iku3Routes); // Prisma client must include Iku3Target / Iku3BobotRule

// ==================== GLOBAL ERROR HANDLER ====================
app.use((err: any, req: Request, res: Response, next: any) => {
  console.error('[ERROR]', err?.stack || err?.message || err);
  res.status(err?.status || 500).json({
    success: false,
    message: err?.message || 'Terjadi kesalahan internal server',
  });
});

// ==================== START SERVER ====================
const server = app.listen(port, () => {
  console.log(`[server]: SAPS Backend API Server running on port ${port}`);

  // Tes koneksi awal database (non-fatal, untuk memudahkan diagnosa di log startup)
  void verifyDatabaseConnection();

  // Inisialisasi background scheduler untuk sinkronisasi otomatis SIA
  initSiaScheduler();
});

// ==================== GRACEFUL SHUTDOWN ====================
let isShuttingDown = false;
const gracefulShutdown = (signal: string) => {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[server]: Menerima ${signal}, menutup server dan pool database dengan aman...`);

  stopSiaScheduler();

  const forceExitTimer = setTimeout(() => {
    console.error('[server]: Graceful shutdown melewati batas 10 detik, keluar paksa.');
    process.exit(1);
  }, 10000);
  forceExitTimer.unref();

  server.close(async () => {
    try {
      await prisma.$disconnect();
      console.log('[server]: Pool database berhasil ditutup.');
    } catch (err) {
      console.error('[server]: Gagal menutup pool database:', err);
    } finally {
      clearTimeout(forceExitTimer);
      process.exit(0);
    }
  });
};

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

