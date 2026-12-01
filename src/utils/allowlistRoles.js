// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Member allowlist: moderators drop a roster file (Name | Discord Tag | Email | Role)
// into a configured channel. A member on the roster confirms it by clicking the
// "Get my role" button and typing their email; when their Discord username and that
// email match the same roster row, the bot gives them the row's role. No email is
// sent. Once confirmed, later roster changes (Mentee -> Mentor) and rejoining the
// server apply automatically.

const {
    PermissionsBitField, ModalBuilder, TextInputBuilder, TextInputStyle, LabelBuilder, TextDisplayBuilder,
    ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags
} = require('discord.js')
const database = require('../database/Database')
const md5hash = require('../crypto/Crypto')
const { isValidEmailAddress, MAX_EMAIL_LENGTH } = require('./emailFormat')
const { parseRosterFile, isSupportedFile, SUPPORTED_EXTENSIONS } = require('./allowlist')

const MAX_FILE_BYTES = 5 * 1024 * 1024
const MAX_MESSAGE_LENGTH = 1900
const CLAIM_BUTTON_ID = 'allowlist:claim'
const CLAIM_MODAL_ID = 'allowlist:claimModal'
const EMAIL_INPUT_ID = 'allowlistEmail'

// Wrong-email guesses allowed per member before a cooldown, so the popup can't be
// used to guess which address the roster holds for someone.
const MAX_ATTEMPTS = 5
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000
const attempts = new Map()

// Roles carrying any of these are never handed out from a roster, so a typo (or a
// compromised mod account) in the Role column can't make someone a moderator.
const DANGEROUS_PERMISSIONS = [
    PermissionsBitField.Flags.Administrator,
    PermissionsBitField.Flags.ManageGuild,
    PermissionsBitField.Flags.ManageRoles,
    PermissionsBitField.Flags.ManageChannels,
    PermissionsBitField.Flags.ManageWebhooks,
    PermissionsBitField.Flags.BanMembers,
    PermissionsBitField.Flags.KickMembers,
    PermissionsBitField.Flags.ModerateMembers,
    PermissionsBitField.Flags.ManageMessages,
    PermissionsBitField.Flags.MentionEveryone
]

// Uploading a roster decides who gets which role, so the uploader must hold at least
// one of these themselves. The upload channel being private is the first line of
// defence; this holds even if its permissions are later opened up by mistake.
const STAFF_PERMISSIONS = [
    PermissionsBitField.Flags.Administrator,
    PermissionsBitField.Flags.ManageGuild,
    PermissionsBitField.Flags.ManageRoles,
    PermissionsBitField.Flags.ManageChannels,
    PermissionsBitField.Flags.ManageMessages,
    PermissionsBitField.Flags.ModerateMembers,
    PermissionsBitField.Flags.KickMembers,
    PermissionsBitField.Flags.BanMembers
]

const NO_MENTIONS = { parse: [] }

/** Whether a role is one the allowlist must never hand out. */
function isUnsafeRole(role) {
    return role.managed || DANGEROUS_PERMISSIONS.some(flag => role.permissions.has(flag))
}

/**
 * Resolve the role names used in a roster to roles in the guild.
 * @returns {Map<string, {role?: import('discord.js').Role, error?: string}>} keyed by lowercased name
 */
function resolveRoleNames(guild, names) {
    const botTop = guild.members.me ? guild.members.me.roles.highest : null
    const result = new Map()
    for (const name of names) {
        const key = name.trim().toLowerCase()
        if (result.has(key)) continue
        const matches = guild.roles.cache.filter(role => role.name.trim().toLowerCase() === key && role.id !== guild.id)
        if (matches.size === 0) {
            result.set(key, { error: `no role named "${name.trim()}" in this server` })
            continue
        }
        if (matches.size > 1) {
            result.set(key, { error: `several roles are named "${name.trim()}"; rename one so it is unique` })
            continue
        }
        const role = matches.first()
        if (role.managed) {
            result.set(key, { error: `"${role.name}" is managed by an integration and can't be assigned` })
        } else if (DANGEROUS_PERMISSIONS.some(flag => role.permissions.has(flag))) {
            result.set(key, { error: `"${role.name}" has moderator permissions; the allowlist won't hand it out` })
        } else if (botTop && botTop.comparePositionTo(role) <= 0) {
            result.set(key, { error: `the bot's role must be above "${role.name}" in Server Settings → Roles` })
        } else {
            result.set(key, { role })
        }
    }
    return result
}

