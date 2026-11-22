import fs from 'fs'
import crypto from 'crypto'
import multer from 'multer'
import env from '../config/env.js'
import ApiError from '../utils/ApiError.js'

export const IMAGE_MIME = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
}

// The first bytes of a real file of each type. multer only sees the Content-Type the client claims, so check the content too.
const SIGNATURES = {
  'image/jpeg': (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/png': (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  'image/webp': (b) => b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP',
  'application/pdf': (b) => b.toString('ascii', 0, 5) === '%PDF-',
}

/** After multer: rejects files whose content doesn't match their declared type (the errorHandler then deletes them). */
async function verifySignatures(req, res, next) {
  const files = [req.file, ...(Array.isArray(req.files) ? req.files : Object.values(req.files ?? {}).flat())].filter(Boolean)
  for (const file of files) {
    const handle = await fs.promises.open(file.path, 'r')
    const head = Buffer.alloc(12)
    try {
      await handle.read(head, 0, 12, 0)
    } finally {
      await handle.close()
    }
    if (!SIGNATURES[file.mimetype]?.(head)) {
      throw new ApiError(400, 'The file is not a valid image or PDF', { [file.fieldname]: 'The file content does not match its type' }, 'VALIDATION_ERROR')
    }
  }
  next()
}

export function createUpload({ dir, maxSizeMB, allowedMime }) {
  fs.mkdirSync(dir, { recursive: true })

  const uploader = multer({
    storage: multer.diskStorage({
      destination: (req, file, cb) => cb(null, dir),
      // Extension comes from the validated mimetype, never from the client's filename
      filename: (req, file, cb) =>
        cb(null, `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${allowedMime[file.mimetype]}`),
    }),
    limits: { fileSize: maxSizeMB * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
      if (allowedMime[file.mimetype]) return cb(null, true)
      const allowed = Object.values(allowedMime).map((ext) => ext.slice(1).toUpperCase()).join(', ')
      cb(new ApiError(400, 'File type not allowed', { [file.fieldname]: `Allowed file types: ${allowed}` }))
    },
  })

  // Same API as multer's single / array / fields, but each also checks the saved files' real type
  return {
    single: (name) => [uploader.single(name), verifySignatures],
    array: (name, max) => [uploader.array(name, max), verifySignatures],
    fields: (spec) => [uploader.fields(spec), verifySignatures],
  }
}

/** Identity documents — private, never served statically */
export const kycUpload = createUpload({ dir: env.kyc.dir, maxSizeMB: env.kyc.maxSizeMB, allowedMime: IMAGE_MIME })

/** Share certificates uploaded by admins — private */
export const certificateUpload = createUpload({
  dir: env.certificates.dir,
  maxSizeMB: 10,
  allowedMime: { 'application/pdf': '.pdf', ...IMAGE_MIME },
})

/** Payment settings files (Zelle QR) — private, served to eligible users only */
export const settingsUpload = createUpload({ dir: env.settingsDir, maxSizeMB: 2, allowedMime: IMAGE_MIME })

/** Screenshots attached to support tickets — private, served to the ticket owner and admins only */
export const supportUpload = createUpload({ dir: env.supportDir, maxSizeMB: 10, allowedMime: IMAGE_MIME })

/** Removes every file multer saved for this request (used when the request fails). */
export function cleanupUploadedFiles(req) {
  const files = [req.file, ...(Array.isArray(req.files) ? req.files : Object.values(req.files ?? {}).flat())]
  for (const file of files) {
    if (file?.path) fs.promises.unlink(file.path).catch(() => {})
  }
}
