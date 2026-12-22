const { query, transaction, pool } = require('../lib/db')
const { id, token, digest, validId } = require('../lib/http')
const { scopes } = require('../lib/internal')

const usage = [
    'npm run service -- provision NAME SCOPES QUOTA_MIB REQUESTS_PER_MINUTE [DAYS]',
    'npm run service -- rotate SERVICE_ID [DAYS]',
    'npm run service -- revoke-key CREDENTIAL_ID',
    'npm run service -- revoke-service SERVICE_ID'
].join('\n')

function integer(value, min, max) {
    const number = Number(value)
    if (!/^\d+$/.test(value || '') || number < min || number > max) throw new Error('Invalid numeric option')
    return number
}

async function credential(connection, serviceId, days) {
    const credentialId = id()
    const secret = token()
    await query(`INSERT INTO service_credentials (id, service_id, token_hash, expires_at)
        VALUES (?, ?, ?, TIMESTAMPADD(DAY, ?, UTC_TIMESTAMP()))`, [credentialId, serviceId, digest(secret), days], connection)
    return { serviceId, credentialId, bearerToken: `${credentialId}.${secret}`, expiresInDays: days }
}

async function run([command, ...args]) {
    if (command === 'provision' && [4, 5].includes(args.length)) {
        const [name, permissions, quota, rate, days = '90'] = args
        const selected = [...new Set(permissions.split(','))]
        if (!/^[a-z][a-z0-9_-]{1,79}$/.test(name) || !selected.every(scope => scopes.includes(scope))) {
            throw new Error('Invalid name or scopes')
        }
        const serviceId = id()
        return transaction(async connection => {
            await query('INSERT INTO services (id, name, scopes, quota_bytes, requests_per_minute) VALUES (?, ?, ?, ?, ?)',
                [serviceId, name, selected.join(','), integer(quota, 1, 1024 ** 2) * 1024 ** 2, integer(rate, 1, 600)], connection)
            return credential(connection, serviceId, integer(days, 1, 365))
        })
    }
    const [target, days = '90'] = args
    if (!validId(target)) throw new Error(usage)
    if (command === 'rotate' && args.length <= 2) {
        return transaction(async connection => {
            const [service] = await query('SELECT id FROM services WHERE id=? AND revoked_at IS NULL FOR UPDATE', [target], connection)
            if (!service) throw new Error('Active service not found')
            return credential(connection, target, integer(days, 1, 365))
        })
    }
    if (args.length === 1 && ['revoke-key', 'revoke-service'].includes(command)) {
        const table = command === 'revoke-key' ? 'service_credentials' : 'services'
        const result = await query(`UPDATE ${table} SET revoked_at=COALESCE(revoked_at, UTC_TIMESTAMP()) WHERE id=?`, [target])
        if (!result.affectedRows) throw new Error('Credential or service not found')
        return { revoked: target }
    }
    throw new Error(usage)
}

run(process.argv.slice(2)).then(result => {
    console.log(JSON.stringify(result))
}).catch(error => {
    console.error(error.code || error.message)
    process.exitCode = 1
}).finally(() => pool.end())
