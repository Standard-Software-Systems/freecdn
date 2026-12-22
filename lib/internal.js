const express = require('express')
const { timingSafeEqual } = require('node:crypto')
const config = require('./config')
const { query, transaction } = require('./db')
const { HttpError, notFound, validId, id, digest, asyncRoute, headers, noCache, errors, limiter, text } = require('./http')
const { upload } = require('./multipart')
const storage = require('./storage')
const albums = require('./albums')

const base = '/api/internal/v1'
const scopes = ['upload', 'read', 'delete', 'album']
const unauthorized = () => new HttpError(401, 'unauthorized', 'A valid service credential is required.')

async function authenticate(req, res, next) {
    const match = /^Bearer ([a-f0-9]{32})\.([A-Za-z0-9_-]{43})$/i.exec(req.get('authorization') || '')
    if (match) {
        const [row] = await query(`SELECT services.*, credentials.token_hash FROM service_credentials AS credentials
            JOIN services ON services.id=credentials.service_id
            WHERE credentials.id=? AND credentials.revoked_at IS NULL AND credentials.expires_at>UTC_TIMESTAMP()
            AND services.revoked_at IS NULL`, [match[1]])
        if (row && timingSafeEqual(row.token_hash, digest(match[2]))) {
            req.service = { id: row.id, scopes: row.scopes, rate: row.requests_per_minute, service: true }
            return next()
        }
    }
    res.set('WWW-Authenticate', 'Bearer')
    throw unauthorized()
}

function assertScope(service, scope) {
    if (!service.scopes.split(',').includes(scope)) throw new HttpError(403, 'insufficient_scope', `The service requires the ${scope} scope.`)
}

function scope(name) {
    return (req, res, next) => {
        assertScope(req.service, name)
        next()
    }
}

function imageResult(image, index) {
    return {
        id: image.media_id,
        ...(index === undefined ? {} : { index }),
        originalFilename: image.original_name,
        contentType: image.content_type,
        width: image.width,
        height: image.height,
        sizeBytes: Number(image.size_bytes),
        visibility: 'private',
        contentPath: `${base}/uploads/${image.media_id}/content`
    }
}

function albumResult(album) {
    return {
        id: album.id, title: album.title, description: album.description, visibility: 'private',
        path: `${base}/albums/${album.id}`
    }
}

function idempotency(req, res, next) {
    const key = req.get('idempotency-key') || ''
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(key)) {
        throw new HttpError(400, 'invalid_idempotency_key', 'Send an Idempotency-Key of 1 to 128 permitted characters.')
    }
    req.requestKey = key
    next()
}

async function replay(service, key, hash, connection) {
    const [saved] = await query('SELECT id, request_hash, result FROM upload_batches WHERE service_id=? AND request_key=?',
        [service.id, key], connection)
    if (!saved) return null
    if (!timingSafeEqual(hash, saved.request_hash)) {
        throw new HttpError(409, 'idempotency_conflict', 'This key was already used for a different upload.')
    }
    const result = typeof saved.result === 'string' ? JSON.parse(saved.result) : saved.result
    const ids = result.images.map(image => image.id)
    const stored = await query(`SELECT storage_key FROM images WHERE service_id=? AND media_id IN (${ids.map(() => '?').join(',')})`,
        [service.id, ...ids], connection)
    if (stored.length !== ids.length) {
        throw new HttpError(410, 'batch_media_deleted', 'One or more images from this batch have been deleted.')
    }
    for (const image of stored) {
        if (!await storage.managedExists(image.storage_key)) {
            throw new HttpError(503, 'media_unavailable', 'One or more stored files are temporarily unavailable.')
        }
    }
    return result
}

