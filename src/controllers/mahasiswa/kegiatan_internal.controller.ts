import { Request, Response, NextFunction } from 'express';
import prisma from '../../lib/prisma';
import { resolveKurikulumMahasiswa } from '../../services/kurikulumResolver.service';

const ASAL_INTERNAL = ['kurikuler_ukm', 'kurikuler_ukmf', 'universitas'] as const;
const STATUS_KATALOG_TERBUKA = ['terpublikasi', 'disetujui', 'berlangsung'] as const;
const STATUS_KATALOG_DETAIL = ['terpublikasi', 'disetujui', 'berlangsung', 'selesai'] as const;

interface PoinPeranItem {
  peranId: number;
  peranNama: string;
  poin: number;
}

interface PoinSummary {
  daftarPoin: PoinPeranItem[];
  poinDefault: number | null;
  poinMin: number | null;
  poinMax: number | null;
  poinRingkas: string | null;
}

/**
 * Cek apakah kegiatan sudah berakhir berdasarkan tanggalSelesai (bertipe @db.Date)
 * hingga akhir hari 23:59:59.999 WIB (+07:00), sehingga kegiatan di hari-H tetap dapat didaftari.
 */
function isKegiatanBerakhir(tanggalSelesai: Date | string | null | undefined): boolean {
  if (!tanggalSelesai) return false;
  const d = new Date(tanggalSelesai);
  if (Number.isNaN(d.getTime())) return false;
  const datePart = d.toISOString().slice(0, 10);
  const endOfDayWib = new Date(`${datePart}T23:59:59.999+07:00`);
  return endOfDayWib.getTime() < Date.now();
}

/**
 * Ambil konteks fakultas & kurikulum milik mahasiswa yang sedang login.
 */
async function getMahasiswaContext(userId: bigint) {
  const mhs = await prisma.mahasiswa.findUnique({
    where: { userId },
    select: {
      userId: true,
      angkatan: true,
      kurikulumId: true,
      prodi: {
        select: {
          fakultasId: true,
          fakultas: { select: { id: true, nama: true } },
        },
      },
      kurikulum: { select: { id: true, nama: true, status: true } },
    },
  });

  let kurikulum: { id: number; nama: string } | null = null;
  if (mhs) {
    try {
      const resolved = await resolveKurikulumMahasiswa(mhs, prisma, {
        includeStructure: false,
        requireActive: false,
      });
      if (resolved) {
        kurikulum = { id: resolved.id, nama: resolved.nama };
      }
    } catch {
      const fallback = await prisma.kurikulum.findFirst({
        where: { status: 'aktif', deletedAt: null },
        orderBy: [{ angkatanMulai: 'desc' }, { id: 'desc' }],
        select: { id: true, nama: true },
      });
      if (fallback) kurikulum = fallback;
    }
  }

  return {
    fakultasId: mhs?.prodi?.fakultasId ?? null,
    fakultasNama: mhs?.prodi?.fakultas?.nama ?? null,
    kurikulumId: kurikulum?.id ?? null,
    kurikulumNama: kurikulum?.nama ?? null,
  };
}

/**
 * Resolve fakultas pemilik kegiatan internal (khusus asal kurikuler_ukmf).
 * - Jika ada organisasi (UKMF) → ambil fakultas organisasi.
 * - Jika organisasiId = null (dibuat langsung Admin Fakultas) → ambil fakultas staff pembuat.
 */
function resolveEventFakultas(kg: {
  asal: string;
  organisasiId?: number | null;
  organisasi?: { fakultasId?: number | null; fakultas?: { nama: string } | null } | null;
  pembuat?: { staff?: { fakultasId?: number | null; fakultas?: { nama: string } | null } | null } | null;
}): { lingkup: 'Universitas' | 'Fakultas'; fakultasId: number | null; fakultasNama: string | null } {
  if (kg.asal !== 'kurikuler_ukmf') {
    return { lingkup: 'Universitas', fakultasId: null, fakultasNama: null };
  }
  const fakultasId = kg.organisasi?.fakultasId ?? kg.pembuat?.staff?.fakultasId ?? null;
  const fakultasNama = kg.organisasi?.fakultas?.nama ?? kg.pembuat?.staff?.fakultas?.nama ?? null;
  return { lingkup: 'Fakultas', fakultasId, fakultasNama };
}

