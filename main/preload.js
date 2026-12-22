'use strict';
const { contextBridge, ipcRenderer, webUtils } = require('electron');

const INVOKE = new Set([
  'state:get', 'settings:set', 'mic:set', 'listen:start', 'listen:stop', 'ask', 'answer:cancel', 'screenshot',
  'fs:list', 'fs:image', 'image:prepare', 'folder:set',
  'history:list', 'history:get', 'history:summarize', 'history:delete', 'history:reveal',
  'window:hide', 'app:quit', 'app:restart', 'permissions:get', 'open:privacy', 'clipboard:write',
]);
const EVENTS = new Set([
  'state', 'transcript:line', 'transcript:partial', 'answer:start', 'answer:delta', 'answer:activity',
  'answer:done', 'notice', 'meeting:saved', 'focus-input',
]);

contextBridge.exposeInMainWorld('aside', {
  invoke(channel, payload) {
    if (!INVOKE.has(channel)) throw new Error(`Unknown channel ${channel}`);
    return ipcRenderer.invoke(channel, payload);
  },
  on(channel, handler) {
    if (!EVENTS.has(channel)) throw new Error(`Unknown event ${channel}`);
    ipcRenderer.on(channel, (_event, payload) => handler(payload));
  },
  /** Real path of a file or folder dropped onto the window. */
  pathForFile(file) {
    try { return webUtils.getPathForFile(file); } catch { return ''; }
  },
});
