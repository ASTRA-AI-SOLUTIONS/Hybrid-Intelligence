'use strict';
/* global aside, marked, DOMPurify */

const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, children = []) => {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value);
  }
  for (const child of [].concat(children)) if (child) node.append(child);
  return node;
};

let state = null;
const cards = new Map(); // answer id -> { root, body, activity, text, dirty, stop }
let attachments = []; // [{ mediaType, data }]
const partials = { them: null, me: null };

function md(text) {
  const html = marked.parse(text || '', { gfm: true, breaks: true });
  return DOMPurify.sanitize(html, { USE_PROFILES: { html: true }, FORBID_TAGS: ['img', 'style', 'form', 'input'] });
}

// ---------------------------------------------------------------------------------------------
// Top bar and state

function render() {
  if (!state) return;
  const listen = $('listen');
  const label = { idle: 'Start', starting: 'Starting…', listening: 'Stop', ending: 'Saving…', stopping: 'Saving…' }[state.listenState];
  $('listen-label').textContent = label;
  listen.className = `pill ${state.listenState === 'listening' ? 'listening' : state.listenState === 'idle' ? '' : 'busy'}`;
  // While listening, show what is really happening; otherwise show the saved choice.
  const micOn = state.listenState === 'listening' ? state.micActive : state.settings.mic;
  $('mic').classList.toggle('on', micOn);
  $('mic').textContent = micOn ? 'Mic on' : 'Mic off';

  $('auto').classList.toggle('on', state.settings.auto);
  $('auto').textContent = 'Auto';
  $('fast').classList.toggle('on', Boolean(state.settings.fast));

  const model = state.models.find((m) => m.id === state.settings.model)
    || state.models.find((m) => m.id === `${state.settings.model}:low`);
  $('model-label').textContent = model ? model.name.replace(/^Claude /, '') : state.settings.model.split(':').pop();

  $('folder').classList.toggle('on', Boolean(state.folderName));
  $('folder-label').textContent = state.folderName ? `Code: ${state.folderName}` : 'Add code folder';

  const keys = $('keys');
  if (!keys.childElementCount) {
    const pretty = (a) => a.replace('Command', '⌘').replace('Alt', '⌥').replace('Shift', '⇧').replace(/\+/g, ' ');
    const rows = [
      [state.shortcuts.listen, 'Start or stop listening'],
      [state.shortcuts.answer, 'What should I say?'],
      [state.shortcuts.screenshot, 'Screenshot and solve'],
      [state.shortcuts.toggle, 'Hide or show this window'],
    ];
    for (const [key, what] of rows) keys.append(el('dt', {}, el('kbd', { text: pretty(key) })), el('dd', { text: what }));
  }
}

$('listen').addEventListener('click', () => {
  if (state.listenState === 'idle') {
    clearTranscript();
    aside.invoke('listen:start');
  } else if (state.listenState === 'listening' || state.listenState === 'starting') {
    aside.invoke('listen:stop');
  }
});
$('auto').addEventListener('click', () => aside.invoke('settings:set', { auto: !state.settings.auto }));
$('mic').addEventListener('click', () => aside.invoke('mic:set', !state.settings.mic));
$('fast').addEventListener('click', () => aside.invoke('settings:set', { fast: !state.settings.fast }));
$('hide').addEventListener('click', () => aside.invoke('window:hide'));

// ---------------------------------------------------------------------------------------------
// Menus (drawn inside the window: a native pop-up menu would be its own window, visible to sharing)

function openMenu(anchor, build) {
  const menu = $('menu');
  menu.replaceChildren();
  build(menu);
  menu.hidden = false;
  const a = anchor.getBoundingClientRect();
  const app = $('app').getBoundingClientRect();
  const width = menu.offsetWidth;
  const height = menu.offsetHeight;
  const left = Math.max(6, Math.min(a.left, app.width - width - 6));
  const below = a.bottom + 4;
  const top = below + height > app.height - 6 ? Math.max(6, a.top - height - 4) : below;
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}
function closeMenu() { $('menu').hidden = true; }
document.addEventListener('mousedown', (e) => {
  if (!$('menu').hidden && !$('menu').contains(e.target)) closeMenu();
});

