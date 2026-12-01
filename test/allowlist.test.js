// SPDX-License-Identifier: AGPL-3.0-or-later
require('./helpers/env')

const { test, after } = require('node:test')
const assert = require('node:assert/strict')

const { normalizeDiscordTag, detectDelimiter, parseDelimited, rowsToEntries, parseRosterFile } = require('../src/utils/allowlist')
const database = require('../src/database/Database')

after(async () => {
    await database.migrated
    await new Promise((resolve) => database.db.close(() => resolve()))
})

test('Discord tags are normalised to the lowercase username', () => {
    assert.deepEqual(normalizeDiscordTag('@Alice.N'), { key: 'alice.n', kind: 'username' })
    assert.deepEqual(normalizeDiscordTag('bobtran#0'), { key: 'bobtran', kind: 'username' })
    assert.deepEqual(normalizeDiscordTag(' cara_123#4821 '), { key: 'cara_123', kind: 'username' })
    assert.deepEqual(normalizeDiscordTag('123456789012345678'), { key: '123456789012345678', kind: 'id' })
    assert.ok(normalizeDiscordTag('').error)
    assert.ok(normalizeDiscordTag('Alice Nguyen').error, 'display names with spaces are rejected')
    assert.ok(normalizeDiscordTag('a').error, 'too short')
})

test('the delimiter is detected from the header line', () => {
    assert.equal(detectDelimiter('Name,Discord Tag,Email,Role\n'), ',')
    assert.equal(detectDelimiter('Name | Discord Tag | Email | Role\n'), '|')
    assert.equal(detectDelimiter('Name\tDiscord Tag\tEmail\tRole\n'), '\t')
    assert.equal(detectDelimiter('Name;Discord Tag;Email;Role\n'), ';')
})

test('quoted CSV cells keep commas and escaped quotes', () => {
    const rows = parseDelimited('a,"b, c","say ""hi"""\r\nd,e,f\n', ',')
    assert.deepEqual(rows, [['a', 'b, c', 'say "hi"'], ['d', 'e', 'f']])
})

test('rows are mapped by header, whatever the column order', () => {
    const { entries, problems, error } = rowsToEntries([
        ['Email', 'Role', 'Name', 'Discord Tag'],
        ['alice@sdsu.edu', 'Mentor', 'Alice', '@alice.n'],
        ['', '', '', ''],
        ['bob@x.com', 'Mentee', 'Bob', 'bobtran#0']
    ])
    assert.equal(error, undefined)
    assert.deepEqual(problems, [])
    assert.equal(entries.length, 2)
    assert.equal(entries[0].discord, 'alice.n')
    assert.equal(entries[0].role, 'Mentor')
    assert.equal(entries[0].emailValid, true)
    assert.equal(entries[1].row, 4)
})

test('bad rows are reported with their row number and duplicates keep the last row', () => {
    const { entries, problems } = rowsToEntries([
        ['Name', 'Discord Tag', 'Email', 'Role'],
        ['No Tag', '', 'x@y.com', 'Mentee'],
        ['No Role', 'norole', 'n@y.com', ''],
        ['Dup 1', 'dupe', 'd1@y.com', 'Mentee'],
        ['Dup 2', 'Dupe', 'd2@y.com', 'Mentor'],
        ['Bad Email', 'bademail', 'not-an-email', 'Mentee']
    ])
    assert.deepEqual(entries.map(e => e.discord), ['dupe', 'bademail'])
    assert.equal(entries[0].role, 'Mentor')
    assert.equal(entries[1].emailValid, false)
    assert.deepEqual(problems.map(p => p.row), [2, 3, 5])
    assert.equal(problems[2].duplicate, true)
})

test('a file without a header row fails clearly unless it has exactly four columns', () => {
    assert.ok(rowsToEntries([['alice', 'Mentor']]).error)
    const positional = rowsToEntries([['Alice', 'alice.n', 'alice@x.com', 'Mentor']])
    assert.equal(positional.error, undefined)
    assert.equal(positional.entries[0].discord, 'alice.n')
})