/**
 * Susun ringkasan bobot poin dari daftar MatriksPoin untuk 1 kegiatan.
 */
function buildPoinSummary(rows: { peranId: number; poin: number; peran: { nama: string; urutan: number | null } }[]): PoinSummary {
  if (!rows || rows.length === 0) {
    return { daftarPoin: [], poinDefault: null, poinMin: null, poinMax: null, poinRingkas: null };
  }

  const sorted = [...rows].sort((a, b) => {
    const ua = a.peran.urutan ?? 999;
    const ub = b.peran.urutan ?? 999;
    if (ua !== ub) return ua - ub;
    return a.poin - b.poin;
  });

  const daftarPoin: PoinPeranItem[] = sorted.map((r) => ({
    peranId: r.peranId,
    peranNama: r.peran.nama,
    poin: r.poin,
  }));

  const poinValues = daftarPoin.map((p) => p.poin);
  const poinMin = Math.min(...poinValues);
  const poinMax = Math.max(...poinValues);
  const pesertaRow = daftarPoin.find((p) => p.peranNama.toLowerCase().includes('peserta'));
  const poinDefault = pesertaRow ? pesertaRow.poin : poinMin;
  const poinRingkas = poinMin === poinMax ? `${poinMin} poin` : `${poinMin}–${poinMax} poin`;

  return { daftarPoin, poinDefault, poinMin, poinMax, poinRingkas };
}

/**
 * Ambil pemetaan poin secara batch untuk sekumpulan kegiatan berdasarkan kurikulum mahasiswa.
 */
async function buildPoinMapForKegiatanList(
  kegiatanList: { id: number; kategoriId: number; skalaId: number; kurikulumId: number | null }[],
  studentKurikulumId: number | null
): Promise<Map<number, PoinSummary>> {
  const result = new Map<number, PoinSummary>();
  if (kegiatanList.length === 0) return result;

  const kurikulumIds = new Set<number>();
  if (studentKurikulumId != null) kurikulumIds.add(studentKurikulumId);
  for (const k of kegiatanList) {
    if (k.kurikulumId != null) kurikulumIds.add(k.kurikulumId);
  }
  if (kurikulumIds.size === 0) return result;

  const kategoriIds = [...new Set(kegiatanList.map((k) => k.kategoriId))];
  const skalaIds = [...new Set(kegiatanList.map((k) => k.skalaId))];

  const matriksRows = await prisma.matriksPoin.findMany({
    where: {
      kurikulumId: { in: [...kurikulumIds] },
      kategoriId: { in: kategoriIds },
      skalaId: { in: skalaIds },
      deletedAt: null,
      peran: {
        deletedAt: null,
        NOT: { nama: { startsWith: '(tidak digunakan)' } },
      },
    },
    select: {
      kurikulumId: true,
      kategoriId: true,
      skalaId: true,
      peranId: true,
      poin: true,
      peran: { select: { nama: true, urutan: true } },
    },
  });

  // Index by `${kurikulumId}:${kategoriId}:${skalaId}`
  const grouped = new Map<string, typeof matriksRows>();
  for (const row of matriksRows) {
    const key = `${row.kurikulumId}:${row.kategoriId}:${row.skalaId}`;
    const arr = grouped.get(key) || [];
    arr.push(row);
    grouped.set(key, arr);
  }

  for (const kg of kegiatanList) {
    const primaryKey = studentKurikulumId != null ? `${studentKurikulumId}:${kg.kategoriId}:${kg.skalaId}` : null;
    const fallbackKey = kg.kurikulumId != null ? `${kg.kurikulumId}:${kg.kategoriId}:${kg.skalaId}` : null;
    const matched = (primaryKey && grouped.get(primaryKey)) || (fallbackKey && grouped.get(fallbackKey)) || [];
    result.set(kg.id, buildPoinSummary(matched));
  }

  return result;
}

// ==================== 1. LIST KEGIATAN INTERNAL UNTUK MAHASISWA ====================