function menuItem(text, onPick, { note = '', current = false, cls = '' } = {}) {
  return el('button', { type: 'button', class: `${current ? 'current' : ''} ${cls}`, onclick: () => { closeMenu(); onPick(); } },
    [el('span', { text }), note ? el('span', { class: 'note', text: note }) : null]);
}

$('model').addEventListener('click', (e) => {
  e.stopPropagation();
  openMenu($('model'), (menu) => {
    const claude = state.models.filter((m) => m.provider === 'claude');
    const agy = state.models.filter((m) => m.provider === 'agy');
    menu.append(el('div', { class: 'group', text: state.tools.claude ? 'Claude subscription' : 'Claude (not installed)' }));
    for (const m of claude) menu.append(menuItem(m.name, () => aside.invoke('settings:set', { model: m.id }), { note: m.note, current: m.id === state.settings.model || m.id === `${state.settings.model}:low` }));
    menu.append(el('div', { class: 'group', text: state.tools.agy ? 'Antigravity subscription' : 'Antigravity (not installed)' }));
    if (!agy.length && state.tools.agy) menu.append(el('div', { class: 'group', text: 'Loading models…' }));
    for (const m of agy) menu.append(menuItem(m.name, () => aside.invoke('settings:set', { model: m.id }), { current: m.id === state.settings.model }));
  });
});

$('folder').addEventListener('click', (e) => {
  e.stopPropagation();
  if (!state.folderName) return openPicker('folder');
  openMenu($('folder'), (menu) => {
    menu.append(el('div', { class: 'group', text: state.settings.folder }));
    menu.append(menuItem('Choose another folder…', () => openPicker('folder')));
    menu.append(menuItem('Remove folder', () => aside.invoke('folder:set', null), { cls: 'danger' }));
  });
});

// ---------------------------------------------------------------------------------------------
// Notices

function showNotice({ text, kind, action }) {
  $('notice').hidden = false;
  $('notice').className = kind || '';
  $('notice-text').textContent = text;
  const btn = $('notice-action');
  btn.hidden = !action;
  // Screen recording permission only takes effect after the app restarts.
  $('notice-restart').hidden = action !== 'privacy';
  if (action) {
    btn.textContent = 'Open settings';
    btn.onclick = () => aside.invoke('open:privacy', action);
  }
}
$('notice-close').addEventListener('click', () => { $('notice').hidden = true; });
$('notice-restart').addEventListener('click', () => aside.invoke('app:restart'));

// ---------------------------------------------------------------------------------------------
// Transcript

const transcriptBox = $('transcript');
const transcriptLines = $('transcript-lines');
transcriptBox.classList.add('hidden');
transcriptBox.addEventListener('click', () => {
  if (String(window.getSelection())) return;
  transcriptBox.classList.toggle('open');
  transcriptBox.scrollTop = transcriptBox.scrollHeight;
});

function lineNode(source, text, partial = false) {
  return el('div', { class: `line ${source}${partial ? ' partial' : ''}` }, [el('b', { text: source === 'me' ? 'Me' : 'Them' }), document.createTextNode(text)]);
}

function clearTranscript() {
  transcriptLines.replaceChildren();
  partials.them = null;
  partials.me = null;
  transcriptBox.classList.add('hidden');
}

function addLine(line) {
  transcriptBox.classList.remove('hidden');
  if (partials[line.source]) { partials[line.source].remove(); partials[line.source] = null; }
  const node = lineNode(line.source, line.text);
  // Keep any still-being-spoken lines at the bottom.
  const firstPartial = partials.them || partials.me;
  if (firstPartial) transcriptLines.insertBefore(node, firstPartial);
  else transcriptLines.append(node);
  while (transcriptLines.childElementCount > 400) transcriptLines.firstElementChild.remove();
  transcriptBox.scrollTop = transcriptBox.scrollHeight;
}

