'use strict';
// Aside — main process. Owns the window, the audio helper, the answer engine and the meeting files.

const {
  app, BrowserWindow, ipcMain, globalShortcut, desktopCapturer, screen, systemPreferences,
  shell, clipboard, nativeImage, Menu,
} = require('electron');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { Store } = require('./store');
const { Session } = require('./session');
const { projectTree } = require('./projectTree');
const { systemPrompt, buildTurn, SUMMARY_SYSTEM, summaryRequest } = require('./prompts');
const {
  createEngine, askOnce, parseModelId, listAntigravityModels, findBinary, CLAUDE_MODELS,
} = require('./engines');

const SHORTCUTS = {
  toggle: 'Command+\\',
  answer: 'Command+Alt+A',
  screenshot: 'Command+Alt+S',
  listen: 'Command+Alt+L',
};
const MAX_IMAGE_SIDE = 1600;

let win = null;
let store = null;
let engine = null;
let session = null;
let meeting = null;
let chat = null; // conversation record for questions asked while not listening
let meetingAnswers = 0;
let helper = null;
let helperBuffer = '';
let listenState = 'idle'; // idle | starting | listening | stopping
let restartingHelper = false; // the helper is being swapped mid-meeting (microphone toggled)
let micActive = false;
let models = [...CLAUDE_MODELS];
let answerSeq = 0;
let pendingAuto = null;
const answers = new Map(); // id -> { title, kind }

// ---------------------------------------------------------------------------------------------
// Window

function send(channel, payload) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

function notice(text, kind = 'info', action = null) {
  send('notice', { text, kind, action });
}

function createWindow() {
  const saved = store.settings.bounds;
  const area = screen.getPrimaryDisplay().workArea;
  const bounds = saved && saved.width ? saved : { width: 460, height: 660, x: area.x + area.width - 480, y: area.y + 40 };

  win = new BrowserWindow({
    ...bounds,
    minWidth: 360,
    minHeight: 300,
    frame: false,
    transparent: true,
    hasShadow: true,
    show: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    fullscreenable: false,
    maximizable: false,
    hiddenInMissionControl: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      devTools: !app.isPackaged,
    },
  });

  // The whole point: this window is left out of screen sharing, recordings and screenshots.
  win.setContentProtection(true);
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });

  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.once('ready-to-show', () => win.showInactive());

  // Nothing in this window may open another window or navigate away: those would be visible to a share.
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());

  let saveTimer = null;
  const saveBounds = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { if (win && !win.isDestroyed()) store.set({ bounds: win.getBounds() }); }, 400);
  };
  win.on('resize', saveBounds);
  win.on('move', saveBounds);
  win.on('closed', () => { win = null; });
}

function toggleWindow() {
  if (!win) return createWindow();
  if (win.isVisible()) win.hide();
  else win.showInactive();
}

function publicState() {
  const folder = store.settings.folder;
  return {
    listenState,
    micActive,
    settings: store.settings,
    models,
    folderName: folder ? path.basename(folder) : null,
    tools: { claude: Boolean(findBinary('claude')), agy: Boolean(findBinary('agy')) },
    shortcuts: SHORTCUTS,
    dataDir: store.dir,
    home: os.homedir(),
  };
}

function pushState() {
  send('state', publicState());
}

// ---------------------------------------------------------------------------------------------
// Answer engine

function engineOptions() {
  const folder = validFolder(store.settings.folder);
  return {
    folder,
    workDir: store.workDir,
    fast: Boolean(store.settings.fast),
    knownModels: models.filter((m) => m.provider === 'agy').map((m) => m.model),
    systemPrompt: systemPrompt({
      aboutMe: store.settings.aboutMe,
      folder,
      tree: folder ? projectTree(folder) : '',
      fast: Boolean(store.settings.fast),
    }),
  };
}

function validFolder(folder) {
  try {
    return folder && fs.statSync(folder).isDirectory() ? folder : null;
  } catch {
    return null;
  }
}