/**
 * GET /api/mahasiswa/kegiatan-internal/katalog
 * Mengambil daftar kegiatan internal yang statusnya terpublikasi/disetujui/berlangsung
 * sesuai scope fakultas mahasiswa (Universitas & UKM terbuka untuk semua fakultas;
 * UKMF / Event Fakultas hanya tampil untuk mahasiswa fakultas terkait).
 * Menampilkan sisa kuota, info lingkup, link pendaftaran, flyer, dan bobot poin sesuai kurikulum mahasiswa.
 */
export const getKatalogKegiatanInternal = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const mhsCtx = await getMahasiswaContext(BigInt(userId));
    const { page = '1', limit = '10', search, kategori, skala, lingkup } = req.query;
    const pageNum = Math.max(1, parseInt(page as string));
    const limitNum = Math.min(50, Math.max(1, parseInt(limit as string)));
    const skip = (pageNum - 1) * limitNum;

    // Filter scope fakultas:
    // - universitas & kurikuler_ukm: terbuka untuk semua mahasiswa
    // - kurikuler_ukmf: hanya kegiatan milik fakultas mahasiswa yang sedang login
    const scopeOr: any[] = [];
    if (lingkup !== 'fakultas') {
      scopeOr.push({ asal: { in: ['universitas', 'kurikuler_ukm'] } });
    }
    if (lingkup !== 'universitas' && mhsCtx.fakultasId != null) {
      scopeOr.push(
        { asal: 'kurikuler_ukmf', organisasi: { fakultasId: mhsCtx.fakultasId } },
        { asal: 'kurikuler_ukmf', organisasiId: null, pembuat: { staff: { fakultasId: mhsCtx.fakultasId } } },
      );
    }

    // Jika mahasiswa memilih filter fakultas tapi profil fakultasnya tidak ditemukan
    if (scopeOr.length === 0) {
      return res.json({
        success: true,
        data: [],
        meta: {
          fakultasMahasiswa: mhsCtx.fakultasNama,
          kurikulumMahasiswa: mhsCtx.kurikulumNama,
        },
        pagination: { page: pageNum, limit: limitNum, total: 0, totalPages: 0 },
      });
    }

    const where: any = {
      asal: { in: [...ASAL_INTERNAL] },
      status: { in: [...STATUS_KATALOG_TERBUKA] as any },
      deletedAt: null,
      AND: [{ OR: scopeOr }],
    };

    if (search) {
      where.nama = { contains: search as string };
    }
    if (kategori) {
      where.kategoriId = parseInt(kategori as string);
    }
    if (skala) {
      where.skalaId = parseInt(skala as string);
    }

    const [kegiatan, total] = await Promise.all([
      prisma.kegiatan.findMany({
        where,
        include: {
          kategori: { select: { nama: true } },
          skala: { select: { nama: true } },
          organisasi: {
            select: {
              nama: true,
              tipe: true,
              fakultasId: true,
              fakultas: { select: { nama: true } },
            },
          },
          pembuat: {
            select: {
              nama: true,
              staff: {
                select: {
                  fakultasId: true,
                  fakultas: { select: { nama: true } },
                },
              },
            },
          },
          partisipasi: {
            where: { mahasiswaId: BigInt(userId) },
            select: {
              id: true,
              status: true,
              izinPA: {
                select: { status: true },
                orderBy: { createdAt: 'desc' as const },
                take: 1,
              },
            },
          },
        },
        orderBy: { tanggalMulai: 'desc' },
        skip,
        take: limitNum,
      }),
      prisma.kegiatan.count({ where }),
    ]);

    const kegiatanIds = kegiatan.map((k: any) => k.id);
    const [pendaftarCounts, poinMap] = await Promise.all([
      kegiatanIds.length > 0
        ? prisma.partisipasi.groupBy({
            by: ['kegiatanId'],
            where: {
              kegiatanId: { in: kegiatanIds },
              status: { in: ['terdaftar', 'menunggu_izin_pa', 'disetujui_pa', 'hadir'] as any },
            },
            _count: true,
          })
        : Promise.resolve([]),
      buildPoinMapForKegiatanList(kegiatan, mhsCtx.kurikulumId),
    ]);

    const countMap: Record<number, number> = {};
    for (const c of pendaftarCounts) {
      countMap[c.kegiatanId] = c._count;
    }

    const data = kegiatan.map((kg: any) => {
      const rawPartisipasi = kg.partisipasi?.[0] || null;
      const partisipasi = rawPartisipasi && rawPartisipasi.status !== 'dibatalkan' ? rawPartisipasi : null;
      const jumlahPendaftar = countMap[kg.id] || 0;
      const sisaKuota = kg.kuota ? Math.max(0, kg.kuota - jumlahPendaftar) : null;
      const statusPendaftaran = partisipasi ? partisipasi.status : 'belum_daftar';
      const statusKegiatan = isKegiatanBerakhir(kg.tanggalSelesai) ? 'Berakhir' : 'Berlangsung';
      const scopeInfo = resolveEventFakultas(kg);
      const poinInfo = poinMap.get(kg.id) || {
        daftarPoin: [],
        poinDefault: null,
        poinMin: null,
        poinMax: null,
        poinRingkas: null,
      };

      return {
        id: kg.id,
        nama: kg.nama,
        asal: kg.asal,
        lingkup: scopeInfo.lingkup,
        fakultasNama: scopeInfo.fakultasNama,
        kategori: kg.kategori?.nama || '-',
        skala: kg.skala?.nama || '-',
        penyelenggara: kg.organisasi?.nama || kg.penyelenggaraExt || kg.pembuat?.nama || '-',
        tanggalMulai: kg.tanggalMulai,
        tanggalSelesai: kg.tanggalSelesai,
        lokasi: kg.lokasi,
        deskripsi: kg.deskripsi,
        linkPendaftaran: kg.linkPendaftaran || null,
        flyerUrl: kg.flyerUrl || null,
        kuota: kg.kuota,
        sisaKuota,
        jumlahPendaftar,
        tanpaPersetujuanPa: kg.tanpaPersetujuanPa,
        statusPendaftaran,
        statusKegiatan,
        sudahDaftar: !!partisipasi,
        partisipasiId: partisipasi?.id?.toString() || null,
        poinDefault: poinInfo.poinDefault,
        poinMin: poinInfo.poinMin,
        poinMax: poinInfo.poinMax,
        poinRingkas: poinInfo.poinRingkas,
        daftarPoin: poinInfo.daftarPoin,
      };
    });

    res.json({
      success: true,
      data,
      meta: {
        fakultasMahasiswa: mhsCtx.fakultasNama,
        kurikulumMahasiswa: mhsCtx.kurikulumNama,
      },
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum),
      },
    });
  } catch (error) {
    next(error);
  }
};

