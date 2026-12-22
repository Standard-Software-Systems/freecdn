const { createHash, randomBytes, timingSafeEqual } = require('node:crypto')
const { rateLimit } = require('express-rate-limit')
const config = require('./config')

class HttpError extends Error {
    constructor(status, code, message, details) {
        super(message)
        Object.assign(this, { status, code, details })
    }
}

const notFound = () => new HttpError(404, 'not_found', 'That resource could not be found.')
const id = () => randomBytes(16).toString('hex')
const token = () => randomBytes(32).toString('base64url')
const digest = value => createHash('sha256').update(value).digest()
const validId = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
const asyncRoute = handler => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next)

function equal(left, right) {
    return typeof left === 'string' && typeof right === 'string' &&
        timingSafeEqual(digest(left), digest(right))
}

function text(value, max, { required = false, fallback = '' } = {}) {
    if (value === undefined) value = fallback
    if (typeof value !== 'string' || value.length > max || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value) || (required && !value.trim())) {
        throw new HttpError(400, 'invalid_field', `Expected ${required ? 'nonempty ' : ''}text of at most ${max} characters.`)
    }
    return value.trim()
}

function limiter(limit, options = {}) {
    return rateLimit({
        windowMs: options.windowMs ?? 60000,
        limit,
        standardHeaders: 'draft-7',
        legacyHeaders: false,
        ...options,
        handler: (req, res, next) => next(new HttpError(429, 'rate_limited', 'Too many requests. Try again later.'))
    })
}

function headers(req, res, next) {
    res.set({
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'same-origin',
        'X-Frame-Options': 'DENY',
        'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net https://fonts.googleapis.com; img-src 'self'; font-src https://fonts.gstatic.com; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
    })
    if (config.secure) res.set('Strict-Transport-Security', 'max-age=31536000')
    next()
}

function noCache(req, res, next) {
    res.set('Cache-Control', 'private, no-store')
    next()
}

function errors(error, req, res, next) {
    if (res.headersSent) return next(error)
    const known = error instanceof HttpError
    const status = known ? error.status : ([400, 404, 413, 415].includes(error.status) ? error.status : 500)
    const code = known ? error.code : ({
        400: 'invalid_request', 404: 'not_found', 413: 'request_too_large', 415: 'unsupported_content'
    }[status] || 'server_error')
    const message = known ? error.message : (status === 500 ? 'The request could not be completed.' : 'Invalid or unsupported request.')
    if (status >= 500) console.error('request_failed', { code: error.code || error.name, service: req.service?.id, batch: req.batchId })
    res.set('Cache-Control', 'private, no-store').status(status)
    if (req.isApi) {
        if (req.isShareX) return res.json({ status: code.toUpperCase(), errormsg: message, url: '[ShareX] Upload failed' })
        return res.json({ error: { code, message, ...(known && error.details ? { details: error.details } : {}) } })
    }
    return res.render(status === 404 ? '404' : 'error', { config, error: message })
}

module.exports = { HttpError, notFound, id, token, digest, validId, asyncRoute, equal, text, limiter, headers, noCache, errors }
