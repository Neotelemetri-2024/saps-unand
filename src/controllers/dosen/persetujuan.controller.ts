import { Request, Response, NextFunction } from 'express';
import prisma from '../../lib/prisma';
import { z } from 'zod';
import { logAudit } from '../../lib/auditLog';
import { NotifikasiService } from '../../services/notifikasi.service';
import { cairkanPoinPartisipasi } from '../../services/poin.service';

// ==================== VALIDASI ====================
const izinDecisionSchema = z.object({
  status: z.enum(['disetujui', 'ditolak', 'revisi'] as const, {
    message: 'Status keputusan harus berupa disetujui, ditolak, atau revisi',
  }),
  alasan: z.string().max(500, 'Alasan maksimal 500 karakter').optional(),
});

// ==================== DAFTAR PERMINTAAN IZIN ====================

// GET /api/dosen/persetujuan — Dosen PA melihat daftar izin mahasiswa bimbingannya
export const getIzinForDosen = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const dosenPaId = BigInt(req.user!.id);
    const data = await prisma.izinPA.findMany({
      where: { dosenPaId },
      include: {
        partisipasi: {
          include: {
            mahasiswa: {
              include: { user: { select: { nama: true } } },
            },
            kegiatan: {
              include: {
                kategori: true,
                skala: true,
                organisasi: { select: { nama: true } },
              },
            },
            peranVerif: true,
            klaimPoin: {
              select: { peranUsulanId: true, peranUsulan: { select: { nama: true } } },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    
    // Deteksi pengajuan ulang: partisipasiId yang muncul >1x
    const partisipasiCount: Record<string, number> = {};
    data.forEach(izin => {
      const pid = izin.partisipasiId.toString();
      partisipasiCount[pid] = (partisipasiCount[pid] || 0) + 1;
    });
    const seenPid = new Set<string>();

    // Serialisasi data agar bigint menjadi string
    const serializedData = data.map(izin => {
        const pid = izin.partisipasiId.toString();
        const isUlang = partisipasiCount[pid] > 1 && !seenPid.has(pid);
        seenPid.add(pid);
        const klaim = (izin.partisipasi as any).klaimPoin;
        return {
          ...izin,
          id: izin.id.toString(),
          partisipasiId: pid,
          dosenPaId: izin.dosenPaId.toString(),
          isUlang,
          peran: klaim?.peranUsulan?.nama || izin.partisipasi.peranVerif?.nama || null,
          peranId: klaim?.peranUsulanId?.toString() || null,
          partisipasi: {
              ...izin.partisipasi,
              id: izin.partisipasi.id.toString(),
              mahasiswaId: izin.partisipasi.mahasiswaId.toString(),
              kegiatanId: izin.partisipasi.kegiatanId,
              mahasiswa: {
                  ...izin.partisipasi.mahasiswa,
                  userId: izin.partisipasi.mahasiswa.userId.toString(),
                  dosenPaId: izin.partisipasi.mahasiswa.dosenPaId?.toString()
              }
          }
        };
    });
    
    res.json({ success: true, data: serializedData });
  } catch (error) {
    next(error);
  }
};

// ==================== KEPUTUSAN IZIN (BULK) ====================

const izinBulkSchema = z.object({
  ids: z.array(z.union([z.string(), z.number()])).min(1, 'Minimal pilih 1 pengajuan izin'),
});

// PUT /api/dosen/persetujuan-bulk — Dosen PA menyetujui beberapa izin (status diajukan) sekaligus
export const putuskanIzinPABulk = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const dosenPaId = BigInt(req.user!.id);
    const body = izinBulkSchema.parse(req.body);
    const ids = body.ids.map((id) => BigInt(id));

    const izinList = await prisma.izinPA.findMany({
      where: { id: { in: ids } },
      include: { partisipasi: true },
    });

    const invalid = izinList.find(
      (izin) => izin.dosenPaId !== dosenPaId || izin.status !== 'diajukan' || izin.partisipasi.status === 'dibatalkan'
    );
    if (izinList.length !== ids.length || invalid) {
      return res.status(403).json({
        success: false,
        message: 'Beberapa izin tidak valid, bukan milik Anda, partisipasi dibatalkan, atau bukan berstatus Diajukan.',
      });
    }

    await prisma.$transaction(async (tx) => {
      await tx.izinPA.updateMany({
        where: { id: { in: ids } },
        data: { status: 'disetujui', decidedAt: new Date() },
      });
      const partisipasiIdsToUpdate = izinList
        .filter((izin) => izin.partisipasi.status !== 'hadir')
        .map((izin) => izin.partisipasiId);
      if (partisipasiIdsToUpdate.length > 0) {
        await tx.partisipasi.updateMany({
          where: { id: { in: partisipasiIdsToUpdate } },
          data: { status: 'disetujui_pa' as any },
        });
      }
      for (const izin of izinList) {
        await tx.notifikasi.create({
          data: {
            userId: izin.partisipasi.mahasiswaId,
            judul: 'Izin Kegiatan disetujui',
            isi: 'Izin Anda untuk mengikuti kegiatan telah disetujui oleh Dosen PA.',
            refType: 'izin_pa',
            refId: izin.id,
          },
        });
      }
    });

    await logAudit({
      entitas: 'izin_pa',
      entitasId: ids[0],
      aksi: 'setujui',
      statusLama: 'diajukan',
      statusBaru: 'disetujui',
      aktorId: dosenPaId,
    });

    // Otomatis tandai notifikasi izin terkait milik Dosen PA sebagai sudah dibaca
    await prisma.notifikasi.updateMany({
      where: {
        userId: dosenPaId,
        refType: 'izin_pa',
        refId: { in: ids },
        dibaca: false,
      },
      data: { dibaca: true },
    });

    // Auto-claim poin internal jika hadir + peran + izin PA sudah lengkap
    for (const izin of izinList) {
      try {
        await cairkanPoinPartisipasi(izin.partisipasiId);
      } catch (err) {
        console.error(`[putuskanIzinPABulk] Gagal auto-claim partisipasi ${izin.partisipasiId}:`, err);
      }
    }

    res.json({ success: true, message: `${ids.length} izin berhasil disetujui.` });
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      const errorMsg = error.issues.map((i) => i.message).join(', ') || 'Validasi gagal';
      return res.status(400).json({ success: false, message: errorMsg, errors: error.issues });
    }
    next(error);
  }
};

// ==================== KEPUTUSAN IZIN ====================

// PUT /api/dosen/persetujuan/:id — Dosen PA menyetujui / menolak izin
export const putuskanIzinPA = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const dosenPaId = BigInt(req.user!.id);
    const { id } = req.params;
    const body = izinDecisionSchema.parse(req.body);

    const izin = await prisma.izinPA.findUnique({
      where: { id: BigInt(id as string) },
      include: { partisipasi: true },
    });

    if (!izin) {
      return res.status(404).json({ success: false, message: 'Izin PA tidak ditemukan' });
    }
    if (izin.dosenPaId !== dosenPaId) {
      return res.status(403).json({ success: false, message: 'Izin ini bukan untuk Anda' });
    }
    if (izin.status !== 'diajukan') {
      return res.status(400).json({
        success: false,
        message: `Izin PA sudah berstatus '${izin.status}' dan tidak dapat diputuskan ulang.`,
      });
    }
    if (izin.partisipasi.status === 'dibatalkan') {
      return res.status(400).json({
        success: false,
        message: 'Partisipasi mahasiswa pada kegiatan ini sudah dibatalkan.',
      });
    }
    if ((body.status === 'ditolak' || body.status === 'revisi') && !body.alasan) {
      return res.status(400).json({ success: false, message: 'Alasan penolakan/revisi wajib diisi' });
    }

    const updatedIzin = await prisma.$transaction(async (tx) => {
      const updated = await tx.izinPA.update({
        where: { id: BigInt(id as string) },
        data: {
          status: body.status,
          alasan: body.alasan,
          decidedAt: new Date(),
        },
      });

      if (izin.partisipasi.status !== 'hadir') {
        let statusPartisipasi = 'disetujui_pa';
        if (body.status === 'ditolak') statusPartisipasi = 'ditolak_pa';
        if (body.status === 'revisi') statusPartisipasi = 'revisi_pa';

        await tx.partisipasi.update({
          where: { id: izin.partisipasiId },
          data: { status: statusPartisipasi as any },
        });
      }

      return updated;
    });

    // Notifikasi ke mahasiswa
    let statusText = 'disetujui ✅';
    if (body.status === 'ditolak') statusText = 'ditolak ❌';
    if (body.status === 'revisi') statusText = 'diminta revisi ⚠️';
    
    await NotifikasiService.kirim({
      userId: izin.partisipasi.mahasiswaId,
      judul: `Izin Kegiatan ${statusText}`,
      isi: `Izin Anda untuk mengikuti kegiatan telah ${statusText} oleh Dosen PA.${body.alasan ? ` Alasan: ${body.alasan}` : ''}`,
      refType: 'izin_pa',
      refId: BigInt(id as string),
    });

    await logAudit({
      entitas: 'izin_pa',
      entitasId: BigInt(id as string),
      aksi: body.status === 'disetujui' ? 'setujui' : (body.status === 'revisi' ? 'revisi' : 'tolak'),
      statusLama: 'diajukan',
      statusBaru: body.status,
      aktorId: dosenPaId,
    });

    // Otomatis tandai notifikasi izin terkait milik Dosen PA sebagai sudah dibaca
    await prisma.notifikasi.updateMany({
      where: {
        userId: dosenPaId,
        refType: 'izin_pa',
        refId: BigInt(id as string),
        dibaca: false,
      },
      data: { dibaca: true },
    });

    // Auto-claim poin internal jika status disetujui dan syarat lengkap
    if (body.status === 'disetujui') {
      try {
        await cairkanPoinPartisipasi(izin.partisipasiId);
      } catch (err) {
        console.error(`[putuskanIzinPA] Gagal auto-claim partisipasi ${izin.partisipasiId}:`, err);
      }
    }

    res.json({ success: true, data: { ...updatedIzin, id: updatedIzin.id.toString(), partisipasiId: updatedIzin.partisipasiId.toString(), dosenPaId: updatedIzin.dosenPaId.toString() } });
  } catch (error: any) {
    if (error instanceof z.ZodError) {
      const errorMsg = error.issues.map((i) => i.message).join(', ') || 'Validasi gagal';
      return res.status(400).json({ success: false, message: errorMsg, errors: error.issues });
    }
    next(error);
  }
};

