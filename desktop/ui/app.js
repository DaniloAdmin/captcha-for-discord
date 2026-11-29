'use strict';

const desk = window.captchaDesk;
const groups = ['matching', 'other'];
const minimum = { matching: 3, other: 4 };
const labels = {
  stopped: 'Выключен',
  starting: 'Запуск…',
  running: 'Онлайн',
  stopping: 'Остановка…',
  error: 'Ошибка запуска',
};

const element = (id) => document.getElementById(id);
const presetSelect = element('preset-select');
const newPresetButton = element('new-preset');
const activateButton = element('activate-preset');
const configButton = element('discord-config');
const rolesButton = element('roles-button');
const rolesDialog = element('roles-dialog');
const rolesForm = element('roles-form');
const rolesClose = element('roles-close');
const rolesCancel = element('roles-cancel');
const rolesSave = element('roles-save');
const rolesList = element('roles-list');
const rolesSearch = element('roles-search');
const rolesOptions = element('roles-options');
const rolesOperation = element('roles-operation');
const rolesError = element('roles-error');
const rolesRetry = element('roles-retry');
const nameInput = element('preset-name');
const promptInput = element('prompt');
const repeatInput = element('repeat-chance');
const saveButton = element('save-settings');
const botToggle = element('bot-toggle');
const notice = element('notice');
const log = element('bot-log');
const logEntries = element('log-entries');
const addButtons = [...document.querySelectorAll('[data-add]')];
const modeButtons = [...document.querySelectorAll('.mode-button')];
const timeFormat = new Intl.DateTimeFormat('ru', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

const drafts = new Map();
let draft;
let presets = [];
let activePresetId = '';
let mode = 'fixed';
let hasDiscordConfig = false;
let photos = { matching: [], other: [] };
let bot = { phase: 'stopped', logs: [] };
let ready = false;
let busy = false;
let reloadError;
let noticeTimer;
let roleOptions;
let selectedRoleIds = new Set();
let rolesLoadId = 0;
let savingRoles = false;

function settingsForSave(preset) {
  return {
    ...(preset.id ? { id: preset.id } : {}),
    name: preset.name,
    prompt: preset.prompt,
    repeatChance: preset.repeatChance,
    selected: Object.fromEntries(groups.map((group) => [group, [...preset.selected[group]].sort()])),
  };
}

function isDirty() {
  if (!draft) return false;
  const saved = presets.find((preset) => preset.id === draft.id);
  if (!saved) return true;
  return JSON.stringify(settingsForSave(draft)) !== JSON.stringify(settingsForSave(saved));
}

function showNotice(message, tone = 'info') {
  clearTimeout(noticeTimer);
  notice.dataset.tone = tone;
  notice.textContent = message;
  notice.hidden = false;
  if (tone !== 'error') noticeTimer = setTimeout(() => { notice.hidden = true; }, 3500);
}

function errorMessage(error) {
  const text = String(error?.message ?? error ?? '').replace(/^Error invoking remote method '[^']+':\s*/, '').replace(/^Error:\s*/, '');
  return text || 'Операцию не удалось выполнить.';
}

function refreshControls() {
  const locked = !ready || busy;
  const dirty = isDirty();
  const starting = bot.phase === 'starting';
  const stopping = bot.phase === 'stopping';
  const running = bot.phase === 'running';
  const isBotActive = starting || stopping || running;
  const validText = Boolean(draft?.name.trim() && draft?.prompt.trim());
  const editingActive = mode === 'fixed' && draft?.id === activePresetId;
  nameInput.disabled = locked;
  promptInput.disabled = locked;
  repeatInput.disabled = locked;
  presetSelect.disabled = locked || presetSelect.options.length < 2;
  newPresetButton.disabled = locked;
  activateButton.disabled = locked || !draft?.id || editingActive || dirty;
  activateButton.title = dirty ? 'Сначала сохрани пресет' : '';
  saveButton.disabled = locked || !dirty || !validText;
  configButton.disabled = locked || isBotActive;
  configButton.dataset.missing = String(!hasDiscordConfig);
  configButton.textContent = hasDiscordConfig ? 'Импорт .env' : 'Подключить Discord';
  rolesButton.disabled = locked || !hasDiscordConfig || starting || stopping;
  rolesButton.title = hasDiscordConfig ? '' : 'Подключи Discord через файл .env';
  element('roles-restart').hidden = !running && !starting;
  botToggle.disabled = locked || stopping || (!isBotActive && (!hasDiscordConfig || !activePresetId));
  botToggle.title = !hasDiscordConfig ? 'Подключи Discord через файл .env' : '';
  botToggle.classList.toggle('is-stop', running || starting || stopping);
  element('bot-toggle-text').textContent = ({
    running: 'Остановить', starting: 'Отменить запуск', stopping: 'Останавливается…',
  }[bot.phase] ?? 'Запустить');
  for (const button of addButtons) button.disabled = locked;
  for (const button of modeButtons) {
    button.disabled = locked;
    button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
  }
  for (const button of document.querySelectorAll('.photo-tile, .photo-delete')) button.disabled = locked;

  if (ready) {
    const status = element('settings-status');
    const needsRestart = reloadError && running;
    status.dataset.tone = needsRestart ? 'error' : dirty ? 'dirty' : '';
    status.title = needsRestart ? reloadError : '';
    let statusText;
    if (needsRestart) {
      statusText = 'Сохранено. Перезапусти бота, чтобы применить настройки.';
    } else if (dirty) {
      statusText = validText ? 'Есть несохранённые изменения' : 'Укажи название и текст задания';
    } else if (mode === 'random') {
      statusText = 'Пресет сохранён';
    } else if (!editingActive) {
      statusText = 'Пресет сохранён · выбери «Использовать»';
    } else {
      statusText = running ? 'Активен для новых проверок' : 'Активный пресет сохранён';
    }
    if (status.textContent !== statusText) status.textContent = statusText;
  }
}

function refreshInputs() {
  const percent = `${draft.repeatChance}%`;
  element('repeat-value').textContent = percent;
  repeatInput.style.setProperty('--progress', percent);
  repeatInput.setAttribute('aria-valuetext', percent);
  element('prompt-count').textContent = `${draft.prompt.length} / 600`;
}

function refreshCount(group) {
  const count = photos[group].filter((photo) => draft.selected[group].has(photo.name)).length;
  element(`${group}-count`).textContent = `Выбрано ${count} из ${photos[group].length} · нужно от ${minimum[group]} разных`;
}

function renderGallery(group) {
  const gallery = element(`${group}-gallery`);
  const contents = document.createDocumentFragment();
  for (const [index, photo] of photos[group].entries()) {
    const entry = document.createElement('div');
    entry.className = 'photo-entry';
    const tile = document.createElement('button');
    tile.type = 'button';
    tile.className = 'photo-tile';
    tile.title = photo.name;
    tile.setAttribute('aria-label', photo.name);
    tile.setAttribute('aria-pressed', String(draft.selected[group].has(photo.name)));

    const image = document.createElement('img');
    image.alt = '';
    image.loading = 'lazy';
    image.decoding = 'async';
    image.src = photo.src;
    const check = document.createElement('span');
    check.className = 'tile-check';
    check.setAttribute('aria-hidden', 'true');
    tile.append(image, check);
    tile.addEventListener('click', () => {
      const selection = draft.selected[group];
      if (!selection.delete(photo.name)) selection.add(photo.name);
      tile.setAttribute('aria-pressed', String(selection.has(photo.name)));
      refreshCount(group);
      refreshControls();
    });
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'photo-delete';
    remove.title = 'Удалить фото из библиотеки';
    remove.setAttribute('aria-label', `Удалить фото «${photo.name}»`);
    const bin = document.createElement('span');
    bin.className = 'photo-delete-icon';
    bin.setAttribute('aria-hidden', 'true');
    remove.append(bin);
    remove.addEventListener('click', async () => {
      const deleted = await runAction(async () => {
        const state = await desk.deletePhoto(group, photo.name);
        if (!state) return false;
        for (const cached of drafts.values()) cached.selected[group].delete(photo.name);
        receiveState(state);
        reloadError = state.reloadError;
        editPreset(draft.id);
        showNotice('Фото удалено из библиотеки.');
        return true;
      });
      if (deleted) {
        const remaining = gallery.querySelectorAll('.photo-delete');
        (remaining[Math.min(index, remaining.length - 1)] ?? addButtons.find((button) => button.dataset.add === group))?.focus();
      } else {
        remove.focus();
      }
    });
    entry.append(tile, remove);
    contents.append(entry);
  }
  if (!photos[group].length) {
    const empty = document.createElement('p');
    empty.className = 'empty-gallery';
    empty.textContent = 'Добавь фото с компьютера';
    contents.append(empty);
  }
  gallery.replaceChildren(contents);
  gallery.setAttribute('aria-busy', 'false');
  refreshCount(group);
}

function renderLogs(entries = []) {
  const contents = document.createDocumentFragment();
  for (const entry of entries.slice(-45)) {
    const item = document.createElement('li');
    const time = document.createElement('time');
    const timestamp = new Date(entry.time);
    if (!Number.isNaN(timestamp.valueOf())) {
      time.dateTime = timestamp.toISOString();
      time.textContent = timeFormat.format(timestamp);
    }
    const message = document.createElement('span');
    message.textContent = entry.text;
    item.dataset.level = entry.level;
    item.append(time, message);
    contents.append(item);
  }
  logEntries.replaceChildren(contents);
  element('empty-log').hidden = entries.length > 0;
  const container = logEntries.parentElement;
  if (log.open) container.scrollTop = container.scrollHeight;
}

function displayBot(state) {
  if (!state) return;
  const status = element('bot-status');
  const phase = state.phase;
  const oldPhase = bot.phase;
  bot = state;
  if (phase === 'stopped' || phase === 'starting') reloadError = undefined;
  if (status.dataset.phase !== phase || element('bot-status-text').textContent !== labels[phase]) {
    status.dataset.phase = phase;
    element('bot-status-text').textContent = labels[phase] ?? 'Выключен';
  }
  if (phase === 'error' && oldPhase !== 'error') log.open = true;
  renderLogs(state.logs);
  refreshControls();
}

function renderPresetPicker() {
  const options = presets.map((preset) => new Option(preset.name, preset.id));
  if (drafts.has('')) options.push(new Option('Новый пресет', ''));
  presetSelect.replaceChildren(...options);
  presetSelect.value = draft.id;
  const activeName = presets.find((preset) => preset.id === activePresetId)?.name ?? '—';
  const name = element('active-preset-name');
  const random = mode === 'random';
  element('active-preset').dataset.mode = mode;
  element('active-preset-label').textContent = random ? 'Выбор' : 'Активный';
  name.textContent = random ? 'Случайный' : activeName;
  name.title = name.textContent;
  element('mode-hint').textContent = random
    ? 'Один готовый пресет на проверку и её повтор. Черновики пропускаются.'
    : 'Новые проверки используют активный пресет.';
}

function editPreset(id) {
  if (!drafts.has(id)) {
    const preset = presets.find((candidate) => candidate.id === id);
    drafts.set(id, {
      id,
      name: preset?.name ?? '',
      prompt: preset?.prompt ?? '',
      repeatChance: preset?.repeatChance ?? 0,
      selected: Object.fromEntries(groups.map((group) => [group, new Set(preset?.selected[group] ?? [])])),
    });
  }
  draft = drafts.get(id);
  nameInput.value = draft.name;
  promptInput.value = draft.prompt;
  repeatInput.value = String(draft.repeatChance);
  renderPresetPicker();
  for (const group of groups) renderGallery(group);
  refreshInputs();
  refreshControls();
}

function receiveState(state) {
  presets = state.presets;
  activePresetId = state.activePresetId;
  mode = state.mode === 'random' ? 'random' : 'fixed';
  hasDiscordConfig = state.hasDiscordConfig;
  photos = state.photos;
  displayBot(state.bot);
}

function refreshRoleSelection() {
  const count = selectedRoleIds.size;
  element('roles-count').textContent = `Выбрано ролей — ${count}`;
  element('roles-empty-note').hidden = count !== 0;
  element('roles-hide-note').hidden = count !== 0 || !roleOptions.hideTarget;
}

function renderRoleOptions() {
  const query = rolesSearch.value.trim().toLocaleLowerCase('ru');
  const visibleRoles = roleOptions.roles.filter((role) => role.name.toLocaleLowerCase('ru').includes(query));
  const nameCounts = new Map();
  for (const { name } of roleOptions.roles) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);

  const contents = document.createDocumentFragment();
  for (const role of visibleRoles) {
    const row = document.createElement('label');
    row.className = 'role-option';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = selectedRoleIds.has(role.id);
    input.addEventListener('change', () => {
      if (input.checked) selectedRoleIds.add(role.id);
      else selectedRoleIds.delete(role.id);
      refreshRoleSelection();
    });
    const swatch = document.createElement('span');
    swatch.className = 'role-color';
    swatch.setAttribute('aria-hidden', 'true');
    if (role.color) swatch.style.backgroundColor = `#${role.color.toString(16).padStart(6, '0')}`;
    const name = document.createElement('span');
    name.className = 'role-name';
    name.textContent = role.name;
    name.title = role.name;
    row.append(input, swatch, name);
    if (nameCounts.get(role.name) > 1) {
      const id = document.createElement('span');
      id.className = 'role-id';
      id.textContent = role.id;
      row.append(id);
    }
    contents.append(row);
  }
  if (!visibleRoles.length) {
    const empty = document.createElement('p');
    empty.className = 'roles-list-empty';
    empty.textContent = query ? 'По этому запросу ничего не найдено.' : 'На сервере пока нет доступных ролей.';
    contents.append(empty);
  }
  rolesList.replaceChildren(contents);
  rolesList.scrollTop = 0;
}

