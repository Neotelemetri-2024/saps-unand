import { useState, useEffect } from 'react'
import { useParams, useNavigate } from 'react-router-dom'
import { toast } from 'sonner'
import { Award, Building2, ExternalLink, Image as ImageIcon, Maximize2, X } from 'lucide-react'
import DashboardLayout from '../../components/dashboard/DashboardLayout'
import { getCurrentUser, getKurikulumMahasiswa } from '../../services/authService'
import { get, post, del, resolveUploadUrl } from '../../services/apiClient'
import {
  InfoRow,
  SectionCard,
  DetailBackButton,
  DetailHeader,
  CurriculumAchievementCard,
  formatTanggal,
} from '../../components/ui/DetailComponents'
import { DetailSkeleton } from '../../components/dashboard/Skeleton'
import DaftarKegiatanModal from '../../components/ui/DaftarKegiatanModal'

function normalizeCapaianData(kegiatan, userKurikulumId, userKurikulumNama) {
  if (!kegiatan || !Array.isArray(kegiatan.kegiatanCapaian)) {
    return { kurikulum: userKurikulumNama || '-', capaian: [], subCapaian: [], kegiatanCapaian: [] }
  }

  const allList = kegiatan.kegiatanCapaian

  // Filter ke kurikulum mahasiswa jika tersedia
  let list = allList
  if (userKurikulumId || userKurikulumNama) {
    const filtered = allList.filter((kc) => {
      const kurId = kc.subCapaian?.capaian?.kurikulum?.id ?? kc.capaian?.kurikulum?.id ?? kc.kurikulum?.id
      const kurNama = kc.subCapaian?.capaian?.kurikulum?.nama ?? kc.capaian?.kurikulum?.nama ?? kc.kurikulum?.nama
      if (userKurikulumId && kurId != null) return Number(kurId) === Number(userKurikulumId)
      if (userKurikulumNama && kurNama) return kurNama.trim().toLowerCase() === userKurikulumNama.trim().toLowerCase()
      return false
    })
    list = filtered
  }

  const capaianMap = new Map()
  const subCapaianList = []
  const kurikulumSet = new Set()

  list.forEach((kc) => {
    const cap = kc.subCapaian?.capaian || kc.capaian
    const kurNama = cap?.kurikulum?.nama || kc.kurikulum?.nama || userKurikulumNama || '-'
    const capNama = cap?.nama || cap?.label
    if (kurNama && kurNama !== '-') kurikulumSet.add(kurNama)
    if (capNama) {
      const capKey = `${kurNama}___${capNama}`
      if (!capaianMap.has(capKey)) {
        capaianMap.set(capKey, { label: capNama, kurikulum: kurNama })
      }
    }
    if (kc.subCapaian?.nama || kc.nama) {
      subCapaianList.push({
        label: kc.subCapaian?.nama || kc.nama,
        capaian: capNama || '',
        kurikulum: kurNama,
        persen: kc.alokasiPersen != null ? `${kc.alokasiPersen}%` : '',
      })
    }
  })

  const kurNameResolved =
    userKurikulumNama ||
    Array.from(kurikulumSet).join(', ') ||
    kegiatan.kurikulum?.nama ||
    '-'

  return {
    kurikulum: kurNameResolved,
    capaian: Array.from(capaianMap.values()),
    subCapaian: subCapaianList,
    kegiatanCapaian: list,
  }
}

