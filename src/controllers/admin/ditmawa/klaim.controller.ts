import { Request, Response } from "express";
import prisma from "../../../lib/prisma";
import { z } from "zod";
import { logAudit, logAuditBatch } from "../../../lib/auditLog";
import { NotifikasiService } from '../../../services/notifikasi.service';
import { buildSettlementDetails, resolveMatriksMahasiswa } from '../../../services/kurikulumResolver.service';

// ==================== VALIDASI ====================
const createKlaimSchema = z.object({
  peranUsulanId: z.number({ message: "Peran usulan wajib dipilih" }).int().positive("Peran usulan tidak valid"),
  bukti: z
    .array(
      z.object({
        tipe: z.enum(["pdf", "link"] as const, {
          message: "Tipe bukti harus berupa pdf atau link",
        }),
        url: z.string({ message: "URL atau link bukti wajib diisi" }).min(3, "Link bukti minimal 3 karakter"),
      }),
    )
    .optional(),
});

const validasiKlaimSchema = z.object({
  keputusan: z.enum(["disetujui", "perlu_revisi", "ditolak"] as const, {
    message: "Keputusan harus berupa disetujui, perlu_revisi, atau ditolak",
  }),
  alasan: z.string().max(500, "Alasan maksimal 500 karakter").optional(),
  peranVerifId: z.number().int().positive("Peran verifikasi tidak valid").optional(), // crosscheck peran
});

const validasiKlaimBulkSchema = z.object({
  klaimIds: z.array(z.number().or(z.string().transform(v => Number(v)))).min(1, "Minimal pilih 1 klaim"),
  keputusan: z.enum(["disetujui", "perlu_revisi", "ditolak"] as const, {
    message: "Keputusan harus berupa disetujui, perlu_revisi, atau ditolak",
  }),
  alasan: z.string().max(500, "Alasan maksimal 500 karakter").optional(),
});

// ==================== KLAIM POIN ====================

// POST /api/klaim â€” Mahasiswa ajukan klaim poin atas partisipasi
export const createKlaim = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const mahasiswaId = BigInt(req.user!.id);
    const partisipasiId = BigInt(req.body.partisipasiId);
    const body = createKlaimSchema.parse(req.body);

    // Cek partisipasi valid + izin PA sudah disetujui [BR-019]
    const partisipasi = await prisma.partisipasi.findUnique({
      where: { id: partisipasiId },
      include: {
        kegiatan: true,
        izinPA: { where: { status: "disetujui" }, take: 1 },
      },
    });

    if (!partisipasi) {
      res
        .status(404)
        .json({ success: false, message: "Partisipasi tidak ditemukan" });
      return;
    }
    if (partisipasi.mahasiswaId !== mahasiswaId) {
      res
        .status(403)
        .json({ success: false, message: "Bukan partisipasi Anda" });
      return;
    }

    // Gate: izin PA harus sudah disetujui [BR-019]
    // Untuk kegiatan eksternal, izin bisa di titik klaim [BR-015]
    if (
      partisipasi.kegiatan.asal !== "eksternal" &&
      partisipasi.izinPA.length === 0
    ) {
      res.status(400).json({
        success: false,
        message: "Izin PA belum disetujui. Klaim tidak bisa dilakukan [BR-019]",
      });
      return;
    }

    // Tentukan validator berdasarkan asal kegiatan [BR-018]
    let validatorId: bigint | null = null;
    if (partisipasi.kegiatan.organisasiId) {
      // Kegiatan internal (UKM/UKMF) â€” validator = operator organisasi
      const operator = await prisma.organisasiOperator.findFirst({
        where: { organisasiId: partisipasi.kegiatan.organisasiId },
      });
      validatorId = operator?.userId ?? null;
    }
    // Jika tidak ada organisasi (universitas/eksternal) â†’ validator = Admin Ditmawa (diisi saat validasi)

    // Buat klaim + bukti [BR-020 lapis 2: UNIQUE partisipasiId]
    const klaim = await prisma.klaimPoin.create({
      data: {
        partisipasiId,
        peranUsulanId: body.peranUsulanId,
        status: "menunggu_validasi",
        validatorId,
        bukti: body.bukti
          ? {
              create: body.bukti.map((b) => ({ tipe: b.tipe, url: b.url })),
            }
          : undefined,
      },
      include: { bukti: true },
    });

    await logAudit({
      entitas: "klaim_poin",
      entitasId: klaim.id,
      aksi: "create",
      statusBaru: "menunggu_validasi",
      aktorId: mahasiswaId,
    });

    res.status(201).json({ success: true, data: klaim });
  } catch (error: any) {
    if (error?.code === "P2002") {
      res.status(409).json({
        success: false,
        message: "Klaim sudah pernah diajukan untuk partisipasi ini [BR-020]",
      });
    } else if (error instanceof z.ZodError) {
      const errorMsg = error.issues.map((i) => i.message).join(", ") || "Validasi gagal";
      res.status(400).json({
        success: false,
        message: errorMsg,
        errors: error.issues,
      });
    } else {
      console.error(error);
      res
        .status(500)
        .json({ success: false, message: "Terjadi kesalahan pada server" });
    }
  }
};

