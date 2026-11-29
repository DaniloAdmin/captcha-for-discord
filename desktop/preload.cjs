const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('captchaDesk', {
  getState: () => ipcRenderer.invoke('captcha:get-state'),
  importPhotos: (group) => ipcRenderer.invoke('captcha:import-photos', group),
  deletePhoto: (group, name) => ipcRenderer.invoke('captcha:delete-photo', group, name),
  savePreset: (preset) => ipcRenderer.invoke('captcha:save-preset', preset),
  activatePreset: (id) => ipcRenderer.invoke('captcha:activate-preset', id),
  setPresetMode: (mode) => ipcRenderer.invoke('captcha:set-preset-mode', mode),
  importDiscordConfig: () => ipcRenderer.invoke('captcha:import-discord-config'),
  getRoleOptions: () => ipcRenderer.invoke('captcha:get-role-options'),
  saveSelectedRoles: (roleIds) => ipcRenderer.invoke('captcha:save-selected-roles', roleIds),
  startBot: () => ipcRenderer.invoke('captcha:start-bot'),
  stopBot: () => ipcRenderer.invoke('captcha:stop-bot'),
  onBotState: (listener) => {
    const receive = (_event, state) => listener(state);
    ipcRenderer.on('captcha:bot-state', receive);
    return () => ipcRenderer.removeListener('captcha:bot-state', receive);
  },
});
