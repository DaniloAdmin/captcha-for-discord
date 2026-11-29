import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { ChannelType, Client, Events, GatewayIntentBits, PermissionFlagsBits } from 'discord.js';
import { loadCaptchaImages } from './captcha.js';
import { readCaptchaRoleIds } from './role-selection.js';
import { TemporaryVoiceAccess } from './temporary-access.js';
import { VoiceVerification } from './verification.js';

function readConfig() {
  const token = process.env.DISCORD_TOKEN?.trim();
  if (!token) throw new Error('Заполните DISCORD_TOKEN в .env. Пример находится в .env.example.');

  const lobbyId = readId('LOBBY_CHANNEL_ID');
  const targetId = readId('TARGET_CHANNEL_ID');
  const noticeId = readId('VERIFY_CHANNEL_ID', false);
  const roleIds = readCaptchaRoleIds(process.env);
  const hideTarget = process.env.HIDE_TARGET_DURING_CAPTCHA?.trim().toLowerCase() === 'true';
  if (lobbyId === targetId) throw new Error('Укажите разные каналы ожидания и назначения.');
  if (hideTarget && roleIds.length === 0) throw new Error('Для HIDE_TARGET_DURING_CAPTCHA выберите хотя бы одну роль.');
  return { token, lobbyId, targetId, noticeId, roleIds, hideTarget };
}

function readId(name, required = true) {
  const id = process.env[name]?.trim();
  if (!id && !required) return undefined;
  if (!id || !/^\d{17,20}$/.test(id)) throw new Error(`Укажите числовой ID в ${name}.`);
  return id;
}

function reserveBotInstance(token) {
  const key = createHash('sha256').update(token).digest('hex');
  const address = process.platform === 'win32'
    ? `\\\\.\\pipe\\discord-voice-captcha-${key}`
    : { host: '127.0.0.1', port: 49152 + (Number.parseInt(key.slice(0, 4), 16) % 16384) };
  const server = createServer((socket) => socket.destroy());
  return new Promise((resolve, reject) => {
    server.once('error', (error) => {
      reject(error.code === 'EADDRINUSE' ? new Error('Бот с этим токеном уже запущен на этом компьютере.') : error);
    });
    server.listen(address, () => {
      server.unref();
      resolve();
    });
  });
}

async function fetchChannel(client, id, type, setting) {
  const channel = await client.channels.fetch(id).catch((error) => {
    throw new Error(`Не удалось открыть ${setting}. Проверьте ID и доступ бота. ${error.message}`);
  });
  if (channel?.type !== type) throw new Error(`Тип канала в ${setting} не подходит. Проверьте .env.example и README.`);
  return channel;
}

function requirePermissions(channel, botMember, names) {
  const permissions = channel.permissionsFor(botMember);
  const missing = names.filter((name) => !permissions.has(PermissionFlagsBits[name]));
  if (missing.length > 0) throw new Error(`Боту не хватает прав в канале «${channel.name}» (${missing.join(', ')}).`);
}