async function loadRoleOptions() {
  const loadId = ++rolesLoadId;
  roleOptions = undefined;
  rolesOptions.hidden = true;
  rolesSave.disabled = true;
  rolesError.hidden = true;
  rolesRetry.hidden = true;
  rolesOperation.textContent = 'Загружаем роли из Discord…';
  rolesOperation.hidden = false;
  try {
    const options = await desk.getRoleOptions();
    if (!rolesDialog.open || loadId !== rolesLoadId) return;
    roleOptions = options;
    const availableRoleIds = new Set(options.roles.map(({ id }) => id));
    selectedRoleIds = new Set(options.selectedRoleIds.filter((id) => availableRoleIds.has(id)));
    element('roles-guild').textContent = options.guildName;
    element('roles-guild').hidden = !options.guildName;
    rolesSearch.value = '';
    renderRoleOptions();
    refreshRoleSelection();
    rolesOptions.hidden = false;
    rolesSave.disabled = false;
    if (document.activeElement === rolesClose) rolesSearch.focus();
  } catch (error) {
    if (!rolesDialog.open || loadId !== rolesLoadId) return;
    rolesError.textContent = errorMessage(error);
    rolesError.hidden = false;
    rolesRetry.hidden = false;
  } finally {
    if (loadId === rolesLoadId) rolesOperation.hidden = true;
  }
}