// ==================== 2. DETAIL KEGIATAN INTERNAL ====================

/**
 * GET /api/mahasiswa/kegiatan-internal/katalog/:id
 * Mengambil detail kegiatan internal tertentu, memastikan scope fakultas sesuai,
 * serta melampirkan flyer, link form pendaftaran eksternal, dan rincian poin per peran.
 */
export const getDetailKegiatanInternal = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const id = req.params.id as string;
    const kegiatanId = parseInt(id);
    if (isNaN(kegiatanId)) {
      return res.status(400).json({ success: false, message: 'ID kegiatan tidak valid' });
    }

    const [mhsCtx, kg] = await Promise.all([
      getMahasiswaContext(BigInt(userId)),
      prisma.kegiatan.findFirst({
        where: {
          id: kegiatanId,
          asal: { in: [...ASAL_INTERNAL] },
          status: { in: [...STATUS_KATALOG_DETAIL] as any },
          deletedAt: null,
        },
        include: {
          kategori: { select: { nama: true } },
          skala: { select: { nama: true } },
          organisasi: {
            select: {
              nama: true,
              tipe: true,
              fakultasId: true,
              fakultas: { select: { nama: true } },
            },
          },
          pembuat: {
            select: {
              nama: true,
              staff: {
                select: {
                  fakultasId: true,
                  fakultas: { select: { nama: true } },
                },
              },
            },
          },
          partisipasi: {
            where: { mahasiswaId: BigInt(userId) },
            include: {
              izinPA: {
                orderBy: { createdAt: 'desc' as const },
                take: 1,
              },
              peranVerif: { select: { nama: true } },
            },
          },
          kegiatanCapaian: {
            include: {
              subCapaian: {
                include: { capaian: { include: { kurikulum: { select: { id: true, nama: true } } } } },
              },
            },
          },
        },
      }),
    ]);

    if (!kg) {
      return res.status(404).json({ success: false, message: 'Kegiatan tidak ditemukan' });
    }

    const rawPartisipasi = (kg as any).partisipasi?.[0] || null;
    const partisipasi = rawPartisipasi && rawPartisipasi.status !== 'dibatalkan' ? rawPartisipasi : null;
    const scopeInfo = resolveEventFakultas(kg);

    // Validasi scope fakultas untuk kegiatan kurikuler_ukmf (kecuali mahasiswa sudah punya partisipasi aktif)
    if (
      kg.asal === 'kurikuler_ukmf' &&
      !partisipasi &&
      scopeInfo.fakultasId != null &&
      mhsCtx.fakultasId !== scopeInfo.fakultasId
    ) {
      return res.status(403).json({
        success: false,
        message: scopeInfo.fakultasNama
          ? `Kegiatan ini khusus untuk mahasiswa ${scopeInfo.fakultasNama}.`
          : 'Kegiatan ini khusus untuk mahasiswa fakultas penyelenggara.',
      });
    }

    const [jumlahPendaftar, poinMap] = await Promise.all([
      prisma.partisipasi.count({
        where: {
          kegiatanId,
          status: { in: ['terdaftar', 'menunggu_izin_pa', 'disetujui_pa', 'hadir'] as any },
        },
      }),
      buildPoinMapForKegiatanList([kg], mhsCtx.kurikulumId),
    ]);

    const sisaKuota = kg.kuota ? Math.max(0, kg.kuota - jumlahPendaftar) : null;
    const poinInfo = poinMap.get(kg.id) || {
      daftarPoin: [],
      poinDefault: null,
      poinMin: null,
      poinMax: null,
      poinRingkas: null,
    };

    res.json({
      success: true,
      data: {
        id: kg.id,
        nama: kg.nama,
        asal: kg.asal,
        lingkup: scopeInfo.lingkup,
        fakultasNama: scopeInfo.fakultasNama,
        kategori: kg.kategori?.nama || '-',
        skala: kg.skala?.nama || '-',
        penyelenggara: kg.organisasi?.nama || kg.penyelenggaraExt || kg.pembuat?.nama || '-',
        tanggalMulai: kg.tanggalMulai,
        tanggalSelesai: kg.tanggalSelesai,
        lokasi: kg.lokasi,
        deskripsi: kg.deskripsi,
        linkPendaftaran: kg.linkPendaftaran || null,
        flyerUrl: kg.flyerUrl || null,
        kuota: kg.kuota,
        sisaKuota,
        jumlahPendaftar,
        tanpaPersetujuanPa: kg.tanpaPersetujuanPa,
        statusPendaftaran: partisipasi?.status || 'belum_daftar',
        statusKegiatan: isKegiatanBerakhir(kg.tanggalSelesai) ? 'Berakhir' : 'Berlangsung',
        sudahDaftar: !!partisipasi,
        partisipasiId: partisipasi?.id?.toString() || null,
        izinPA: partisipasi?.izinPA?.[0] ? {
          status: partisipasi.izinPA[0].status,
          alasan: partisipasi.izinPA[0].alasan,
        } : null,
        kegiatanCapaian: kg.kegiatanCapaian || [],
        poinDefault: poinInfo.poinDefault,
        poinMin: poinInfo.poinMin,
        poinMax: poinInfo.poinMax,
        poinRingkas: poinInfo.poinRingkas,
        daftarPoin: poinInfo.daftarPoin,
        kurikulumPoinNama: mhsCtx.kurikulumNama,
      },
    });
  } catch (error) {
    next(error);
  }
};

