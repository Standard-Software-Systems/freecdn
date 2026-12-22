const bcrypt = require('bcrypt')
const config = require('./config')
const { query, transaction } = require('./db')
const { HttpError, notFound, id, token, equal, text, limiter, asyncRoute, noCache } = require('./http')
const { session, requireUser, sameOrigin, csrf, checkCsrf } = require('./auth')
const { upload } = require('./multipart')
const storage = require('./storage')

const component = encodeURIComponent
const color = value => /^#[a-f0-9]{6}$/i.test(value || '') ? value : '#000000'
const inlineCache = 'public, max-age=300'
const reserved = new Set(['assets', 'css', 'js', 'upload', 'u', 'embed', 'api', 'auth', 'backend', 'download',
    'downloads', 'pass', 'login', 'logout', 'albums', 'media', '404', 'public'])

function imagePath(folder, filename) {
    return `/u/${component(folder)}/${component(filename)}`
}

function webhookTarget(value) {
    const match = /^https:\/\/(?:discord(?:app)?\.com)\/api\/(?:v\d+\/)?webhooks\/(\d{15,22})\/([A-Za-z0-9_-]{40,200})$/.exec(value || '')
    return match ? `https://discord.com/api/v10/webhooks/${match[1]}/${match[2]}` : null
}

let outgoing = 0
async function notify(user, imageUrl) {
    if (outgoing >= 8) return
    outgoing++
    try {
        const targets = new Set([webhookTarget(user.webhook), webhookTarget(config.webhook.url)].filter(Boolean))
        for (const target of targets) {
            const result = await fetch(target, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    username: config.webhook.username || 'FreeCDN',
                    avatar_url: config.webhook.avatarURL || undefined,
                    allowed_mentions: { parse: [] },
                    embeds: [{ title: 'Image uploaded', url: imageUrl, image: { url: imageUrl },
                        author: { name: user.display_name || user.userid } }]
                }),
                redirect: 'error', signal: AbortSignal.timeout(4000)
            })
            await result.body?.cancel()
            if (!result.ok) console.warn('webhook_delivery_failed', result.status)
        }
    } catch {
        console.warn('webhook_delivery_failed')
    } finally {
        outgoing--
    }
}

async function folderOwner(folder) {
    if (!storage.segment(folder)) throw notFound()
    const [owner] = await query(`SELECT users.* FROM folder_aliases JOIN users ON users.userid=folder_aliases.userid
        WHERE folder_aliases.folder=?`, [folder])
    if (!owner) throw notFound()
    return owner
}

async function publicImage(folder, filename) {
    if (!storage.segment(filename)) throw notFound()
    const owner = await folderOwner(folder)
    const [image] = await query("SELECT * FROM images WHERE userid=? AND BINARY filename=? AND visibility='public' LIMIT 1",
        [owner.userid, filename])
    if (!image) throw notFound()
    return { owner, image: { ...image, storage_folder: owner.storage_folder } }
}

function password(value, required) {
    if ((value === undefined || value === '') && !required) return null
    if (typeof value !== 'string' || !value || Buffer.byteLength(value) > 72 || value.includes('\0')) {
        throw new HttpError(400, 'invalid_password', 'Enter a password of at most 72 UTF-8 bytes.')
    }
    return value
}