// ==================== SARAN PA ====================

// POST /api/dosen/saran — Dosen PA memberikan saran
export const createSaranPA = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const dosenPaId = BigInt(req.user!.id);
    const mahasiswaId = BigInt(req.body.mahasiswaId);
    const isi = req.body.isi as string;

    if (!isi || isi.length < 3) {
      return res.status(400).json({ success: false, message: 'Isi saran minimal 3 karakter' });
    }

    // Verifikasi relasi bimbingan
    const mahasiswa = await prisma.mahasiswa.findUnique({ where: { userId: mahasiswaId } });
    if (!mahasiswa || mahasiswa.dosenPaId !== dosenPaId) {
      return res.status(403).json({ success: false, message: 'Bukan mahasiswa bimbingan Anda' });
    }

    const saran = await prisma.saranPA.create({
      data: { dosenPaId, mahasiswaId, isi },
    });

    await NotifikasiService.kirim({
      userId: mahasiswaId,
      judul: 'Saran dari Dosen PA',
      isi: `Dosen PA Anda memberikan saran baru.`,
      refType: 'saran_pa',
      refId: saran.id,
    });

    res.status(201).json({ success: true, data: { ...saran, id: saran.id.toString(), dosenPaId: saran.dosenPaId.toString(), mahasiswaId: saran.mahasiswaId.toString() } });
  } catch (error) {
    next(error);
  }
};