/** (Re)create the engine for the current model, folder and notes, and start it warming up. */
function rebuildEngine() {
  if (engine) {
    // stop() reports anything in flight as cancelled, so its card settles instead of waiting forever.
    engine.stop();
    engine.removeAllListeners();
  }
  engine = createEngine(store.settings.model, engineOptions());
  engine.on('delta', (d) => send('answer:delta', d));
  engine.on('activity', (a) => send('answer:activity', a));
  engine.on('done', onAnswerDone);
  engine.warm();
}

function onAnswerDone({ id, text, error, cancelled }) {
  const info = answers.get(id);
  answers.delete(id);
  send('answer:done', { id, text, error: error || null, cancelled: Boolean(cancelled) });
  if (info && text && !error) saveAnswer(info, text);
  if (pendingAuto && engine && !engine.busy && !engine.stopped) {
    const question = pendingAuto;
    pendingAuto = null;
    ask({ kind: 'answer', question, auto: true });
  }
}

/** Every answer is kept: in the running meeting, or in a "chat" conversation when not listening. */
function saveAnswer(info, text) {
  try {
    if (meeting) {
      meetingAnswers += 1;
      store.appendAnswer(meeting, { title: info.title, text });
      return;
    }
    if (!chat) {
      chat = store.createMeeting(Date.now(), { kind: 'chat', title: info.title.slice(0, 80) });
      chat.answers = 0;
    }
    chat.answers += 1;
    store.appendAnswer(chat, { title: info.title, text });
    store.finishMeeting(chat, { endedAt: Date.now(), lineCount: chat.answers });
  } catch { /* saving must never break answering */ }
}

/**
 * Ask the model.
 * kind: 'answer' (what should I say), 'ask' (typed question), 'screenshot'
 * images: [{ mediaType, data }] base64
 */
function ask({ kind, question = '', images = [], auto = false }) {
  if (!engine) rebuildEngine();
  const id = `a${++answerSeq}`;
  const { provider } = parseModelId(store.settings.model);

  let context = '';
  if (session) {
    const since = session.contextSince(engine.sentIndex);
    context = since.text;
    engine.sentIndex = since.nextIndex;
  }

  const content = [];
  let imagePaths = [];
  if (images.length && provider === 'agy') {
    // Antigravity's tool takes text only, so it reads the images from disk.
    imagePaths = images.map((image, i) => {
      const file = path.join(store.tmpDir, `${id}-${i}.jpg`);
      fs.writeFileSync(file, Buffer.from(image.data, 'base64'));
      return file;
    });
  } else {
    for (const image of images) content.push({ type: 'image', mediaType: image.mediaType, data: image.data });
  }
  content.push({ type: 'text', text: buildTurn({ context, kind, question, imagePaths }) });

  const title = kind === 'answer' ? (question || 'What should I say?')
    : kind === 'screenshot' ? (question || 'Screenshot')
    : question;
  answers.set(id, { title, kind });
  send('answer:start', { id, kind, title, auto, images: images.length });
  engine.ask(id, content);
  return id;
}

// ---------------------------------------------------------------------------------------------
// Images

/** Shrinks an image to a size the models read quickly. Returns { mediaType, data } or null. */
function prepareImage(input) {
  const image = Buffer.isBuffer(input) ? nativeImage.createFromBuffer(input) : input;
  if (!image || image.isEmpty()) return null;
  const { width, height } = image.getSize();
  const scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(width, height));
  const sized = scale < 1 ? image.resize({ width: Math.round(width * scale), height: Math.round(height * scale), quality: 'good' }) : image;
  return { mediaType: 'image/jpeg', data: sized.toJPEG(82).toString('base64') };
}

