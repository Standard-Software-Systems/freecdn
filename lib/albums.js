const config = require('./config')
const { query, transaction } = require('./db')
const { HttpError, notFound, id, text, validId, asyncRoute, noCache, limiter } = require('./http')
const { session, requireUser, sameOrigin, csrf, checkCsrf } = require('./auth')
const { upload } = require('./multipart')
const storage = require('./storage')

const maxImages = 200
const maxAlbums = 200
const ownerColumn = owner => owner.service ? 'service_id' : 'userid'

function details(values, forcedVisibility) {
    const visibility = forcedVisibility || values.visibility
    if (!['public', 'unlisted', 'private'].includes(visibility)) {
        throw new HttpError(400, 'invalid_visibility', 'Choose public, unlisted or private visibility.')
    }
    return { title: text(values.title, 120, { required: true }), description: text(values.description, 1000), visibility }
}

async function createAlbum(owner, data, connection) {
    const [row] = await query(`SELECT COUNT(*) AS total FROM albums WHERE ${ownerColumn(owner)}=?`, [owner.id], connection)
    if (row.total >= maxAlbums) throw new HttpError(409, 'album_limit', 'The album limit has been reached.')
    const album = { id: id(), [ownerColumn(owner)]: owner.id, ...data }
    await query(`INSERT INTO albums (id, ${ownerColumn(owner)}, title, description, visibility) VALUES (?, ?, ?, ?, ?)`,
        [album.id, owner.id, album.title, album.description, album.visibility], connection)
    return album
}

async function ownedAlbum(owner, albumId, connection) {
    if (!validId(albumId)) throw notFound()
    const [album] = await query(`SELECT * FROM albums WHERE id=? AND ${ownerColumn(owner)}=?`, [albumId, owner.id], connection)
    if (!album) throw notFound()
    return album
}

async function members(album, connection) {
    return query(`SELECT images.* FROM album_images JOIN images ON images.media_id=album_images.image_id
        WHERE album_images.album_id=? AND images.${ownerColumn({ service: !!album.service_id })}=?
        ORDER BY album_images.position, album_images.image_id`, [album.id, album.service_id || album.userid], connection)
}

async function touch(album, connection) {
    await query('UPDATE albums SET revision=revision+1, updated_at=UTC_TIMESTAMP() WHERE id=?', [album.id], connection)
}

function checkVisibility(visibility, images) {
    if (visibility !== 'private' && images.some(image => image.visibility !== 'public')) {
        throw new HttpError(409, 'private_album_image', 'Remove private images before sharing this album.')
    }
}

async function append(album, ids, connection) {
    if (!ids.length) return
    const existing = await members(album, connection)
    const present = new Set(existing.map(image => image.media_id))
    const additions = ids.filter(imageId => !present.has(imageId))
    if (existing.length + additions.length > maxImages) throw new HttpError(409, 'album_full', 'This album is full.')
    const [row] = await query('SELECT COALESCE(MAX(position), 0) AS last_position FROM album_images WHERE album_id=?',
        [album.id], connection)
    let position = row.last_position
    for (const imageId of additions) {
        await query('INSERT INTO album_images (album_id, image_id, position) VALUES (?, ?, ?)', [album.id, imageId, ++position], connection)
    }
    await touch(album, connection)
}

function albumPath(albumId) {
    return `/albums/${albumId}`
}

function photo(row, folder) {
    return {
        id: row.media_id,
        name: row.original_name || row.filename,
        url: row.visibility === 'public' ?
            `/u/${encodeURIComponent(folder)}/${encodeURIComponent(row.filename)}` : `/media/${row.media_id}`,
        visibility: row.visibility
    }
}

