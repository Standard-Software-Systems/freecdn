const Busboy = require('busboy')
const { Transform } = require('node:stream')
const { limits } = require('./config')
const { HttpError } = require('./http')

let activeUploads = 0

function parse(req, { field, maxFiles, fields }) {
    return new Promise((resolve, reject) => {
        const tooLarge = () => new HttpError(413, 'request_too_large', 'Upload exceeds the request size limit.')
        const malformed = () => new HttpError(400, 'invalid_multipart', 'Expected well-formed multipart form data.')
        if (Number(req.headers['content-length']) > limits.bodyBytes) {
            req.resume()
            return reject(tooLarge())
        }
        if (!req.is('multipart/form-data')) return reject(malformed())
        let parser
        try {
            parser = Busboy({
                headers: req.headers,
                defParamCharset: 'utf8',
                limits: { files: maxFiles, fileSize: limits.fileBytes + 1, fields: fields.length + 1, fieldSize: 4096, headerPairs: 32 }
            })
        } catch {
            return reject(malformed())
        }
        const files = []
        const values = Object.create(null)
        let received = 0
        let failed = false
        const counter = new Transform({
            transform(chunk, encoding, callback) {
                received += chunk.length
                callback(received > limits.bodyBytes ? tooLarge() : null, chunk)
            }
        })
        function fail(error) {
            if (failed) return
            failed = true
            req.unpipe(counter)
            counter.unpipe(parser)
            counter.destroy()
            // Busboy can emit a limit while it is still using the current file stream.
            queueMicrotask(() => parser.destroy())
            req.resume()
            reject(error)
        }
        req.once('aborted', () => fail(malformed()))
        counter.on('error', fail)
        parser.on('error', () => fail(malformed()))
        parser.on('filesLimit', () => fail(new HttpError(413, 'too_many_files', `Upload at most ${maxFiles} files.`)))
        parser.on('fieldsLimit', () => fail(malformed()))
        parser.on('field', (name, value, info) => {
            if (!fields.includes(name) || Object.hasOwn(values, name) || info.valueTruncated || info.nameTruncated) {
                return fail(malformed())
            }
            values[name] = value
        })
        parser.on('file', (name, stream, info) => {
            stream.on('error', () => fail(malformed()))
            if (name !== field || !info.filename) return fail(malformed())
            const index = files.length
            const file = { filename: info.filename, chunks: [] }
            files.push(file)
            stream.on('data', chunk => file.chunks.push(chunk))
            stream.on('limit', () => fail(new HttpError(413, 'file_too_large', 'A file exceeds the per-file size limit.', { index })))
        })
        parser.on('close', () => {
            if (failed) return
            if (!files.length) return reject(new HttpError(400, 'missing_files', 'Select at least one file.'))
            resolve({ values, files: files.map(file => ({ filename: file.filename, buffer: Buffer.concat(file.chunks) })) })
        })
        req.pipe(counter).pipe(parser)
    })
}

function upload(options, handler) {
    return async (req, res) => {
        if (activeUploads >= 4) throw new HttpError(503, 'upload_busy', 'Upload capacity is busy. Try again shortly.')
        activeUploads++
        try {
            await handler(req, res, await parse(req, options))
        } finally {
            activeUploads--
        }
    }
}

module.exports = { upload }