async function configure(client, config, images) {
  const [lobby, target, separateNoticeChannel] = await Promise.all([
    fetchChannel(client, config.lobbyId, ChannelType.GuildVoice, 'LOBBY_CHANNEL_ID'),
    fetchChannel(client, config.targetId, ChannelType.GuildVoice, 'TARGET_CHANNEL_ID'),
    config.noticeId && fetchChannel(client, config.noticeId, ChannelType.GuildText, 'VERIFY_CHANNEL_ID'),
  ]);
  const noticeChannel = separateNoticeChannel ?? lobby;

  if (lobby.guild.id !== target.guild.id || lobby.guild.id !== noticeChannel.guild.id) {
    throw new Error('Все каналы должны находиться на одном сервере.');
  }

  const botMember = await lobby.guild.members.fetchMe();
  requirePermissions(lobby, botMember, ['ViewChannel', 'Connect', 'MoveMembers']);
  requirePermissions(target, botMember, ['ViewChannel', 'Connect', 'MoveMembers']);
  requirePermissions(noticeChannel, botMember, ['ViewChannel', 'SendMessages', 'ReadMessageHistory', 'AttachFiles']);

  const roles = [];
  if (config.roleIds.length > 0) {
    const available = await lobby.guild.roles.fetch();
    for (const id of config.roleIds) {
      const role = available.get(id);
      if (!role || id === lobby.guild.id) {
        throw new Error('Одна из выбранных ролей отсутствует на этом сервере. Откройте панель «Роли» и сохраните актуальный список.');
      }
      roles.push(role);
    }
  }
  if (roles.length === 0 && target.permissionsFor(lobby.guild.roles.everyone).has(PermissionFlagsBits.Connect)) {
    throw new Error(`Запретите @everyone право Connect в «${target.name}» и разрешите его роли бота.`);
  }

  const access = new TemporaryVoiceAccess(target);
  const temporaryAccess = config.hideTarget ? access : undefined;
  if (temporaryAccess) requirePermissions(target, botMember, ['ManageRoles']);
  await access.recover((userId) => config.hideTarget && lobby.guild.voiceStates.cache.get(userId)?.channelId === lobby.id);
  if (stopping) {
    await access.restoreAll();
    return;
  }
  const verification = new VoiceVerification(lobby, target, noticeChannel, images, config.roleIds, temporaryAccess);
  activeVerification = verification;
  client.on(Events.VoiceStateUpdate, (oldState, newState) => {
    verification.onVoiceStateUpdate(oldState, newState).catch(reportError);
  });
  client.on(Events.InteractionCreate, (interaction) => {
    verification.onInteraction(interaction).catch(reportError);
  });
  client.on(Events.GuildAvailable, (guild) => {
    if (guild.id === lobby.guild.id) verification.syncLobby().catch(reportError);
  });

  const directEntry = temporaryAccess || roles.some((role) => target.permissionsFor(role).has([
    PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect,
  ]));
  const route = `${directEntry ? `«${target.name}» → ` : ''}«${lobby.name}» → «${target.name}»`;
  const roleLabel = roles.length === 1 ? ` для роли «${roles[0].name}»`
    : roles.length > 1 ? ` для выбранных ролей (${roles.length})` : '';
  const accessLabel = temporaryAccess ? ' Канал скрывается на время проверки.' : '';
  console.log(`Бот ${client.user.tag} готов. ${route}${roleLabel}.${accessLabel}`);
  await verification.syncLobby();
  if (!stopping) notifyParent({ type: 'ready' });
}

function reportError(error) {
  console.error(error.message);
}

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
client.on(Events.Error, reportError);
let activeVerification;
let configuring;
let stopping = false;
let reloads = Promise.resolve();

function notifyParent(message) {
  if (process.connected) process.send(message, () => {});
}

async function stop() {
  if (stopping) return;
  stopping = true;
  try {
    await configuring;
    await activeVerification?.stop();
  } catch (error) {
    reportError(error);
    process.exitCode = 1;
  } finally {
    try {
      await client.destroy();
    } catch (error) {
      reportError(error);
      process.exitCode = 1;
    } finally {
      if (process.connected) process.disconnect();
    }
  }
}

function startupFailed(error) {
  if (!stopping) {
    reportError(error);
    process.exitCode = 1;
    void stop();
  }
}

process.once('SIGINT', stop);
process.once('SIGTERM', stop);
process.once('disconnect', stop);
process.on('message', (message) => {
  if (message?.type === 'shutdown') void stop();
  if (message?.type !== 'reload-settings') return;
  reloads = reloads.then(async () => {
    const response = { type: 'settings-applied', requestId: message.requestId };
    try {
      if (stopping || !activeVerification) throw new Error('Бот ещё не готов принимать настройки.');
      const images = await loadCaptchaImages();
      if (stopping) throw new Error('Бот завершает работу.');
      activeVerification.images = images;
    } catch (error) {
      response.error = error.message;
    }
    notifyParent(response);
  });
});

try {
  const config = readConfig();
  await reserveBotInstance(config.token);
  const images = await loadCaptchaImages();
  if (!stopping) {
    client.once(Events.ClientReady, () => {
      if (!stopping) configuring = configure(client, config, images).catch(startupFailed);
    });
    await client.login(config.token);
  }
} catch (error) {
  startupFailed(error);
}