function setPartial({ source, text }) {
  if (!text) {
    if (partials[source]) { partials[source].remove(); partials[source] = null; }
    return;
  }
  transcriptBox.classList.remove('hidden');
  if (!partials[source]) {
    partials[source] = lineNode(source, text, true);
    transcriptLines.append(partials[source]);
  } else {
    partials[source].lastChild.textContent = text;
  }
  transcriptBox.scrollTop = transcriptBox.scrollHeight;
}

// ---------------------------------------------------------------------------------------------
// Answer cards

const answersBox = $('answers');

function nearBottom() {
  return answersBox.scrollHeight - answersBox.scrollTop - answersBox.clientHeight < 80;
}

function addCard({ id, title, tag, streaming = true }) {
  $('empty').hidden = true;
  $('empty').style.display = 'none';
  const body = el('div', { class: 'card-body md' }, el('span', { class: 'thinking', text: 'Thinking…' }));
  const activity = el('div', { class: 'card-activity' });
  const titleNode = el('div', { class: 'card-title' }, [tag ? el('span', { class: 'tag', text: tag }) : null, document.createTextNode(title)]);
  const stop = el('button', { class: 'icon small', type: 'button', 'aria-label': 'Stop', text: '■', onclick: () => aside.invoke('answer:cancel', id) });
  const copy = el('button', { class: 'icon small', type: 'button', 'aria-label': 'Copy answer', text: '⧉' });
  const head = el('div', { class: 'card-head' }, [titleNode, streaming ? stop : null, copy]);
  const root = el('div', { class: `card${streaming ? ' streaming' : ''}` }, [head, body, activity]);
  const card = { root, body, activity, text: '', dirty: false, stop };
  copy.addEventListener('click', () => {
    aside.invoke('clipboard:write', card.text);
    copy.textContent = '✓';
    setTimeout(() => { copy.textContent = '⧉'; }, 900);
  });
  answersBox.append(root);
  answersBox.scrollTop = answersBox.scrollHeight;
  if (id) cards.set(id, card);
  return card;
}

function paint(card) {
  card.dirty = false;
  const stick = nearBottom();
  card.body.innerHTML = md(card.text);
  if (stick) answersBox.scrollTop = answersBox.scrollHeight;
}

function addCopyButtons(card) {
  for (const pre of card.body.querySelectorAll('pre')) {
    const button = el('button', { class: 'copy', type: 'button', text: 'Copy' });
    button.addEventListener('click', () => {
      aside.invoke('clipboard:write', pre.querySelector('code') ? pre.querySelector('code').textContent : pre.textContent);
      button.textContent = 'Copied';
      setTimeout(() => { button.textContent = 'Copy'; }, 900);
    });
    pre.append(button);
  }
}

function onAnswerStart({ id, kind, title, auto, images }) {
  const tag = kind === 'screenshot' ? (images > 1 ? 'Images' : 'Screenshot') : auto ? 'Heard' : kind === 'answer' ? 'Answer' : 'You';
  addCard({ id, title, tag });
}

function onAnswerDelta({ id, text }) {
  const card = cards.get(id);
  if (!card) return;
  card.text += text;
  card.activity.textContent = '';
  if (!card.dirty) {
    card.dirty = true;
    requestAnimationFrame(() => paint(card));
  }
}

function onAnswerActivity({ id, label }) {
  const card = cards.get(id);
  if (card) card.activity.textContent = `${label}…`;
}

function onAnswerDone({ id, text, error, cancelled }) {
  const card = cards.get(id);
  if (!card) return;
  cards.delete(id);
  card.root.classList.remove('streaming');
  card.stop.remove();
  card.activity.textContent = '';
  if (error) {
    card.root.classList.add('error');
    card.text = card.text ? `${card.text}\n\n_${error}_` : error;
  } else {
    card.text = text || card.text;
    if (cancelled) card.text = card.text ? `${card.text}\n\n_Stopped._` : '_Stopped._';
  }
  paint(card);
  addCopyButtons(card);
}

