const { parse } = require('cookie')
const config = require('./config')
const { query, transaction } = require('./db')
const { HttpError, asyncRoute, token, id, digest, equal, limiter, noCache } = require('./http')

const sessionName = config.secure ? '__Host-freecdn' : 'freecdn'
const stateName = config.secure ? '__Host-discord-state' : 'discord-state'
const cookieOptions = { httpOnly: true, sameSite: 'lax', secure: config.secure, path: '/' }
const sessionAge = 24 * 60 * 60 * 1000
const scopedToken = /^[A-Za-z0-9_-]{43}$/

async function session(req, res, next) {
    if (req.sessionChecked) return next()
    req.sessionChecked = true
    const raw = parse(req.headers.cookie || '')[sessionName] || ''
    if (scopedToken.test(raw)) {
        req.sessionHash = digest(raw)
        const [user] = await query(`SELECT users.* FROM auth_sessions JOIN users ON users.userid=auth_sessions.userid
            WHERE auth_sessions.token_hash=? AND auth_sessions.expires_at>UTC_TIMESTAMP()`, [req.sessionHash])
        if (user) {
            req.user = { ...user, id: user.userid }
            res.locals.loggedIn = true
            res.locals.csrf = digest(`csrf:${raw}`).toString('base64url')
        }
    }
    next()
}

function requireUser(req, res, next) {
    if (!req.user) throw new HttpError(401, 'unauthorized', 'Sign in to use this page.')
    next()
}

function sameOrigin(req, res, next) {
    if ((req.get('origin') && req.get('origin') !== config.domain) || req.get('sec-fetch-site') === 'cross-site') {
        throw new HttpError(403, 'invalid_origin', 'This request must come from Free CDN.')
    }
    next()
}

function csrf(req, res, next) {
    checkCsrf(res, req.body?._csrf)
    next()
}

function checkCsrf(res, value) {
    if (!equal(res.locals.csrf, value)) throw new HttpError(403, 'invalid_csrf', 'Refresh the page and try again.')
}

function registerAuth(app) {
    const authRate = limiter(20, { windowMs: 10 * 60000 })
    const callback = `${config.domain}/auth/discord/callback`
    app.get('/login', noCache, authRate, (req, res) => {
        if (!config.tokens.clientID || !config.tokens.clientSecret) {
            throw new HttpError(503, 'sign_in_unavailable', 'Discord sign-in is unavailable.')
        }
        const state = token()
        res.cookie(stateName, state, { ...cookieOptions, maxAge: 10 * 60000 })
        const params = new URLSearchParams({
            client_id: config.tokens.clientID, redirect_uri: callback, response_type: 'code', scope: 'identify', state
        })
        res.redirect(`https://discord.com/oauth2/authorize?${params}`)
    })

    app.get('/auth/discord/callback', noCache, authRate, asyncRoute(async (req, res) => {
        res.set('Referrer-Policy', 'no-referrer')
        const { code, state } = req.query
        const expected = parse(req.headers.cookie || '')[stateName]
        res.clearCookie(stateName, cookieOptions)
        if (!scopedToken.test(expected || '') || !equal(state, expected) || typeof code !== 'string' || code.length > 256) {
            throw new HttpError(400, 'invalid_oauth', 'Sign-in expired or was cancelled. Start again from Free CDN.')
        }
        const exchange = await fetch('https://discord.com/api/v10/oauth2/token', {
            method: 'POST',
            body: new URLSearchParams({
                client_id: config.tokens.clientID, client_secret: config.tokens.clientSecret,
                grant_type: 'authorization_code', code, redirect_uri: callback
            }),
            redirect: 'error', signal: AbortSignal.timeout(8000)
        })
        if (!exchange.ok) throw new HttpError(401, 'sign_in_failed', 'Discord sign-in failed. Please try again.')
        const { access_token: accessToken } = await exchange.json()
        const response = await fetch('https://discord.com/api/v10/users/@me', {
            headers: { Authorization: `Bearer ${accessToken}` },
            redirect: 'error', signal: AbortSignal.timeout(8000)
        })
        if (!response.ok) throw new HttpError(401, 'sign_in_failed', 'Discord sign-in failed. Please try again.')
        const profile = await response.json()
        if (!/^\d{15,22}$/.test(profile.id) || typeof profile.username !== 'string') {
            throw new HttpError(401, 'sign_in_failed', 'Discord did not return a valid profile.')
        }
        const raw = token()
        const name = profile.username.slice(0, 120)
        await transaction(async connection => {
            // The account unique key serializes simultaneous first logins.
            await query(`INSERT INTO users (userid, secret, webhook, admin, display_name)
                VALUES (?, ?, 'none', 0, ?) ON DUPLICATE KEY UPDATE display_name=VALUES(display_name)`,
            [profile.id, token(), name], connection)
            const [account] = await query('SELECT folder FROM users WHERE userid=? FOR UPDATE', [profile.id], connection)
            if (!account.folder) {
                const [alias] = await query('SELECT userid FROM folder_aliases WHERE folder=?', [profile.id], connection)
                const folder = alias ? `user-${id()}` : profile.id
                await query('INSERT INTO folder_aliases (folder, userid) VALUES (?, ?)', [folder, profile.id], connection)
                await query('UPDATE users SET folder=?, storage_folder=? WHERE userid=?', [folder, folder, profile.id], connection)
            }
            const previous = parse(req.headers.cookie || '')[sessionName]
            if (scopedToken.test(previous || '')) {
                await query('DELETE FROM auth_sessions WHERE token_hash=?', [digest(previous)], connection)
            }
            await query('INSERT INTO auth_sessions (token_hash, userid, expires_at) VALUES (?, ?, UTC_TIMESTAMP() + INTERVAL 1 DAY)',
                [digest(raw), profile.id], connection)
        })
        res.clearCookie('connect', { path: '/' })
        res.cookie(sessionName, raw, { ...cookieOptions, maxAge: sessionAge })
        res.redirect(303, '/backend/folderfind')
    }))

    app.post('/logout', noCache, asyncRoute(session), requireUser, sameOrigin, csrf, asyncRoute(async (req, res) => {
        await query('DELETE FROM auth_sessions WHERE token_hash=?', [req.sessionHash])
        res.clearCookie(sessionName, cookieOptions)
        res.redirect(303, '/')
    }))
}

module.exports = { registerAuth, session: asyncRoute(session), requireUser, sameOrigin, csrf, checkCsrf }