async function captureScreen() {
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const { width, height } = display.size;
  // Capture a little above the final size so the downscale stays sharp, but never above native pixels.
  const scale = Math.min(display.scaleFactor || 1, (MAX_IMAGE_SIDE * 1.5) / Math.max(width, height));
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: Math.round(width * scale), height: Math.round(height * scale) },
  });
  const source = sources.find((s) => s.display_id === String(display.id)) || sources[0];
  if (!source || source.thumbnail.isEmpty()) return null;
  return prepareImage(source.thumbnail);
}

async function screenshotAndAsk(question = '') {
  if (systemPreferences.getMediaAccessStatus('screen') !== 'granted') {
    // Asking for sources makes macOS show its permission prompt the first time.
    await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 1, height: 1 } }).catch(() => {});
    if (systemPreferences.getMediaAccessStatus('screen') !== 'granted') {
      notice('Screenshots need the "Screen & System Audio Recording" permission. Turn Aside on in that list, then restart Aside.', 'error', 'privacy');
      return null;
    }
  }
  const image = await captureScreen();
  if (!image) {
    notice('Could not capture the screen.', 'error');
    return null;
  }
  if (win && !win.isVisible()) win.showInactive();
  return ask({ kind: 'screenshot', question, images: [image] });
}

// ---------------------------------------------------------------------------------------------
// Listening (audio helper) and meetings

function helperPath() {
  // Next to the code, both when run from the project folder and when installed.
  return path.join(__dirname, '..', 'helper', 'aside-audio');
}

async function startListening() {
  if (listenState !== 'idle') return;
  const bin = helperPath();
  if (!fs.existsSync(bin)) {
    notice('The audio helper is missing. Run "npm run helper" in the project folder.', 'error');
    return;
  }

  listenState = 'starting';
  pushState();

  let useMic = store.settings.mic;
  if (useMic) {
    const allowed = await systemPreferences.askForMediaAccess('microphone').catch(() => false);
    if (!allowed) {
      useMic = false;
      notice('Microphone is not allowed, so only the other side will be transcribed.', 'warn', 'privacy-mic');
    }
  }

  session = new Session();
  chat = null; // questions from now on belong to this meeting
  meetingAnswers = 0;
  meeting = store.createMeeting(session.startedAt);
  const record = meeting;
  session.on('line', (line) => {
    send('transcript:line', line);
    try { store.appendLine(record, line); } catch { /* keep listening */ }
  });
  session.on('partial', (p) => send('transcript:partial', p));
  session.on('question', ({ text }) => {
    if (!store.settings.auto) return;
    // Once Stop is pressed, the half-finished sentence that gets flushed must not start an answer.
    if (listenState !== 'listening') return;
    if (engine && engine.busy) pendingAuto = text; // answer the newest question once the current one finishes
    else ask({ kind: 'answer', question: text, auto: true });
  });
  // A fresh meeting: the engine should not carry the previous conversation.
  rebuildEngine();

  spawnHelper(useMic);
}

/** Starts the audio helper for the current meeting, with or without the microphone. */
function spawnHelper(useMic) {
  const args = ['--locale', store.settings.locale || 'en-US'];
  if (!useMic) args.push('--no-mic');
  helper = spawn(helperPath(), args, { stdio: ['pipe', 'pipe', 'pipe'] });
  helperBuffer = '';
  const mine = helper;
  helper.stdin.on('error', () => {});
  helper.stdout.on('data', (chunk) => {
    helperBuffer += chunk;
    let nl;
    while ((nl = helperBuffer.indexOf('\n')) >= 0) {
      const line = helperBuffer.slice(0, nl);
      helperBuffer = helperBuffer.slice(nl + 1);
      try { onHelperEvent(JSON.parse(line)); } catch { /* not JSON: ignore */ }
    }
  });
  helper.on('exit', () => {
    if (helper !== mine) return;
    helper = null;
    if (restartingHelper && listenState === 'listening') {
      restartingHelper = false;
      spawnHelper(store.settings.mic);
      return;
    }
    restartingHelper = false;
    if (listenState === 'starting' || listenState === 'listening' || listenState === 'ending') finishMeeting();
  });
}

