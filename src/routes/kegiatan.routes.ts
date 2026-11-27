import { Router } from 'express';
import multer from 'multer';
import path from 'path';
import fs from 'fs';
import { authenticateJWT, authorizeRole } from '../middlewares/auth.middleware';
import {
  getAllKegiatan,
  getKegiatanById,
  createKegiatan,
  editKegiatan,
  ajukanKegiatan,
  getKegiatanForVerifikasi,
  verifikasiKegiatan,
  verifikasiKegiatanBulk,
  publikasiKegiatan,
  hapusKegiatan,
  uploadFlyerKegiatan,
} from '../controllers/admin/ditmawa/kegiatan.controller';
import {
  getKegiatanForApproval,
  approvalKegiatan,
  approvalKegiatanBulk,
} from '../controllers/pimpinan/ditmawa/kegiatan.controller';

const router = Router();

const ALLOWED_FLYER_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_FLYER_EXTS = new Set(['.jpg', '.jpeg', '.png', '.webp']);

const flyerStorage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    const dir = path.join(__dirname, '../../uploads/flyers');
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    cb(null, dir);
  },
  filename: (_req, file, cb) => {
    const rawExt = path.extname(file.originalname || '').toLowerCase();
    const ext = ALLOWED_FLYER_EXTS.has(rawExt) ? rawExt : '.jpg';
    const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    cb(null, `flyer-${uniqueSuffix}${ext}`);
  },
});

const uploadFlyer = multer({
  storage: flyerStorage,
  limits: { fileSize: 3 * 1024 * 1024 }, // Maks 3MB
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    if (ALLOWED_FLYER_MIMES.has(file.mimetype) && ALLOWED_FLYER_EXTS.has(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Format flyer harus berupa gambar JPG, PNG, atau WebP (maks. 3MB).'));
    }
  },
});

router.use(authenticateJWT);

// ─── UPLOAD FLYER KEGIATAN ────────────────────────────────────────────────────
router.post(
  '/upload-flyer',
  authorizeRole('operator_org', 'admin_ditmawa', 'admin_fakultas', 'pimpinan_ditmawa', 'pimpinan_utama'),
  (req, res, next) => {
    uploadFlyer.single('flyer')(req, res, (err: any) => {
      if (err) {
        const message = err.code === 'LIMIT_FILE_SIZE'
          ? 'Ukuran file flyer maksimal 3MB.'
          : (err.message || 'Gagal mengunggah flyer.');
        res.status(400).json({ success: false, message });
        return;
      }
      next();
    });
  },
  uploadFlyerKegiatan
);

// ─── BACA ─────────────────────────────────────────────────────────────────────
router.get('/', getAllKegiatan);

// Literal paths BEFORE /:id agar tidak tertangkap sebagai id
router.get('/verifikasi', authorizeRole('admin_ditmawa', 'admin_fakultas', 'pimpinan_ditmawa', 'pimpinan_utama'), getKegiatanForVerifikasi);
router.put('/verifikasi-bulk', authorizeRole('admin_ditmawa', 'admin_fakultas', 'pimpinan_ditmawa', 'pimpinan_utama'), verifikasiKegiatanBulk);
router.get('/approval', authorizeRole('pimpinan_ditmawa', 'pimpinan_fakultas', 'pimpinan_utama'), getKegiatanForApproval);
router.put('/approval-bulk', authorizeRole('pimpinan_ditmawa', 'pimpinan_fakultas', 'pimpinan_utama'), approvalKegiatanBulk);

router.get('/:id', getKegiatanById);

// ─── BUAT / EDIT ──────────────────────────────────────────────────────────────
router.post('/', authorizeRole('operator_org', 'admin_ditmawa', 'admin_fakultas', 'pimpinan_ditmawa', 'pimpinan_utama'), createKegiatan);
router.put('/:id', authorizeRole('operator_org', 'admin_ditmawa', 'admin_fakultas', 'pimpinan_ditmawa', 'pimpinan_utama'), editKegiatan);
router.put('/:id/ajukan', authorizeRole('operator_org', 'admin_ditmawa', 'admin_fakultas', 'pimpinan_ditmawa', 'pimpinan_utama'), ajukanKegiatan);

// ─── VERIFIKASI / APPROVAL PER-ID ─────────────────────────────────────────────
router.put('/:id/verifikasi', authorizeRole('admin_ditmawa', 'admin_fakultas', 'pimpinan_ditmawa', 'pimpinan_utama'), verifikasiKegiatan);
router.put('/:id/approval', authorizeRole('pimpinan_ditmawa', 'pimpinan_fakultas', 'pimpinan_utama'), approvalKegiatan);

// ─── PUBLIKASI & HAPUS ────────────────────────────────────────────────────────
router.put('/:id/publikasi', authorizeRole('operator_org', 'admin_ditmawa', 'admin_fakultas', 'pimpinan_ditmawa', 'pimpinan_utama'), publikasiKegiatan);
router.delete('/:id', authorizeRole('admin_ditmawa', 'admin_fakultas', 'pimpinan_ditmawa', 'pimpinan_utama'), hapusKegiatan);

export default router;