// GET /api/klaim/saya?mahasiswaId=X â€” Daftar klaim milik mahasiswa
export const getMyKlaim = async (req: Request, res: Response) => {
  try {
    const mahasiswaId = BigInt(req.query.mahasiswaId as string);
    const data = await prisma.klaimPoin.findMany({
      where: { partisipasi: { mahasiswaId } },
      include: {
        partisipasi: {
          include: {
            kegiatan: { include: { kategori: true, skala: true } },
          },
        },
        peranUsulan: true,
        bukti: true,
        perolehanPoin: true,
      },
      orderBy: { createdAt: "desc" },
    });
    res.json({ success: true, data });
  } catch (error) {
    console.error(error);
    res
      .status(500)
      .json({ success: false, message: "Terjadi kesalahan pada server" });
  }
};

// GET /api/klaim/:id â€” Detail klaim untuk halaman Detail
export const getKlaimById = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const { id } = req.params;
    const data = await prisma.klaimPoin.findUnique({
      where: { id: BigInt(id as string) },
      include: {
        partisipasi: {
          include: {
            kegiatan: {
              include: {
                kategori: true,
                skala: true,
                kurikulum: { select: { id: true, nama: true } },
                kegiatanCapaian: {
                  include: {
                    subCapaian: {
                      include: {
                        capaian: {
                          include: {
                            kurikulum: { select: { id: true, nama: true } },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            mahasiswa: {
              include: {
                user: { select: { nama: true, email: true } },
                prodi: { select: { nama: true, fakultas: { select: { nama: true } } } },
                kurikulum: { select: { id: true, nama: true } },
              },
            },
            peranVerif: true,
          },
        },
        peranUsulan: true,
        bukti: true,
        perolehanPoin: {
          include: {
            kurikulum: { select: { id: true, nama: true } },
          },
        },
        validator: { select: { nama: true } },
      },
    });

    if (!data) {
      res
        .status(404)
        .json({ success: false, message: "Klaim tidak ditemukan" });
      return;
    }

    const kurikulumNama =
      data.perolehanPoin?.kurikulum?.nama ||
      data.partisipasi?.kegiatan?.kegiatanCapaian?.[0]?.subCapaian?.capaian?.kurikulum?.nama ||
      data.partisipasi?.kegiatan?.kurikulum?.nama ||
      data.partisipasi?.mahasiswa?.kurikulum?.nama ||
      (await prisma.kurikulum.findFirst({ where: { status: 'aktif', deletedAt: null }, select: { nama: true } }))?.nama ||
      null;

    const resData = {
      ...data,
      kurikulumNama,
      kurikulum: data.partisipasi?.kegiatan?.kurikulum || data.partisipasi?.mahasiswa?.kurikulum || (kurikulumNama ? { nama: kurikulumNama } : null),
    };

    res.json({ success: true, data: resData });
  } catch (error) {
    console.error(error);
    res
      .status(500)
      .json({ success: false, message: "Terjadi kesalahan pada server" });
  }
};

// GET /api/klaim/validasi â€” Daftar klaim menunggu validasi (Operator UKM / Admin) dengan filter & pagination
export const getKlaimForValidasi = async (req: Request, res: Response) => {
  try {
    const { search, status, asal, kategoriId, page = '1', limit = '10' } = req.query;
    const where: any = {};

    if (status && status !== 'semua') {
      where.status = status as string;
    } else {
      where.status = 'menunggu_validasi';
    }

    if (asal) {
      where.partisipasi = { kegiatan: { asal: asal as string } };
    }

    if (kategoriId) {
      where.partisipasi = {
        ...where.partisipasi,
        kegiatan: { ...where.partisipasi?.kegiatan, kategoriId: Number(kategoriId) },
      };
    }

    if (search) {
      where.OR = [
        { partisipasi: { kegiatan: { nama: { contains: search as string } } } },
        { partisipasi: { mahasiswa: { user: { nama: { contains: search as string } } } } },
      ];
    }

    const pageNum = Math.max(1, Number(page));
    const limitNum = Math.min(50, Math.max(1, Number(limit)));
    const skip = (pageNum - 1) * limitNum;

    const total = await prisma.klaimPoin.count({ where });

    const data = await prisma.klaimPoin.findMany({
      where,
      include: {
        partisipasi: {
          include: {
            kegiatan: { include: { kategori: true, skala: true } },
            mahasiswa: {
              include: {
                user: { select: { nama: true, email: true } },
                prodi: { select: { nama: true } },
              },
            },
            peranVerif: true,
          },
        },
        peranUsulan: true,
        bukti: true,
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: limitNum,
    });

    res.json({
      success: true,
      data,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum),
      },
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ success: false, message: 'Terjadi kesalahan pada server' });
  }
};

// GET /api/klaim/verifikasi-eksternal â€” Daftar klaim poin kegiatan EKSTERNAL untuk Pimpinan Ditmawa
// Kolom: MAHASISWA (nama, NIM, prodi), KEGIATAN, KATEGORI, PERAN, TANGGAL, INFO PENYELENGGARA, STATUS
export const getKlaimEksternalForVerifikasi = async (req: Request, res: Response) => {
  try {
    const { search, kategoriId, skalaId, status, tahun, page = '1', limit = '10' } = req.query;

    const where: any = {
      partisipasi: {
        kegiatan: {
          asal: 'eksternal',
        },
      },
    };

    // Filter status
    if (status && status !== 'semua') {
      where.status = status as string;
    } else {
      where.status = { in: ['menunggu_validasi', 'menunggu_pimpinan', 'disetujui', 'ditolak'] };
    }

    // Filter kategori
    if (kategoriId) {
      where.partisipasi.kegiatan.kategoriId = Number(kategoriId);
    }

    // Filter skala
    if (skalaId) {
      where.partisipasi.kegiatan.skalaId = Number(skalaId);
    }

    // Filter tahun
    if (tahun) {
      const year = Number(tahun);
      where.partisipasi.kegiatan.tanggalMulai = {
        gte: new Date(`${year}-01-01`),
        lt: new Date(`${year + 1}-01-01`),
      };
    }

    // Pencarian berdasarkan nama kegiatan atau nama mahasiswa
    if (search) {
      where.OR = [
        { partisipasi: { kegiatan: { nama: { contains: search as string } } } },
        { partisipasi: { mahasiswa: { user: { nama: { contains: search as string } } } } },
        { partisipasi: { kegiatan: { penyelenggaraExt: { contains: search as string } } } },
      ];
    }

    // Pagination
    const pageNum = Math.max(1, Number(page));
    const limitNum = Math.min(50, Math.max(1, Number(limit)));
    const skip = (pageNum - 1) * limitNum;

    const total = await prisma.klaimPoin.count({ where });

    const data = await prisma.klaimPoin.findMany({
      where,
      include: {
        partisipasi: {
          include: {
            kegiatan: {
              include: {
                kategori: true,
                skala: true,
                kegiatanCapaian: {
                  include: { subCapaian: { include: { capaian: true } } },
                },
              },
            },
            mahasiswa: {
              include: {
                user: { select: { id: true, nama: true, email: true } },
                prodi: { select: { nama: true } },
              },
            },
            peranVerif: true,
          },
        },
        peranUsulan: true,
        bukti: true,
        validator: { select: { id: true, nama: true } },
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: limitNum,
    });

    res.json({
      success: true,
      data,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum),
      },
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ success: false, message: 'Terjadi kesalahan pada server' });
  }
};

// PUT /api/klaim/:id/validasi â€” Validator (penyelenggara) crosscheck klaim & proses poin [BR-030]
export const validasiKlaim = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const id = req.params.id as string;
    const aktorId = BigInt(req.user!.id);
    const body = validasiKlaimSchema.parse(req.body);

    const klaim = await prisma.klaimPoin.findUnique({
      where: { id: BigInt(id) },
      include: {
        partisipasi: {
          include: {
            kegiatan: {
              include: {
                kegiatanCapaian: true,
              },
            },
            mahasiswa: true,
          },
        },
      },
    });

    if (!klaim) {
      res
        .status(404)
        .json({ success: false, message: "Klaim tidak ditemukan" });
      return;
    }
    if (klaim.status !== "menunggu_validasi") {
      res
        .status(400)
        .json({ success: false, message: "Klaim sudah diproses sebelumnya" });
      return;
    }

    if (
      (body.keputusan === "perlu_revisi" || body.keputusan === "ditolak") &&
      !body.alasan
    ) {
      res.status(400).json({ success: false, message: "Alasan wajib diisi" });
      return;
    }

    if (body.keputusan === "disetujui") {
      const kegiatan = klaim.partisipasi.kegiatan;
      const peranFinalId = body.peranVerifId || klaim.peranUsulanId;

      // Update peran verif di partisipasi jika diubah validator
      if (body.peranVerifId) {
        await prisma.partisipasi.update({
          where: { id: klaim.partisipasiId },
          data: { peranVerifId: body.peranVerifId },
        });
      }

      if (!peranFinalId) {
        res
          .status(400)
          .json({ success: false, message: "Peran tidak ditemukan" });
        return;
      }

      const { kurikulum, matriks } = await resolveMatriksMahasiswa(
        klaim.partisipasi.mahasiswaId,
        { kategoriId: kegiatan.kategoriId, skalaId: kegiatan.skalaId, peranId: peranFinalId },
      );

      if (!matriks) {
        res.status(404).json({
          success: false,
          message: `Matriks poin tidak ditemukan pada kurikulum mahasiswa untuk kombinasi: kategori=${kegiatan.kategoriId}, skala=${kegiatan.skalaId}, peran=${peranFinalId}`,
        });
        return;
      }

      const detailData = await buildSettlementDetails(kegiatan.id, kurikulum.id, matriks.poin);

      // Buat perolehan_poin + detail [BR-032] [BR-020]
      const perolehan = await prisma.perolehanPoin.create({
        data: {
          klaimPoinId: BigInt(id),
          mahasiswaId: klaim.partisipasi.mahasiswaId,
          kegiatanId: kegiatan.id,
          kurikulumId: kurikulum.id,
          totalPoin: matriks.poin,
          status: "sah",
          detail: { create: detailData },
        },
        include: { detail: true },
      });

      // Update klaim status ke disetujui
      await prisma.klaimPoin.update({
        where: { id: BigInt(id) },
        data: {
          status: "disetujui",
          validatorId: aktorId,
          alasan: body.alasan,
        },
      });

      // Notifikasi ke mahasiswa
      await NotifikasiService.kirim({
        userId: klaim.partisipasi.mahasiswaId,
        judul: "Poin Diperoleh! 🎉",
        isi: `Klaim poin Anda disetujui. Anda memperoleh ${matriks.poin} poin dari kegiatan "${kegiatan.nama}".${body.alasan ? ` Catatan: ${body.alasan}` : ""}`,
        refType: "perolehan_poin",
        refId: perolehan.id,
      });

      await logAudit({
        entitas: "klaim_poin",
        entitasId: BigInt(id),
        aksi: "validasi.disetujui",
        statusLama: "menunggu_validasi",
        statusBaru: "disetujui",
        aktorId,
      });

      res.json({
        success: true,
        data: { klaim: { id: klaim.id, status: "disetujui" }, perolehan },
      });
    } else {
      // Perlu Revisi atau Ditolak
      const updated = await prisma.klaimPoin.update({
        where: { id: BigInt(id) },
        data: {
          status: body.keputusan,
          alasan: body.alasan,
          validatorId: aktorId,
        },
      });

      // Notifikasi ke mahasiswa
      const statusTitle =
        body.keputusan === "perlu_revisi" ? "Perlu Revisi âš ï¸" : "Ditolak âŒ";
      await NotifikasiService.kirim({
        userId: klaim.partisipasi.mahasiswaId,
        judul: `Klaim Poin ${statusTitle}`,
        isi: `Klaim poin Anda ${body.keputusan === "perlu_revisi" ? "perlu direvisi" : "ditolak"}. Alasan: ${body.alasan}`,
        refType: "klaim_poin",
        refId: BigInt(id),
      });

      await logAudit({
        entitas: "klaim_poin",
        entitasId: BigInt(id),
        aksi: `validasi.${body.keputusan}`,
        statusLama: "menunggu_validasi",
        statusBaru: body.keputusan,
        aktorId,
      });

      res.json({ success: true, data: updated });
    }
  } catch (error: any) {
    if (error?.code === "P2002") {
      res.status(409).json({
        success: false,
        message: "Poin sudah pernah diberikan untuk kegiatan ini [BR-020]",
      });
    } else if (error instanceof z.ZodError) {
      const errorMsg = error.issues.map((i) => i.message).join(", ") || "Validasi gagal";
      res.status(400).json({
        success: false,
        message: errorMsg,
        errors: error.issues,
      });
    } else {
      console.error(error);
      res
        .status(500)
        .json({ success: false, message: "Terjadi kesalahan pada server" });
    }
  }
};

// PUT /api/klaim/validasi-bulk â€” Pimpinan / Admin validasi banyak klaim eksternal sekaligus
export const validasiKlaimBulk = async (
  req: Request,
  res: Response,
): Promise<void> => {
  try {
    const aktorId = BigInt(req.user!.id);
    const body = validasiKlaimBulkSchema.parse(req.body);

    if (
      (body.keputusan === "perlu_revisi" || body.keputusan === "ditolak") &&
      !body.alasan
    ) {
      res.status(400).json({ success: false, message: "Alasan wajib diisi untuk revisi/tolak" });
      return;
    }

    const klaimIds = body.klaimIds.map(id => BigInt(id));

    // Validasi klaim-klaim yang dikirim (hanya yang statusnya menunggu_validasi)
    const klaims = await prisma.klaimPoin.findMany({
      where: {
        id: { in: klaimIds },
        status: { in: ["menunggu_validasi", "menunggu_pimpinan"] },
      },
      include: {
        partisipasi: {
          include: {
            kegiatan: {
              include: {
                kegiatanCapaian: true,
              },
            },
            mahasiswa: true,
          },
        },
      },
    });

    if (klaims.length === 0) {
      res.status(404).json({ success: false, message: "Tidak ada klaim valid yang bisa diproses (mungkin sudah diproses sebelumnya)" });
      return;
    }

    const processedIds: bigint[] = [];
    const errors: string[] = [];

    // Ambil subCapaian kurikulum aktif sekali untuk fallback kegiatan eksternal
    // Gunakan transaction untuk memastikan integritas
    await prisma.$transaction(async (tx) => {
      for (const klaim of klaims) {
        if (body.keputusan === "disetujui") {
          const kegiatan = klaim.partisipasi.kegiatan;
          const peranFinalId = klaim.peranUsulanId;

          if (!peranFinalId) {
            errors.push(`Klaim ID ${klaim.id}: Peran usulan tidak ditemukan.`);
            continue; 
          }

          let kurikulum;
          let matriks;
          try {
            ({ kurikulum, matriks } = await resolveMatriksMahasiswa(
              klaim.partisipasi.mahasiswaId,
              { kategoriId: kegiatan.kategoriId, skalaId: kegiatan.skalaId, peranId: peranFinalId },
              tx,
            ));
          } catch (err: any) {
            errors.push(`Klaim ID ${klaim.id}: ${err?.message || 'Kurikulum mahasiswa tidak valid'}`);
            continue;
          }

          if (!matriks) {
            errors.push(`Klaim ID ${klaim.id}: Matriks poin tidak ditemukan pada kurikulum mahasiswa.`);
            continue;
          }

          // Periksa jika sudah ada perolehan poin
          const existingPerolehan = await tx.perolehanPoin.findUnique({
            where: { klaimPoinId: klaim.id }
          });
          
          if(existingPerolehan) {
             errors.push(`Klaim ID ${klaim.id}: Poin sudah pernah diberikan.`);
             continue;
          }

          let bulkDetailData;
          try {
            bulkDetailData = await buildSettlementDetails(kegiatan.id, kurikulum.id, matriks.poin, tx);
          } catch (err: any) {
            errors.push(`Klaim ID ${klaim.id}: ${err?.message || 'Pemetaan kurikulum tidak valid'}`);
            continue;
          }

          const perolehan = await tx.perolehanPoin.create({
            data: {
              klaimPoinId: klaim.id,
              mahasiswaId: klaim.partisipasi.mahasiswaId,
              kegiatanId: kegiatan.id,
              kurikulumId: kurikulum.id,
              totalPoin: matriks.poin,
              status: "sah",
              detail: { create: bulkDetailData },
            },
          });

          await tx.klaimPoin.update({
            where: { id: klaim.id },
            data: {
              status: "disetujui",
              validatorId: aktorId,
              alasan: body.alasan,
            },
          });

          await tx.notifikasi.create({
            data: {
              userId: klaim.partisipasi.mahasiswaId,
              judul: "Poin Diperoleh! ðŸŽ‰",
              isi: `Klaim poin Anda disetujui secara massal. Anda memperoleh ${matriks.poin} poin dari kegiatan "${kegiatan.nama}".${body.alasan ? ` Catatan: ${body.alasan}` : ""}`,
              refType: "perolehan_poin",
              refId: perolehan.id,
            },
          });

          processedIds.push(klaim.id);

        } else {
          // Revisi / Tolak
          await tx.klaimPoin.update({
            where: { id: klaim.id },
            data: {
              status: body.keputusan,
              alasan: body.alasan,
              validatorId: aktorId,
            },
          });

          const statusTitle = body.keputusan === "perlu_revisi" ? "Perlu Revisi âš ï¸" : "Ditolak âŒ";
          await tx.notifikasi.create({
            data: {
              userId: klaim.partisipasi.mahasiswaId,
              judul: `Klaim Poin ${statusTitle}`,
              isi: `Klaim poin Anda (diperiksa massal) ${body.keputusan === "perlu_revisi" ? "perlu direvisi" : "ditolak"}. Alasan: ${body.alasan}`,
              refType: "klaim_poin",
              refId: klaim.id,
            },
          });

          processedIds.push(klaim.id);
        }
      }
      
      if(processedIds.length === 0) {
        throw new Error("Tidak ada klaim yang berhasil diproses. " + errors.join(" | "));
      }
    });

    await logAuditBatch(
      processedIds.map((id) => ({
        entitas: "klaim_poin",
        entitasId: id,
        aksi: `validasi_bulk.${body.keputusan}`,
        statusBaru: body.keputusan,
        aktorId,
      })),
    );

    res.json({
      success: true,
      message: `Berhasil memproses ${processedIds.length} dari ${klaims.length} klaim.`,
      errors: errors.length > 0 ? errors : undefined
    });

  } catch (error: any) {
    if (error instanceof z.ZodError) {
      const errorMsg = error.issues.map((i) => i.message).join(", ") || "Validasi gagal";
      res.status(400).json({ success: false, message: errorMsg, errors: error.issues });
    } else {
      console.error(error);
      res.status(500).json({ success: false, message: error.message || "Terjadi kesalahan pada server" });
    }
  }
};
