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
const optionalConfigKeys = ['VERIFY_CHANNEL_ID', 'CAPTCHA_ROLE_ID', 'HIDE_TARGET_DURING_CAPTCHA'];
const configKeys = [...requiredConfigKeys, ...optionalConfigKeys];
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
let importingConfig = false;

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
  return discordConfig({ ...local, ...process.env });
}

function validateDiscordConfig(config) {
  for (const key of requiredConfigKeys) {
    if (!config[key]) throw new Error(`В файле .env заполните ${key}.`);
  }
  if (!/^[A-Za-z0-9_.-]+$/.test(config.DISCORD_TOKEN)) throw new Error('Проверьте DISCORD_TOKEN в файле .env.');
  for (const key of ['LOBBY_CHANNEL_ID', 'TARGET_CHANNEL_ID', 'VERIFY_CHANNEL_ID', 'CAPTCHA_ROLE_ID']) {
    if (config[key] && !/^\d{17,20}$/.test(config[key])) throw new Error(`В файле .env укажите числовой ID в ${key}.`);
  }
  if (config.LOBBY_CHANNEL_ID === config.TARGET_CHANNEL_ID) {
    throw new Error('В файле .env укажите разные каналы ожидания и назначения.');
  }
  if (config.HIDE_TARGET_DURING_CAPTCHA.toLowerCase() === 'true' && !config.CAPTCHA_ROLE_ID) {
    throw new Error('Для HIDE_TARGET_DURING_CAPTCHA укажите CAPTCHA_ROLE_ID.');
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
  if (importingConfig) throw new Error('Дождитесь завершения импорта настроек Discord.');
  importingConfig = true;
  const temporary = join(dataRoot, `.discord-config-${randomUUID()}.tmp`);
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
    const lines = configKeys.filter((key) => config[key]).map((key) => `${key}=${JSON.stringify(config[key])}`);
    await writeFile(temporary, `${lines.join('\n')}\n`, { mode: 0o600, flag: 'wx', flush: true });
    await rename(temporary, envFile);
    loadTokenForRedaction();
    return getState();
  } finally {
    importingConfig = false;
    await rm(temporary, { force: true });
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
  await settingsQueue;
  if (bot || closing) return getBotState();
  if (importingConfig) throw new Error('Дождитесь завершения импорта настроек Discord.');
  if (!hasDiscordConfig()) throw new Error('Сначала импортируйте файл .env с настройками Discord.');
  const entry = join(codeRoot, 'src', 'index.js');
  const runtimeMissing = app.isPackaged && process.platform === 'win32'
    && !existsSync(join(dirname(process.execPath), 'icudtl.dat'));
  if (!existsSync(entry) || runtimeMissing) {
    throw new Error('Файлы запуска отсутствуют. Закройте панель и снова откройте Captcha-for-Discord.exe.');
  }
  loadTokenForRedaction();
  const child = fork(entry, [], {
    cwd: dataRoot,
    execPath: process.execPath,
    execArgv: ['--env-file-if-exists=.env'],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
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
    phase = phase === 'stopping' || code === 0 ? 'stopped' : 'error';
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
      const ended = () => {
        clearTimeout(timer);
        resolve(getBotState());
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
