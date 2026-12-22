const fs = require('node:fs/promises')
const path = require('node:path')
const sharp = require('sharp')
const disposition = require('content-disposition')
const config = require('./config')
const { pool, query, transaction } = require('./db')
const { HttpError, notFound, id } = require('./http')

const legacyImages = path.join(config.publicRoot, 'u')
const mediaTypes = { jpeg: ['jpg', 'image/jpeg'], png: ['png', 'image/png'], gif: ['gif', 'image/gif'], webp: ['webp', 'image/webp'] }
sharp.cache(false)
sharp.concurrency(1)

function segment(value) {
    return typeof value === 'string' && value.length > 0 && value.length <= 255 &&
        !/[\\/:*?"<>|\x00-\x1f\x7f]/.test(value) && !/^[.]|[. ]$/.test(value) &&
        !/^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(value)
}

function cleanFilename(value) {
    return value.replace(/[\\/:*?"<>|\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '_').trim().slice(0, 180).replace(/[\uD800-\uDBFF]$/, '') || 'file'
}

function formatOf(buffer) {
    if (buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png'
    if (buffer.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return 'jpeg'
    if (/^GIF8[79]a$/.test(buffer.toString('ascii', 0, 6))) return 'gif'
    if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'webp'
}

async function validateImage(file, index) {
    const { buffer } = file
    const format = formatOf(buffer)
    if (!format) throw new HttpError(415, 'unsupported_image', 'Supported image formats are JPEG, PNG, GIF and WebP.', { index })
    const options = { animated: true, failOn: 'warning', limitInputPixels: config.limits.pixels }
    try {
        const image = sharp(buffer, options)
        const metadata = await image.metadata()
        const { width, pages = 1 } = metadata
        const height = metadata.pageHeight || metadata.height
        const { dimension, pixels } = config.limits
        if (width > dimension || height > dimension || width * height * pages > pixels) {
            throw new HttpError(422, 'image_dimensions', 'The decoded image exceeds the dimension or pixel limit.', { index })
        }
        if (metadata.format !== format || !width || !height) throw new Error('Invalid image metadata')
        // libpng decodes the default PNG image. Reject APNG frames it cannot validate.
        if (format === 'png') {
            for (let offset = 8; offset + 12 <= buffer.length;) {
                const type = buffer.toString('latin1', offset + 4, offset + 8)
                if (type === 'IEND') break
                if (type === 'acTL' || type === 'fdAT' || type === 'fcTL') {
                    throw new HttpError(415, 'unsupported_image', 'Animated PNG is unsupported.', { index })
                }
                offset += 12 + buffer.readUInt32BE(offset)
            }
        }
        await image.timeout({ seconds: 8 }).raw({ depth: 'uchar' }).toBuffer()
        const [extension, contentType] = mediaTypes[format]
        return {
            id: id(), buffer, extension, contentType, width, height,
            originalFilename: cleanFilename(file.filename), sizeBytes: buffer.length
        }
    } catch (error) {
        if (error instanceof HttpError) throw error
        if (/pixel limit/i.test(error.message)) {
            throw new HttpError(422, 'image_dimensions', 'The decoded image exceeds the pixel limit.', { index })
        }
        throw new HttpError(422, 'invalid_image', 'The image could not be fully decoded.', { index })
    }
}

async function initStorage() {
    // Check existing ancestors before mkdir so even a symlink cannot create files under public.
    const forbidden = [config.publicRoot, config.downloadRoot, path.join(config.publicRoot, 'u')]
    async function resolvedPath(filename) {
        try {
            return await fs.realpath(filename)
        } catch (error) {
            const parent = path.dirname(filename)
            if (error.code !== 'ENOENT' || parent === filename) throw error
            return path.join(await resolvedPath(parent), path.basename(filename))
        }
    }
    const target = await resolvedPath(config.storageRoot)
    for (const directory of forbidden) {
        const base = await resolvedPath(directory)
        if (config.within(base, target) || config.within(target, base)) {
            throw new Error('FREECDN_MEDIA_DIR must be separate from public and legacy download storage')
        }
    }
    await fs.mkdir(target, { recursive: true, mode: 0o700 })
}

async function existingFile(root, ...parts) {
    if (!parts.every(segment)) return null
    try {
        const realRoot = await fs.realpath(root)
        const filename = await fs.realpath(path.join(realRoot, ...parts))
        if (path.relative(path.join(realRoot, ...parts), filename) !== '' || !(await fs.stat(filename)).isFile()) return null
        return filename
    } catch (error) {
        if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error
        return null
    }
}

async function queueWrites(files) {
    await transaction(async connection => {
        for (const file of files) {
            await query("INSERT INTO file_cleanup (id, kind, filename, eligible_at) VALUES (?, 'managed', ?, UTC_TIMESTAMP() + INTERVAL 15 MINUTE)",
                [file.id, file.id], connection)
        }
    })
}

async function writeQueued(files, work) {
    await queueWrites(files)
    try {
        return await transaction(async connection => {
            for (const file of files) {
                const [pending] = await query('SELECT id FROM file_cleanup WHERE id=? FOR UPDATE', [file.id], connection)
                if (!pending) throw new Error('Upload staging expired')
            }
            return work(connection, async () => {
                for (const file of files) {
                    const handle = await fs.open(path.join(config.storageRoot, file.id), 'wx', 0o600)
                    try {
                        await handle.writeFile(file.buffer)
                        await handle.sync()
                    } finally {
                        await handle.close()
                    }
                    await query('DELETE FROM file_cleanup WHERE id=?', [file.id], connection)
                }
                if (process.platform !== 'win32') {
                    const directory = await fs.open(config.storageRoot, 'r')
                    try {
                        await directory.sync()
                    } finally {
                        await directory.close()
                    }
                }
            })
        })
    } finally {
        // After an uncertain commit, only rows still in the journal may be removed.
        void expireWrites(files)
    }
}

async function expireWrites(files) {
    try {
        for (const file of files) {
            await query('UPDATE file_cleanup SET eligible_at=UTC_TIMESTAMP() WHERE id=?', [file.id])
            await cleanFile(file.id)
        }
    } catch (error) {
        console.error('storage_cleanup_deferred', error.code || error.name)
    }
}

async function cleanFile(key) {
    await transaction(async connection => {
        const [row] = await query('SELECT * FROM file_cleanup WHERE id=? AND eligible_at<=UTC_TIMESTAMP() FOR UPDATE', [key], connection)
        if (!row) return
        const parts = row.kind === 'managed' ? [row.filename] : [row.folder, row.filename]
        const filename = await existingFile(row.kind === 'managed' ? config.storageRoot : legacyImages, ...parts)
        if (filename) await fs.unlink(filename).catch(error => { if (error.code !== 'ENOENT') throw error })
        await query('DELETE FROM file_cleanup WHERE id=?', [key], connection)
    })
}

async function cleanPending() {
    const [rows] = await pool.query('SELECT id FROM file_cleanup WHERE eligible_at<=UTC_TIMESTAMP() ORDER BY eligible_at LIMIT 50')
    for (const row of rows) {
        try {
            await cleanFile(row.id)
        } catch (error) {
            console.error('storage_cleanup_failed', { id: row.id, code: error.code || error.name })
            await query('UPDATE file_cleanup SET eligible_at=UTC_TIMESTAMP() + INTERVAL 5 MINUTE WHERE id=?', [row.id])
        }
    }
}

async function legacyBytes(root, folder) {
    if (!segment(folder)) return 0
    const directory = path.join(root, folder)
    try {
        const real = await fs.realpath(directory)
        const realRoot = await fs.realpath(root)
        if (path.relative(path.join(realRoot, folder), real) !== '') return 0
        let bytes = 0
        for await (const entry of await fs.opendir(real)) {
            if (entry.isFile()) {
                try {
                    bytes += (await fs.stat(path.join(real, entry.name))).size
                } catch (error) {
                    if (error.code !== 'ENOENT') throw error
                }
            }
        }
        return bytes
    } catch (error) {
        if (error.code === 'ENOENT') return 0
        throw error
    }
}

async function usage(owner, connection) {
    if (owner.service) {
        const [row] = await query('SELECT COALESCE(SUM(size_bytes), 0) AS bytes FROM images WHERE service_id=?', [owner.id], connection)
        return Number(row.bytes)
    }
    const [row] = await query(`SELECT
        (SELECT COALESCE(SUM(size_bytes), 0) FROM images WHERE userid=?) +
        (SELECT COALESCE(SUM(size_bytes), 0) FROM downloads WHERE user=?) AS bytes`,
    [owner.id, owner.storage_folder], connection)
    return Number(row.bytes) + await legacyBytes(legacyImages, owner.storage_folder) +
        await legacyBytes(config.downloadRoot, owner.storage_folder)
}

async function lockOwner(owner, connection) {
    if (owner.service) {
        const [row] = await query('SELECT quota_bytes, scopes, revoked_at FROM services WHERE id=? FOR UPDATE', [owner.id], connection)
        if (!row || row.revoked_at) throw new HttpError(401, 'unauthorized', 'A valid service credential is required.')
        return { ...row, id: owner.id, service: true }
    }
    const [row] = await query('SELECT * FROM users WHERE userid=? FOR UPDATE', [owner.id], connection)
    if (!row) throw notFound()
    return { ...row, id: row.userid }
}

async function checkQuota(owner, files, connection) {
    const cap = owner.service ? Number(owner.quota_bytes) : config.maxFolderSize * 1024 ** 2
    if (await usage(owner, connection) + files.reduce((size, file) => size + file.sizeBytes, 0) > cap) {
        throw new HttpError(413, 'quota_exceeded', 'Storage quota exceeded.')
    }
}

async function insertImages(owner, files, visibility, connection) {
    for (const file of files) {
        await query(`INSERT INTO images (userid, service_id, fileid, filename, media_id, storage_key, original_name,
            content_type, size_bytes, width, height, visibility, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP())`,
        [owner.service ? null : owner.id, owner.service ? owner.id : null, file.id,
            `${file.id}.${file.extension}`, file.id, file.id, file.originalFilename,
            file.contentType, file.sizeBytes, file.width, file.height, visibility], connection)
    }
}

async function deleteImage(owner, image, connection) {
    // Capture affected albums before the foreign keys remove memberships and covers.
    await query(`UPDATE albums JOIN album_images ON album_images.album_id=albums.id
        SET albums.revision=albums.revision+1, albums.updated_at=UTC_TIMESTAMP()
        WHERE album_images.image_id=?`, [image.media_id], connection)
    await query('DELETE FROM images WHERE media_id=?', [image.media_id], connection)
    if (!image.storage_key) {
        const [remaining] = await query('SELECT 1 FROM images WHERE userid=? AND LOWER(filename)=LOWER(?) LIMIT 1',
            [owner.id, image.filename], connection)
        if (remaining) return
    }
    await query('INSERT INTO file_cleanup (id, kind, folder, filename, eligible_at) VALUES (?, ?, ?, ?, UTC_TIMESTAMP())',
        [id(), image.storage_key ? 'managed' : 'legacy-image', owner.storage_folder || null, image.storage_key || image.filename], connection)
}

function send(res, filename, type, attachment, name, cache) {
    if (!filename) throw notFound()
    res.set({
        'Content-Type': type || 'application/octet-stream',
        'Cache-Control': cache,
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Content-Disposition': disposition(cleanFilename(name), { type: attachment ? 'attachment' : 'inline' })
    })
    return new Promise((resolve, reject) => {
        res.sendFile(filename, { cacheControl: false, dotfiles: 'allow' }, error => error ? reject(error) : resolve())
    })
}

async function sendImage(res, image, cache = 'private, no-store') {
    const filename = image.storage_key ? await existingFile(config.storageRoot, image.storage_key) :
        await existingFile(legacyImages, image.storage_folder, image.filename)
    if (!filename) throw notFound()
    let type = image.content_type
    if (!image.storage_key) {
        const handle = await fs.open(filename, 'r')
        try {
            const header = Buffer.alloc(12)
            const { bytesRead } = await handle.read(header)
            type = mediaTypes[formatOf(header.subarray(0, bytesRead))]?.[1]
        } finally {
            await handle.close()
        }
    }
    return send(res, filename, type, !type, image.original_name || image.filename, cache)
}

async function sendDownload(res, file, folder) {
    const filename = file.storage_key ? await existingFile(config.storageRoot, file.storage_key) :
        await existingFile(config.downloadRoot, folder, file.url)
    return send(res, filename, null, true, file.name, 'private, no-store')
}

async function managedExists(storageKey) {
    return storageKey && !!await existingFile(config.storageRoot, storageKey)
}

module.exports = { initStorage, cleanPending, segment, cleanFilename, validateImage, writeQueued, usage, lockOwner,
    checkQuota, insertImages, deleteImage, sendImage, sendDownload, managedExists }