/**
 * Turns the microphone on or off. During a meeting this swaps the audio helper for one started with
 * the new setting, so "off" really releases the microphone; the meeting and its transcript carry on.
 */
async function setMic(on) {
  if (on) {
    const allowed = await systemPreferences.askForMediaAccess('microphone').catch(() => false);
    if (!allowed) {
      notice('Microphone is not allowed for Aside.', 'warn', 'privacy-mic');
      on = false;
    }
  }
  store.set({ mic: on });
  if (listenState === 'listening' && helper && !restartingHelper && micActive !== on) {
    restartingHelper = true;
    micActive = false;
    const proc = helper;
    try { proc.stdin.end(); } catch { /* already closed */ }
    setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* gone */ } }, 5000);
  }
  pushState();
}

function onHelperEvent(event) {
  if (!session) return;
  if (event.type === 'partial') session.setPartial(event.source, event.text);
  else if (event.type === 'final') session.addFinal(event.source, event.text);
  else if (event.type === 'status') {
    if (event.state === 'listening') {
      listenState = 'listening';
      micActive = Boolean(event.mic);
      pushState();
    } else if (event.state === 'downloading-model') {
      notice('Downloading Apple’s on-device speech model for this language (one time)…', 'info');
    } else if (event.state === 'locale-fallback') {
      notice(`Language "${event.requested}" is not available for on-device transcription. Using English (US).`, 'warn');
    }
  } else if (event.type === 'error') {
    if (event.code === 'screen-permission') {
      const status = systemPreferences.getMediaAccessStatus('screen');
      notice(status === 'granted'
        ? `macOS still refused to share the meeting audio (${event.message}). Restart Aside and press Start again.`
        : 'Aside needs the "Screen & System Audio Recording" permission to hear the meeting. Turn Aside on in that list, then restart Aside: macOS only applies this permission after a restart.', 'error', 'privacy');
    } else if (event.code === 'mic-unavailable') {
      notice('Microphone could not be captured. Transcribing the other side only.', 'warn', 'privacy-mic');
    } else {
      notice(event.message || 'Audio capture failed.', 'error');
    }
  }
}

function stopListening() {
  if (listenState !== 'starting' && listenState !== 'listening') return;
  restartingHelper = false;
  pendingAuto = null;
  if (helper) {
    // Show "Saving…" straight away and stop reacting to speech while the helper flushes its last words.
    listenState = 'ending';
    pushState();
  }
  if (helper) {
    const proc = helper;
    try { proc.stdin.end(); } catch { /* already closed */ }
    // The helper flushes and exits on its own; make sure it cannot linger.
    setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* gone */ } }, 5000);
  } else {
    finishMeeting();
  }
}

/** Runs once per meeting, when the helper has exited. Saves the conversation; notes are written only on request. */
function finishMeeting() {
  if (listenState === 'stopping' || listenState === 'idle') return;
  listenState = 'stopping';
  micActive = false;
  pendingAuto = null;
  pushState();

  const done = session;
  const record = meeting;
  session = null;
  meeting = null;

  try {
    if (!done || !record) return;
    done.flush();
    if (done.lines.length === 0 && meetingAnswers === 0) {
      store.discardMeeting(record); // nothing was said or asked
      return;
    }
    const meta = store.finishMeeting(record, { endedAt: Date.now(), lineCount: done.lines.length });
    send('meeting:saved', { id: record.id, meta });
  } finally {
    if (done) done.dispose();
    listenState = 'idle';
    pushState();
  }
}

/** Writes notes for a saved conversation, when asked. */
async function summarizeSaved(id) {
  const saved = store.getMeeting(id);
  if (!saved.meta || !saved.transcript.trim()) throw new Error('That conversation is empty.');
  const summary = await summarize(saved.transcript, saved.meta.startedAt, saved.meta.endedAt || Date.now());
  const meta = store.saveSummary(id, summary);
  return { summary, meta };
}

