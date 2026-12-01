// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Roster parsing for the member allowlist (see src/utils/allowlistRoles.js).
//
// A roster is a spreadsheet the moderators keep with one row per person:
//
//     Name | Discord Tag | Email | Role
//
// It can arrive as .xlsx (Excel / Google Sheets download), .csv, .tsv or .txt. Text
// files may use commas, tabs, semicolons or pipes between columns; the delimiter is
// detected from the header line. Everything here is pure (no Discord, no database)
// so it can be unit-tested on its own.

const { isValidEmailAddress } = require('./emailFormat')

const MAX_ROWS = 5000
const MAX_UNCOMPRESSED_BYTES = 50 * 1024 * 1024
const SPREADSHEET_EXTENSIONS = ['.xlsx']
const TEXT_EXTENSIONS = ['.csv', '.tsv', '.txt']
const SUPPORTED_EXTENSIONS = [...SPREADSHEET_EXTENSIONS, ...TEXT_EXTENSIONS]

// Header names we recognise for each column, matched against the lowercased cell with
// spaces, dashes and underscores removed ("Discord Tag" -> "discordtag").
const HEADER_PATTERNS = {
    name: /^(name|fullname|firstname|membername|participant)$/,
    discord: /^(discord|discordtag|discordname|discordusername|discordhandle|discordid|tag|username|handle)$/,
    email: /^(email|emailaddress|mail|registeredemail)$/,
    role: /^(role|discordrole|track|type|group)$/
}

// Order assumed when the file has no header row and exactly four columns.
const POSITIONAL_COLUMNS = ['name', 'discord', 'email', 'role']

/** Lowercased file extension including the dot, e.g. ".xlsx". */
function fileExtension(filename) {
    const match = /\.[^.]+$/.exec(String(filename || '').toLowerCase())
    return match ? match[0] : ''
}

function isSupportedFile(filename) {
    return SUPPORTED_EXTENSIONS.includes(fileExtension(filename))
}

/** Any cell value (string, number, null, Date) as a trimmed string. */
function cellText(value) {
    if (value === null || value === undefined) return ''
    return String(value).replace(/ /g, ' ').trim()
}

/**
 * Normalise what a moderator typed in the Discord Tag column.
 *
 * Accepts a current username ("alice.n", "@Alice.N"), a legacy tag ("bob#0",
 * "cara_123#4821" -- the discriminator is dropped, since Discord migrated every account
 * to a unique username) or a numeric user ID.
 *
 * @returns {{ key: string, kind: 'username'|'id' } | { error: string }}
 */
