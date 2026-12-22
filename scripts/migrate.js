const fs = require('node:fs/promises')
const path = require('node:path')
const { pool, query } = require('../lib/db')

const legacyColumns = {
    users: {
        storage_folder: 'TEXT',
        display_name: 'VARCHAR(120)',
        embed: 'BOOLEAN DEFAULT FALSE',
        embedTitle: 'TEXT',
        embedDescription: 'TEXT',
        embedFooter: 'TEXT',
        embedColor: 'VARCHAR(32)',
        embedTimestamp: 'BOOLEAN DEFAULT FALSE'
    },
    images: {
        media_id: 'CHAR(32) CHARACTER SET ascii COLLATE ascii_bin UNIQUE',
        service_id: 'CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL',
        storage_key: 'CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL',
        original_name: 'VARCHAR(255)',
        content_type: 'VARCHAR(24)',
        size_bytes: 'BIGINT UNSIGNED',
        width: 'INT UNSIGNED',
        height: 'INT UNSIGNED',
        visibility: "ENUM('public', 'private') NOT NULL DEFAULT 'public'",
        created_at: 'DATETIME DEFAULT NULL'
    },
    downloads: {
        storage_key: 'CHAR(32) CHARACTER SET ascii COLLATE ascii_bin NULL',
        size_bytes: 'BIGINT UNSIGNED'
    }
}

async function migrate(connection) {
    const run = (sql, params) => query(sql, params, connection)
    const [lock] = await run("SELECT GET_LOCK(CONCAT('freecdn:', LEFT(DATABASE(), 48)), 0) AS acquired")
    if (lock.acquired !== 1) throw new Error('Another migration owns the database lock')

    try {
        const statements = (await fs.readFile(path.join(__dirname, '../migrations/001-modernize.sql'), 'utf8'))
            .trim().split(/;\s*(?:\r?\n|$)/).filter(Boolean)
        await run(statements[0])
        if ((await run('SELECT version FROM freecdn_schema WHERE version=1')).length) return

        for (const column of ['userid', 'folder']) {
            const duplicates = await run(`SELECT 1 FROM users GROUP BY \`${column}\`
                HAVING COUNT(*) > 1 OR \`${column}\` IS NULL OR \`${column}\` = '' LIMIT 1`)
            if (duplicates.length) throw new Error(`Resolve duplicate or empty users.${column} values before migration`)
        }
        for (const table of Object.keys(legacyColumns)) {
            const [engine] = await run('SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?', [table])
            if (engine?.ENGINE !== 'InnoDB') throw new Error(`Expected InnoDB legacy table ${table}`)
            const columns = await run('SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?', [table])
            for (const [column, type] of Object.entries(legacyColumns[table])) {
                if (!columns.some(row => row.COLUMN_NAME.toLowerCase() === column.toLowerCase())) {
                    await run(`ALTER TABLE \`${table}\` ADD COLUMN \`${column}\` ${type}`)
                }
            }
        }
        const indexes = [
            ['users', 'account_owner', 'UNIQUE INDEX', 'userid'],
            ['images', 'image_account', 'INDEX', 'userid, filename(191)'],
            ['images', 'image_service', 'INDEX', 'service_id'],
            ['downloads', 'download_owner', 'INDEX', 'user(191), url(191)']
        ]
        for (const [table, name, kind, columns] of indexes) {
            if (!(await run('SELECT 1 FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME=?', [table, name])).length) {
                await run(`ALTER TABLE \`${table}\` ADD ${kind} ${name} (${columns})`)
            }
        }
        await run('UPDATE users SET storage_folder=folder WHERE storage_folder IS NULL')
        await run('UPDATE images SET media_id=LOWER(HEX(RANDOM_BYTES(16))) WHERE media_id IS NULL')
        for (const statement of statements.slice(1)) await run(statement)
        const imageConstraints = {
            image_service: 'FOREIGN KEY (service_id) REFERENCES services(id)',
            image_service_owner: "CHECK (service_id IS NULL OR (userid IS NULL AND visibility='private' AND storage_key IS NOT NULL))"
        }
        for (const [name, clause] of Object.entries(imageConstraints)) {
            if (!(await run(`SELECT 1 FROM information_schema.TABLE_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE()
                AND TABLE_NAME='images' AND CONSTRAINT_NAME=?`, [name])).length) {
                await run(`ALTER TABLE images ADD CONSTRAINT ${name} ${clause}`)
            }
        }
        await run('INSERT INTO folder_aliases (folder, userid) SELECT folder, userid FROM users ON DUPLICATE KEY UPDATE userid=VALUES(userid)')
        await run('INSERT INTO freecdn_schema (version) VALUES (1)')
    } finally {
        await run("SELECT RELEASE_LOCK(CONCAT('freecdn:', LEFT(DATABASE(), 48)))")
    }
}

async function main() {
    try {
        const connection = await pool.getConnection()
        try {
            await migrate(connection)
            console.log('Free CDN schema version 1 is ready')
        } finally {
            connection.release()
        }
    } catch (error) {
        console.error('Migration stopped:', error.code || error.message)
        process.exitCode = 1
    } finally {
        await pool.end()
    }
}

main()