/**
 * Give a member the roles of their allowlist entry, and take back roles an earlier
 * version of the entry gave them that it no longer lists (e.g. Mentee -> Mentor).
 * @returns {Promise<{ added: import('discord.js').Role[], removed: import('discord.js').Role[], error?: string }>}
 */
async function applyEntryToMember(member, roleIds, previousRoleIds = []) {
    const toAdd = roleIds
        .filter(id => !member.roles.cache.has(id))
        .map(id => member.guild.roles.cache.get(id))
        .filter(Boolean)
    const toRemove = previousRoleIds
        .filter(id => !roleIds.includes(id) && member.roles.cache.has(id))
        .map(id => member.guild.roles.cache.get(id))
        .filter(Boolean)
    // Checked again here, not only at upload: a role may have been given moderator
    // permissions after the roster that names it was imported.
    const unsafe = toAdd.find(isUnsafeRole)
    if (unsafe) {
        return { added: [], removed: [], error: `"${unsafe.name}" now has moderator permissions, so the allowlist won't hand it out` }
    }
    try {
        if (toAdd.length > 0) await member.roles.add(toAdd, 'Member allowlist')
        if (toRemove.length > 0) await member.roles.remove(toRemove, 'Member allowlist: role changed in roster')
        return { added: toAdd, removed: toRemove }
    } catch (e) {
        return { added: [], removed: [], error: e.code === 50013 ? 'missing permissions (is the bot\'s role above the roster roles?)' : (e.message || String(e)) }
    }
}

/**
 * Re-apply the stored allowlist to the members who already confirmed their entry, and
 * sort everyone else into "waiting to confirm" (in the server) and "not joined".
 * @param {Map<string, string[]>} [previous] earlier role IDs of entries just updated
 */
async function syncGuild(guild, previous = new Map()) {
    const entries = await database.getAllowlistEntries(guild.id)
    const members = await guild.members.fetch()
    const byUsername = new Map()
    for (const member of members.values()) {
        if (!member.user.bot) byUsername.set(member.user.username.toLowerCase(), member)
    }
    const updated = []
    const alreadyHad = []
    const failed = []
    const waiting = []
    const notInServer = []

    for (const entry of entries) {
        if (entry.claimedBy) {
            const member = members.get(entry.claimedBy)
            if (!member) {
                notInServer.push(entry.discord)
                continue
            }
            const result = await applyEntryToMember(member, entry.roleIds, previous.get(entry.discord) || [])
            if (result.error) failed.push({ member, reason: result.error })
            else if (result.added.length > 0 || result.removed.length > 0) updated.push({ member, roles: result.added })
            else alreadyHad.push(member)
            continue
        }
        const member = members.get(entry.discord) || byUsername.get(entry.discord)
        if (member) waiting.push({ entry, member })
        else notInServer.push(entry.discord)
    }
    return { updated, alreadyHad, failed, waiting, notInServer, total: entries.length }
}

/**
 * Import a parsed roster: resolve roles, store the entries, then update members who
 * already confirmed theirs.
 */
