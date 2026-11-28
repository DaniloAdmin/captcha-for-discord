import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { captchaDataRoot } from './data-directory.js';

const defaultDirectory = join(captchaDataRoot, 'captcha-images');
const photoExtensions = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const folderNames = { matching: 'правильные', other: 'остальные' };
export const captchaTileSize = 160;

class InvalidCaptchaSelection extends Error {}

function photoDirectories(directory) {
  return { matching: join(directory, folderNames.matching), other: join(directory, folderNames.other) };
}

export const captchaPhotoDirectories = Object.freeze(photoDirectories(defaultDirectory));

async function listDirectory(directory) {
  const entries = await readdir(directory, { withFileTypes: true });
  return entries.filter((entry) => entry.isFile() && photoExtensions.has(extname(entry.name).toLowerCase()))
    .map((entry) => entry.name).sort((first, second) => first.localeCompare(second, 'ru', { numeric: true }));
}

export async function listPhotoNames(directory = defaultDirectory) {
  const paths = photoDirectories(directory);
  const [matching, other] = await Promise.all([listDirectory(paths.matching), listDirectory(paths.other)]);
  return { matching, other };
}

function normalizeSettings(settings, photos) {
  const prompt = typeof settings?.prompt === 'string' ? settings.prompt.trim() : '';
  if (!prompt || prompt.length > 600) throw new Error('Напишите задание для капчи от 1 до 600 символов.');

  const { repeatChance } = settings;
  if (!Number.isInteger(repeatChance) || repeatChance < 0 || repeatChance > 100) {
    throw new Error('Шанс второй капчи должен быть целым числом от 0 до 100.');
  }

  const selected = {};
  for (const group of ['matching', 'other']) {
    const entries = settings.selected?.[group];
    if (!Array.isArray(entries) || entries.some((entry) => typeof entry !== 'string')) {
      throw new Error('Выберите изображения в обеих группах.');
    }
    const selection = new Set(entries);
    selected[group] = photos[group].filter((name) => selection.has(name));
  }

  return { prompt, repeatChance, selected };
}

async function readJson(path) {
  let content;
  try {
    content = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { exists: false };
    throw error;
  }
  try {
    return { exists: true, value: JSON.parse(content) };
  } catch {
    throw new Error(`Не удалось прочитать настройки в «${path}».`);
  }
}

async function readLegacySettings(directory, photos) {
  const settingsFile = join(directory, 'settings.json');
  const saved = await readJson(settingsFile);
  if (!saved.exists) {
    const prompt = await readFile(join(directory, 'задание.txt'), 'utf8');
    return normalizeSettings({ prompt, repeatChance: 0, selected: photos }, photos);
  }
  return normalizeSettings(saved.value, photos);
}

function normalizeName(name) {
  const cleaned = typeof name === 'string' ? name.trim() : '';
  if (!cleaned || cleaned.length > 60 || /[\r\n]/.test(cleaned)) {
    throw new Error('Введите название пресета от 1 до 60 символов.');
  }
  return cleaned;
}

async function loadCollection(directory) {
  const [saved, photos] = await Promise.all([readJson(join(directory, 'presets.json')), listPhotoNames(directory)]);
  if (!saved.exists) {
    const settings = await readLegacySettings(directory, photos);
    return {
      photos, persisted: false,
      collection: { activePresetId: 'default', mode: 'fixed', presets: [{ id: 'default', name: 'Основной', ...settings }] },
    };
  }

  const { activePresetId, presets, mode = 'fixed' } = saved.value ?? {};
  assertPresetMode(mode);
  if (!Array.isArray(presets) || !presets.length || !presets.some((preset) => preset?.id === activePresetId)) {
    throw new Error('Не найден активный пресет в captcha-images/presets.json.');
  }
  const usedIds = new Set();
  const normalized = presets.map((preset) => {
    const id = preset?.id;
    if (typeof id !== 'string' || !/^[a-z0-9_-]{1,64}$/i.test(id) || usedIds.has(id)) {
      throw new Error('В captcha-images/presets.json есть неверный или повторяющийся ID пресета.');
    }
    usedIds.add(id);
    return { id, name: normalizeName(preset.name), ...normalizeSettings(preset, photos) };
  });
  return { photos, persisted: true, collection: { activePresetId, mode, presets: normalized } };
}