function DetailKatalogKegiatanInternal() {
  const { id } = useParams()
  const navigate = useNavigate()
  const user = getCurrentUser()

  const [kegiatan, setKegiatan] = useState(null)
  const [loading, setLoading] = useState(true)
  const [actionLoading, setActionLoading] = useState(false)
  const [showDaftarModal, setShowDaftarModal] = useState(false)
  const [showFlyerPreview, setShowFlyerPreview] = useState(false)
  const [userKurikulum, setUserKurikulum] = useState({
    id: user?.kurikulumId ?? null,
    nama: user?.kurikulumNama ?? null,
  })

  const loadData = async () => {
    try {
      setLoading(true)
      let resolvedKurId = user?.kurikulumId ?? null
      let resolvedKurNama = user?.kurikulumNama ?? null

      if (!resolvedKurId && !resolvedKurNama) {
        try {
          const kurData = await getKurikulumMahasiswa()
          if (kurData?.id || kurData?.nama) {
            resolvedKurId = kurData.id ?? null
            resolvedKurNama = kurData.nama ?? null
          }
        } catch {
          // ignore
        }
      }

      const res = await get(`/api/mahasiswa/kegiatan-internal/katalog/${id}`)
      setKegiatan(res?.data || null)

      setUserKurikulum({
        id: resolvedKurId,
        nama: resolvedKurNama || res?.data?.kurikulumPoinNama || null,
      })
    } catch (err) {
      setKegiatan(null)
      toast.error(err.message || 'Gagal memuat detail kegiatan internal')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    loadData()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id])

  const handleConfirmDaftar = async () => {
    if (!kegiatan) return
    setActionLoading(true)
    try {
      const res = await post(`/api/mahasiswa/kegiatan-internal/katalog/${kegiatan.id}/daftar`)
      toast.success(res?.message || 'Berhasil mendaftar kegiatan')
      setShowDaftarModal(false)
      loadData()
    } catch (err) {
      toast.error(err.message || 'Gagal mendaftar kegiatan')
    } finally {
      setActionLoading(false)
    }
  }

  const handleBatalkan = async () => {
    if (!kegiatan) return
    if (!confirm('Apakah Anda yakin ingin membatalkan pendaftaran?')) return
    setActionLoading(true)
    try {
      const res = await del(`/api/mahasiswa/kegiatan-internal/katalog/${kegiatan.id}/daftar`)
      toast.success(res?.message || 'Pendaftaran dibatalkan')
      loadData()
    } catch (err) {
      toast.error(err.message || 'Gagal membatalkan pendaftaran')
    } finally {
      setActionLoading(false)
    }
  }

  const backToList = () => navigate('/mahasiswa/katalog-kegiatan-internal')

  if (loading) {
    return (
      <DashboardLayout role="mahasiswa" userName={user?.nama || 'Mahasiswa'} userRole="Mahasiswa">
        <DetailSkeleton />
      </DashboardLayout>
    )
  }

  if (!kegiatan) {
    return (
      <DashboardLayout role="mahasiswa" userName={user?.nama || 'Mahasiswa'} userRole="Mahasiswa">
        <div className="flex flex-col items-center justify-center space-y-4 py-20">
          <p className="text-base-content/60">Data tidak ditemukan atau tidak tersedia untuk fakultas Anda.</p>
          <button onClick={backToList} className="btn btn-outline btn-sm">Kembali</button>
        </div>
      </DashboardLayout>
    )
  }

  const tanggalPelaksanaan = formatTanggal(kegiatan.tanggalMulai, kegiatan.tanggalSelesai)
  const kuota = kegiatan.kuota != null ? `${kegiatan.sisaKuota} sisa dari ${kegiatan.kuota} peserta` : '-'
  const resolvedFlyer = resolveUploadUrl(kegiatan.flyerUrl)
  const lingkupLabel =
    kegiatan.lingkup === 'Fakultas'
      ? `Khusus ${kegiatan.fakultasNama || 'Fakultas'}`
      : 'Terbuka untuk Seluruh Fakultas (Universitas)'

  const capaianData = normalizeCapaianData(kegiatan, userKurikulum.id, userKurikulum.nama)
  const daftarPoin = Array.isArray(kegiatan.daftarPoin) ? kegiatan.daftarPoin : []

  const statusPendaftaranLabel = {
    belum_daftar: 'Belum Terdaftar',
    menunggu_izin_pa: 'Menunggu Izin Dosen PA',
    disetujui_pa: 'Disetujui Dosen PA',
    terdaftar: 'Terdaftar',
    hadir: 'Hadir',
    selesai: 'Selesai',
  }[kegiatan.statusPendaftaran] || kegiatan.statusPendaftaran

  return (
    <DashboardLayout role="mahasiswa" userName={user?.nama || 'Mahasiswa'} userRole="Mahasiswa">
      <DaftarKegiatanModal
        isOpen={showDaftarModal}
        kegiatan={kegiatan}
        loading={actionLoading}
        onConfirm={handleConfirmDaftar}
        onCancel={() => setShowDaftarModal(false)}
      />

      {/* Lightbox Preview Flyer */}
      {showFlyerPreview && resolvedFlyer && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
          onClick={() => setShowFlyerPreview(false)}
        >
          <div className="relative max-h-[90vh] max-w-4xl" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              onClick={() => setShowFlyerPreview(false)}
              className="btn btn-circle btn-sm absolute -right-3 -top-3 bg-base-100 text-base-content shadow-lg"
              aria-label="Tutup preview flyer"
            >
              <X className="h-4 w-4" />
            </button>
            <img
              src={resolvedFlyer}
              alt={`Flyer ${kegiatan.nama}`}
              className="max-h-[85vh] w-auto rounded-lg object-contain shadow-2xl"
            />
          </div>
        </div>
      )}

      <div className="space-y-5">
        <DetailBackButton onClick={backToList} />

        <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-start">
          <DetailHeader
            title="Detail Kegiatan Internal"
            description="Informasi lengkap kegiatan internal, bobot poin, dan syarat pendaftaran Anda."
            status={kegiatan.statusKegiatan}
          />
          <div className="flex flex-wrap gap-2">
            {!kegiatan.sudahDaftar && kegiatan.statusKegiatan === 'Berlangsung' && (kegiatan.sisaKuota === null || kegiatan.sisaKuota > 0) && (
              <button
                onClick={() => setShowDaftarModal(true)}
                disabled={actionLoading}
                className="btn btn-primary btn-sm"
              >
                {actionLoading ? <span className="loading loading-spinner loading-xs" /> : 'Daftar Sekarang'}
              </button>
            )}
            {kegiatan.sudahDaftar && ['menunggu_izin_pa', 'terdaftar', 'disetujui_pa'].includes(kegiatan.statusPendaftaran) && kegiatan.statusKegiatan === 'Berlangsung' && (
              <button
                onClick={handleBatalkan}
                disabled={actionLoading}
                className="btn btn-error btn-outline btn-sm"
              >
                {actionLoading ? <span className="loading loading-spinner loading-xs" /> : 'Batalkan Pendaftaran'}
              </button>
            )}
          </div>
        </div>

        {/* Grid Informasi Kegiatan + Flyer (jika ada) */}
        <div className={resolvedFlyer ? 'grid grid-cols-1 gap-5 lg:grid-cols-3' : ''}>
          <div className={resolvedFlyer ? 'lg:col-span-2' : ''}>
            <SectionCard title="Informasi Kegiatan">
              <InfoRow label="Nama Kegiatan" value={kegiatan.nama} />
              <InfoRow label="Penyelenggara" value={kegiatan.penyelenggara} />
              <InfoRow
                label="Lingkup Peserta"
                value={
                  <span className={`inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium ${
                    kegiatan.lingkup === 'Fakultas'
                      ? 'bg-amber-100 text-amber-800'
                      : 'bg-emerald-100 text-emerald-800'
                  }`}>
                    <Building2 className="h-3.5 w-3.5" />
                    {lingkupLabel}
                  </span>
                }
              />
              <InfoRow label="Jenis / Kategori" value={kegiatan.kategori} />
              <InfoRow label="Skala" value={kegiatan.skala} />
              <InfoRow label="Tanggal Pelaksanaan" value={tanggalPelaksanaan} />
              <InfoRow label="Lokasi" value={kegiatan.lokasi || '-'} />
              <InfoRow label="Izin Dosen PA" value={kegiatan.tanpaPersetujuanPa ? 'Tidak Diperlukan' : 'Diperlukan'} />
              <InfoRow label="Kuota" value={kuota} />
              {kegiatan.linkPendaftaran && (
                <InfoRow
                  label="Formulir Eksternal"
                  value={
                    <a
                      href={kegiatan.linkPendaftaran}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 font-medium text-primary hover:underline break-all"
                    >
                      <ExternalLink className="h-3.5 w-3.5 shrink-0" />
                      Buka Formulir Pendaftaran Penyelenggara
                    </a>
                  }
                />
              )}
              {kegiatan.deskripsi && kegiatan.deskripsi !== '-' && (
                <InfoRow label="Deskripsi" value={kegiatan.deskripsi} multiline />
              )}
            </SectionCard>
          </div>

          {resolvedFlyer && (
            <div className="card bg-base-100 p-5">
              <div className="mb-3 flex items-center justify-between">
                <h3 className="flex items-center gap-2 text-sm font-bold text-base-content">
                  <ImageIcon className="h-4 w-4 text-primary" />
                  Flyer Kegiatan
                </h3>
                <button
                  type="button"
                  onClick={() => setShowFlyerPreview(true)}
                  className="btn btn-ghost btn-xs gap-1 text-primary"
                >
                  <Maximize2 className="h-3.5 w-3.5" />
                  Perbesar
                </button>
              </div>
              <button
                type="button"
                onClick={() => setShowFlyerPreview(true)}
                className="group relative block w-full overflow-hidden rounded-lg border border-base-300 bg-base-200/40"
              >
                <img
                  src={resolvedFlyer}
                  alt={`Flyer ${kegiatan.nama}`}
                  className="max-h-[420px] w-full object-contain transition duration-200 group-hover:scale-[1.01]"
                />
              </button>
            </div>
          )}
        </div>

        {/* Transparansi Perolehan Poin per Peran */}
        {daftarPoin.length > 0 && (
          <div className="card bg-base-100 p-5">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="flex items-center gap-2 text-base font-bold text-base-content">
                  <Award className="h-4 w-4 text-primary" />
                  Estimasi Perolehan Poin
                </h3>
                <p className="mt-0.5 text-xs text-base-content/60">
                  Berdasarkan matriks poin kurikulum Anda{kegiatan.kurikulumPoinNama ? ` (${kegiatan.kurikulumPoinNama})` : ''}. Poin cair setelah peran &amp; kehadiran diverifikasi penyelenggara{kegiatan.tanpaPersetujuanPa ? '' : ' serta izin Dosen PA disetujui'}.
                </p>
              </div>
              {kegiatan.poinRingkas && (
                <span className="badge badge-primary badge-outline font-semibold">
                  {kegiatan.poinRingkas}
                </span>
              )}
            </div>
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
              {daftarPoin.map((item) => (
                <div
                  key={item.peranId}
                  className="flex items-center justify-between rounded-lg border border-base-300 bg-base-200/40 px-3.5 py-2.5"
                >
                  <span className="text-sm font-medium text-base-content">{item.peranNama}</span>
                  <span className="badge badge-primary badge-sm font-bold tabular-nums">
                    +{item.poin} poin
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        {kegiatan.sudahDaftar && (
          <SectionCard title="Status Partisipasi Anda">
            <InfoRow label="Status Pendaftaran" value={statusPendaftaranLabel} />
          </SectionCard>
        )}

        {(capaianData.capaian.length > 0 || capaianData.subCapaian.length > 0 || (capaianData.kegiatanCapaian && capaianData.kegiatanCapaian.length > 0)) && (
          <CurriculumAchievementCard
            kurikulum={capaianData.kurikulum}
            capaian={capaianData.capaian}
            subCapaian={capaianData.subCapaian}
            kegiatanCapaian={capaianData.kegiatanCapaian}
          />
        )}
      </div>
    </DashboardLayout>
  )
}

export default DetailKatalogKegiatanInternal