async function importRoster(guild, parsed) {
    const problems = [...parsed.problems]
    const roleNames = resolveRoleNames(guild, parsed.entries.map(entry => entry.role))

    // Group role errors so one misspelt role doesn't produce a line per row.
    const roleErrors = new Map()
    const toSave = []
    for (const entry of parsed.entries) {
        if (!entry.emailValid) {
            problems.push({ row: entry.row, message: `missing or invalid Email${entry.name ? ` (${entry.name})` : ''} — members confirm with it` })
            continue
        }
        const resolved = roleNames.get(entry.role.trim().toLowerCase())
        if (resolved.error) {
            if (!roleErrors.has(resolved.error)) roleErrors.set(resolved.error, [])
            roleErrors.get(resolved.error).push(entry.row)
            continue
        }
        toSave.push({ discord: entry.discord, emailHash: md5hash(entry.email), roleIds: [resolved.role.id] })
    }
    for (const [message, rows] of roleErrors) {
        problems.push({ row: rows[0], rows, message })
    }
    problems.sort((a, b) => a.row - b.row)

    let saved = { added: 0, updated: 0, previous: new Map() }
    if (toSave.length > 0) saved = await database.upsertAllowlistEntries(guild.id, toSave)
    const sync = await syncGuild(guild, saved.previous)
    const inUpload = new Set(toSave.map(entry => entry.discord))
    return {
        saved: toSave.length,
        added: saved.added,
        updated: saved.updated,
        problems,
        roleUpdates: sync.updated,
        failed: sync.failed,
        // Only report this upload's people, not the whole stored list.
        waiting: sync.waiting.filter(w => inUpload.has(w.entry.discord)),
        notInServer: sync.notInServer.filter(key => inUpload.has(key))
    }
}

/** Count roles handed out, e.g. "Mentee ×9, Mentor ×3". */
function roleCounts(list) {
    const counts = new Map()
    for (const { roles } of list) {
        for (const role of roles) counts.set(role.name, (counts.get(role.name) || 0) + 1)
    }
    return [...counts].map(([name, count]) => `${name} ×${count}`).join(', ')
}

/** Join lines, cutting off with "…and N more" to stay inside a Discord message. */
function fitLines(lines, budget) {
    const out = []
    let length = 0
    for (let i = 0; i < lines.length; i++) {
        if (length + lines[i].length + 1 > budget) {
            out.push(`…and ${lines.length - i} more`)
            break
        }
        out.push(lines[i])
        length += lines[i].length + 1
    }
    return out.join('\n')
}

function formatImportSummary(filename, summary, panel) {
    const where = panel ? `<#${panel.channelID}>` : 'the "Get my role" button (set it up with `/allowlist panel`)'
    const lines = [`**Roster imported** from \`${filename}\``]
    lines.push(`• ${summary.saved} ${summary.saved === 1 ? 'person' : 'people'} saved (${summary.added} new, ${summary.updated} updated)`)
    if (summary.waiting.length > 0) {
        lines.push(`• ${summary.waiting.length} already in the server — they get their role after confirming their email in ${where}`)
    }
    if (summary.notInServer.length > 0) {
        lines.push(`• ${summary.notInServer.length} not in the server yet — they confirm their email in ${where} after joining`)
    }
    if (summary.roleUpdates.length > 0) {
        const counts = roleCounts(summary.roleUpdates)
        lines.push(`• ${summary.roleUpdates.length} confirmed ${summary.roleUpdates.length === 1 ? 'member' : 'members'} had their role updated${counts ? `: ${counts}` : ''}`)
    }
    if (summary.failed.length > 0) {
        lines.push(`⚠️ Couldn't update roles for ${summary.failed.length}: ${summary.failed[0].reason}`)
    }
    const skipped = summary.problems.reduce((n, p) => n + (p.duplicate ? 0 : (p.rows ? p.rows.length : 1)), 0)
    if (skipped > 0) lines.push(`• ${skipped} ${skipped === 1 ? 'row' : 'rows'} skipped — see below, fix and upload again`)
    let text = lines.join('\n')
    if (summary.problems.length > 0) {
        const problemLines = summary.problems.map(p => {
            const rowLabel = p.rows
                ? (p.rows.length > 1 ? `Rows ${p.rows.slice(0, 8).join(', ')}${p.rows.length > 8 ? '…' : ''}` : `Row ${p.rows[0]}`)
                : `Row ${p.row}`
            return `• ${rowLabel}: ${p.message}`
        })
        text += '\n\n⚠️ **Check these rows:**\n'
        text += fitLines(problemLines, MAX_MESSAGE_LENGTH - text.length - 20)
    }
    return text
}