function assertPresetMode(mode) {
  if (mode !== 'fixed' && mode !== 'random') throw new Error('Выберите режим пресетов.');
}

export async function readPresetCollection(directory = defaultDirectory) {
  return (await loadCollection(directory)).collection;
}

export async function initializePresetCollection(directory = defaultDirectory) {
  const { collection, persisted } = await loadCollection(directory);
  if (!persisted) await writeJson(directory, 'presets.json', collection);
}

export async function readCaptchaSettings(directory = defaultDirectory) {
  const { activePresetId, presets } = await readPresetCollection(directory);
  const { prompt, repeatChance, selected } = presets.find(({ id }) => id === activePresetId);
  return { prompt, repeatChance, selected };
}

async function loadTile(path, name) {
  let image;
  try {
    image = await loadImage(await readFile(path));
    if (image.width <= 0 || image.height <= 0) throw new Error('Пустая картинка.');
  } catch (error) {
    throw new InvalidCaptchaSelection(`Не удалось открыть картинку «${name}». ${error.message}`);
  }

  const tile = createCanvas(captchaTileSize, captchaTileSize);
  const context = tile.getContext('2d');
  const scale = captchaTileSize / Math.max(image.width, image.height);
  const width = image.width * scale;
  const height = image.height * scale;
  context.fillStyle = '#202630';
  context.fillRect(0, 0, captchaTileSize, captchaTileSize);
  context.drawImage(image, (captchaTileSize - width) / 2, (captchaTileSize - height) / 2, width, height);
  return { hash: createHash('sha256').update(tile.data()).digest('hex'), tile };
}

async function loadTiles(directory, names, cache) {
  const tiles = new Map();
  for (const name of names) {
    const path = join(directory, name);
    if (!cache.has(path)) cache.set(path, loadTile(path, name));
    const { hash, tile } = await cache.get(path);
    tiles.set(hash, tile);
  }
  return tiles;
}

function requireImages(matching, other) {
  if (matching < 3 || other < 4) {
    throw new InvalidCaptchaSelection(`Нужно хотя бы 3 разные подходящие картинки и 4 другие. Сейчас выбрано ${matching} и ${other}.`);
  }
}

async function loadSelection(directory, settings, cache = new Map()) {
  requireImages(settings.selected.matching.length, settings.selected.other.length);
  const paths = photoDirectories(directory);
  const [matching, other] = await Promise.all([
    loadTiles(paths.matching, settings.selected.matching, cache),
    loadTiles(paths.other, settings.selected.other, cache),
  ]);
  if ([...matching.keys()].some((hash) => other.has(hash))) {
    throw new InvalidCaptchaSelection('Одинаковая картинка выбрана в обеих группах. Уберите её из одной группы.');
  }
  requireImages(matching.size, other.size);
  return { prompt: settings.prompt, repeatChance: settings.repeatChance, matching: [...matching.values()], other: [...other.values()] };
}

async function loadMode(directory, collection) {
  if (collection.mode === 'fixed') {
    const selected = collection.presets.find(({ id }) => id === collection.activePresetId);
    return loadSelection(directory, selected);
  }

  const pool = [];
  const cache = new Map();
  for (const preset of collection.presets) {
    try {
      pool.push(await loadSelection(directory, preset, cache));
    } catch (error) {
      if (!(error instanceof InvalidCaptchaSelection)) throw error;
    }
  }
  if (pool.length === 0) {
    throw new InvalidCaptchaSelection('Для случайного режима нужен хотя бы один пресет с 3 разными правильными фото и 4 неправильными.');
  }
  return { pool };
}

