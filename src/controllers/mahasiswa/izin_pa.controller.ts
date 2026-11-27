import { Request, Response, NextFunction } from 'express';
import prisma from '../../lib/prisma';
import { NotifikasiService } from '../../services/notifikasi.service';

const ASAL_INTERNAL = ['kurikuler_ukm', 'kurikuler_ukmf', 'universitas'] as const;

function isAsalInternal(asal: string | null | undefined) {
  return !!asal && (ASAL_INTERNAL as readonly string[]).includes(asal);
}

// 1. Mengajukan Izin PA (dari Riwayat Kegiatan Internal maupun Katalog)
export const ajukanIzinPA = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const { partisipasiId, kegiatanId, peranId: rawPeranId } = req.body;
    let peranId = rawPeranId;

    if (!partisipasiId && !kegiatanId) {
      return res.status(400).json({ success: false, message: 'Harap sertakan ID partisipasi atau ID kegiatan' });
    }

    const mahasiswa = await prisma.mahasiswa.findUnique({
      where: { userId: BigInt(userId) },
      include: {
        user: { select: { nama: true } }
      }
    });

    if (!mahasiswa || !mahasiswa.dosenPaId) {
      return res.status(400).json({ success: false, message: 'Anda belum memiliki Dosen PA' });
    }

    let targetPartisipasi: any = null;
    let targetKegiatan: any = null;

    if (partisipasiId) {
      targetPartisipasi = await prisma.partisipasi.findUnique({
        where: { id: BigInt(partisipasiId) },
        include: { kegiatan: true }
      });
      if (!targetPartisipasi || targetPartisipasi.mahasiswaId !== BigInt(userId)) {
        return res.status(404).json({ success: false, message: 'Partisipasi kegiatan tidak ditemukan.' });
      }
      targetKegiatan = targetPartisipasi.kegiatan;
    } else {
      const usedKegiatanId = parseInt(kegiatanId);
      targetKegiatan = await prisma.kegiatan.findUnique({ where: { id: usedKegiatanId } });
      if (!targetKegiatan) {
        return res.status(404).json({ success: false, message: 'Kegiatan yang dipilih tidak ditemukan.' });
      }
      targetPartisipasi = await prisma.partisipasi.findUnique({
        where: { kegiatanId_mahasiswaId: { kegiatanId: usedKegiatanId, mahasiswaId: BigInt(userId) } }
      });
    }

    const internal = isAsalInternal(targetKegiatan.asal);

    if (targetKegiatan.deletedAt) {
      return res.status(404).json({
        success: false,
        message: 'Kegiatan tidak ditemukan atau sudah dihapus.',
      });
    }

    if (targetKegiatan.tanpaPersetujuanPa) {
      return res.status(400).json({
        success: false,
        message: 'Kegiatan ini tidak memerlukan izin Dosen PA.',
      });
    }

    if (!internal) {
      if (targetKegiatan.status !== 'disetujui' && targetKegiatan.status !== 'terpublikasi') {
        return res.status(400).json({
          success: false,
          message: 'Hanya kegiatan yang telah disetujui yang dapat diajukan izin PA.',
        });
      }
      if (!peranId && !targetPartisipasi?.peranVerifId) {
        // Fallback otomatis peran default 'Peserta' jika tidak dikirimkan
        const defaultPeran = await prisma.mpPeran.findFirst({
          where: {
            nama: { contains: 'Peserta' },
            deletedAt: null,
            NOT: { nama: { startsWith: '(tidak digunakan)' } },
          },
          orderBy: { id: 'asc' },
        });
        if (defaultPeran) {
          peranId = defaultPeran.id;
        } else {
          return res.status(400).json({ success: false, message: 'Harap pilih peran' });
        }
      }
    } else {
      if (!['disetujui', 'terpublikasi', 'berlangsung', 'selesai'].includes(targetKegiatan.status)) {
        return res.status(400).json({
          success: false,
          message: 'Kegiatan internal belum disetujui, tidak dapat mengajukan izin PA.',
        });
      }
      if (!targetPartisipasi || targetPartisipasi.status === 'dibatalkan') {
        return res.status(400).json({
          success: false,
          message: 'Anda belum terdaftar sebagai peserta kegiatan ini',
        });
      }
      if (targetPartisipasi.status === 'tidak_hadir' || targetPartisipasi.kehadiran === false) {
        return res.status(400).json({
          success: false,
          message: 'Tidak dapat mengajukan izin PA karena status kehadiran Anda Tidak Hadir.',
        });
      }
      // Kehadiran & peran boleh belum diisi — auto-claim menunggu keduanya + izin PA
    }

    const result = await prisma.$transaction(async (tx: any) => {
      let partisipasi = targetPartisipasi;

      if (internal) {
        const izinDisetujui = await tx.izinPA.findFirst({
          where: { partisipasiId: partisipasi.id, status: 'disetujui' },
          orderBy: { createdAt: 'desc' },
        });
        if (izinDisetujui) {
          throw new Error('Izin PA untuk kegiatan ini sudah disetujui');
        }

        const izinDiajukan = await tx.izinPA.findFirst({
          where: { partisipasiId: partisipasi.id, status: 'diajukan' },
          orderBy: { createdAt: 'desc' },
        });
        if (izinDiajukan) {
          throw new Error('Izin PA untuk kegiatan ini sudah diajukan dan sedang menunggu keputusan Dosen PA');
        }

        if (partisipasi.status !== 'hadir') {
          partisipasi = await tx.partisipasi.update({
            where: { id: partisipasi.id },
            data: { status: 'menunggu_izin_pa' }
          });
        }
      } else if (!partisipasi) {
        partisipasi = await tx.partisipasi.create({
          data: {
            kegiatanId: targetKegiatan.id,
            mahasiswaId: BigInt(userId),
            status: 'menunggu_izin_pa'
          }
        });
      } else {
        if (partisipasi.status !== 'hadir') {
          partisipasi = await tx.partisipasi.update({
            where: { id: partisipasi.id },
            data: { status: 'menunggu_izin_pa' }
          });
        }
      }

      const usedPeranId = internal
        ? partisipasi.peranVerifId
        : (peranId ? parseInt(peranId) : partisipasi.peranVerifId);

      if (usedPeranId) {
        let klaim = await tx.klaimPoin.findFirst({
          where: { partisipasiId: partisipasi.id }
        });

        if (!klaim) {
          await tx.klaimPoin.create({
            data: {
              partisipasiId: partisipasi.id,
              peranUsulanId: usedPeranId,
              status: 'draft'
            }
          });
        } else {
          await tx.klaimPoin.update({
            where: { id: klaim.id },
            data: {
              peranUsulanId: usedPeranId,
              ...(klaim.status === 'disetujui' ? {} : { status: 'draft' as const }),
            }
          });
        }
      }

      let izin = await tx.izinPA.findFirst({
        where: { partisipasiId: partisipasi.id },
        orderBy: { createdAt: 'desc' },
      });

      if (izin && izin.status !== 'disetujui') {
        izin = await tx.izinPA.update({
          where: { id: izin.id },
          data: {
            status: 'diajukan',
            dosenPaId: mahasiswa.dosenPaId,
            alasan: null,
            decidedAt: null,
          }
        });
      } else if (!izin) {
        izin = await tx.izinPA.create({
          data: {
            partisipasiId: partisipasi.id,
            dosenPaId: mahasiswa.dosenPaId,
            status: 'diajukan'
          }
        });
      } else if (izin.status === 'disetujui') {
        throw new Error('Izin PA untuk kegiatan ini sudah disetujui');
      }

      return { izin, kegiatanNama: targetKegiatan.nama };
    });

    try {
      await NotifikasiService.kirim({
        userId: mahasiswa.dosenPaId,
        judul: 'Permohonan Izin Kegiatan Mahasiswa',
        isi: `${mahasiswa.user.nama} mengajukan permohonan izin untuk mengikuti kegiatan "${result.kegiatanNama}".`,
        refType: 'izin_pa',
        refId: result.izin.id,
      });
    } catch (err) {
      console.error('[ajukanIzinPA] Gagal kirim notifikasi Dosen PA:', err);
    }

    res.status(201).json({
      success: true,
      message: 'Izin berhasil diajukan ke Dosen PA',
      data: {
        izinPaId: result.izin.id.toString(),
        partisipasiId: result.izin.partisipasiId.toString()
      }
    });

  } catch (error: any) {
    const known = [
      'Kegiatan yang dipilih tidak ditemukan',
      'Hanya kegiatan yang telah disetujui yang dapat diajukan izin PA',
      'Harap pilih peran',
      'Anda belum terdaftar sebagai peserta kegiatan ini',
      'Izin PA untuk kegiatan ini sudah disetujui',
      'Izin PA untuk kegiatan ini sudah diajukan dan sedang menunggu keputusan Dosen PA',
    ];
    if (known.includes(error.message)) {
      return res.status(400).json({ success: false, message: error.message });
    }
    next(error);
  }
};