function summarize(transcript, startedAt, endedAt) {
  const { provider } = parseModelId(store.settings.model);
  // Notes are not time-critical, so use a stronger model than the live one.
  const modelId = provider === 'claude' ? 'claude:sonnet:medium' : store.settings.model;
  const durationMin = Math.max(1, Math.round((endedAt - startedAt) / 60000));
  return askOnce(
    modelId,
    { systemPrompt: SUMMARY_SYSTEM, folder: null, workDir: store.workDir },
    summaryRequest(transcript, { startedAt, durationMin }),
  );
}

// ---------------------------------------------------------------------------------------------
// In-window file browser (a native Open dialog would be a separate window, visible to screen sharing)

const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.heic', '.tiff', '.bmp']);

function listDir({ dir, mode }) {
  const target = dir && fs.existsSync(dir) ? dir : os.homedir();
  let entries = [];
  try {
    entries = fs.readdirSync(target, { withFileTypes: true });
  } catch (err) {
    return { dir: target, parent: path.dirname(target), entries: [], error: `Cannot open this folder (${err.code || err.message}).` };
  }
  const out = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(target, entry.name);
    let isDir = entry.isDirectory();
    if (entry.isSymbolicLink()) {
      try { isDir = fs.statSync(full).isDirectory(); } catch { continue; }
    }
    if (isDir) out.push({ name: entry.name, path: full, isDir: true });
    else if (mode === 'image' && IMAGE_EXT.has(path.extname(entry.name).toLowerCase())) out.push({ name: entry.name, path: full, isDir: false });
  }
  out.sort((a, b) => (b.isDir - a.isDir) || a.name.localeCompare(b.name, undefined, { numeric: true }));
  return { dir: target, parent: target === path.dirname(target) ? null : path.dirname(target), entries: out.slice(0, 500) };
}

// ---------------------------------------------------------------------------------------------
// IPC

