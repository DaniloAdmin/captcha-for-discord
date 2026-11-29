import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from 'electron';
import { readCaptchaRoleIds } from '../src/role-selection.js';

const codeRoot = fileURLToPath(new URL('../', import.meta.url));
const profileOverride = app.commandLine.getSwitchValue('user-data-dir');
const dataRoot = app.isPackaged
  ? resolve(profileOverride || join(app.getPath('appData'), 'CaptchaForDiscord'))
  : codeRoot;
if (app.isPackaged) {
  mkdirSync(dataRoot, { recursive: true });
  app.setPath('userData', dataRoot);
}
process.env.CAPTCHA_DATA_ROOT = dataRoot;

const page = fileURLToPath(new URL('./ui/index.html', import.meta.url));
const pageUrl = pathToFileURL(page).href;
const envFile = join(dataRoot, '.env');
const groups = ['matching', 'other'];
const photoExtensions = ['jpg', 'jpeg', 'png', 'webp'];
const requiredConfigKeys = ['DISCORD_TOKEN', 'LOBBY_CHANNEL_ID', 'TARGET_CHANNEL_ID'];
const roleConfigKeys = ['CAPTCHA_ROLE_IDS', 'CAPTCHA_ROLE_ID', 'HIDE_TARGET_DURING_CAPTCHA'];
const optionalConfigKeys = ['VERIFY_CHANNEL_ID', ...roleConfigKeys];
const configKeys = [...requiredConfigKeys, ...optionalConfigKeys];
const discordId = /^\d{17,20}$/;
const thumbnailCache = new Map();
const maxLogs = 60;

let mainWindow;
let bot;
let phase = 'stopped';
let logs = [];
let discordToken;
let settingsQueue = Promise.resolve();
let closing = false;
let settingsModule;
let changingDiscordConfig = false;

function redact(text) {
  const line = String(text);
  const withoutToken = discordToken ? line.replaceAll(discordToken, '••••••') : line;
  return withoutToken.replace(/\b[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{20,}\b/g, '••••••');
}

function getBotState() {
  return { phase, logs: [...logs] };
}

function publishBotState() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('captcha:bot-state', getBotState());
  }
}

function log(level, text) {
  logs = [...logs.slice(-(maxLogs - 1)), { level, text: redact(text).slice(0, 1200), time: new Date().toISOString() }];
  publishBotState();
}

async function thumbnail(group, name) {
  const path = join(settingsModule.captchaPhotoDirectories[group], name);
  try {
    const file = await stat(path);
    const cached = thumbnailCache.get(path);
    if (cached?.size === file.size && cached.mtime === file.mtimeMs) return cached.src;

    const image = await loadImage(await readFile(path));
    const scale = Math.min(1, 256 / Math.max(image.width, image.height));
    const canvas = createCanvas(Math.max(1, Math.round(image.width * scale)), Math.max(1, Math.round(image.height * scale)));
    const context = canvas.getContext('2d');
    context.fillStyle = '#f1eff8';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const src = `data:image/jpeg;base64,${canvas.toBuffer('image/jpeg', 83).toString('base64')}`;
    if (thumbnailCache.size >= 250) thumbnailCache.delete(thumbnailCache.keys().next().value);
    thumbnailCache.set(path, { src, size: file.size, mtime: file.mtimeMs });
    return src;
  } catch {
    return '';
  }
}

async function readPhotos() {
  const names = await settingsModule.listPhotoNames();
  const photos = { matching: [], other: [] };
  for (const group of groups) {
    for (const name of names[group]) photos[group].push({ name, src: await thumbnail(group, name) });
  }
  return photos;
}

async function getState() {
  return stateForPresets(await settingsModule.readPresetCollection());
}

async function stateForPresets(collection, reloadError) {
  const photos = await readPhotos();
  return { ...collection, photos, bot: getBotState(), hasDiscordConfig: hasDiscordConfig(), ...(reloadError ? { reloadError } : {}) };
}