function normalizeDiscordTag(raw) {
    let tag = cellText(raw)
    if (!tag) return { error: 'missing Discord Tag' }
    tag = tag.replace(/^@+/, '').replace(/#\d{1,4}$/, '').trim().toLowerCase()
    if (/^\d{17,20}$/.test(tag)) return { key: tag, kind: 'id' }
    // Discord usernames: 2-32 characters, lowercase letters, digits, "_" and ".".
    if (/^[a-z0-9_.]{2,32}$/.test(tag) && !tag.includes('..')) return { key: tag, kind: 'username' }
    return { error: `"${cellText(raw)}" is not a Discord username (use the username, not the display name)` }
}

/** Detect the delimiter of a text roster from its first non-empty line. */
function detectDelimiter(text) {
    const firstLine = text.split(/\r?\n/).find(line => line.trim() !== '') || ''
    let best = ','
    let bestCount = 0
    for (const candidate of ['\t', '|', ';', ',']) {
        const count = firstLine.split(candidate).length - 1
        if (count > bestCount) {
            best = candidate
            bestCount = count
        }
    }
    return best
}

/**
 * Split delimited text into rows of cells. Handles double-quoted cells (with "" as an
 * escaped quote and delimiters or newlines inside quotes), like Excel's CSV export.
 */
function parseDelimited(text, delimiter) {
    const rows = []
    let row = []
    let cell = ''
    // Whether the cell so far is only whitespace. Tracked as a flag: re-checking the
    // growing cell at every quote made a file full of quotes take quadratic time.
    let cellBlank = true
    let inQuotes = false
    for (let i = 0; i < text.length; i++) {
        const ch = text[i]
        if (inQuotes) {
            if (ch === '"') {
                if (text[i + 1] === '"') {
                    cell += '"'
                    i++
                } else {
                    inQuotes = false
                }
            } else {
                cell += ch
            }
            cellBlank = false
        } else if (ch === '"' && cellBlank) {
            inQuotes = true
            cell = ''
        } else if (ch === delimiter) {
            row.push(cell)
            cell = ''
            cellBlank = true
        } else if (ch === '\n' || ch === '\r') {
            if (ch === '\r' && text[i + 1] === '\n') i++
            row.push(cell)
            rows.push(row)
            row = []
            cell = ''
            cellBlank = true
        } else {
            cell += ch
            if (cellBlank && ch !== ' ' && ch !== '\t' && ch !== ' ') cellBlank = false
        }
    }
    if (cell !== '' || row.length > 0) {
        row.push(cell)
        rows.push(row)
    }
    return rows
}

function normalizeHeader(value) {
    return cellText(value).toLowerCase().replace(/[\s_\-.:]/g, '')
}

/**
 * Find the header row (within the first five rows) and map each known column to its
 * index. Returns null when no row names both a Discord column and a Role column.
 */
function findHeader(rows) {
    for (let r = 0; r < Math.min(rows.length, 5); r++) {
        const columns = {}
        rows[r].forEach((value, index) => {
            const header = normalizeHeader(value)
            for (const [column, pattern] of Object.entries(HEADER_PATTERNS)) {
                if (columns[column] === undefined && pattern.test(header)) columns[column] = index
            }
        })
        if (columns.discord !== undefined && columns.role !== undefined) {
            return { headerRow: r, columns }
        }
    }
    return null
}

/**
 * Turn the raw rows of a sheet into roster entries.
 *
 * @param {Array<Array<*>>} rawRows
 * @returns {{ entries: Array<{row: number, name: string, discord: string, discordKind: string, email: string, emailValid: boolean, role: string}>,
 *             problems: Array<{row: number, message: string}>, error?: string }}
 */
function rowsToEntries(rawRows) {
    const rows = rawRows.map(row => (Array.isArray(row) ? row : []))
    let header = findHeader(rows)
    if (!header) {
        const firstFilled = rows.findIndex(row => row.some(cell => cellText(cell) !== ''))
        if (firstFilled !== -1 && rows[firstFilled].filter(cell => cellText(cell) !== '').length === 4) {
            const columns = {}
            POSITIONAL_COLUMNS.forEach((column, index) => { columns[column] = index })
            header = { headerRow: firstFilled - 1, columns }
        } else {
            return {
                entries: [],
                problems: [],
                error: 'Could not find the header row. The first row should be: Name | Discord Tag | Email | Role'
            }
        }
    }

    const { headerRow, columns } = header
    const entries = []
    const problems = []
    const seen = new Map()

    for (let r = headerRow + 1; r < rows.length; r++) {
        const row = rows[r]
        const rowNumber = r + 1 // as shown in Excel / a text editor
        const get = (column) => (columns[column] === undefined ? '' : cellText(row[columns[column]]))
        if (row.every(cell => cellText(cell) === '')) continue

        if (entries.length >= MAX_ROWS) {
            problems.push({ row: rowNumber, message: `stopped reading: rosters are limited to ${MAX_ROWS} rows` })
            break
        }

        const name = get('name')
        const label = name ? ` (${name})` : ''
        const tag = normalizeDiscordTag(get('discord'))
        if (tag.error) {
            problems.push({ row: rowNumber, message: tag.error + label })
            continue
        }
        const role = get('role')
        if (!role) {
            problems.push({ row: rowNumber, message: `missing Role${label}` })
            continue
        }
        const email = get('email').toLowerCase()
        const entry = {
            row: rowNumber,
            name,
            discord: tag.key,
            discordKind: tag.kind,
            email,
            emailValid: email !== '' && isValidEmailAddress(email),
            role
        }
        if (seen.has(entry.discord)) {
            const earlier = seen.get(entry.discord)
            problems.push({ row: rowNumber, duplicate: true, message: `"${entry.discord}" is also on row ${earlier.row}; using this row` })
            entries.splice(entries.indexOf(earlier), 1)
        }
        seen.set(entry.discord, entry)
        entries.push(entry)
    }
    return { entries, problems }
}

/**
 * Total uncompressed size an .xlsx (a zip archive) declares in its central directory,
 * or null when the directory can't be read. A few megabytes of zip can expand to
 * gigabytes ("zip bomb"); this lets such a file be refused before it is unpacked.
 */
function zipUncompressedSize(buffer) {
    const EOCD = 0x06054b50
    const ENTRY = 0x02014b50
    const earliest = Math.max(0, buffer.length - 22 - 0xffff)
    for (let at = buffer.length - 22; at >= earliest; at--) {
        if (buffer.readUInt32LE(at) !== EOCD) continue
        const count = buffer.readUInt16LE(at + 10)
        let offset = buffer.readUInt32LE(at + 16)
        let total = 0
        for (let i = 0; i < count; i++) {
            if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== ENTRY) return null
            total += buffer.readUInt32LE(offset + 24)
            offset += 46 + buffer.readUInt16LE(offset + 28) + buffer.readUInt16LE(offset + 30) + buffer.readUInt16LE(offset + 32)
        }
        return total
    }
    return null
}

/**
 * Parse an uploaded roster file.
 *
 * @param {Buffer} buffer
 * @param {string} filename
 * @returns {Promise<ReturnType<typeof rowsToEntries>>}
 */
async function parseRosterFile(buffer, filename) {
    const ext = fileExtension(filename)
    if (SPREADSHEET_EXTENSIONS.includes(ext)) {
        const unpacked = zipUncompressedSize(buffer)
        if (unpacked !== null && unpacked > MAX_UNCOMPRESSED_BYTES) {
            return { entries: [], problems: [], error: 'That Excel file is too large once unpacked. Keep only the roster sheet in it, or upload it as .csv.' }
        }
        const readXlsxFile = require('read-excel-file/node')
        let sheets
        try {
            sheets = await readXlsxFile(buffer)
        } catch (e) {
            return { entries: [], problems: [], error: `Could not read the Excel file: ${e.message}` }
        }
        // read-excel-file returns every sheet; use the first one that has a header row.
        for (const sheet of sheets) {
            if (findHeader(sheet.data || [])) return rowsToEntries(sheet.data)
        }
        return rowsToEntries((sheets[0] && sheets[0].data) || [])
    }
    if (TEXT_EXTENSIONS.includes(ext)) {
        const text = buffer.toString('utf-8').replace(/^﻿/, '')
        return rowsToEntries(parseDelimited(text, detectDelimiter(text)))
    }
    return {
        entries: [],
        problems: [],
        error: `Unsupported file type "${ext || filename}". Upload ${SUPPORTED_EXTENSIONS.join(', ')}.`
    }
}

module.exports = {
    SUPPORTED_EXTENSIONS,
    MAX_ROWS,
    fileExtension,
    isSupportedFile,
    normalizeDiscordTag,
    detectDelimiter,
    parseDelimited,
    zipUncompressedSize,
    rowsToEntries,
    parseRosterFile
}