test('pipe-separated text files parse', async () => {
    const text = 'Name | Discord Tag | Email | Role\nAlice | alice.n | alice@x.com | Mentor\n'
    const { entries } = await parseRosterFile(Buffer.from('﻿' + text), 'roster.txt')
    assert.equal(entries.length, 1)
    assert.equal(entries[0].discord, 'alice.n')
    assert.equal(entries[0].role, 'Mentor')
})

test('unsupported files are refused', async () => {
    const { error } = await parseRosterFile(Buffer.from('x'), 'roster.pdf')
    assert.match(error, /Unsupported/)
})

test('allowlist entries round-trip through the database', async () => {
    await database.migrated
    const guild = '700000000000000001'
    const first = await database.upsertAllowlistEntries(guild, [
        { discord: 'alice.n', emailHash: 'h1', roleIds: ['r-mentee'] },
        { discord: '123456789012345678', emailHash: null, roleIds: ['r-mentor'] }
    ])
    assert.equal(first.added, 2)
    assert.equal(first.updated, 0)

    const second = await database.upsertAllowlistEntries(guild, [{ discord: 'alice.n', emailHash: 'h1', roleIds: ['r-mentor'] }])
    assert.equal(second.updated, 1)
    assert.deepEqual(second.previous.get('alice.n'), ['r-mentee'])

    const byName = await database.getAllowlistEntryForUser(guild, '999', 'Alice.N')
    assert.deepEqual(byName.roleIds, ['r-mentor'])
    const byId = await database.getAllowlistEntryForUser(guild, '123456789012345678', 'someoneelse')
    assert.deepEqual(byId.roleIds, ['r-mentor'])
    assert.equal(await database.getAllowlistEntryForUser(guild, '1', 'nobody'), null)

    // A confirmation survives a re-upload with the same email, not with a new one.
    await database.setAllowlistClaim(guild, '123456789012345678', 'user-9')
    assert.equal((await database.getAllowlistEntryForUser(guild, 'user-9', 'renamed')).discord, '123456789012345678')
    await database.upsertAllowlistEntries(guild, [{ discord: '123456789012345678', emailHash: null, roleIds: ['r-mentee'] }])
    assert.equal((await database.getAllowlistEntryForUser(guild, 'user-9', 'x')).claimedBy, 'user-9')
    await database.upsertAllowlistEntries(guild, [{ discord: '123456789012345678', emailHash: 'new', roleIds: ['r-mentee'] }])
    assert.equal(await database.getAllowlistEntryForUser(guild, 'user-9', 'x'), null)

    // The upload channel and the panel are stored side by side without clobbering.
    await database.setAllowlistPanel(guild, 'lobby', 'msg-1')
    await database.setAllowlistChannel(guild, 'chan-1')
    assert.equal(await database.getAllowlistChannel(guild), 'chan-1')
    assert.deepEqual(await database.getAllowlistPanel(guild), { channelID: 'lobby', messageID: 'msg-1' })
    await database.setAllowlistPanel(guild, 'lobby2', 'msg-2')
    assert.equal(await database.getAllowlistChannel(guild), 'chan-1')
    assert.equal((await database.getAllowlistPanel(guild)).channelID, 'lobby2')

    const removed = await database.removeAllowlistEntry(guild, 'alice.n')
    assert.deepEqual(removed.roleIds, ['r-mentor'])
    assert.equal(await database.removeAllowlistEntry(guild, 'alice.n'), null)
    assert.equal(await database.clearAllowlist(guild), 1)
    assert.deepEqual(await database.getAllowlistEntries(guild), [])
})

// ---- The "Get my role" popup, against a stand-in guild -------------------------------

const { Collection, PermissionsBitField } = require('discord.js')
const md5hash = require('../src/crypto/Crypto')
const allowlist = require('../src/utils/allowlistRoles')

