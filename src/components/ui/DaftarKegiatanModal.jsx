import { useEffect, useState } from 'react'
import { CheckCircle2, ExternalLink, FileCheck2, Info, X } from 'lucide-react'

/**
 * Modal Pendaftaran Kegiatan Internal:
 * - Jika kegiatan TIDAK punya linkPendaftaran: konfirmasi pendaftaran 1 langkah yang bersih.
 * - Jika kegiatan PUNYA linkPendaftaran (Google Form / Microsoft Form / web seleksi):
 *   alur 2 langkah — mahasiswa wajib membuka link formulir eksternal terlebih dahulu
 *   dan mencentang konfirmasi sebelum tombol "Konfirmasi & Daftar di SAPS" aktif.
 */
export default function DaftarKegiatanModal({
  isOpen,
  kegiatan,
  loading = false,
  onConfirm,
  onCancel,
}) {
  const [hasOpenedForm, setHasOpenedForm] = useState(false)
  const [confirmedForm, setConfirmedForm] = useState(false)

  useEffect(() => {
    if (isOpen) {
      setHasOpenedForm(false)
      setConfirmedForm(false)
    }
  }, [isOpen, kegiatan?.id])

  if (!isOpen || !kegiatan) return null

  const hasExternalForm = Boolean(kegiatan.linkPendaftaran && kegiatan.linkPendaftaran.trim())
  const canSubmit = !loading && (!hasExternalForm || (hasOpenedForm && confirmedForm))

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[1px]">
      <div className="w-full max-w-lg overflow-hidden rounded-xl bg-base-100 shadow-2xl">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-base-300 px-5 py-4">
          <div>
            <h3 className="text-base font-bold text-base-content">
              {hasExternalForm ? 'Pendaftaran dengan Formulir Eksternal' : 'Konfirmasi Pendaftaran'}
            </h3>
            <p className="mt-0.5 text-xs text-base-content/60 line-clamp-1">{kegiatan.nama}</p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            disabled={loading}
            className="btn btn-ghost btn-xs btn-circle"
            aria-label="Tutup"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="space-y-4 px-5 py-4">
          {hasExternalForm ? (
            <>
              <div className="flex items-start gap-2.5 rounded-lg border border-info/30 bg-info/10 p-3 text-xs text-base-content/80">
                <Info className="mt-0.5 h-4 w-4 shrink-0 text-info" />
                <p>
                  Penyelenggara mensyaratkan pengisian formulir eksternal (Google Form / Microsoft Form / halaman seleksi) untuk kelengkapan persyaratan. Selesaikan kedua langkah berikut agar pendaftaran dan poin Anda tercatat di SAPS.
                </p>
              </div>

              {/* Langkah 1 */}
              <div className={`rounded-lg border p-3.5 transition ${hasOpenedForm ? 'border-success/50 bg-success/5' : 'border-base-300 bg-base-200/40'}`}>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold uppercase tracking-wide text-base-content/70">
                    Langkah 1 · Isi Formulir Penyelenggara
                  </span>
                  {hasOpenedForm && (
                    <span className="inline-flex items-center gap-1 text-xs font-medium text-success">
                      <CheckCircle2 className="h-3.5 w-3.5" /> Dibuka
                    </span>
                  )}
                </div>
                <p className="mt-1 text-xs text-base-content/60">
                  Klik tombol di bawah untuk membuka formulir di tab baru dan lengkapi persyaratan yang diminta.
                </p>
                <a
                  href={kegiatan.linkPendaftaran}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => setHasOpenedForm(true)}
                  className="btn btn-primary btn-sm mt-3 w-full gap-2"
                >
                  <ExternalLink className="h-4 w-4" />
                  Buka &amp; Isi Formulir Pendaftaran
                </a>
              </div>

              {/* Langkah 2 */}
              <div className={`rounded-lg border p-3.5 transition ${!hasOpenedForm ? 'border-base-300/60 bg-base-200/20 opacity-60' : 'border-base-300 bg-base-100'}`}>
                <div className="flex items-center gap-2">
                  <FileCheck2 className="h-4 w-4 text-primary" />
                  <span className="text-xs font-bold uppercase tracking-wide text-base-content/70">
                    Langkah 2 · Konfirmasi Pendaftaran di SAPS
                  </span>
                </div>
                <label className="mt-2.5 flex cursor-pointer items-start gap-2.5">
                  <input
                    type="checkbox"
                    className="checkbox checkbox-primary checkbox-sm mt-0.5"
                    disabled={!hasOpenedForm || loading}
                    checked={confirmedForm}
                    onChange={(e) => setConfirmedForm(e.target.checked)}
                  />
                  <span className="text-xs leading-relaxed text-base-content/80">
                    Saya sudah mengisi dan mengirim formulir pendaftaran eksternal di atas. Saya memahami bahwa kehadiran dan perolehan poin tetap diverifikasi oleh penyelenggara.
                  </span>
                </label>
              </div>
            </>
          ) : (
            <p className="text-sm text-base-content/80">
              Apakah Anda yakin ingin mendaftar pada kegiatan{' '}
              <span className="font-semibold text-base-content">&ldquo;{kegiatan.nama}&rdquo;</span>?
              {kegiatan.poinRingkas && (
                <span className="mt-2 block text-xs text-base-content/60">
                  Estimasi perolehan poin kegiatan ini: <strong className="text-primary">{kegiatan.poinRingkas}</strong> (sesuai peran terverifikasi).
                </span>
              )}
            </p>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-base-300 bg-base-200/30 px-5 py-3">
          <button
            type="button"
            onClick={onCancel}
            disabled={loading}
            className="btn btn-ghost btn-sm"
          >
            Batal
          </button>
          <button
            type="button"
            disabled={!canSubmit}
            onClick={() => onConfirm?.(kegiatan)}
            className="btn btn-primary btn-sm"
          >
            {loading ? (
              <span className="loading loading-spinner loading-xs" />
            ) : hasExternalForm ? (
              'Selesaikan Pendaftaran di SAPS'
            ) : (
              'Ya, Daftar Sekarang'
            )}
          </button>
        </div>
      </div>
    </div>
  )
}