// ==================== 3. DAFTAR (PENDAFTARAN MANDIRI) ====================

/**
 * POST /api/mahasiswa/kegiatan-internal/katalog/:id/daftar
 * Mahasiswa mendaftarkan diri ke kegiatan internal.
 *
 * Alur:
 * 1. Lock baris kegiatan (FOR UPDATE) agar pengecekan kuota bebas race condition.
 * 2. Cek kegiatan ada, internal, terpublikasi/disetujui/berlangsung, dan sesuai fakultas mahasiswa.
 * 3. Cek kegiatan belum berakhir (hingga akhir hari WIB).
 * 4. Cek mahasiswa belum mendaftar (izinkan daftar ulang jika sebelumnya dibatalkan).
 * 5. Cek kuota masih tersedia (jika ada kuota).
 * 6. Buat / reaktivasi partisipasi dengan status "terdaftar".
 */
export const daftarKegiatanInternal = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const id = req.params.id as string;
    const kegiatanId = parseInt(id);
    if (isNaN(kegiatanId)) {
      return res.status(400).json({ success: false, message: 'ID kegiatan tidak valid' });
    }

    const mhsCtx = await getMahasiswaContext(BigInt(userId));

    // Bungkus pengecekan kuota + pendaftaran dalam transaksi dengan row lock (FOR UPDATE)
    // untuk mencegah race condition / overbooking kuota, sekaligus dukung daftar ulang pasca-batal.
    const partisipasi = await prisma.$transaction(async (tx: any) => {
      // Lock baris kegiatan agar pengecekan kuota bersifat serial untuk kegiatan yang sama
      await tx.$queryRaw`SELECT id FROM kegiatan WHERE id = ${kegiatanId} FOR UPDATE`;

      // 1. Cek kegiatan beserta info fakultas penyelenggara
      const kegiatan = await tx.kegiatan.findFirst({
        where: {
          id: kegiatanId,
          asal: { in: [...ASAL_INTERNAL] },
          status: { in: [...STATUS_KATALOG_TERBUKA] as any },
          deletedAt: null,
        },
        include: {
          organisasi: {
            select: {
              fakultasId: true,
              fakultas: { select: { nama: true } },
            },
          },
          pembuat: {
            select: {
              staff: {
                select: {
                  fakultasId: true,
                  fakultas: { select: { nama: true } },
                },
              },
            },
          },
        },
      });

      if (!kegiatan) {
        throw Object.assign(new Error('Kegiatan internal tidak ditemukan atau belum dipublikasi.'), { httpStatus: 404 });
      }

      // 2. Validasi scope fakultas untuk kegiatan kurikuler_ukmf
      const scopeInfo = resolveEventFakultas(kegiatan);
      if (
        kegiatan.asal === 'kurikuler_ukmf' &&
        scopeInfo.fakultasId != null &&
        mhsCtx.fakultasId !== scopeInfo.fakultasId
      ) {
        const msg = scopeInfo.fakultasNama
          ? `Pendaftaran ditolak. Kegiatan ini khusus untuk mahasiswa ${scopeInfo.fakultasNama}.`
          : 'Pendaftaran ditolak. Kegiatan ini khusus untuk mahasiswa fakultas penyelenggara.';
        throw Object.assign(new Error(msg), { httpStatus: 403 });
      }

      // 3. Cek apakah kegiatan sudah berakhir (hingga akhir hari WIB)
      if (isKegiatanBerakhir(kegiatan.tanggalSelesai)) {
        throw Object.assign(new Error('Kegiatan sudah berakhir, tidak dapat mendaftar lagi.'), { httpStatus: 400 });
      }

      // 4. Cek duplikasi (izinkan daftar ulang jika sebelumnya dibatalkan)
      const existing = await tx.partisipasi.findUnique({
        where: {
          kegiatanId_mahasiswaId: {
            kegiatanId,
            mahasiswaId: BigInt(userId),
          },
        },
      });

      if (existing && existing.status !== 'dibatalkan') {
        throw Object.assign(new Error('Anda sudah terdaftar pada kegiatan ini.'), { httpStatus: 400 });
      }

      // 5. Cek kuota secara atomik di dalam transaksi terkunci
      if (kegiatan.kuota) {
        const jumlahPendaftar = await tx.partisipasi.count({
          where: {
            kegiatanId,
            status: { in: ['terdaftar', 'menunggu_izin_pa', 'disetujui_pa', 'hadir'] as any },
          },
        });

        if (jumlahPendaftar >= kegiatan.kuota) {
          throw Object.assign(new Error('Kuota kegiatan sudah penuh.'), { httpStatus: 400 });
        }
      }

      // 6. Reaktivasi record dibatalkan atau buat partisipasi baru
      if (existing && existing.status === 'dibatalkan') {
        return tx.partisipasi.update({
          where: { id: existing.id },
          data: {
            status: 'terdaftar',
            kehadiran: null,
            peranVerifId: null,
          },
        });
      }

      return tx.partisipasi.create({
        data: {
          kegiatanId,
          mahasiswaId: BigInt(userId),
          status: 'terdaftar',
        },
      });
    });

    return res.status(201).json({
      success: true,
      message: 'Pendaftaran berhasil! Anda langsung terdaftar.',
      data: {
        partisipasiId: partisipasi.id.toString(),
        status: 'terdaftar',
      },
    });
  } catch (error: any) {
    if (error?.httpStatus) {
      return res.status(error.httpStatus).json({ success: false, message: error.message });
    }
    if (error.code === 'P2002') {
      return res.status(400).json({ success: false, message: 'Anda sudah terdaftar pada kegiatan ini.' });
    }
    next(error);
  }
};