// 2. Mengambil Riwayat Izin PA
export const getRiwayatIzin = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const { status, asal } = req.query;

    const whereClause: any = {
      partisipasi: {
        mahasiswaId: BigInt(userId)
      }
    };

    if (status) {
      whereClause.status = status;
    }

    if (asal) {
      if (asal === 'internal') {
        whereClause.partisipasi.kegiatan = {
          asal: { in: ['kurikuler_ukm', 'kurikuler_ukmf', 'universitas'] }
        };
      } else {
        whereClause.partisipasi.kegiatan = {
          asal: asal as string
        };
      }
    }

    const riwayat = await prisma.izinPA.findMany({
      where: whereClause,
      include: {
        partisipasi: {
          include: {
            kegiatan: {
              include: {
                kategori: true,
                skala: true,
              }
            },
            klaimPoin: {
              include: {
                peranUsulan: true
              }
            },
            peranVerif: true
          }
        }
      },
      orderBy: {
        createdAt: 'desc'
      }
    });

    const formattedData = riwayat
      .filter((item: any) => item.partisipasi && item.partisipasi.kegiatan)
      .map((item: any) => {
        const kg = item.partisipasi.kegiatan;
        const klaim = item.partisipasi.klaimPoin;
        const sudahDiklaim = klaim ? (klaim.status !== 'draft') : false;
        const asal = kg.asal || null;
        return {
          id: item.id.toString(),
          partisipasiId: item.partisipasi.id.toString(),
          statusIzin: item.status,
          alasanDitolak: item.alasan,
          tanggalDiajukan: item.createdAt
            ? new Date(item.createdAt).toISOString()
            : null,
          createdAt: item.createdAt
            ? new Date(item.createdAt).toISOString()
            : null,
          sudahDiklaim,
          // true hanya untuk eksternal yang masih perlu klaim manual
          perluKlaimEksternal: asal === 'eksternal' && !sudahDiklaim && item.status === 'disetujui',
          asal,
          skala: kg.skala?.nama || null,
          tanggal: kg.tanggalMulai
            ? new Date(kg.tanggalMulai).toISOString()
            : null,
          kegiatan: {
            id: kg.id?.toString?.() ?? kg.id,
            nama: kg.nama,
            kategori: kg.kategori?.nama,
            kategoriId: kg.kategoriId,
            skalaId: kg.skalaId,
            skala: kg.skala?.nama || null,
            asal: kg.asal,
            penyelenggara: kg.penyelenggaraExt,
            tanggalMulai: kg.tanggalMulai
              ? new Date(kg.tanggalMulai).toISOString()
              : null,
            tanggalSelesai: kg.tanggalSelesai
              ? new Date(kg.tanggalSelesai).toISOString()
              : null,
            deskripsi: kg.deskripsi,
            linkPenyelenggara: kg.linkPenyelenggara,
            emailPenyelenggara: kg.emailPenyelenggara,
          },
          peran: klaim?.peranUsulan?.nama || item.partisipasi?.peranVerif?.nama || '-',
          peranId: klaim?.peranUsulanId?.toString() || item.partisipasi?.peranVerifId?.toString() || null,
        };
      });

    res.status(200).json({
      success: true,
      message: 'Berhasil mengambil riwayat Izin PA',
      data: formattedData
    });
  } catch (error: any) {
    next(error);
  }
};

// 3. Mengambil Catatan Dosen PA (Saran PA)
export const getCatatanPA = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ success: false, message: 'Unauthorized' });
    }

    const catatan = await prisma.saranPA.findMany({
      where: {
        mahasiswaId: BigInt(userId)
      },
      orderBy: {
        id: 'desc'
      }
    });

    const formattedCatatan = catatan.map((c: any) => ({
      id: c.id.toString(),
      isi: c.isi,
      dosenPaId: c.dosenPaId.toString(),
      createdAt: c.createdAt,
      tanggal: c.createdAt,
    }));

    res.status(200).json({
      success: true,
      message: 'Berhasil mengambil catatan Dosen PA',
      data: formattedCatatan
    });
  } catch (error: any) {
    next(error);
  }
};
