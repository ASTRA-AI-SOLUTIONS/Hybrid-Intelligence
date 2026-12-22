'use strict';
// Everything Aside keeps lives in one folder on this Mac:
//   <dir>/settings.json
//   <dir>/meetings/<id>/{meta.json, transcript.md, summary.md}

const fs = require('fs');
const path = require('path');
const { clock } = require('./text');

const DEFAULTS = {
  model: 'claude:haiku:low',
  auto: true, // answer by itself when the other side asks a question
  mic: true, // also transcribe my microphone
  fast: false, // answer as quickly as the chosen model can: no thinking, shorter answers
  locale: 'en-US',
  folder: null, // attached code folder
  aboutMe: '',
  bounds: null,
};

class Store {
  constructor(dir) {
    this.dir = dir;
    this.meetingsDir = path.join(dir, 'meetings');
    this.workDir = path.join(dir, 'work'); // neutral working directory for the model tools
    this.tmpDir = path.join(dir, 'tmp'); // screenshots handed to tools by path
    for (const d of [this.dir, this.meetingsDir, this.workDir, this.tmpDir]) fs.mkdirSync(d, { recursive: true });
    this.settingsPath = path.join(dir, 'settings.json');
    this.settings = { ...DEFAULTS, ...this._read(this.settingsPath, {}) };
    this.clearTmp();
  }

  _read(file, fallback) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
  }

  set(patch) {
    const clean = {};
    for (const key of Object.keys(DEFAULTS)) if (key in patch) clean[key] = patch[key];
    this.settings = { ...this.settings, ...clean };
    fs.writeFileSync(this.settingsPath, JSON.stringify(this.settings, null, 2));
    return this.settings;
  }

  clearTmp() {
    try {
      for (const f of fs.readdirSync(this.tmpDir)) fs.rmSync(path.join(this.tmpDir, f), { force: true });
    } catch { /* nothing to clear */ }
  }

  // ---- meetings ----

  /** kind: 'meeting' (listened to a call) or 'chat' (questions asked without listening). */
  createMeeting(startedAt, { kind = 'meeting', title = null } = {}) {
    const d = new Date(startedAt);
    const p = (n) => String(n).padStart(2, '0');
    const id = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    const dir = path.join(this.meetingsDir, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ id, kind, startedAt, endedAt: null, title }, null, 2));
    fs.writeFileSync(path.join(dir, 'transcript.md'), `# ${kind === 'chat' ? 'Conversation' : 'Transcript'} — ${d.toLocaleString()}\n\n`);
    return { id, dir, startedAt, kind, title };
  }

  /** Written as it happens, so a crash never loses the conversation. */
  appendLine(meeting, line) {
    const who = line.source === 'me' ? 'Me' : 'Them';
    fs.appendFileSync(path.join(meeting.dir, 'transcript.md'), `**${who}** \`${clock(line.t)}\` ${line.text}\n\n`);
  }

  appendAnswer(meeting, { title, text }) {
    fs.appendFileSync(path.join(meeting.dir, 'transcript.md'), `> **Aside** — ${title}\n>\n${text.split('\n').map((l) => `> ${l}`).join('\n')}\n\n`);
  }

  /** Records where a conversation stands. Safe to call repeatedly as it grows. */
  finishMeeting(meeting, { endedAt, lineCount = 0 }) {
    const file = path.join(meeting.dir, 'meta.json');
    const meta = { ...this._read(file, {}), id: meeting.id, startedAt: meeting.startedAt, endedAt, lineCount };
    fs.writeFileSync(file, JSON.stringify(meta, null, 2));
    return meta;
  }

  /** Stores notes written on request, and takes the conversation's title from their heading. */
  saveSummary(id, summary) {
    const dir = this._meetingDir(id);
    fs.writeFileSync(path.join(dir, 'summary.md'), summary);
    const file = path.join(dir, 'meta.json');
    const meta = this._read(file, { id });
    const heading = (summary.match(/^#\s+(.+)$/m) || [])[1];
    if (heading) meta.title = heading.trim();
    meta.summarized = true;
    fs.writeFileSync(file, JSON.stringify(meta, null, 2));
    return meta;
  }

  discardMeeting(meeting) {
    fs.rmSync(meeting.dir, { recursive: true, force: true });
  }

  _meetingDir(id) {
    if (!/^[\w-]+$/.test(String(id))) throw new Error('Bad meeting id');
    return path.join(this.meetingsDir, id);
  }

  listMeetings() {
    let ids = [];
    try { ids = fs.readdirSync(this.meetingsDir); } catch { /* none yet */ }
    return ids
      .map((id) => this._read(path.join(this.meetingsDir, id, 'meta.json'), null))
      .filter(Boolean)
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  getMeeting(id) {
    const dir = this._meetingDir(id);
    const read = (name) => { try { return fs.readFileSync(path.join(dir, name), 'utf8'); } catch { return ''; } };
    return { meta: this._read(path.join(dir, 'meta.json'), null), summary: read('summary.md'), transcript: read('transcript.md'), dir };
  }

  deleteMeeting(id) {
    fs.rmSync(this._meetingDir(id), { recursive: true, force: true });
  }
}

module.exports = { Store, DEFAULTS };