// GET /api/dosen/saran?mahasiswaId=X — Daftar saran PA
export const getSaranPA = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const dosenPaId = BigInt(req.user!.id);
    if (!req.query.mahasiswaId) {
      return res.status(400).json({ success: false, message: 'Parameter mahasiswaId wajib diisi' });
    }
    const mahasiswaId = BigInt(req.query.mahasiswaId as string);

    // Verifikasi relasi bimbingan (tutup IDOR baca saran mahasiswa lain)
    const mahasiswa = await prisma.mahasiswa.findUnique({
      where: { userId: mahasiswaId },
      select: { dosenPaId: true },
    });
    if (!mahasiswa || mahasiswa.dosenPaId !== dosenPaId) {
      return res.status(403).json({ success: false, message: 'Bukan mahasiswa bimbingan Anda' });
    }

    const data = await prisma.saranPA.findMany({
      where: { mahasiswaId },
      include: {
        dosenPA: {
          include: { user: { select: { nama: true } } },
        },
      },
      orderBy: { createdAt: 'desc' },
    });
    
    const serializedData = data.map(s => ({
        ...s,
        id: s.id.toString(),
        dosenPaId: s.dosenPaId.toString(),
        mahasiswaId: s.mahasiswaId.toString(),
        dosenPA: {
            ...s.dosenPA,
            userId: s.dosenPA.userId.toString()
        }
    }));
    
    res.json({ success: true, data: serializedData });
  } catch (error) {
    next(error);
  }
};