async function saveRoleSelection(event) {
  event.preventDefault();
  if (!roleOptions || savingRoles) return;
  const shouldRestart = bot.phase === 'running' || bot.phase === 'starting';
  savingRoles = true;
  rolesSave.disabled = true;
  rolesClose.disabled = true;
  rolesCancel.disabled = true;
  rolesOptions.disabled = true;
  rolesError.hidden = true;
  rolesOperation.textContent = shouldRestart ? 'Сохраняем роли и перезапускаем бота…' : 'Сохраняем роли…';
  rolesOperation.hidden = false;
  try {
    const result = await desk.saveSelectedRoles([...selectedRoleIds]);
    displayBot(result.bot);
    rolesDialog.close();
    if (shouldRestart && result.bot.phase === 'error') {
      showNotice('Роли сохранены. При запуске бота возникла ошибка. Подробности в журнале.', 'error');
    } else {
      showNotice('Настройки ролей сохранены.');
    }
  } catch (error) {
    rolesError.textContent = errorMessage(error);
    rolesError.hidden = false;
  } finally {
    savingRoles = false;
    rolesSave.disabled = false;
    rolesClose.disabled = false;
    rolesCancel.disabled = false;
    rolesOptions.disabled = false;
    rolesOperation.hidden = true;
    if (rolesDialog.open) rolesSave.focus();
  }
}

