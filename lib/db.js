const mysql = require('mysql2/promise')
const config = require('./config')

const pool = mysql.createPool(config.database)

async function query(sql, params = [], connection = pool) {
    const [result] = await connection.execute(sql, params)
    return result
}

async function transaction(work) {
    const connection = await pool.getConnection()
    try {
        await connection.beginTransaction()
        const result = await work(connection)
        await connection.commit()
        return result
    } catch (error) {
        await connection.rollback().catch(() => connection.destroy())
        throw error
    } finally {
        connection.release()
    }
}

module.exports = { pool, query, transaction }