// ==================== 4. BATALKAN PENDAFTARAN ====================

/**
 * DELETE /api/mahasiswa/kegiatan-internal/katalog/:id/daftar
 * Mahasiswa membatalkan pendaftarannya sebelum acara berakhir dan sebelum kehadiran/poin dicatat.
 * Hanya bisa membatalkan jika status masih menunggu_izin_pa, terdaftar, atau disetujui_pa.
 */
export const batalkanPendaftaran = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const id = req.params.id as string;
    const kegiatanId = parseInt(id);
    if (isNaN(kegiatanId)) {
      return res.status(400).json({ success: false, message: 'ID kegiatan tidak valid' });
    }

    const partisipasi = await prisma.partisipasi.findUnique({
      where: {
        kegiatanId_mahasiswaId: {
          kegiatanId,
          mahasiswaId: BigInt(userId),
        },
      },
      include: {
        kegiatan: { select: { tanggalSelesai: true } },
        klaimPoin: { include: { perolehanPoin: { select: { status: true } } } },
      },
    });

    if (!partisipasi || partisipasi.status === 'dibatalkan') {
      return res.status(404).json({ success: false, message: 'Pendaftaran tidak ditemukan.' });
    }

    if (isKegiatanBerakhir(partisipasi.kegiatan?.tanggalSelesai)) {
      return res.status(400).json({ success: false, message: 'Kegiatan sudah berakhir, pendaftaran tidak dapat dibatalkan.' });
    }

    if (partisipasi.kehadiran === true || partisipasi.klaimPoin?.perolehanPoin?.status === 'sah') {
      return res.status(400).json({ success: false, message: 'Pendaftaran tidak bisa dibatalkan karena kehadiran atau poin sudah tercatat.' });
    }

    if (!['menunggu_izin_pa', 'terdaftar', 'disetujui_pa'].includes(partisipasi.status)) {
      return res.status(400).json({ success: false, message: 'Pendaftaran tidak bisa dibatalkan pada tahap ini.' });
    }

    await prisma.$transaction(async (tx: any) => {
      // Batalkan izin PA yang masih pending maupun sudah disetujui agar tidak tertinggal
      await tx.izinPA.updateMany({
        where: {
          partisipasiId: partisipasi.id,
          status: { in: ['diajukan', 'disetujui'] },
        },
        data: { status: 'ditolak', alasan: 'Pendaftaran dibatalkan oleh mahasiswa', decidedAt: new Date() },
      });

      // Update status partisipasi
      await tx.partisipasi.update({
        where: { id: partisipasi.id },
        data: { status: 'dibatalkan' },
      });
    });

    res.json({
      success: true,
      message: 'Pendaftaran berhasil dibatalkan.',
    });
  } catch (error) {
    next(error);
  }
};