function registerIpc() {
  ipcMain.handle('state:get', () => publicState());

  ipcMain.handle('settings:set', (_e, patch = {}) => {
    const before = store.settings;
    store.set(patch);
    const after = store.settings;
    if (before.model !== after.model || before.aboutMe !== after.aboutMe || before.folder !== after.folder || before.fast !== after.fast) rebuildEngine();
    pushState();
    return after;
  });

  ipcMain.handle('folder:set', (_e, folder) => {
    const valid = folder ? validFolder(folder) : null;
    if (folder && !valid) return { ok: false, error: 'That is not a folder.' };
    store.set({ folder: valid });
    rebuildEngine();
    pushState();
    return { ok: true };
  });

  ipcMain.handle('mic:set', (_e, on) => setMic(Boolean(on)));
  ipcMain.handle('listen:start', () => startListening());
  ipcMain.handle('listen:stop', () => stopListening());

  ipcMain.handle('ask', (_e, { kind = 'ask', question = '', images = [] } = {}) => {
    const clean = images.filter((i) => i && typeof i.data === 'string' && /^image\//.test(i.mediaType || '')).slice(0, 4);
    if (kind === 'ask' && !question.trim() && !clean.length) return null;
    const effectiveKind = kind === 'ask' && clean.length && !question.trim() ? 'screenshot' : kind;
    return ask({ kind: effectiveKind, question: question.trim(), images: clean });
  });

  ipcMain.handle('answer:cancel', (_e, id) => {
    pendingAuto = null;
    if (engine && (!id || engine.has(id))) {
      engine.cancel();
    } else if (id) {
      // The engine no longer knows this answer (it was restarted): settle the card anyway.
      answers.delete(id);
      send('answer:done', { id, text: '', error: null, cancelled: true });
    }
  });

  ipcMain.handle('screenshot', (_e, question) => screenshotAndAsk(question || ''));

  ipcMain.handle('fs:list', (_e, args = {}) => listDir(args));

  ipcMain.handle('fs:image', (_e, file) => {
    if (!IMAGE_EXT.has(path.extname(String(file)).toLowerCase())) return null;
    try { return prepareImage(nativeImage.createFromPath(file)); } catch { return null; }
  });

  // Pasted or dropped image bytes (base64) -> resized JPEG.
  ipcMain.handle('image:prepare', (_e, base64) => {
    try { return prepareImage(Buffer.from(String(base64), 'base64')); } catch { return null; }
  });

  ipcMain.handle('history:list', () => store.listMeetings());
  ipcMain.handle('history:get', (_e, id) => store.getMeeting(id));
  ipcMain.handle('history:summarize', async (_e, id) => {
    try { return { ok: true, ...(await summarizeSaved(id)) }; } catch (err) { return { ok: false, error: err.message }; }
  });
  ipcMain.handle('history:delete', (_e, id) => {
    if (chat && chat.id === id) chat = null;
    store.deleteMeeting(id);
    return store.listMeetings();
  });
  ipcMain.handle('history:reveal', (_e, id) => { shell.showItemInFolder(path.join(store.getMeeting(id).dir, 'transcript.md')); });

  ipcMain.handle('window:hide', () => { if (win) win.hide(); });
  ipcMain.handle('app:quit', () => app.quit());
  ipcMain.handle('app:restart', () => { app.relaunch(); app.quit(); });
  ipcMain.handle('permissions:get', () => ({
    screen: systemPreferences.getMediaAccessStatus('screen'),
    microphone: systemPreferences.getMediaAccessStatus('microphone'),
  }));
  ipcMain.handle('clipboard:write', (_e, text) => clipboard.writeText(String(text || '')));
  ipcMain.handle('open:privacy', (_e, which) => {
    const pane = which === 'privacy-mic' ? 'Privacy_Microphone' : 'Privacy_ScreenCapture';
    shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?${pane}`);
  });
}

function registerShortcuts() {
  const bind = (accelerator, fn) => {
    try {
      if (!globalShortcut.register(accelerator, fn)) console.warn(`Shortcut ${accelerator} is taken by another app.`);
    } catch (err) {
      console.warn(`Shortcut ${accelerator} failed: ${err.message}`);
    }
  };
  bind(SHORTCUTS.toggle, toggleWindow);
  bind(SHORTCUTS.answer, () => {
    if (win && !win.isVisible()) win.showInactive();
    ask({ kind: 'answer' });
  });
  bind(SHORTCUTS.screenshot, () => { screenshotAndAsk(); });
  bind(SHORTCUTS.listen, () => {
    if (listenState === 'idle') startListening();
    else stopListening();
  });
}

// ---------------------------------------------------------------------------------------------
// App lifecycle

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // Opening the app again is how you get the window back if it is hidden.
  app.on('second-instance', () => { if (win) win.showInactive(); else createWindow(); });

  app.whenReady().then(async () => {
    // No Dock icon and no menu bar item: both would show up when sharing the whole screen.
    if (app.dock) app.dock.hide();
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { role: 'appMenu' }, { role: 'editMenu' },
    ]));

    store = new Store(process.env.ASIDE_DATA_DIR || app.getPath('userData'));
    registerIpc();
    createWindow();
    registerShortcuts();
    rebuildEngine();

    listAntigravityModels().then((found) => {
      models = [...CLAUDE_MODELS, ...found];
      // Fast mode picks the quick version of an Antigravity model from this list, so apply it now.
      if (store.settings.fast && parseModelId(store.settings.model).provider === 'agy' && engine && !engine.busy) rebuildEngine();
      pushState();
    });
  });

  app.on('activate', () => { if (win) win.showInactive(); else createWindow(); });
  app.on('window-all-closed', () => app.quit());
  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    if (engine) engine.stop();
    if (helper) { try { helper.kill('SIGKILL'); } catch { /* gone */ } }
    if (store) store.clearTmp();
  });
}