/** Download a Discord attachment into a Buffer. */
async function downloadAttachment(url) {
    const res = await fetch(url)
    if (!res.ok) throw new Error(`download failed (HTTP ${res.status})`)
    return Buffer.from(await res.arrayBuffer())
}

/** Post a line in the roster channel, if one is set. */
async function logToRosterChannel(guild, content) {
    const channelId = await database.getAllowlistChannel(guild.id).catch(() => null)
    const channel = channelId ? guild.channels.cache.get(channelId) : null
    if (channel && channel.isTextBased()) {
        await channel.send({ content, allowedMentions: NO_MENTIONS }).catch(() => {})
    }
}

/**
 * messageCreate handler: import roster files dropped into the guild's allowlist channel.
 * Anyone who can post in that channel can change roles through it, so it should be
 * visible to moderators only.
 */
async function handleRosterMessage(message) {
    if (!message.guild || message.author.bot || message.attachments.size === 0) return
    let channelId
    try {
        channelId = await database.getAllowlistChannel(message.guild.id)
    } catch (e) {
        console.error('[Allowlist] Could not read the upload channel:', e)
        return
    }
    if (!channelId || message.channel.id !== channelId) return

    const uploader = message.member || await message.guild.members.fetch(message.author.id).catch(() => null)
    if (!uploader || !uploader.permissions.any(STAFF_PERMISSIONS)) {
        console.warn(`[Allowlist] ${message.guild.id}: refused roster upload from ${message.author.id} (not a moderator)`)
        await message.reply({
            content: 'Only moderators can upload rosters. You need a moderation permission in this server, such as Manage Roles, Manage Messages or Timeout Members.',
            allowedMentions: NO_MENTIONS
        }).catch(() => {})
        return
    }

    for (const attachment of message.attachments.values()) {
        if (!isSupportedFile(attachment.name)) {
            await message.reply({ content: `Skipped \`${attachment.name}\`: upload a roster as ${SUPPORTED_EXTENSIONS.join(', ')}.`, allowedMentions: NO_MENTIONS }).catch(() => {})
            continue
        }
        if (attachment.size > MAX_FILE_BYTES) {
            await message.reply({ content: `Skipped \`${attachment.name}\`: files must be under 5 MB.`, allowedMentions: NO_MENTIONS }).catch(() => {})
            continue
        }
        const status = await message.reply({ content: `Reading \`${attachment.name}\`…`, allowedMentions: NO_MENTIONS }).catch(() => null)
        const respond = (content) => (status ? status.edit({ content, allowedMentions: NO_MENTIONS }) : message.reply({ content, allowedMentions: NO_MENTIONS })).catch(() => {})
        try {
            const buffer = await downloadAttachment(attachment.url)
            const parsed = await parseRosterFile(buffer, attachment.name)
            if (parsed.error) {
                await respond(`❌ \`${attachment.name}\`: ${parsed.error}`)
                continue
            }
            if (parsed.entries.length === 0 && parsed.problems.length === 0) {
                await respond(`❌ \`${attachment.name}\` has a header row but no people in it.`)
                continue
            }
            const summary = await importRoster(message.guild, parsed)
            const panel = await database.getAllowlistPanel(message.guild.id).catch(() => null)
            console.log(`[Allowlist] ${message.guild.id}: ${message.author.tag} imported ${summary.saved} entries from ${attachment.name}`)
            await respond(formatImportSummary(attachment.name, summary, panel))
        } catch (e) {
            console.error('[Allowlist] Import failed:', e)
            await respond(`❌ Couldn't import \`${attachment.name}\`: ${e.message || e}`)
        }
    }
}