function fakeGuild(id) {
    const role = (roleId, name, position) => ({
        id: roleId, name, position, managed: false, permissions: new PermissionsBitField(0n),
        comparePositionTo(other) { return this.position - other.position }
    })
    const roles = new Collection([[id, role(id, '@everyone', 0)], ['r-mentee', role('r-mentee', 'Mentee', 1)], ['r-mentor', role('r-mentor', 'Mentor', 2)], ['r-bot', role('r-bot', 'Bot', 3)]])
    const members = new Collection()
    const guild = {
        id, name: 'Test', roles: { cache: roles }, channels: { cache: new Collection() },
        members: { me: { roles: { highest: roles.get('r-bot') } }, fetch: async (userId) => (userId ? members.get(userId) : members) }
    }
    const addMember = (userId, username) => {
        const held = new Set()
        members.set(userId, {
            user: { id: userId, username, bot: false }, guild,
            roles: { cache: { has: (r) => held.has(r) }, add: async (rs) => rs.forEach(r => held.add(r.id)), remove: async (rs) => rs.forEach(r => held.delete(r.id)) },
            held
        })
        return members.get(userId)
    }
    return { guild, addMember }
}

function submit(guild, userId, username, email) {
    const replies = []
    return {
        replies,
        interaction: {
            guild, user: { id: userId, username }, customId: allowlist.CLAIM_MODAL_ID, deferred: false, replied: false,
            isButton: () => false, isModalSubmit: () => true,
            fields: { getTextInputValue: () => email },
            deferReply: async function () { this.deferred = true },
            editReply: async ({ content }) => { replies.push(content) },
            reply: async ({ content }) => { replies.push(content) }
        }
    }
}

