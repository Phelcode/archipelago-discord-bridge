import { MessageFlags } from 'discord.js';
import { canHost, isOwner } from './permissions.js';
import { codeBlock } from '../report.js';
import {
  PERMISSIONS, EPHEMERAL_COMMANDS, ALWAYS_MODAL, MODAL_PERMISSIONS, MODAL_REGISTER, MODAL_APP_ADMIN,
  handleCommand, handleModal, UserError,
} from './commands.js';

export async function downloadAttachment(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to download attachment: ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

// Ephemeral replies are set via flags.
const ephemeralOpts = (ephemeral) => (ephemeral ? { flags: MessageFlags.Ephemeral } : {});

// Modals don't carry the invoking command's options, so they are encoded into
// the modal custom id as "<base>:<base64url JSON>" (Discord caps ids at 100
// chars; if the payload would exceed that, the modal falls back to the base id).
const MODAL_CUSTOM_ID_MAX = 100;
function encodeModalCustomId(baseId, options) {
  const payload = Object.fromEntries(
    Object.entries(options ?? {}).filter(([, v]) => v !== undefined && v !== null),
  );
  if (!Object.keys(payload).length) return baseId;
  const id = `${baseId}:${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}`;
  return id.length <= MODAL_CUSTOM_ID_MAX ? id : baseId;
}
function decodeModalCustomId(customId) {
  const sep = String(customId).indexOf(':');
  if (sep === -1) return { base: customId, options: {} };
  const base = String(customId).slice(0, sep);
  try {
    const options = JSON.parse(Buffer.from(String(customId).slice(sep + 1), 'base64url').toString('utf8'));
    return { base, options: options && typeof options === 'object' ? options : {} };
  } catch {
    return { base, options: {} };
  }
}

export function chunkContent(text, max = 1900) {
  if (text.length <= max) return [text];
  const chunks = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max / 2) cut = max;
    chunks.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  if (rest.length) chunks.push(rest);
  return chunks;
}

// Normalize a discord.js interaction into the plain ctx shape the handlers use.
// postToChannel posts into the channel the interaction came from (used for
// per-player files from the generated zip, e.g. Minecraft's .apmc — in a
// guild, DM-ing would fail for users who never opened a DM with the app).
// In DMs interaction.channel can be null (user-installed app), so fall back
// to fetching the channel by id, then to a DM with the invoking user.
function interactionToCtx(interaction, { config, db, download, client, reportError }) {
  const userId = interaction.user?.id || interaction.member?.user?.id;
  const userName = interaction.user?.username || interaction.member?.user?.username || userId;
  const sendTo = (channel) => (text, files) => channel.send(files?.length ? { content: text, files } : text);
  let postToChannel = null;
  if (interaction.channel) postToChannel = sendTo(interaction.channel);
  else if (client && interaction.channelId) postToChannel = async (text, files) => sendTo(await client.channels.fetch(interaction.channelId))(text, files);
  else if (client && userId) postToChannel = (text, files) => client.users.send(userId, files?.length ? { content: text, files } : text);
  const ctx = {
    config, db, userId, userName, download, client, reportError,
    postToChannel,
    options: {}, attachments: {}, subcommand: null, subOptions: {},
    modalCustomId: null, modal: null,
  };
  if (interaction.isModalSubmit?.()) {
    ctx.modalCustomId = interaction.customId;
    const fields = {};
    const files = {};
    for (const [customId, field] of interaction.fields.fields) {
      if (field.type === 19 || field.type === 11) {
        const uploaded = interaction.fields.getUploadedFiles?.(customId);
        files[customId] = uploaded
          ? [...uploaded.values()].map((a) => ({ id: a.id, filename: a.name, size: a.size, url: a.url }))
          : [];
      } else if (field.type === 4) {
        fields[customId] = interaction.fields.getTextInputValue(customId);
      } else if (field.type === 3) {
        // string select menu inside a modal label
        fields[customId] = interaction.fields.getStringSelectValues?.(customId)?.[0] ?? null;
      }
    }
    ctx.modal = { fields, files };
    return ctx;
  }
  if (interaction.isChatInputCommand?.()) {
    for (const opt of interaction.options.data ?? []) {
      if (opt.type === 1) {
        ctx.subcommand = opt.name;
        for (const o of opt.options ?? []) {
          ctx.subOptions[o.name] = o.type === 6
            ? (interaction.options.getUser(o.name)?.id ?? o.value)
            : o.value;
        }
      } else if (opt.type === 10) {
        const att = interaction.options.getAttachment(opt.name);
        if (att) ctx.attachments[opt.name] = { id: att.id, filename: att.name, size: att.size, url: att.url };
      } else if (opt.type === 6) {
        ctx.options[opt.name] = interaction.options.getUser(opt.name)?.id ?? opt.value;
      } else {
        ctx.options[opt.name] = opt.value;
      }
    }
  }
  return ctx;
}

