import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import multer from 'multer'
import env from '../config/env.js'
import ApiError from '../utils/ApiError.js'
import { writeSealedFile } from '../utils/atRest.js'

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

// Extension comes from the validated mimetype, never from the client's filename
const fileName = (allowedMime, file) => `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${allowedMime[file.mimetype]}`

/** Multer storage that writes each file sealed (utils/atRest.js): AES-256-GCM, opened only to be served. */
function sealedStorage(dir, allowedMime) {
  return {
    _handleFile(req, file, cb) {
      const chunks = []
      file.stream.on('data', (chunk) => chunks.push(chunk))
      file.stream.on('error', cb)
      file.stream.on('end', () => {
        const plaintext = Buffer.concat(chunks)
        // multer only sees the Content-Type the client claims, so the content must match it too
        if (!SIGNATURES[file.mimetype]?.(plaintext)) {
          plaintext.fill(0)
          return cb(new ApiError(400, 'The file is not a valid image or PDF', { [file.fieldname]: 'The file content does not match its type' }, 'VALIDATION_ERROR'))
        }
        const filename = fileName(allowedMime, file)
        const filePath = path.join(dir, filename)
        try {
          writeSealedFile(filePath, plaintext)
          cb(null, { destination: dir, filename, path: filePath, size: plaintext.length })
        } catch (err) {
          cb(err)
        } finally {
          plaintext.fill(0)
        }
      })
    },
    _removeFile(req, file, cb) {
      fs.unlink(file.path, cb)
    },
  }
}

export function createUpload({ dir, maxSizeMB, allowedMime }) {
  fs.mkdirSync(dir, { recursive: true })

  return multer({
    storage: sealedStorage(dir, allowedMime),
    limits: { fileSize: maxSizeMB * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
      if (allowedMime[file.mimetype]) return cb(null, true)
      const allowed = Object.values(allowedMime).map((ext) => ext.slice(1).toUpperCase()).join(', ')
      cb(new ApiError(400, 'File type not allowed', { [file.fieldname]: `Allowed file types: ${allowed}` }))
    },
  })
}

/** Identity documents — private, never served statically, sealed on disk */
export const kycUpload = createUpload({ dir: env.kyc.dir, maxSizeMB: env.kyc.maxSizeMB, allowedMime: IMAGE_MIME })

/** Share certificates uploaded by admins — private, sealed on disk */
export const certificateUpload = createUpload({
  dir: env.certificates.dir,
  maxSizeMB: 10,
  allowedMime: { 'application/pdf': '.pdf', ...IMAGE_MIME },
})

/** Payment settings files (Zelle QR) — private, served to eligible users only, sealed on disk */
export const settingsUpload = createUpload({ dir: env.settingsDir, maxSizeMB: 2, allowedMime: IMAGE_MIME })

/** Screenshots attached to support tickets — private, served to the ticket owner and admins only, sealed on disk */
export const supportUpload = createUpload({ dir: env.supportDir, maxSizeMB: 10, allowedMime: IMAGE_MIME })

/** Removes every file multer saved for this request (used when the request fails). */
export function cleanupUploadedFiles(req) {
  const files = [req.file, ...(Array.isArray(req.files) ? req.files : Object.values(req.files ?? {}).flat())]
  for (const file of files) {
    if (file?.path) fs.promises.unlink(file.path).catch(() => {})
  }
}
