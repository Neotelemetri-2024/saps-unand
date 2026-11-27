import { useRef, useState } from 'react'
import { toast } from 'sonner'
import { ExternalLink, Image as ImageIcon, Trash2, Upload } from 'lucide-react'
import { uploadFlyerKegiatan } from '../services/kegiatanService'
import { resolveUploadUrl } from '../services/apiClient'

const ALLOWED_TYPES = ['image/jpeg', 'image/png', 'image/webp']
const MAX_BYTES = 3 * 1024 * 1024 // 3MB

/**
 * Bagian input opsional untuk Kegiatan Internal:
 * 1. Link Formulir Pendaftaran Eksternal (Google Form / Microsoft Form / web seleksi)
 * 2. Flyer / Poster Kegiatan (JPG / PNG / WebP, maks. 3MB)
 */
export default function KegiatanMediaFields({
  linkPendaftaran = '',
  onChangeLinkPendaftaran,
  flyerUrl = '',
  onChangeFlyerUrl,
}) {
  const fileInputRef = useRef(null)
  const [uploading, setUploading] = useState(false)

  const resolvedFlyer = resolveUploadUrl(flyerUrl)

  const handleFileChange = async (e) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return

    if (!ALLOWED_TYPES.includes(file.type)) {
      toast.error('Format file tidak didukung. Gunakan gambar JPG, PNG, atau WebP.')
      return
    }
    if (file.size > MAX_BYTES) {
      toast.error('Ukuran flyer maksimal 3MB.')
      return
    }

    setUploading(true)
    try {
      const data = await uploadFlyerKegiatan(file)
      if (!data?.url) throw new Error('Server tidak mengembalikan URL flyer.')
      onChangeFlyerUrl?.(data.url)
      toast.success('Flyer kegiatan berhasil diunggah!')
    } catch (err) {
      toast.error(err.message || 'Gagal mengunggah flyer kegiatan')
    } finally {
      setUploading(false)
    }
  }

  return (
    <div className="space-y-5 border-t border-base-300 pt-5">
      {/* Link Formulir Pendaftaran Eksternal (Opsional) */}
      <div>
        <label className="mb-1 block text-sm font-medium text-base-content">
          Link Formulir Pendaftaran Eksternal <span className="text-xs font-normal text-base-content/50">(Opsional)</span>
        </label>
        <div className="relative">
          <input
            type="url"
            value={linkPendaftaran || ''}
            onChange={(e) => onChangeLinkPendaftaran?.(e.target.value)}
            placeholder="https://forms.gle/... atau link Microsoft Form"
            maxLength={500}
            className="input input-bordered w-full pr-10 text-sm"
          />
          <ExternalLink className="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-base-content/40" />
        </div>
        <p className="mt-1 text-xs text-base-content/60">
          Isi jika kegiatan membutuhkan persyaratan tambahan (esai, upload berkas, seleksi, dll.). Mahasiswa akan diarahkan mengisi formulir ini sebelum menyelesaikan pendaftaran di SAPS.
        </p>
      </div>

      {/* Upload Flyer / Poster Kegiatan (Opsional) */}
      <div>
        <label className="mb-1 block text-sm font-medium text-base-content">
          Flyer / Poster Kegiatan <span className="text-xs font-normal text-base-content/50">(Opsional, JPG/PNG/WebP maks. 3MB)</span>
        </label>

        <input
          ref={fileInputRef}
          type="file"
          accept="image/jpeg,image/png,image/webp"
          onChange={handleFileChange}
          className="hidden"
        />

        {resolvedFlyer ? (
          <div className="flex flex-col gap-3 rounded-lg border border-base-300 bg-base-200/40 p-3 sm:flex-row sm:items-center">
            <a
              href={resolvedFlyer}
              target="_blank"
              rel="noopener noreferrer"
              className="block shrink-0 overflow-hidden rounded-md border border-base-300 bg-base-100"
            >
              <img
                src={resolvedFlyer}
                alt="Preview Flyer Kegiatan"
                className="h-36 w-28 object-cover sm:h-32 sm:w-24"
              />
            </a>
            <div className="flex flex-1 flex-col gap-2">
              <p className="text-sm font-medium text-base-content">Flyer terpasang</p>
              <p className="text-xs text-base-content/60">
                Flyer ini akan ditampilkan kepada mahasiswa di halaman Detail Kegiatan Internal.
              </p>
              <div className="flex flex-wrap gap-2 pt-1">
                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => fileInputRef.current?.click()}
                  className="btn btn-outline btn-xs"
                >
                  {uploading ? <span className="loading loading-spinner loading-xs" /> : <Upload className="h-3.5 w-3.5" />}
                  Ganti Flyer
                </button>
                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => onChangeFlyerUrl?.('')}
                  className="btn btn-ghost btn-xs text-error"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Hapus
                </button>
              </div>
            </div>
          </div>
        ) : (
          <button
            type="button"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
            className="flex w-full flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-base-300 bg-base-200/30 px-4 py-6 text-center transition hover:border-primary hover:bg-primary/5 disabled:opacity-60"
          >
            {uploading ? (
              <span className="loading loading-spinner loading-md text-primary" />
            ) : (
              <ImageIcon className="h-7 w-7 text-base-content/40" />
            )}
            <div className="text-sm font-medium text-base-content">
              {uploading ? 'Mengunggah flyer…' : 'Klik untuk unggah flyer / poster kegiatan'}
            </div>
            <p className="text-xs text-base-content/50">Format JPG, PNG, atau WebP · Maksimal 3MB</p>
          </button>
        )}
      </div>
    </div>
  )
}