/**
 * guildMemberAdd handler. A member who confirmed before (and left) gets their role
 * back; someone newly on the roster is pointed at the "Get my role" button.
 */
async function handleMemberJoin(member) {
    if (member.user.bot) return
    let entry
    try {
        entry = await database.getAllowlistEntryForUser(member.guild.id, member.user.id, member.user.username)
    } catch (e) {
        console.error('[Allowlist] Lookup failed:', e)
        return
    }
    if (!entry) return
    const who = `<@${member.user.id}> (\`${member.user.username}\`)`

    if (entry.claimedBy === member.user.id) {
        const result = await applyEntryToMember(member, entry.roleIds)
        if (result.error) await logToRosterChannel(member.guild, `⚠️ ${who} rejoined but I couldn't give their role back: ${result.error}`)
        else if (result.added.length > 0) await logToRosterChannel(member.guild, `✅ ${who} rejoined and got **${result.added.map(r => r.name).join(', ')}** back`)
        return
    }
    if (entry.claimedBy) return // that roster row belongs to someone else's account

    const panel = await database.getAllowlistPanel(member.guild.id).catch(() => null)
    if (panel) {
        await member.send({
            content: `Welcome to **${member.guild.name}**! You're on the roster. To get your role, open <#${panel.channelID}>, click **Get my role** and enter the email you registered with.`
        }).catch(() => {})
    }
    await logToRosterChannel(member.guild, `👋 ${who} joined — on the roster, waiting for them to confirm their email${panel ? '' : ' (no "Get my role" button yet: run `/allowlist panel`)'}`)
}

/** The message with the "Get my role" button, posted by `/allowlist panel`. */
function buildPanelMessage() {
    const embed = new EmbedBuilder()
        .setTitle('Get your role')
        .setDescription('Registered for the program? Click **Get my role** and enter the email you signed up with. Your Discord username must match the one you registered.')
        .setColor(0x5865F2)
    const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(CLAIM_BUTTON_ID).setLabel('Get my role').setStyle(ButtonStyle.Primary)
    )
    return { embeds: [embed], components: [row] }
}

/** Post the panel in a channel and remember it, removing the previous one. */
async function postPanel(guild, channel) {
    const old = await database.getAllowlistPanel(guild.id).catch(() => null)
    const message = await channel.send(buildPanelMessage())
    await database.setAllowlistPanel(guild.id, channel.id, message.id)
    if (old && old.messageID && old.messageID !== message.id) {
        const oldChannel = guild.channels.cache.get(old.channelID)
        if (oldChannel && oldChannel.isTextBased()) {
            await oldChannel.messages.delete(old.messageID).catch(() => {})
        }
    }
    return message
}

/** Count a wrong email; returns how many tries are left, or 0 when locked out. */
function recordAttempt(key) {
    const now = Date.now()
    // Drop finished cooldowns so the map can't grow without bound.
    if (attempts.size > 1000) {
        for (const [k, s] of attempts) if (s.resetAt <= now) attempts.delete(k)
    }
    let state = attempts.get(key)
    if (!state || state.resetAt <= now) state = { count: 0, resetAt: now + ATTEMPT_WINDOW_MS }
    state.count++
    attempts.set(key, state)
    return Math.max(0, MAX_ATTEMPTS - state.count)
}

function lockedOutFor(key) {
    const state = attempts.get(key)
    if (!state || state.resetAt <= Date.now() || state.count < MAX_ATTEMPTS) return 0
    return Math.ceil((state.resetAt - Date.now()) / 60000)
}