async function finishWithResult(interaction, ctx, produce, reportError) {
  try {
    const content = String(await produce(ctx));
    const chunks = chunkContent(content);
    await interaction.editReply(chunks[0]);
    const followOpts = ephemeralOpts(Boolean(interaction.flags?.has(MessageFlags.Ephemeral)));
    for (const chunk of chunks.slice(1)) {
      await interaction.followUp({ content: chunk, ...followOpts });
    }
  } catch (err) {
    // Error text goes in a codeblock so multi-line messages (log tails, stack
    // fragments) render verbatim instead of breaking the reply's markdown.
    if (err instanceof UserError) {
      await interaction.editReply(`❌ ${codeBlock(err.message)}`);
    } else {
      console.error('Interaction handling failed:', err);
      await reportError('interaction', err);
      await interaction.editReply(`❌ Something went wrong: ${codeBlock(err.message)}`).catch(() => {});
    }
  }
}

export function createDispatcher({ config, db, download = downloadAttachment, client = null, reportError = async () => {} }) {
  return async function dispatch(interaction) {
    const userId = interaction.user?.id || interaction.member?.user?.id;
    // "private responses" preference makes every reply ephemeral for that user
    const wantsPrivate = Boolean(db.getPreference(userId).privateResponses);

    if (interaction.isModalSubmit?.()) {
      const { base: customId, options: carriedOptions } = decodeModalCustomId(interaction.customId);
      const perm = MODAL_PERMISSIONS[customId];
      if (!perm) {
        await interaction.reply({ content: '❌ Unknown form.', ...ephemeralOpts(true) });
        return;
      }
      if (perm === 'owner' && !isOwner(config, userId)) {
        await interaction.reply({ content: '❌ Only the owner can use this form.', ...ephemeralOpts(true) });
        return;
      }
      if (perm === 'host' && !canHost(db, config, userId)) {
        await interaction.reply({ content: '❌ Only hosts (or the owner) can use this form.', ...ephemeralOpts(true) });
        return;
      }
      const ephemeral = wantsPrivate || customId === MODAL_REGISTER || customId === MODAL_APP_ADMIN;
      await interaction.deferReply(ephemeralOpts(ephemeral));
      const ctx = interactionToCtx(interaction, { config, db, download, client, reportError });
      ctx.modalCustomId = customId;
      Object.assign(ctx.options, carriedOptions);
      await finishWithResult(interaction, ctx, (c) => handleModal(customId, c), reportError);
      return;
    }

    if (interaction.isAutocomplete?.()) {
      // dropdown choices: multiworld: = current multiworlds; slot:/world: = the user's registered slots
      const focused = interaction.options?.getFocused?.(true);
      const q = String(focused?.value || '').toLowerCase();
      let values = [];
      if (focused?.name === 'multiworld') values = db.listMultiworlds().map((m) => m.name);
      else if (focused?.name === 'slot' || focused?.name === 'world') values = db.getWorlds(userId).map((w) => w.slot);
      const choices = values
        .filter((n) => !q || n.toLowerCase().includes(q))
        .slice(0, 25) // Discord caps choices at 25
        .map((n) => ({ name: n, value: n }));
      await interaction.respond(choices);
      return;
    }

    if (!interaction.isChatInputCommand?.()) return; // ignore component interactions etc.
    const name = interaction.commandName;
    const perm = PERMISSIONS[name] || 'all';
    if (perm === 'owner' && !isOwner(config, userId)) {
      await interaction.reply({ content: '❌ Only the owner can use this command.', ...ephemeralOpts(true) });
      return;
    }
    if (perm === 'host' && !canHost(db, config, userId)) {
      await interaction.reply({ content: '❌ Only hosts (or the owner) can use this command.', ...ephemeralOpts(true) });
      return;
    }
    // These commands always answer with a modal (file upload / form fields).
    // The command's options (e.g. register's multiworld:) are carried in the
    // modal custom id so they survive the modal round-trip.
    if (ALWAYS_MODAL[name]) {
      const modal = ALWAYS_MODAL[name]({ config, db });
      const baseId = modal.toJSON().custom_id;
      const { options } = interactionToCtx(interaction, { config, db, download, client, reportError });
      const customId = encodeModalCustomId(baseId, options);
      if (customId !== baseId) modal.setCustomId(customId);
      await interaction.showModal(modal);
      return;
    }
    const ephemeral = wantsPrivate || EPHEMERAL_COMMANDS.has(name);
    await interaction.deferReply(ephemeralOpts(ephemeral));
    const ctx = interactionToCtx(interaction, { config, db, download, client, reportError });
    await finishWithResult(interaction, ctx, (c) => handleCommand(name, c), reportError);
  };
}