async function importPhoto(source, directory) {
  const extension = extname(source).toLowerCase();
  const original = basename(source);
  const direct = join(directory, original);
  // A file selected from the library can simply be enabled again.
  if (resolve(source) === resolve(direct)) return original;

  const stem = basename(source, extname(source)).replace(/^[.\s]+|[.\s]+$/g, '').slice(0, 130) || 'Фото';
  for (let copy = 1; ; copy++) {
    const name = `${stem}${copy === 1 ? '' : ` (${copy})`}${extension}`;
    try {
      await copyFile(source, join(directory, name), constants.COPYFILE_EXCL);
      return name;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
}

async function importPhotos(group) {
  if (!groups.includes(group)) throw new Error('Выберите группу фотографий.');
  const selection = await dialog.showOpenDialog(mainWindow, {
    title: group === 'matching' ? 'Выберите подходящие фотографии' : 'Выберите остальные фотографии',
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Изображения', extensions: photoExtensions }],
  });
  const added = [];
  if (!selection.canceled) {
    for (const source of selection.filePaths) {
      if (!photoExtensions.includes(extname(source).slice(1).toLowerCase())) {
        throw new Error(`Неподдерживаемый формат файла «${basename(source)}».`);
      }
      try {
        await loadImage(await readFile(source));
      } catch {
        throw new Error(`Не удалось открыть изображение «${basename(source)}».`);
      }
    }
    for (const source of selection.filePaths) added.push(await importPhoto(source, settingsModule.captchaPhotoDirectories[group]));
  }
  return { photos: await readPhotos(), added };
}

function loadTokenForRedaction() {
  discordToken = localDiscordConfig().DISCORD_TOKEN;
}

function discordConfig(source) {
  return Object.fromEntries(configKeys.map((key) => [key, source[key]?.trim() ?? '']));
}

function localDiscordConfig() {
  let local = {};
  try {
    local = parseEnv(readFileSync(envFile, 'utf8'));
  } catch {}
  const effective = { ...local, ...process.env };
  // A role list saved in the panel overrides stale role values inherited by the desktop process.
  if (Object.hasOwn(local, 'CAPTCHA_ROLE_IDS')) {
    for (const key of roleConfigKeys) effective[key] = local[key];
  }
  return discordConfig(effective);
}

function validateDiscordConfig(config) {
  for (const key of requiredConfigKeys) {
    if (!config[key]) throw new Error(`В файле .env заполните ${key}.`);
  }
  if (!/^[A-Za-z0-9_.-]+$/.test(config.DISCORD_TOKEN)) throw new Error('Проверьте DISCORD_TOKEN в файле .env.');
  for (const key of ['LOBBY_CHANNEL_ID', 'TARGET_CHANNEL_ID', 'VERIFY_CHANNEL_ID']) {
    if (config[key] && !discordId.test(config[key])) throw new Error(`В файле .env укажите числовой ID в ${key}.`);
  }
  if (config.LOBBY_CHANNEL_ID === config.TARGET_CHANNEL_ID) {
    throw new Error('В файле .env укажите разные каналы ожидания и назначения.');
  }
  const roleIds = readCaptchaRoleIds(config);
  if (config.HIDE_TARGET_DURING_CAPTCHA.toLowerCase() === 'true' && roleIds.length === 0) {
    throw new Error('Для HIDE_TARGET_DURING_CAPTCHA выберите хотя бы одну роль.');
  }
}

function hasDiscordConfig() {
  try {
    validateDiscordConfig(localDiscordConfig());
    return true;
  } catch {
    return false;
  }
}

async function importDiscordConfig() {
  if (bot) throw new Error('Остановите бота перед импортом настроек Discord.');
  if (changingDiscordConfig) throw new Error('Дождитесь завершения обновления настроек Discord.');
  changingDiscordConfig = true;
  try {
    const selection = await dialog.showOpenDialog(mainWindow, {
      title: 'Выберите файл .env с настройками Discord',
      properties: ['openFile', 'showHiddenFiles'],
      filters: [{ name: 'Файлы настроек', extensions: ['env'] }, { name: 'Все файлы', extensions: ['*'] }],
    });
    if (selection.canceled || !selection.filePaths.length) return null;
    const input = selection.filePaths[0];
    if ((await stat(input)).size > 64 * 1024) throw new Error('Выберите файл .env размером до 64 КБ.');
    const config = discordConfig(parseEnv(await readFile(input, 'utf8')));
    validateDiscordConfig(config);
    await writeDiscordConfig(config);
    loadTokenForRedaction();
    return getState();
  } finally {
    changingDiscordConfig = false;
  }
}

async function writeDiscordConfig(config, includeEmptyRoles = false) {
  const temporary = join(dataRoot, `.discord-config-${randomUUID()}.tmp`);
  try {
    const lines = configKeys.filter((key) => config[key] || (includeEmptyRoles && roleConfigKeys.includes(key)))
      .map((key) => `${key}=${JSON.stringify(config[key])}`);
    await writeFile(temporary, `${lines.join('\n')}\n`, { mode: 0o600, flag: 'wx', flush: true });
    await rename(temporary, envFile);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function discordRequest(path, token) {
  let response;
  try {
    response = await fetch(`https://discord.com/api/v10${path}`, {
      headers: { Authorization: `Bot ${token}`, 'User-Agent': 'DiscordBot (https://discord.com, 1.0.0)' },
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    throw new Error('Не удалось связаться с Discord. Проверьте подключение и повторите попытку.');
  }
  if (response.status === 401) throw new Error('Discord отклонил токен бота. Проверьте DISCORD_TOKEN в файле .env.');
  if (response.status === 403 || response.status === 404) {
    throw new Error('Discord не дал открыть канал или сервер. Проверьте TARGET_CHANNEL_ID и доступ бота.');
  }
  if (response.status === 429) throw new Error('Discord временно ограничил запросы. Повторите попытку чуть позже.');
  if (!response.ok) throw new Error('Discord не смог обработать запрос. Повторите попытку чуть позже.');
  try {
    return await response.json();
  } catch {
    throw new Error('Discord вернул ответ, который не удалось прочитать. Повторите попытку.');
  }
}

async function fetchTargetGuildRoles(config, includeGuildName = false) {
  const token = config.DISCORD_TOKEN;
  const channel = await discordRequest(`/channels/${config.TARGET_CHANNEL_ID}`, token);
  const guildId = channel?.guild_id;
  if (typeof guildId !== 'string' || !discordId.test(guildId)) {
    throw new Error('TARGET_CHANNEL_ID должен указывать на голосовой канал сервера.');
  }
  const [guildRoles, guild] = await Promise.all([
    discordRequest(`/guilds/${guildId}/roles`, token),
    includeGuildName ? discordRequest(`/guilds/${guildId}`, token).catch(() => null) : null,
  ]);
  if (!Array.isArray(guildRoles)) throw new Error('Discord вернул неверный список ролей. Повторите попытку.');
  const roles = guildRoles.filter((role) => typeof role?.id === 'string' && discordId.test(role.id)
      && role.id !== guildId && typeof role.name === 'string')
    .sort((a, b) => b.position - a.position || a.name.localeCompare(b.name, 'ru'))
    .map((role) => {
      const color = role.colors?.primary_color ?? role.color;
      return { id: role.id, name: role.name, color: Number.isInteger(color) ? color : 0 };
    });
  return { guildName: typeof guild?.name === 'string' ? guild.name : 'Сервер Discord', roles };
}

async function getRoleOptions() {
  const config = localDiscordConfig();
  validateDiscordConfig(config);
  const options = await fetchTargetGuildRoles(config, true);
  return {
    ...options,
    selectedRoleIds: readCaptchaRoleIds(config),
    hideTarget: config.HIDE_TARGET_DURING_CAPTCHA.toLowerCase() === 'true',
  };
}

async function saveSelectedRoles(roleIds) {
  if (!Array.isArray(roleIds) || roleIds.some((id) => typeof id !== 'string' || !discordId.test(id))) {
    throw new Error('Выберите роли из списка Discord.');
  }
  if (changingDiscordConfig) throw new Error('Дождитесь завершения обновления настроек Discord.');
  if (phase === 'stopping') throw new Error('Дождитесь завершения остановки бота.');
  changingDiscordConfig = true;
  const selectedRoleIds = [...new Set(roleIds)];
  try {
    const config = localDiscordConfig();
    validateDiscordConfig(config);
    const { roles } = await fetchTargetGuildRoles(config);
    const availableIds = new Set(roles.map((role) => role.id));
    if (selectedRoleIds.some((id) => !availableIds.has(id))) {
      throw new Error('Одна из выбранных ролей больше не доступна. Обновите список ролей Discord.');
    }
    const hideTarget = selectedRoleIds.length > 0 && config.HIDE_TARGET_DURING_CAPTCHA.toLowerCase() === 'true';
    const updated = {
      ...config,
      CAPTCHA_ROLE_IDS: selectedRoleIds.join(','),
      CAPTCHA_ROLE_ID: selectedRoleIds.length === 1 ? selectedRoleIds[0] : '',
      HIDE_TARGET_DURING_CAPTCHA: String(hideTarget),
    };
    const restart = Boolean(bot && phase !== 'stopping');
    if (bot) await stopBot();
    try {
      await writeDiscordConfig(updated, true);
    } finally {
      if (restart && !closing) {
        await launchBot(true).catch((error) => {
          phase = 'error';
          log('error', error.message);
        });
      }
    }
    return { bot: getBotState(), selectedRoleIds, hideTarget };
  } finally {
    changingDiscordConfig = false;
  }
}

function reloadSettings(runningBot) {
  const requestId = randomUUID();
  return new Promise((resolve, reject) => {
    const finish = (error) => {
      clearTimeout(timer);
      runningBot.child.off('message', receive);
      runningBot.child.off('exit', interrupted);
      if (error) reject(error);
      else resolve();
    };
    const receive = (message) => {
      if (message?.type === 'settings-applied' && message.requestId === requestId) {
        finish(message.error ? new Error(message.error) : undefined);
      }
    };
    const interrupted = () => finish(new Error('Процесс бота был завершён.'));
    const timer = setTimeout(() => finish(new Error('Бот не ответил на обновление настроек.')), 15000);
    runningBot.child.on('message', receive);
    runningBot.child.once('exit', interrupted);
    runningBot.child.send({ type: 'reload-settings', requestId }, (error) => {
      if (error) finish(error);
    });
  });
}

function applyRunningSettings(runningBot) {
  return reloadSettings(runningBot).catch((error) => {
    const message = redact(error.message);
    if (bot === runningBot) log('error', `Настройки сохранены. Обновление бота не удалось. ${message}`);
    return message;
  });
}

function changePreset(change, changesActive) {
  const task = settingsQueue.then(async () => {
    const collection = await change();
    let reloadError;
    if (bot && changesActive(collection)) {
      if (phase === 'running') reloadError = await applyRunningSettings(bot);
      else if (phase === 'starting') bot.reloadOnReady = true;
    }
    return stateForPresets(collection, reloadError);
  });
  settingsQueue = task.catch(() => {});
  return task;
}

function savePreset(preset) {
  return changePreset(() => settingsModule.writeCaptchaPreset(preset, undefined, { requireUsable: Boolean(bot) }),
    (collection) => collection.mode === 'random' || collection.savedPresetId === collection.activePresetId);
}

function activatePreset(id) {
  return changePreset(() => settingsModule.setActiveCaptchaPreset(id), () => true);
}

function setPresetMode(mode) {
  return changePreset(() => settingsModule.setCaptchaPresetMode(mode), () => true);
}

async function deletePhoto(group, name) {
  if (!groups.includes(group) || typeof name !== 'string' || !name || basename(name) !== name) {
    throw new Error('Выберите фотографию из библиотеки.');
  }
  const confirmation = await dialog.showMessageBox(mainWindow, {
    type: 'warning',
    title: 'Удаление фотографии',
    message: `Удалить «${name}» из библиотеки?`,
    detail: 'Копия отправится в корзину. Фотография будет исключена из всех пресетов.',
    buttons: ['Отмена', 'Удалить'],
    defaultId: 0,
    cancelId: 0,
  });
  if (confirmation.response !== 1) return null;

  return changePreset(() => settingsModule.deleteCaptchaPhoto(group, name, {
    requireUsable: Boolean(bot),
    async remove(path) {
      await shell.trashItem(path);
      thumbnailCache.delete(path);
    },
  }), () => true);
}

async function startBot() {
  return launchBot();
}

async function launchBot(fromConfigUpdate = false) {
  await settingsQueue;
  if (bot || closing) return getBotState();
  if (changingDiscordConfig && !fromConfigUpdate) throw new Error('Дождитесь завершения обновления настроек Discord.');
  if (!hasDiscordConfig()) throw new Error('Сначала импортируйте файл .env с настройками Discord.');
  const entry = join(codeRoot, 'src', 'index.js');
  const runtimeMissing = app.isPackaged && process.platform === 'win32'
    && !existsSync(join(dirname(process.execPath), 'icudtl.dat'));
  if (!existsSync(entry) || runtimeMissing) {
    throw new Error('Файлы запуска отсутствуют. Закройте панель и снова откройте Captcha-for-Discord.exe.');
  }
  const config = localDiscordConfig();
  discordToken = config.DISCORD_TOKEN;
  const roleEnvironment = Object.fromEntries(roleConfigKeys.map((key) => [key, config[key]]));
  const child = fork(entry, [], {
    cwd: dataRoot,
    execPath: process.execPath,
    execArgv: ['--env-file-if-exists=.env'],
    env: { ...process.env, ...roleEnvironment, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  });
  const runningBot = { child, reloadOnReady: false, stopping: null };
  bot = runningBot;
  phase = 'starting';
  log('info', 'Запускаем бота…');

  for (const [level, stream] of [['info', child.stdout], ['error', child.stderr]]) {
    createInterface({ input: stream, crlfDelay: Infinity }).on('line', (line) => {
      if (line.trim()) log(level, line);
    });
  }
  child.on('message', (message) => {
    if (bot !== runningBot || message?.type !== 'ready' || phase !== 'starting') return;
    phase = 'running';
    publishBotState();
    if (runningBot.reloadOnReady) void applyRunningSettings(runningBot);
  });
  child.once('error', (error) => {
    if (bot !== runningBot) return;
    phase = 'error';
    log('error', error.message);
  });
  child.once('close', (code) => {
    if (bot !== runningBot) return;
    bot = null;
    phase = code === 0 ? 'stopped' : 'error';
    log(phase === 'stopped' ? 'info' : 'error', phase === 'stopped' ? 'Бот остановлен.' : `Бот завершил работу${code === null ? '' : ` с кодом ${code}`}.`);
  });
  return getBotState();
}

async function stopBot() {
  if (!bot) return getBotState();
  const runningBot = bot;
  if (!runningBot.stopping) {
    phase = 'stopping';
    log('info', 'Останавливаем бота…');
    runningBot.stopping = new Promise((resolve, reject) => {
      const { child } = runningBot;
      const ended = (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(getBotState());
        else reject(new Error('Бот завершился с ошибкой остановки. Проверьте журнал.'));
      };
      const timer = setTimeout(() => {
        child.off('close', ended);
        reject(new Error('Бот ещё восстанавливает права. Подождите и повторите остановку.'));
      }, 15000);
      child.once('close', ended);
      if (child.connected) child.send({ type: 'shutdown' }, (error) => {
        if (error && error.code !== 'ERR_IPC_CHANNEL_CLOSED') log('error', error.message);
      });
    }).finally(() => { runningBot.stopping = null; });
  }
  return runningBot.stopping;
}

function registerHandler(channel, handler) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!mainWindow || event.sender !== mainWindow.webContents || event.senderFrame?.url !== pageUrl || event.senderFrame !== event.sender.mainFrame) {
      throw new Error('Недопустимый источник запроса.');
    }
    try {
      return await handler(...args);
    } catch (error) {
      throw new Error(redact(error.message));
    }
  });
}

function requestQuit(event) {
  if (!bot) return;
  event.preventDefault();
  if (closing) return;
  closing = true;
  stopBot().then(() => app.quit()).catch((error) => {
    closing = false;
    log('error', error.message);
  });
}

function openWindow() {
  Menu.setApplicationMenu(null);
  mainWindow = new BrowserWindow({
    title: 'Captcha for Discord',
    width: 1120,
    height: 820,
    minWidth: 760,
    minHeight: 620,
    backgroundColor: '#f5f6fa',
    show: false,
    webPreferences: {
      preload: fileURLToPath(new URL('./preload.cjs', import.meta.url)),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event) => event.preventDefault());
  mainWindow.on('close', requestQuit);
  mainWindow.once('ready-to-show', () => mainWindow?.show());
  void mainWindow.loadFile(page);
}

async function openPanel() {
  settingsModule = await import('../src/captcha-settings.js');
  if (app.isPackaged) {
    const captions = join(dataRoot, 'captcha-images', 'задание.txt');
    await Promise.all(Object.values(settingsModule.captchaPhotoDirectories).map((path) => mkdir(path, { recursive: true })));
    await writeFile(captions, 'Выберите все подходящие картинки\n', { flag: 'wx' }).catch((error) => {
      if (error.code !== 'EEXIST') throw error;
    });
  }
  await settingsModule.initializePresetCollection();
  openWindow();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  registerHandler('captcha:get-state', getState);
  registerHandler('captcha:import-photos', importPhotos);
  registerHandler('captcha:delete-photo', deletePhoto);
  registerHandler('captcha:save-preset', savePreset);
  registerHandler('captcha:activate-preset', activatePreset);
  registerHandler('captcha:set-preset-mode', setPresetMode);
  registerHandler('captcha:import-discord-config', importDiscordConfig);
  registerHandler('captcha:get-role-options', getRoleOptions);
  registerHandler('captcha:save-selected-roles', saveSelectedRoles);
  registerHandler('captcha:start-bot', startBot);
  registerHandler('captcha:stop-bot', stopBot);
  app.on('second-instance', () => {
    if (mainWindow?.isMinimized()) mainWindow.restore();
    mainWindow?.focus();
  });
  app.on('before-quit', requestQuit);
  app.on('window-all-closed', () => app.quit());
  void app.whenReady().then(openPanel).catch((error) => {
    dialog.showErrorBox('Captcha for Discord', redact(error.message));
    app.quit();
  });
}
