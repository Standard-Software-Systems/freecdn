const express = require('express')
const path = require('node:path')
const config = require('./lib/config')
const { query } = require('./lib/db')
const { registerAuth } = require('./lib/auth')
const { registerPublic } = require('./lib/public')
const { registerAlbums } = require('./lib/albums')
const { internalApp } = require('./lib/internal')
const { headers, errors, notFound, limiter } = require('./lib/http')
const { initStorage, cleanPending } = require('./lib/storage')

function publicApp() {
    const app = express()
    app.disable('x-powered-by')
    app.disable('etag')
    app.set('views', path.join(__dirname, 'views'))
    app.set('view engine', 'ejs')
    app.set('view cache', true)
    if (config.trustedProxies.length) app.set('trust proxy', config.trustedProxies)
    app.locals.config = config
    app.locals.loggedIn = false
    app.locals.csrf = ''
    app.use(headers)
    app.use('/api/internal', (req, res, next) => next(notFound()))
    for (const directory of ['css', 'assets', 'js']) {
        app.use('/' + directory, express.static(path.join(config.publicRoot, directory), {
            index: false, dotfiles: 'deny', fallthrough: false
        }))
    }
    app.use(limiter(720))
    app.use(express.urlencoded({ extended: false, limit: '32kb', parameterLimit: 80, inflate: false }))
    registerAuth(app)
    registerAlbums(app)
    registerPublic(app)
    app.use((req, res, next) => next(notFound()))
    app.use(errors)
    return app
}

function listen(app, port, host) {
    return new Promise((resolve, reject) => {
        const server = app.listen(port, host, () => resolve(server))
        server.on('error', reject)
        server.headersTimeout = 10000
        server.requestTimeout = 45000
        server.setTimeout(45000)
        server.maxHeadersCount = 80
    })
}

async function maintenance() {
    try {
        await query('DELETE FROM auth_sessions WHERE expires_at <= UTC_TIMESTAMP() LIMIT 1000')
        await cleanPending()
    } catch (error) {
        console.error('maintenance_failed', error.code || error.name)
    }
}

async function start() {
    const [schema] = await query('SELECT version FROM freecdn_schema WHERE version=1')
    if (!schema) throw new Error('Run npm run migrate before starting Free CDN')
    if (config.port === config.internalPort) throw new Error('Use separate public and internal ports')
    await initStorage()
    await listen(publicApp(), config.port, config.host)
    console.log('Free CDN public listener ready')
    if (config.internalPort) {
        await listen(internalApp(), config.internalPort, config.internalHost)
        console.log('Free CDN internal listener ready')
    }
    void maintenance()
    setInterval(maintenance, 60000).unref()
}

start().catch(error => {
    console.error('Free CDN startup failed:', error.code || error.message)
    process.exit(1)
})
