// SPDX-License-Identifier: AGPL-3.0-or-later
//
// /allowlist: configure the member allowlist (see src/utils/allowlistRoles.js).
// Moderators add people by dropping a roster file into the upload channel; these
// subcommands set that channel and inspect or prune the stored list.

const { SlashCommandBuilder } = require('@discordjs/builders')
const { ChannelType, MessageFlags, PermissionsBitField } = require('discord.js')
const database = require('../database/Database')
const { normalizeDiscordTag, SUPPORTED_EXTENSIONS } = require('../utils/allowlist')
const { syncGuild, applyEntryToMember, postPanel } = require('../utils/allowlistRoles')

const EPHEMERAL = { flags: MessageFlags.Ephemeral }
const NO_MENTIONS = { parse: [] }

function listPreview(items, max = 25) {
    if (items.length === 0) return ''
    const shown = items.slice(0, max).map(item => `\`${item}\``).join(', ')
    return items.length > max ? `${shown} …and ${items.length - max} more` : shown
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('allowlist')
        .setDescription('Give roles automatically to people listed in a roster file')
        .addSubcommand(sub => sub
            .setName('channel')
            .setDescription('Set the mod-only channel where roster files are dropped')
            .addChannelOption(option => option
                .setName('channel')
                .setDescription('Channel to watch for roster uploads')
                .addChannelTypes(ChannelType.GuildText)
                .setRequired(true)))
        .addSubcommand(sub => sub
            .setName('panel')
            .setDescription('Post the "Get my role" button members click to confirm their email')
            .addChannelOption(option => option
                .setName('channel')
                .setDescription('Lobby channel new members can see')
                .addChannelTypes(ChannelType.GuildText)
                .setRequired(true)))
        .addSubcommand(sub => sub
            .setName('status')
            .setDescription('Show who is confirmed, who still has to confirm, and who has not joined'))
        .addSubcommand(sub => sub
            .setName('sync')
            .setDescription('Re-give roster roles to members who already confirmed their email'))
        .addSubcommand(sub => sub
            .setName('remove')
            .setDescription('Remove one person from the allowlist and take back their roster role')
            .addStringOption(option => option
                .setName('discord_tag')
                .setDescription('Their Discord username (or user ID)')
                .setRequired(true)))
        .addSubcommand(sub => sub
            .setName('clear')
            .setDescription('Delete the whole allowlist (members keep the roles they already have)'))
        .setDefaultMemberPermissions(0),

    async execute(interaction) {
        const sub = interaction.options.getSubcommand()
        const guild = interaction.guild

        if (sub === 'channel') {
            const channel = interaction.options.getChannel('channel', true)
            const me = guild.members.me
            const perms = channel.permissionsFor(me)
            const missing = ['ViewChannel', 'SendMessages', 'ReadMessageHistory']
                .filter(flag => !perms || !perms.has(PermissionsBitField.Flags[flag]))
            if (missing.length > 0) {
                await interaction.reply({ content: `I can't use <#${channel.id}> yet. Give the bot these permissions in that channel: ${missing.join(', ')}.`, ...EPHEMERAL })
                return
            }
            await database.setAllowlistChannel(guild.id, channel.id)
            // Both are needed to post: a private channel denies View but can still carry Send.
            const everyoneCanPost = channel.permissionsFor(guild.roles.everyone)
                ?.has([PermissionsBitField.Flags.ViewChannel, PermissionsBitField.Flags.SendMessages])
            const warning = everyoneCanPost
                ? '\n⚠️ Everyone can post in that channel. Anyone who can post there can hand out roster roles, so make it mod-only.'
                : ''
            await interaction.reply({
                content: `Roster uploads now go in <#${channel.id}>. Drop a ${SUPPORTED_EXTENSIONS.join('/')} file there with the columns **Name | Discord Tag | Email | Role**.${warning}`,
                ...EPHEMERAL
            })
            return
        }

        if (sub === 'panel') {
            const channel = interaction.options.getChannel('channel', true)
            const perms = channel.permissionsFor(guild.members.me)
            const missing = ['ViewChannel', 'SendMessages', 'EmbedLinks']
                .filter(flag => !perms || !perms.has(PermissionsBitField.Flags[flag]))
            if (missing.length > 0) {
                await interaction.reply({ content: `I can't post in <#${channel.id}> yet. Give the bot these permissions in that channel: ${missing.join(', ')}.`, ...EPHEMERAL })
                return
            }
            await postPanel(guild, channel)
            await interaction.reply({
                content: `Posted the **Get my role** button in <#${channel.id}>. Members on the roster click it and type their registered email to get their role. New members on the roster also get a DM pointing them there.`,
                ...EPHEMERAL
            })
            return
        }

        if (sub === 'status') {
            await interaction.deferReply(EPHEMERAL)
            const channelId = await database.getAllowlistChannel(guild.id)
            const panel = await database.getAllowlistPanel(guild.id)
            const result = await syncGuild(guild)
            const entries = await database.getAllowlistEntries(guild.id)
            const roleCounts = new Map()
            for (const entry of entries) {
                for (const id of entry.roleIds) {
                    const name = guild.roles.cache.get(id)?.name || 'deleted role'
                    roleCounts.set(name, (roleCounts.get(name) || 0) + 1)
                }
            }
            const confirmed = result.updated.length + result.alreadyHad.length + result.failed.length
            const lines = [
                `**Upload channel:** ${channelId ? `<#${channelId}>` : 'not set — use `/allowlist channel`'}`,
                `**Get my role button:** ${panel ? `<#${panel.channelID}>` : 'not posted — use `/allowlist panel`'}`,
                `**On the roster:** ${entries.length}${roleCounts.size ? ` (${[...roleCounts].map(([n, c]) => `${n} ×${c}`).join(', ')})` : ''}`,
                `**Confirmed:** ${confirmed}`,
                `**In the server, not confirmed yet:** ${result.waiting.length}${result.waiting.length ? `\n${listPreview(result.waiting.map(w => w.entry.discord))}` : ''}`,
                `**Not joined yet:** ${result.notInServer.length}${result.notInServer.length ? `\n${listPreview(result.notInServer)}` : ''}`
            ]
            await interaction.editReply({ content: lines.join('\n').slice(0, 1990), allowedMentions: NO_MENTIONS })
            return
        }

        if (sub === 'sync') {
            await interaction.deferReply(EPHEMERAL)
            const result = await syncGuild(guild)
            const lines = [
                `Checked ${result.total} roster ${result.total === 1 ? 'entry' : 'entries'}.`,
                `• Confirmed members given missing roles: ${result.updated.length}`,
                `• Confirmed members already set: ${result.alreadyHad.length}`,
                `• In the server, still need to confirm their email: ${result.waiting.length}`,
                `• Not in the server: ${result.notInServer.length}`
            ]
            if (result.failed.length > 0) lines.push(`⚠️ Couldn't give roles to ${result.failed.length}: ${result.failed[0].reason}`)
            await interaction.editReply({ content: lines.join('\n') })
            return
        }

        if (sub === 'remove') {
            const tag = normalizeDiscordTag(interaction.options.getString('discord_tag', true))
            if (tag.error) {
                await interaction.reply({ content: tag.error, ...EPHEMERAL })
                return
            }
            const removed = await database.removeAllowlistEntry(guild.id, tag.key)
            if (!removed) {
                await interaction.reply({ content: `\`${tag.key}\` isn't on the allowlist.`, ...EPHEMERAL })
                return
            }
            let note = ''
            const members = await guild.members.fetch()
            const member = removed.claimedBy
                ? members.get(removed.claimedBy)
                : members.find(m => m.user.id === tag.key || m.user.username.toLowerCase() === tag.key)
            if (member) {
                const result = await applyEntryToMember(member, [], removed.roleIds)
                note = result.error
                    ? ` Couldn't take back their role: ${result.error}`
                    : (result.removed.length ? ` Took back **${result.removed.map(r => r.name).join(', ')}**.` : '')
            }
            await interaction.reply({ content: `Removed \`${tag.key}\` from the allowlist.${note}`, ...EPHEMERAL })
            return
        }

        if (sub === 'clear') {
            const count = await database.clearAllowlist(guild.id)
            await interaction.reply({
                content: count === 0
                    ? 'The allowlist is already empty.'
                    : `Deleted ${count} allowlist ${count === 1 ? 'entry' : 'entries'}. Members keep the roles they already have.`,
                ...EPHEMERAL
            })
        }
    }
}