function registerPublic(app) {
    const browser = [noCache, session]
    const signedIn = [...browser, requireUser]
    const mutations = [...signedIn, sameOrigin, csrf]
    const accountRate = limiter(40, { keyGenerator: req => req.user.id })
    const mediaRate = limiter(480)

    app.get('/', ...browser, asyncRoute(async (req, res) => {
        const [stats] = await query(`SELECT
            (SELECT COUNT(*) FROM users) AS users,
            (SELECT COUNT(*) FROM images WHERE userid IS NOT NULL AND visibility='public') AS count,
            (SELECT COUNT(*) FROM downloads) AS downloads`)
        res.render('index', stats)
    }))

    app.post('/upload', (req, res, next) => {
        req.isApi = true
        req.isShareX = true
        next()
    }, noCache, limiter(90), asyncRoute(async (req, res, next) => {
        const userid = req.get('userid') || ''
        const secret = req.get('secret') || ''
        if (/^\d{15,22}$/.test(userid) && /^[A-Za-z0-9_-]{12,128}$/.test(secret)) {
            const [user] = await query('SELECT * FROM users WHERE userid=?', [userid])
            if (user && equal(secret, user.secret)) {
                req.user = { ...user, id: user.userid }
                return next()
            }
        }
        throw new HttpError(401, 'unauthorized', 'The ShareX userid or secret is invalid.')
    }), accountRate, asyncRoute(upload({ field: 'sharex', maxFiles: 1, fields: [] }, async (req, res, input) => {
        const file = await storage.validateImage(input.files[0], 0)
        const user = await storage.writeQueued([file], async (connection, write) => {
            const owner = await storage.lockOwner(req.user, connection)
            if (!equal(owner.secret, req.get('secret'))) throw new HttpError(401, 'unauthorized', 'The ShareX secret has changed.')
            await storage.checkQuota(owner, [file], connection)
            await storage.insertImages(owner, [file], 'public', connection)
            await write()
            return owner
        })
        const url = `${config.domain}${imagePath(user.folder, `${file.id}.${file.extension}`)}`
        res.json({ status: 'OK', errormsg: '', url: user.embed ? url.replace('/u/', '/embed/') : url })
        void notify(user, url)
    })))

    app.get('/backend/config/download', ...signedIn, (req, res) => {
        res.attachment('FreeCDN.sxcu').json({
            Version: '14.1.0',
            Name: 'FreeCDN',
            DestinationType: 'ImageUploader',
            RequestMethod: 'POST',
            RequestURL: `${config.domain}/upload`,
            Headers: { userid: req.user.id, secret: req.user.secret },
            Body: 'MultipartFormData',
            FileFormName: 'sharex',
            URL: '{json:url}'
        })
    })

    app.get('/upload/file', ...signedIn, (req, res) => res.render('upload'))
    app.post('/upload/file', ...signedIn, sameOrigin, accountRate,
        asyncRoute(upload({ field: 'file', maxFiles: 1, fields: ['password', '_csrf'] }, async (req, res, input) => {
            checkCsrf(res, req.get('x-csrf-token') || input.values._csrf)
            const selected = input.files[0]
            if (!selected.buffer.length) throw new HttpError(400, 'empty_file', 'Select a nonempty file.')
            const plain = password(input.values.password, false)
            const hash = plain ? await bcrypt.hash(plain, 10) : null
            const file = { id: id(), buffer: selected.buffer, sizeBytes: selected.buffer.length }
            await storage.writeQueued([file], async (connection, write) => {
                const owner = await storage.lockOwner(req.user, connection)
                await storage.checkQuota(owner, [file], connection)
                const [last] = await query('SELECT COALESCE(MAX(id), 0) AS last_id FROM downloads WHERE user=?',
                    [owner.storage_folder], connection)
                await query('INSERT INTO downloads (id, user, url, name, amount, password, storage_key, size_bytes) VALUES (?, ?, ?, ?, 0, ?, ?, ?)',
                    [last.last_id + 1, owner.storage_folder, file.id, storage.cleanFilename(selected.filename), hash, file.id, file.sizeBytes], connection)
                await write()
            })
            res.redirect(303, '/backend/folderfind')
        })))

    async function download(req, res) {
        if (!storage.segment(req.params.url)) throw notFound()
        const owner = await folderOwner(req.params.folder)
        const [file] = await query('SELECT * FROM downloads WHERE user=? AND BINARY url=? LIMIT 1',
            [owner.storage_folder, req.params.url])
        if (!file) throw notFound()
        const prompt = msg => res.status(msg ? 403 : 200).render('pass', {
            name: file.name, msg, action: `/pass/download/${component(req.params.folder)}/${component(file.url)}`
        })
        if (file.password) {
            if (req.method !== 'POST') return prompt('')
            const plain = password(req.body?.password, true)
            if (!await bcrypt.compare(plain, file.password)) return prompt('Invalid password.')
        }
        await storage.sendDownload(res, file, owner.storage_folder)
        if (req.method !== 'HEAD') await query('UPDATE downloads SET amount=amount+1 WHERE user=? AND BINARY url=?',
            [owner.storage_folder, file.url])
    }
    app.get('/download/:folder/:url', ...browser, mediaRate, asyncRoute(download))
    app.post('/pass/download/:folder/:url', ...browser, sameOrigin, limiter(10), asyncRoute(download))

    app.get('/backend/folderfind', ...browser, (req, res) => res.redirect(req.user ? `/${component(req.user.folder)}` : '/login'))

    function accountPath(req, res, next) {
        if (req.params.userid !== req.user.id) throw notFound()
        next()
    }

    app.post('/backend/secret/reset/:userid', ...mutations, accountPath, accountRate, asyncRoute(async (req, res) => {
        await query('UPDATE users SET secret=? WHERE userid=?', [token(), req.user.id])
        res.redirect(303, '/backend/folderfind')
    }))

    app.post('/backend/update/folder/:userid', ...mutations, accountPath, accountRate, asyncRoute(async (req, res) => {
        const folder = text(req.body.input, 64, { required: true }).toLowerCase()
        if (folder === req.user.folder) return res.redirect(303, '/backend/folderfind')
        if (!/^[a-z0-9][a-z0-9_-]*$/.test(folder) || /^\d+$/.test(folder) || reserved.has(folder) || !storage.segment(folder)) {
            throw new HttpError(400, 'invalid_folder', 'Use letters, numbers, dashes or underscores in an available folder name.')
        }
        await transaction(async connection => {
            await storage.lockOwner(req.user, connection)
            const [alias] = await query('SELECT userid FROM folder_aliases WHERE folder=?', [folder], connection)
            if (alias && alias.userid !== req.user.id) throw new HttpError(409, 'folder_taken', 'That folder name is already in use.')
            if (!alias) {
                try {
                    await query('INSERT INTO folder_aliases (folder, userid) VALUES (?, ?)', [folder, req.user.id], connection)
                } catch (error) {
                    if (error.code === 'ER_DUP_ENTRY') throw new HttpError(409, 'folder_taken', 'That folder name is already in use.')
                    throw error
                }
            }
            await query('UPDATE users SET folder=? WHERE userid=?', [folder, req.user.id], connection)
        })
        res.redirect(303, '/backend/folderfind')
    }))

    app.post('/backend/update/settings/:userid', ...mutations, accountPath, accountRate, asyncRoute(async (req, res) => {
        await query(`UPDATE users SET embed=?, embedTitle=?, embedDescription=?, embedFooter=?, embedColor=?, embedTimestamp=?
            WHERE userid=?`, [req.body.embed === '1', text(req.body.embedTitle, 120), text(req.body.embedDescription, 1000),
            text(req.body.embedFooter, 120), color(req.body.embedColor), req.body.embedTimestamp === '1', req.user.id])
        res.redirect(303, '/backend/folderfind')
    }))

    app.post('/backend/update/webhook/:userid', ...mutations, accountPath, accountRate, asyncRoute(async (req, res) => {
        const value = text(req.body.input, 300)
        const target = webhookTarget(value)
        if (value && value !== 'none' && !target) throw new HttpError(400, 'invalid_webhook', 'Enter a Discord webhook URL.')
        await query('UPDATE users SET webhook=? WHERE userid=?', [target || 'none', req.user.id])
        res.redirect(303, '/backend/folderfind')
    }))

    app.post('/backend/delete/:userid/:filename', ...mutations, accountPath, accountRate, asyncRoute(async (req, res) => {
        await transaction(async connection => {
            const owner = await storage.lockOwner(req.user, connection)
            const [image] = await query('SELECT * FROM images WHERE userid=? AND BINARY filename=? LIMIT 1',
                [owner.id, req.params.filename], connection)
            if (!image) throw notFound()
            await storage.deleteImage(owner, image, connection)
        })
        res.redirect(303, '/backend/folderfind')
    }))

    app.get('/backend/check/:image', mediaRate, asyncRoute(async (req, res) => {
        const [image] = await query("SELECT 1 FROM images WHERE BINARY filename=? AND userid IS NOT NULL AND visibility='public' LIMIT 1",
            [req.params.image])
        res.json({ status: image ? 200 : 404 })
    }))

    app.get('/embed/:folder/:file', mediaRate, asyncRoute(async (req, res) => {
        const { owner, image } = await publicImage(req.params.folder, req.params.file)
        const imageUrl = `${config.domain}${imagePath(owner.folder, image.filename)}`
        res.render('embed', {
            title: owner.embedTitle || 'FreeCDN Image Uploader',
            description: owner.embedDescription || 'An image shared on FreeCDN.',
            imageUrl, url: imageUrl, thumbnail: config.seoSettings.imageURL,
            footer: owner.embedFooter || 'FreeCDN Image Uploader', color: color(owner.embedColor),
            timestamp: owner.embedTimestamp && (image.created_at || null), username: owner.display_name || owner.userid
        })
    }))

    const deliver = asyncRoute(async (req, res) => {
        const { image } = await publicImage(req.params.folder, req.params.item)
        await storage.sendImage(res, image, inlineCache)
    })
    app.get(['/u/:folder/:item', '/:folder/:item'], mediaRate, deliver)
    app.get('/:folder', ...browser, asyncRoute(async (req, res) => {
        if (reserved.has(req.params.folder.toLowerCase())) throw notFound()
        const owner = await folderOwner(req.params.folder)
        const mine = req.user?.id === owner.userid
        const page = typeof req.query.page === 'string' && /^\d{1,5}$/.test(req.query.page) ? Number(req.query.page) : 0
        const images = await query(`SELECT media_id, filename, original_name, visibility FROM images WHERE userid=?
            ${mine ? '' : "AND visibility='public'"} ORDER BY created_at DESC, media_id LIMIT 101 OFFSET ?`,
        [owner.userid, page * 100])
        const downloads = mine ? await query('SELECT name, url, amount FROM downloads WHERE user=? ORDER BY id DESC, url LIMIT 101 OFFSET ?',
            [owner.storage_folder, page * 100]) : []
        const publicAlbums = await query("SELECT id, title FROM albums WHERE userid=? AND visibility='public' ORDER BY updated_at DESC", [owner.userid])
        res.render('folder', {
            owner, mine, downloads: downloads.slice(0, 100), images: images.slice(0, 100), imagePath, publicAlbums,
            page, hasNext: images.length > 100 || downloads.length > 100,
            used: mine ? (await storage.usage({ ...owner, id: owner.userid }) / 1024 ** 2).toFixed(2) : null
        })
    }))
}

module.exports = { registerPublic, imagePath }