/** Shown when a meeting ends: the conversation is saved, and notes are written only if asked for. */
function onMeetingSaved({ id }) {
  const card = addCard({ title: 'Conversation saved — find it under ☰', tag: 'Saved', streaming: false });
  const button = el('button', { class: 'secondary', type: 'button', text: 'Summarise' });
  const hint = el('span', { class: 'thinking', text: '  Write notes for this meeting.' });
  card.body.replaceChildren(button, hint);
  button.addEventListener('click', async () => {
    card.body.replaceChildren(el('span', { class: 'thinking', text: 'Summarising the conversation…' }));
    const result = await aside.invoke('history:summarize', id);
    if (!result.ok) {
      card.body.replaceChildren(button, el('span', { class: 'thinking', text: `  Could not summarise: ${result.error}` }));
      return;
    }
    card.root.querySelector('.card-title').lastChild.textContent = 'Meeting notes';
    card.root.querySelector('.tag').textContent = 'Notes';
    card.text = result.summary;
    paint(card);
  });
}

// ---------------------------------------------------------------------------------------------
// Composer

const input = $('input');

function syncComposer() {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight + 2, 110)}px`;
  $('answer').textContent = input.value.trim() || attachments.length ? 'Ask' : 'What should I say?';
}

function renderAttachments() {
  const box = $('attachments');
  box.replaceChildren();
  attachments.forEach((image, index) => {
    box.append(el('div', { class: 'thumb' }, [
      el('img', { src: `data:${image.mediaType};base64,${image.data}`, alt: '' }),
      el('button', { type: 'button', 'aria-label': 'Remove image', text: '×', onclick: () => { attachments.splice(index, 1); renderAttachments(); } }),
    ]));
  });
  syncComposer();
}

function addAttachment(image) {
  if (!image) return showNotice({ text: 'That image could not be read.', kind: 'error' });
  if (attachments.length >= 4) return showNotice({ text: 'Up to four images per question.', kind: 'warn' });
  attachments.push(image);
  renderAttachments();
  input.focus();
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

async function addImageBlob(blob) {
  addAttachment(await aside.invoke('image:prepare', await blobToBase64(blob)));
}

function submit() {
  const question = input.value.trim();
  const images = attachments;
  input.value = '';
  attachments = [];
  renderAttachments();
  if (!question && !images.length) aside.invoke('ask', { kind: 'answer' });
  else aside.invoke('ask', { kind: 'ask', question, images });
}

input.addEventListener('input', syncComposer);
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    submit();
  }
});
input.addEventListener('paste', (e) => {
  const item = [...(e.clipboardData ? e.clipboardData.items : [])].find((i) => i.type.startsWith('image/'));
  if (!item) return;
  e.preventDefault();
  addImageBlob(item.getAsFile());
});
$('answer').addEventListener('click', submit);
$('shot').addEventListener('click', () => {
  const question = input.value.trim();
  input.value = '';
  syncComposer();
  aside.invoke('screenshot', question);
});
$('attach').addEventListener('click', () => openPicker('image'));

// Drag and drop: images become attachments, a folder becomes the code folder.
let dragDepth = 0;
window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth += 1; $('app').classList.add('dropping'); });
window.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $('app').classList.remove('dropping'); });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', async (e) => {
  e.preventDefault();
  dragDepth = 0;
  $('app').classList.remove('dropping');
  for (const file of e.dataTransfer.files) {
    if (file.type.startsWith('image/')) {
      await addImageBlob(file);
    } else {
      const result = await aside.invoke('folder:set', aside.pathForFile(file));
      if (!result.ok) showNotice({ text: 'Drop an image, or a folder of code.', kind: 'warn' });
    }
  }
});

// ---------------------------------------------------------------------------------------------
// Panel shell

let panelBack = null;
function openPanel(title, { back = null, foot = null } = {}) {
  closeMenu();
  $('panel').hidden = false;
  $('panel-title').textContent = title;
  $('panel-body').replaceChildren();
  panelBack = back;
  $('panel-back').hidden = !back;
  const footNode = $('panel-foot');
  footNode.replaceChildren();
  footNode.hidden = !foot;
  if (foot) footNode.append(...foot);
  return $('panel-body');
}
function closePanel() { $('panel').hidden = true; }
$('panel-close').addEventListener('click', closePanel);
$('panel-back').addEventListener('click', () => { if (panelBack) panelBack(); });
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!$('menu').hidden) closeMenu();
  else if (!$('panel').hidden) closePanel();
});

// ---------------------------------------------------------------------------------------------
// File browser (folder or image)

async function openPicker(mode, dir) {
  const start = dir || (mode === 'folder' && state.settings.folder) || state.home;
  const listing = await aside.invoke('fs:list', { dir: start, mode });
  const pathLabel = el('div', { class: 'path', text: listing.dir });
  const foot = mode === 'folder'
    ? [pathLabel, el('button', { class: 'primary', type: 'button', text: 'Use this folder', onclick: async () => { await aside.invoke('folder:set', listing.dir); closePanel(); } })]
    : [pathLabel];
  const body = openPanel(mode === 'folder' ? 'Choose a code folder' : 'Choose an image', { foot });
  const rows = el('div', { class: 'rows' });
  if (listing.parent) {
    rows.append(el('button', { class: 'row-item', type: 'button', onclick: () => openPicker(mode, listing.parent) },
      [el('span', { class: 'glyph', text: '↑' }), el('span', { class: 'name', text: 'Up one level' })]));
  }
  for (const entry of listing.entries) {
    rows.append(el('button', {
      class: 'row-item',
      type: 'button',
      onclick: async () => {
        if (entry.isDir) return openPicker(mode, entry.path);
        addAttachment(await aside.invoke('fs:image', entry.path));
        closePanel();
      },
    }, [el('span', { class: 'glyph', text: entry.isDir ? '▸' : '▫' }), el('span', { class: 'name', text: entry.name })]));
  }
  body.append(rows);
  if (listing.error) body.append(el('div', { class: 'muted', text: listing.error }));
  else if (!listing.entries.length) body.append(el('div', { class: 'muted', text: mode === 'folder' ? 'No folders inside this one.' : 'No folders or images here.' }));
}

// ---------------------------------------------------------------------------------------------
// Settings

function toggleRow(title, hint, value, onChange) {
  const row = el('button', { class: `toggle${value ? ' on' : ''}`, type: 'button' }, [
    el('span', { class: 'switch' }),
    el('span', { class: 't-text' }, [el('b', { text: title }), el('span', { text: hint })]),
  ]);
  row.addEventListener('click', () => {
    const next = !row.classList.contains('on');
    row.classList.toggle('on', next);
    onChange(next);
  });
  return el('div', { class: 'field' }, row);
}

function openSettings() {
  const body = openPanel('Settings');
  const s = state.settings;

  body.append(toggleRow('Answer automatically', 'When the other side asks a question, answer without being asked.', s.auto, (auto) => aside.invoke('settings:set', { auto })));
  body.append(toggleRow('Fast mode', 'Skips the model’s thinking step and keeps answers to a couple of sentences, whichever model is chosen. Best for live conversation; turn off for hard problems.', Boolean(s.fast), (fast) => aside.invoke('settings:set', { fast })));
  body.append(toggleRow('Transcribe my microphone', 'Adds what you say to the transcript and notes. Same as the Mic button, and works mid-meeting. Use headphones for the cleanest result.', s.mic, (mic) => aside.invoke('mic:set', mic)));

  const locale = el('input', { type: 'text', value: s.locale, spellcheck: 'false' });
  locale.addEventListener('change', () => aside.invoke('settings:set', { locale: locale.value.trim() || 'en-US' }));
  body.append(el('div', { class: 'field' }, [
    el('label', { text: 'Meeting language' }), locale,
    el('p', { class: 'hint', text: 'A language code such as en-US, en-GB, en-IN, es-ES, fr-FR, de-DE, ja-JP. Applies from the next Start.' }),
  ]));

  const about = el('textarea', { spellcheck: 'false', placeholder: 'Your role, the job you are interviewing for, your projects, key numbers, how you like to phrase things…' });
  about.value = s.aboutMe;
  about.addEventListener('change', () => aside.invoke('settings:set', { aboutMe: about.value }));
  body.append(el('div', { class: 'field' }, [
    el('label', { text: 'About me' }), about,
    el('p', { class: 'hint', text: 'Given to the model so answers sound like yours. Stays on this Mac until a question is asked.' }),
  ]));

  const pretty = (a) => a.replace('Command', '⌘').replace('Alt', '⌥').replace(/\+/g, ' ');
  body.append(el('div', { class: 'field' }, [
    el('div', { class: 'label', text: 'Sign-ins' }),
    el('ul', { class: 'status-list' }, [
      el('li', {}, [el('span', { class: state.tools.claude ? 'ok' : 'bad', text: state.tools.claude ? '● ' : '○ ' }), document.createTextNode(state.tools.claude ? 'Claude: using the claude command already on this Mac' : 'Claude: the claude command was not found')]),
      el('li', {}, [el('span', { class: state.tools.agy ? 'ok' : 'bad', text: state.tools.agy ? '● ' : '○ ' }), document.createTextNode(state.tools.agy ? 'Antigravity: using the agy command already on this Mac' : 'Antigravity: the agy command was not found')]),
    ]),
    el('p', { class: 'hint', text: 'No API keys and no separate login. If one stops working, run that command once in Terminal to sign in again.' }),
  ]));

  const permissions = el('ul', { class: 'status-list' });
  body.append(el('div', { class: 'field' }, [
    el('div', { class: 'label', text: 'macOS permissions' }),
    permissions,
    el('p', { class: 'hint' }, [
      el('button', { class: 'link', type: 'button', text: 'Open privacy settings', onclick: () => aside.invoke('open:privacy', 'privacy') }),
      document.createTextNode('  ·  '),
      el('button', { class: 'link', type: 'button', text: 'Restart Aside', onclick: () => aside.invoke('app:restart') }),
      document.createTextNode('  (needed after allowing screen recording)'),
    ]),
  ]));
  aside.invoke('permissions:get').then((p) => {
    const row = (label, status) => el('li', {}, [
      el('span', { class: status === 'granted' ? 'ok' : 'bad', text: status === 'granted' ? '● ' : '○ ' }),
      document.createTextNode(`${label}: ${status === 'granted' ? 'allowed' : status === 'not-determined' ? 'not asked yet' : 'not allowed'}`),
    ]);
    permissions.append(row('Screen & System Audio Recording', p.screen), row('Microphone', p.microphone));
  });

  body.append(el('div', { class: 'field' }, [
    el('div', { class: 'label', text: 'Shortcuts' }),
    el('ul', { class: 'status-list' }, [
      el('li', { text: `${pretty(state.shortcuts.listen)}  —  start or stop listening` }),
      el('li', { text: `${pretty(state.shortcuts.answer)}  —  what should I say?` }),
      el('li', { text: `${pretty(state.shortcuts.screenshot)}  —  screenshot and solve` }),
      el('li', { text: `${pretty(state.shortcuts.toggle)}  —  hide or show the window` }),
    ]),
  ]));

  body.append(el('div', { class: 'field' }, [
    el('div', { class: 'label', text: 'Where your data lives' }),
    el('div', { class: 'mono', text: state.dataDir }),
  ]));

  body.append(el('div', { class: 'field' }, el('button', { class: 'secondary danger', type: 'button', text: 'Quit Aside', onclick: () => aside.invoke('app:quit') })));
}
$('open-settings').addEventListener('click', openSettings);

// ---------------------------------------------------------------------------------------------
// Past meetings

function when(ms) {
  return new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

async function openHistory() {
  const meetings = await aside.invoke('history:list');
  const body = openPanel('Meetings');
  if (!meetings.length) {
    body.append(el('div', { class: 'muted', text: 'Nothing saved yet. Meetings and the questions you ask are kept here.' }));
    return;
  }
  const rows = el('div', { class: 'rows' });
  for (const m of meetings) {
    const minutes = m.endedAt ? Math.max(1, Math.round((m.endedAt - m.startedAt) / 60000)) : null;
    rows.append(el('button', { class: 'row-item', type: 'button', onclick: () => openMeeting(m.id) }, [
      el('span', { class: 'name', text: m.title || `${m.kind === 'chat' ? 'Questions' : 'Meeting'} on ${when(m.startedAt)}` }),
      el('span', { class: 'meta', text: `${when(m.startedAt)}${minutes ? ` · ${minutes} min` : ''}` }),
    ]));
  }
  body.append(rows);
}

async function openMeeting(id) {
  const meeting = await aside.invoke('history:get', id);
  const title = (meeting.meta && meeting.meta.title) || (meeting.meta && meeting.meta.kind === 'chat' ? 'Questions' : 'Meeting');
  let confirmDelete = false;
  const remove = el('button', { class: 'secondary danger', type: 'button', text: 'Delete' });
  remove.addEventListener('click', async () => {
    if (!confirmDelete) {
      confirmDelete = true;
      remove.textContent = 'Really delete?';
      return;
    }
    await aside.invoke('history:delete', id);
    openHistory();
  });
  let showing = meeting.summary ? 'summary' : 'transcript';
  const copy = el('button', { class: 'secondary', type: 'button', text: 'Copy' });
  copy.addEventListener('click', () => {
    aside.invoke('clipboard:write', showing === 'summary' ? meeting.summary : meeting.transcript);
    copy.textContent = 'Copied';
    setTimeout(() => { copy.textContent = 'Copy'; }, 900);
  });
  const reveal = el('button', { class: 'secondary', type: 'button', text: 'Show in Finder', onclick: () => aside.invoke('history:reveal', id) });
  const summarise = el('button', { class: 'secondary', type: 'button', text: meeting.summary ? 'Summarise again' : 'Summarise' });
  summarise.addEventListener('click', async () => {
    summarise.textContent = 'Summarising…';
    summarise.disabled = true;
    const result = await aside.invoke('history:summarize', id);
    if (result.ok) return openMeeting(id);
    summarise.disabled = false;
    summarise.textContent = 'Summarise';
    showNotice({ text: `Could not summarise: ${result.error}`, kind: 'error' });
  });
  const body = openPanel(title, { back: openHistory, foot: [summarise, copy, reveal, el('div', { class: 'spacer' }), remove] });

  const content = el('div', { class: 'md', style: 'user-select:text' });
  const tabs = el('div', { class: 'tabs' });
  const show = (which) => {
    showing = which;
    content.innerHTML = md(which === 'summary' ? meeting.summary : meeting.transcript);
    for (const tab of tabs.children) tab.classList.toggle('on', tab.dataset.which === which);
  };
  if (meeting.summary) tabs.append(el('button', { type: 'button', 'data-which': 'summary', text: 'Notes', onclick: () => show('summary') }));
  tabs.append(el('button', { type: 'button', 'data-which': 'transcript', text: 'Transcript', onclick: () => show('transcript') }));
  body.append(tabs, content);
  show(showing);
}
$('open-history').addEventListener('click', openHistory);

// ---------------------------------------------------------------------------------------------
// Wiring

aside.on('state', (next) => { state = next; render(); });
aside.on('notice', showNotice);
aside.on('transcript:line', addLine);
aside.on('transcript:partial', setPartial);
aside.on('answer:start', onAnswerStart);
aside.on('answer:delta', onAnswerDelta);
aside.on('answer:activity', onAnswerActivity);
aside.on('answer:done', onAnswerDone);
aside.on('meeting:saved', onMeetingSaved);

aside.invoke('state:get').then((initial) => {
  state = initial;
  render();
  syncComposer();
});