async function showClaimModal(interaction) {
    const input = new TextInputBuilder()
        .setCustomId(EMAIL_INPUT_ID)
        .setStyle(TextInputStyle.Short)
        .setPlaceholder('you@example.com')
        .setMaxLength(MAX_EMAIL_LENGTH)
        .setRequired(true)
    const modal = new ModalBuilder()
        .setCustomId(CLAIM_MODAL_ID)
        .setTitle('Get your role')
        .addTextDisplayComponents(new TextDisplayBuilder().setContent('Enter the email you registered with. It is only checked against the roster; no email is sent.'))
        .addLabelComponents(new LabelBuilder().setLabel('Registered email').setTextInputComponent(input))
    await interaction.showModal(modal)
}

async function handleClaimSubmit(interaction) {
    const guild = interaction.guild
    await interaction.deferReply({ flags: MessageFlags.Ephemeral })
    const reply = (content) => interaction.editReply({ content, allowedMentions: NO_MENTIONS })
    const key = `${guild.id}:${interaction.user.id}`
    const username = interaction.user.username

    const wait = lockedOutFor(key)
    if (wait > 0) return reply(`Too many tries. Please wait ${wait} minute${wait === 1 ? '' : 's'} and try again, or ask a moderator.`)

    const email = interaction.fields.getTextInputValue(EMAIL_INPUT_ID).trim().toLowerCase()
    if (!isValidEmailAddress(email)) return reply('That doesn\'t look like an email address. Please try again.')

    const entry = await database.getAllowlistEntryForUser(guild.id, interaction.user.id, username)
    if (!entry) {
        return reply(`Your Discord username \`${username}\` isn't on the roster. Ask a moderator to check the Discord Tag they have for you.`)
    }
    if (entry.claimedBy && entry.claimedBy !== interaction.user.id) {
        return reply('This roster entry was already confirmed by another Discord account. Please contact a moderator.')
    }
    if (entry.emailHash !== md5hash(email)) {
        const left = recordAttempt(key)
        return reply(`That email doesn't match the roster for \`${username}\`. Use the email you registered with.${left > 0 ? ` (${left} ${left === 1 ? 'try' : 'tries'} left)` : ' Please wait 15 minutes before trying again.'}`)
    }

    attempts.delete(key)
    const member = await guild.members.fetch(interaction.user.id)
    const result = await applyEntryToMember(member, entry.roleIds)
    if (result.error) {
        await logToRosterChannel(guild, `⚠️ <@${member.user.id}> (\`${username}\`) confirmed their email but I couldn't give their role: ${result.error}`)
        return reply('Your email matches, but I couldn\'t give you the role. The moderators have been told.')
    }
    await database.setAllowlistClaim(guild.id, entry.discord, interaction.user.id)
    const roleNames = entry.roleIds.map(id => guild.roles.cache.get(id)?.name).filter(Boolean).join(', ')
    if (result.added.length > 0) {
        await logToRosterChannel(guild, `✅ <@${member.user.id}> (\`${username}\`) confirmed their email and got **${roleNames}**`)
        return reply(`✅ Confirmed! You now have **${roleNames}**.`)
    }
    return reply(`You're confirmed and already have **${roleNames}**.`)
}

/** interactionCreate handler for the "Get my role" button and its popup. */
async function handleInteraction(interaction) {
    if (!interaction.guild) return
    try {
        if (interaction.isButton() && interaction.customId === CLAIM_BUTTON_ID) return await showClaimModal(interaction)
        if (interaction.isModalSubmit() && interaction.customId === CLAIM_MODAL_ID) return await handleClaimSubmit(interaction)
    } catch (e) {
        console.error('[Allowlist] Interaction failed:', e)
        const content = 'Something went wrong. Please try again or contact a moderator.'
        if (interaction.deferred || interaction.replied) await interaction.editReply({ content }).catch(() => {})
        else await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => {})
    }
}

module.exports = {
    DANGEROUS_PERMISSIONS,
    STAFF_PERMISSIONS,
    CLAIM_BUTTON_ID,
    CLAIM_MODAL_ID,
    resolveRoleNames,
    applyEntryToMember,
    syncGuild,
    importRoster,
    formatImportSummary,
    postPanel,
    handleRosterMessage,
    handleMemberJoin,
    handleInteraction
}