async function runAction(action) {
  if (!ready || busy) return;
  notice.hidden = true;
  busy = true;
  refreshControls();
  try {
    return await action();
  } catch (error) {
    showNotice(errorMessage(error), 'error');
  } finally {
    busy = false;
    refreshControls();
  }
}

async function saveDraft() {
  if (!isDirty()) return;
  const state = await desk.savePreset(settingsForSave(draft));
  drafts.delete(draft.id);
  receiveState(state);
  if (mode === 'random' || state.savedPresetId === activePresetId) reloadError = state.reloadError;
  editPreset(state.savedPresetId);
}

nameInput.addEventListener('input', () => {
  draft.name = nameInput.value;
  refreshControls();
});
promptInput.addEventListener('input', () => {
  draft.prompt = promptInput.value;
  refreshInputs();
  refreshControls();
});
repeatInput.addEventListener('input', () => {
  draft.repeatChance = Number(repeatInput.value);
  refreshInputs();
  refreshControls();
});
presetSelect.addEventListener('change', () => {
  notice.hidden = true;
  editPreset(presetSelect.value);
});
newPresetButton.addEventListener('click', () => {
  notice.hidden = true;
  editPreset('');
  nameInput.focus();
});
activateButton.addEventListener('click', () => runAction(async () => {
  const state = await desk.activatePreset(draft.id);
  receiveState(state);
  reloadError = state.reloadError;
  editPreset(draft.id);
}));
for (const button of modeButtons) {
  button.addEventListener('click', () => {
    const selected = button.dataset.mode;
    if (selected === mode) return;
    void runAction(async () => {
      const state = await desk.setPresetMode(selected);
      receiveState(state);
      reloadError = state.reloadError;
      editPreset(draft.id);
    });
  });
}
configButton.addEventListener('click', () => runAction(async () => {
  const state = await desk.importDiscordConfig();
  if (!state) return;
  receiveState(state);
  editPreset(draft.id);
  showNotice('Настройки Discord загружены.');
}));
rolesButton.addEventListener('click', () => {
  element('roles-guild').hidden = true;
  rolesDialog.showModal();
  void loadRoleOptions();
});
rolesClose.addEventListener('click', () => rolesDialog.close());
rolesCancel.addEventListener('click', () => rolesDialog.close());
rolesDialog.addEventListener('cancel', (event) => {
  if (savingRoles) event.preventDefault();
});
rolesRetry.addEventListener('click', loadRoleOptions);
rolesSearch.addEventListener('input', renderRoleOptions);
rolesSearch.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') event.preventDefault();
});
rolesForm.addEventListener('submit', saveRoleSelection);
saveButton.addEventListener('click', () => runAction(saveDraft));
botToggle.addEventListener('click', () => runAction(async () => {
  if (bot.phase === 'running' || bot.phase === 'starting') {
    displayBot(await desk.stopBot());
  } else {
    displayBot(await desk.startBot());
  }
}));
for (const button of addButtons) {
  button.addEventListener('click', () => runAction(async () => {
    const group = button.dataset.add;
    const result = await desk.importPhotos(group);
    if (!result) return;
    photos = result.photos;
    for (const name of result.added) draft.selected[group].add(name);
    renderGallery(group);
    if (result.added.length) showNotice('Фото добавлены. Сохрани пресет, чтобы использовать их в капче.');
  }));
}
document.addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
    event.preventDefault();
    if (!rolesDialog.open && !saveButton.disabled) void runAction(saveDraft);
  }
});

async function initialize() {
  try {
    desk.onBotState(displayBot);
    const state = await desk.getState();
    ready = true;
    receiveState(state);
    editPreset(activePresetId || presets[0]?.id || '');
  } catch (error) {
    element('settings-status').textContent = 'Не удалось загрузить настройки';
    displayBot({ phase: 'error', logs: [] });
    showNotice(errorMessage(error), 'error');
    for (const group of groups) element(`${group}-gallery`).setAttribute('aria-busy', 'false');
  }
}

void initialize();