export async function loadCaptchaImages(directory = defaultDirectory) {
  return loadMode(directory, await readPresetCollection(directory));
}

async function writeJson(directory, filename, value) {
  const temporary = join(directory, `.settings-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', flush: true });
    await rename(temporary, join(directory, filename));
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function writeCaptchaPreset(draft, directory = defaultDirectory, { requireUsable = false } = {}) {
  const { photos, collection } = await loadCollection(directory);
  const currentIndex = collection.presets.findIndex(({ id }) => id === draft?.id);
  if (draft?.id && currentIndex < 0) throw new Error('Пресет больше не существует.');
  const id = currentIndex < 0 ? randomUUID() : collection.presets[currentIndex].id;
  const name = normalizeName(draft?.name);
  if (collection.presets.some((preset) => preset.id !== id && preset.name.toLocaleLowerCase('ru') === name.toLocaleLowerCase('ru'))) {
    throw new Error('Пресет с таким названием уже есть.');
  }

  const settings = normalizeSettings(draft, photos);
  const preset = { id, name, ...settings };
  if (currentIndex < 0) collection.presets.push(preset);
  else collection.presets[currentIndex] = preset;
  const editsActiveFixed = collection.mode === 'fixed' && id === collection.activePresetId;
  if (editsActiveFixed || (collection.mode === 'random' && requireUsable)) await loadMode(directory, collection);
  await writeJson(directory, 'presets.json', collection);
  return { ...collection, savedPresetId: id };
}

export async function setActiveCaptchaPreset(id, directory = defaultDirectory) {
  const collection = await readPresetCollection(directory);
  const active = collection.presets.find((preset) => preset.id === id);
  if (!active) throw new Error('Выберите существующий пресет.');
  await loadSelection(directory, active);
  collection.activePresetId = id;
  collection.mode = 'fixed';
  await writeJson(directory, 'presets.json', collection);
  return collection;
}

export async function setCaptchaPresetMode(mode, directory = defaultDirectory) {
  assertPresetMode(mode);
  const collection = await readPresetCollection(directory);
  if (collection.mode === mode) return collection;
  collection.mode = mode;
  await loadMode(directory, collection);
  await writeJson(directory, 'presets.json', collection);
  return collection;
}

export async function deleteCaptchaPhoto(group, name, { requireUsable = false, remove }, directory = defaultDirectory) {
  const { photos, collection } = await loadCollection(directory);
  if (!Object.hasOwn(folderNames, group) || !photos[group].includes(name)) {
    throw new Error('Фото уже удалено или отсутствует в библиотеке.');
  }
  const updated = {
    ...collection,
    presets: collection.presets.map((preset) => ({
      ...preset,
      selected: { ...preset.selected, [group]: preset.selected[group].filter((photo) => photo !== name) },
    })),
  };
  if (requireUsable) {
    try {
      await loadMode(directory, updated);
    } catch (error) {
      if (!(error instanceof InvalidCaptchaSelection)) throw error;
      throw new Error(`После удаления бот не сможет выдать капчу. Сначала добавьте недостающие фото, выберите другой пресет или остановите бота. ${error.message}`);
    }
  }

  await writeJson(directory, 'presets.json', updated);
  try {
    await remove(join(directory, folderNames[group], name));
  } catch (error) {
    await writeJson(directory, 'presets.json', collection);
    throw error;
  }
  return updated;
}

export async function writeCaptchaSettings(settings, directory = defaultDirectory) {
  const { photos, persisted, collection } = await loadCollection(directory);
  const canonical = normalizeSettings(settings, photos);
  await loadSelection(directory, canonical);
  if (persisted) {
    const active = collection.presets.find(({ id }) => id === collection.activePresetId);
    Object.assign(active, canonical);
    await writeJson(directory, 'presets.json', collection);
  } else {
    await writeJson(directory, 'settings.json', canonical);
  }
  return canonical;
}