function receive(batch) {
    return asyncRoute(upload({
        field: batch ? 'files' : 'file',
        maxFiles: batch ? config.limits.files : 1,
        fields: batch ? ['albumTitle', 'albumDescription', 'reference'] : ['reference']
    }, async (req, res, input) => {
        const { albumTitle, albumDescription } = input.values
        if (albumTitle === undefined && albumDescription !== undefined) {
            throw new HttpError(400, 'invalid_album', 'Send albumTitle when supplying an album description.')
        }
        const album = albumTitle === undefined ? null : albums.details({ title: albumTitle, description: albumDescription }, 'private')
        if (album) assertScope(req.service, 'album')
        const reference = text(input.values.reference, 128) || null
        const hash = digest(JSON.stringify([batch, album, reference,
            input.files.map(file => [file.filename, digest(file.buffer).toString('hex')])]))
        const previous = await transaction(connection => replay(req.service, req.requestKey, hash, connection))
        if (previous) {
            console.info('internal_upload', { service: req.service.id, batch: previous.batchId, result: 'replayed' })
            return res.status(200).json(previous)
        }

        const files = []
        for (const file of input.files) files.push(await storage.validateImage(file, files.length))
        const batchId = id()
        req.batchId = batchId
        const saved = await storage.writeQueued(files, async (connection, write) => {
            const owner = await storage.lockOwner(req.service, connection)
            assertScope(owner, 'upload')
            if (album) assertScope(owner, 'album')
            const prior = await replay(owner, req.requestKey, hash, connection)
            if (prior) return { result: prior, status: 200 }
            await storage.checkQuota(owner, files, connection)
            await storage.insertImages(owner, files, 'private', connection)
            const created = album ? await albums.createAlbum(owner, album, connection) : null
            if (created) await albums.append(created, files.map(file => file.id), connection)
            const result = {
                batchId, status: 'complete', reference, album: created ? albumResult(created) : null,
                images: files.map((file, index) => imageResult({
                    media_id: file.id, original_name: file.originalFilename, content_type: file.contentType,
                    size_bytes: file.sizeBytes, width: file.width, height: file.height
                }, index))
            }
            await query('INSERT INTO upload_batches (id, service_id, request_key, request_hash, result) VALUES (?, ?, ?, ?, ?)',
                [batchId, owner.id, req.requestKey, hash, JSON.stringify(result)], connection)
            await write()
            return { result, status: 201 }
        })
        console.info('internal_upload', { service: req.service.id, batch: saved.result.batchId,
            result: saved.status === 201 ? 'complete' : 'replayed', images: files.length })
        res.status(saved.status).json(saved.result)
    }))
}

async function getImage(service, imageId, connection) {
    if (!validId(imageId)) throw notFound()
    const [image] = await query('SELECT * FROM images WHERE service_id=? AND media_id=?', [service.id, imageId], connection)
    if (!image) throw notFound()
    return image
}

function internalApp() {
    const app = express()
    app.disable('x-powered-by')
    app.disable('etag')
    app.use(headers, noCache, (req, res, next) => {
        req.isApi = true
        res.on('finish', () => {
            if (req.method === 'POST' && req.service && res.statusCode >= 400) {
                console.info('internal_upload', { service: req.service.id, batch: req.batchId, status: res.statusCode })
            }
        })
        next()
    })
    const router = express.Router()
    router.use(limiter(300), asyncRoute(authenticate),
        limiter(req => req.service.rate, { keyGenerator: req => req.service.id }))
    router.post('/uploads', scope('upload'), idempotency, receive(false))
    router.post('/uploads/batch', scope('upload'), idempotency, receive(true))
    router.get('/uploads/:id', scope('read'), asyncRoute(async (req, res) => res.json(imageResult(await getImage(req.service, req.params.id)))))
    router.get('/uploads/:id/content', scope('read'), asyncRoute(async (req, res) => {
        await storage.sendImage(res, await getImage(req.service, req.params.id))
    }))
    router.delete('/uploads/:id', scope('delete'), asyncRoute(async (req, res) => {
        await transaction(async connection => {
            const owner = await storage.lockOwner(req.service, connection)
            assertScope(owner, 'delete')
            const image = await getImage(owner, req.params.id, connection)
            await storage.deleteImage(owner, image, connection)
        })
        res.sendStatus(204)
    }))
    router.get('/albums/:id', scope('read'), asyncRoute(async (req, res) => {
        const result = await transaction(async connection => {
            const album = await albums.ownedAlbum(req.service, req.params.id, connection)
            return { ...albumResult(album), images: (await albums.members(album, connection)).map(imageResult) }
        })
        res.json(result)
    }))
    app.use(base, router)
    app.use((req, res, next) => next(notFound()))
    app.use(errors)
    return app
}

module.exports = { internalApp, scopes }