function registerAlbums(app) {
    const browser = [noCache, session]
    const ownerOnly = [...browser, requireUser]
    const mutation = [...ownerOnly, sameOrigin, csrf, limiter(55, { keyGenerator: req => req.user.id })]

    app.get('/albums', ...ownerOnly, asyncRoute(async (req, res) => {
        const albums = await query(`SELECT albums.*, images.media_id, images.filename, images.visibility AS image_visibility,
            (SELECT COUNT(*) FROM album_images WHERE album_id=albums.id) AS photo_count
            FROM albums LEFT JOIN images ON images.userid=albums.userid AND images.media_id=COALESCE(albums.cover_id,
                (SELECT image_id FROM album_images WHERE album_id=albums.id ORDER BY position, image_id LIMIT 1))
            WHERE albums.userid=? ORDER BY albums.updated_at DESC, albums.id`, [req.user.id])
        for (const album of albums) {
            album.cover = album.media_id ? photo({ ...album, visibility: album.image_visibility }, req.user.folder) : null
        }
        res.render('albums', { albums })
    }))

    app.post('/albums', ...mutation, asyncRoute(async (req, res) => {
        const data = details(req.body)
        const album = await transaction(async connection => {
            const owner = await storage.lockOwner(req.user, connection)
            return createAlbum(owner, data, connection)
        })
        res.redirect(303, `${albumPath(album.id)}?edit=1`)
    }))

    app.get('/albums/:id', ...browser, asyncRoute(async (req, res) => {
        if (!validId(req.params.id)) throw notFound()
        const gallery = await transaction(async connection => {
            const [album] = await query(`SELECT albums.*, users.folder FROM albums JOIN users ON users.userid=albums.userid
                WHERE albums.id=?`, [req.params.id], connection)
            const mine = !!album && req.user?.id === album.userid
            if (!album || (!mine && album.visibility === 'private')) throw notFound()
            const items = (await members(album, connection)).filter(row => mine || row.visibility === 'public')
            const editing = mine && req.query.edit === '1'
            const page = typeof req.query.page === 'string' && /^\d{1,5}$/.test(req.query.page) ? Number(req.query.page) : 0
            const existing = editing ? await query(`SELECT images.* FROM images WHERE images.userid=?
                AND (?='private' OR images.visibility='public')
                AND NOT EXISTS (SELECT 1 FROM album_images WHERE album_id=? AND image_id=images.media_id)
                ORDER BY images.created_at DESC, images.media_id LIMIT 51 OFFSET ?`,
            [req.user.id, album.visibility, album.id, page * 50], connection) : []
            return {
                album, mine, editing, page, hasNext: existing.length > 50,
                photos: items.map(row => photo(row, album.folder)),
                existing: existing.slice(0, 50).map(row => photo(row, album.folder))
            }
        })
        if (gallery.album.visibility !== 'public') res.set('X-Robots-Tag', 'noindex, nofollow')
        res.render('album', { ...gallery, albumPath, limits: config.limits })
    }))

    app.get('/media/:id', ...browser, limiter(420), asyncRoute(async (req, res) => {
        if (!req.user || !validId(req.params.id)) throw notFound()
        const [image] = await query('SELECT * FROM images WHERE media_id=? AND userid=?', [req.params.id, req.user.id])
        if (!image) throw notFound()
        await storage.sendImage(res, { ...image, storage_folder: req.user.storage_folder })
    }))

    function edit(action) {
        return asyncRoute(async (req, res) => {
            const target = await transaction(async connection => {
                const owner = await storage.lockOwner(req.user, connection)
                const album = await ownedAlbum(owner, req.params.id, connection)
                if (String(album.revision) !== req.body.revision) {
                    throw new HttpError(409, 'album_changed', 'This album changed. Reload it before editing.')
                }
                return action(req, album, owner, connection)
            })
            res.redirect(303, target || `${albumPath(req.params.id)}?edit=1`)
        })
    }

    app.post('/albums/:id/details', ...mutation, edit(async (req, album, owner, connection) => {
        const data = details(req.body)
        checkVisibility(data.visibility, await members(album, connection))
        await query('UPDATE albums SET title=?, description=?, visibility=? WHERE id=?',
            [data.title, data.description, data.visibility, album.id], connection)
        await touch(album, connection)
    }))

    app.post('/albums/:id/existing', ...mutation, edit(async (req, album, owner, connection) => {
        const selected = [].concat(req.body.image || [])
        if (!selected.length || selected.length > 50 || !selected.every(validId)) {
            throw new HttpError(400, 'invalid_selection', 'Select up to 50 existing images.')
        }
        const ids = [...new Set(selected)]
        const rows = await query(`SELECT media_id, visibility FROM images WHERE userid=? AND media_id IN (${ids.map(() => '?').join(',')})`,
            [owner.id, ...ids], connection)
        if (rows.length !== ids.length) throw notFound()
        checkVisibility(album.visibility, rows)
        await append(album, ids, connection)
    }))

    app.post('/albums/:id/upload', ...ownerOnly, sameOrigin,
        limiter(30, { keyGenerator: req => req.user.id }),
        asyncRoute(async (req, res, next) => {
            await ownedAlbum(req.user, req.params.id)
            next()
        }),
        asyncRoute(upload({ field: 'files', maxFiles: config.limits.files, fields: ['_csrf'] }, async (req, res, input) => {
            checkCsrf(res, req.get('x-csrf-token') || input.values._csrf)
            const files = []
            for (const file of input.files) files.push(await storage.validateImage(file, files.length))
            await storage.writeQueued(files, async (connection, write) => {
                const owner = await storage.lockOwner(req.user, connection)
                const album = await ownedAlbum(owner, req.params.id, connection)
                await storage.checkQuota(owner, files, connection)
                await storage.insertImages(owner, files, album.visibility === 'private' ? 'private' : 'public', connection)
                await append(album, files.map(file => file.id), connection)
                await write()
            })
            res.redirect(303, `${albumPath(req.params.id)}?edit=1`)
        })))

    app.post('/albums/:id/order', ...mutation, edit(async (req, album, owner, connection) => {
        const order = typeof req.body.order === 'string' && req.body.order ? req.body.order.split(',') : []
        const existing = new Set((await members(album, connection)).map(image => image.media_id))
        const cover = req.body.cover || null
        if (order.length !== existing.size || new Set(order).size !== existing.size || !order.every(image => existing.has(image)) ||
            (cover && !existing.has(cover))) {
            throw new HttpError(400, 'invalid_order', 'Choose an order and cover from the current album images.')
        }
        for (const [position, image] of order.entries()) {
            await query('UPDATE album_images SET position=? WHERE album_id=? AND image_id=?', [position + 1, album.id, image], connection)
        }
        await query('UPDATE albums SET cover_id=? WHERE id=?', [cover, album.id], connection)
        await touch(album, connection)
    }))

    app.post('/albums/:id/remove/:image', ...mutation, edit(async (req, album, owner, connection) => {
        const result = await query('DELETE FROM album_images WHERE album_id=? AND image_id=?', [album.id, req.params.image], connection)
        if (!result.affectedRows) throw notFound()
        if (album.cover_id === req.params.image) await query('UPDATE albums SET cover_id=NULL WHERE id=?', [album.id], connection)
        await touch(album, connection)
    }))

    app.post('/albums/:id/delete', ...mutation, edit(async (req, album, owner, connection) => {
        if (req.body.confirm !== 'yes') throw new HttpError(400, 'confirmation_required', 'Confirm that you want to delete the album.')
        await query('DELETE FROM albums WHERE id=?', [album.id], connection)
        return '/albums'
    }))
}

module.exports = { registerAlbums, createAlbum, ownedAlbum, members, append, details }