test('members get their role only when username and typed email match the roster', async () => {
    await database.migrated
    const { guild, addMember } = fakeGuild('700000000000000002')
    const alice = addMember('u-alice', 'alice.n')
    addMember('u-mallory', 'mallory')
    await database.upsertAllowlistEntries(guild.id, [{ discord: 'alice.n', emailHash: md5hash('alice@sdsu.edu'), roleIds: ['r-mentor'] }])

    let s = submit(guild, 'u-alice', 'alice.n', 'wrong@sdsu.edu')
    await allowlist.handleInteraction(s.interaction)
    assert.match(s.replies[0], /doesn't match/)
    assert.equal(alice.held.has('r-mentor'), false)

    s = submit(guild, 'u-mallory', 'mallory', 'alice@sdsu.edu')
    await allowlist.handleInteraction(s.interaction)
    assert.match(s.replies[0], /isn't on the roster/)

    s = submit(guild, 'u-alice', 'alice.n', '  Alice@SDSU.edu ')
    await allowlist.handleInteraction(s.interaction)
    assert.match(s.replies[0], /You now have \*\*Mentor\*\*/)
    assert.equal(alice.held.has('r-mentor'), true)
    assert.equal((await database.getAllowlistEntryForUser(guild.id, 'u-alice', 'alice.n')).claimedBy, 'u-alice')

    // Moving her to Mentee in a new upload swaps the role without asking again.
    const parsed = { entries: [{ row: 2, name: 'Alice', discord: 'alice.n', email: 'alice@sdsu.edu', emailValid: true, role: 'Mentee' }], problems: [] }
    const summary = await allowlist.importRoster(guild, parsed)
    assert.equal(summary.roleUpdates.length, 1)
    assert.equal(alice.held.has('r-mentee'), true)
    assert.equal(alice.held.has('r-mentor'), false)
})

test('repeated wrong emails are locked out', async () => {
    await database.migrated
    const { guild, addMember } = fakeGuild('700000000000000003')
    addMember('u-bob', 'bob')
    await database.upsertAllowlistEntries(guild.id, [{ discord: 'bob', emailHash: md5hash('bob@x.com'), roleIds: ['r-mentee'] }])
    let last
    for (let i = 0; i < 6; i++) {
        last = submit(guild, 'u-bob', 'bob', `guess${i}@x.com`)
        await allowlist.handleInteraction(last.interaction)
    }
    assert.match(last.replies[0], /Too many tries/)
    const right = submit(guild, 'u-bob', 'bob', 'bob@x.com')
    await allowlist.handleInteraction(right.interaction)
    assert.match(right.replies[0], /Too many tries/, 'even the right email waits out the cooldown')
})

test('roster rows without a valid email are skipped', async () => {
    await database.migrated
    const { guild } = fakeGuild('700000000000000004')
    const parsed = {
        entries: [
            { row: 2, name: 'No Email', discord: 'noemail', email: '', emailValid: false, role: 'Mentee' },
            { row: 3, name: 'Ok', discord: 'okuser', email: 'ok@x.com', emailValid: true, role: 'Mentee' }
        ],
        problems: []
    }
    const summary = await allowlist.importRoster(guild, parsed)
    assert.equal(summary.saved, 1)
    assert.equal(summary.problems[0].row, 2)
    assert.match(allowlist.formatImportSummary('r.xlsx', summary, null), /1 row skipped/)
})

// ---- Hardening ------------------------------------------------------------------------

const { zipUncompressedSize, MAX_ROWS } = require('../src/utils/allowlist')

/** A zip central directory with one entry declaring `size` uncompressed bytes. */
function zipDeclaring(size) {
    const name = Buffer.from('xl/worksheets/sheet1.xml')
    const entry = Buffer.alloc(46)
    entry.writeUInt32LE(0x02014b50, 0)
    entry.writeUInt32LE(size, 24)
    entry.writeUInt16LE(name.length, 28)
    const eocd = Buffer.alloc(22)
    eocd.writeUInt32LE(0x06054b50, 0)
    eocd.writeUInt16LE(1, 8)
    eocd.writeUInt16LE(1, 10)
    eocd.writeUInt32LE(46 + name.length, 12)
    eocd.writeUInt32LE(0, 16)
    return Buffer.concat([entry, name, eocd])
}

test('an .xlsx that would unpack to a huge size is refused before unpacking', async () => {
    assert.equal(zipUncompressedSize(zipDeclaring(1234)), 1234)
    assert.equal(zipUncompressedSize(Buffer.from('not a zip at all, just some text')), null)
    const { error } = await parseRosterFile(zipDeclaring(3 * 1024 * 1024 * 1024), 'bomb.xlsx')
    assert.match(error, /too large once unpacked/)
})

test('a text file packed with quotes parses in linear time', () => {
    const hostile = 'Name,Discord Tag,Email,Role\n' + 'a"'.repeat(1_000_000)
    const started = Date.now()
    parseDelimited(hostile, ',')
    assert.ok(Date.now() - started < 3000, 'took too long')
    assert.ok(MAX_ROWS > 0)
})

test('roster uploads from members without a moderation permission are refused', async () => {
    await database.migrated
    const { guild } = fakeGuild('700000000000000005')
    await database.setAllowlistChannel(guild.id, 'mod-chan')
    const upload = (isStaff) => {
        const replies = []
        return {
            replies,
            message: {
                guild, author: { bot: false, id: 'u-x', tag: 'x' }, channel: { id: 'mod-chan' },
                member: { permissions: { any: (flags) => { assert.deepEqual(flags, allowlist.STAFF_PERMISSIONS); return isStaff } } },
                attachments: new Collection([['a', { name: 'notes.pdf', size: 10, url: 'https://example.invalid/x' }]]),
                reply: async ({ content }) => { replies.push(content); return null }
            }
        }
    }
    const member = upload(false)
    await allowlist.handleRosterMessage(member.message)
    assert.match(member.replies[0], /Only moderators/)
    assert.equal(member.replies.length, 1)

    const mod = upload(true)
    await allowlist.handleRosterMessage(mod.message)
    assert.match(mod.replies[0], /Skipped `notes.pdf`/, 'a moderator gets as far as the file-type check')
})

test('a roster role that gained moderator permissions is no longer handed out', async () => {
    await database.migrated
    const { guild, addMember } = fakeGuild('700000000000000006')
    const carol = addMember('u-carol', 'carol')
    await database.upsertAllowlistEntries(guild.id, [{ discord: 'carol', emailHash: md5hash('carol@x.com'), roleIds: ['r-mentor'] }])
    guild.roles.cache.get('r-mentor').permissions = new PermissionsBitField(PermissionsBitField.Flags.ManageRoles)

    const s = submit(guild, 'u-carol', 'carol', 'carol@x.com')
    await allowlist.handleInteraction(s.interaction)
    assert.match(s.replies[0], /couldn't give you the role/)
    assert.equal(carol.held.has('r-mentor'), false)
    assert.equal((await database.getAllowlistEntryForUser(guild.id, 'u-carol', 'carol')).claimedBy, null)
})
