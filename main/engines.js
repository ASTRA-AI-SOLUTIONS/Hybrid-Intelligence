'use strict';
// Answer engines. Each one keeps a command-line tool running in the background and talks to it over
// stdin/stdout, so answers start in under a second instead of paying start-up time on every question.
//
//   ClaudeEngine       -> the `claude` tool (your Claude subscription sign-in)
//   AntigravityEngine  -> the `agy` tool (your Antigravity sign-in)
//
// Neither engine reads or copies any login token: the tools authenticate themselves.

const { spawn, execFile } = require('child_process');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = os.homedir();
const EXTRA_PATH = [
  path.join(HOME, '.local/bin'), path.join(HOME, '.gemini/bin'), path.join(HOME, '.claude/local'),
  '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin',
];

const CANDIDATES = {
  claude: [path.join(HOME, '.local/bin/claude'), path.join(HOME, '.claude/local/claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude'],
  agy: [path.join(HOME, '.gemini/bin/agy'), '/opt/homebrew/bin/agy', '/usr/local/bin/agy'],
};

const SILENCE_LIMIT_MS = 90_000;
const found = {};

/** Absolute path of a tool, or null. Apps opened from Finder get a bare PATH, so look in the usual places. */
function findBinary(name) {
  if (name in found) return found[name];
  const dirs = [...(process.env.PATH || '').split(':'), ...EXTRA_PATH].filter(Boolean);
  const places = [...(CANDIDATES[name] || []), ...dirs.map((d) => path.join(d, name))];
  for (const p of places) {
    try {
      fs.accessSync(p, fs.constants.X_OK);
      found[name] = p;
      return p;
    } catch { /* keep looking */ }
  }
  found[name] = null;
  return null;
}

function childEnv() {
  const env = { ...process.env };
  // Use the subscription sign-in, never a metered API key that happens to be in the environment.
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  delete env.GEMINI_API_KEY;
  delete env.GOOGLE_API_KEY;
  delete env.ELECTRON_RUN_AS_NODE;
  env.PATH = [...new Set([...(env.PATH || '').split(':'), ...EXTRA_PATH])].filter(Boolean).join(':');
  return env;
}

class Engine extends EventEmitter {
  /**
   * @param {object} opts
   * @param {string} opts.model         model name understood by the tool
   * @param {string} opts.systemPrompt
   * @param {string|null} opts.folder   code folder the model may read, or null
   * @param {string} opts.workDir       neutral working directory when no folder is attached
   */
  constructor(opts) {
    super();
    this.opts = opts;
    this.proc = null;
    this.queue = [];
    this.current = null;
    this.buffer = '';
    this.stderrTail = '';
    this.sentIndex = 0; // transcript lines this process has already been given
    this.fresh = true; // no turn sent to this process yet
    this.stopped = false;
    this.watchdog = null;
  }

  /** True when this turn is running or waiting on this engine. */
  has(id) {
    return Boolean((this.current && this.current.id === id) || this.queue.some((t) => t.id === id));
  }

  /** A turn that produces nothing for this long is treated as failed, so no answer can hang forever. */
  _watch() {
    clearTimeout(this.watchdog);
    if (!this.current) return;
    this.watchdog = setTimeout(() => {
      if (!this.current) return;
      const turn = this.current;
      this.current = null;
      this._kill();
      this.emit('done', { id: turn.id, text: turn.text, error: `${this.label} did not respond. Try again.` });
      this._pump();
    }, SILENCE_LIMIT_MS);
  }

  get busy() {
    return Boolean(this.current) || this.queue.length > 0;
  }

  /** Extra environment variables for the tool. */
  extraEnv() { return {}; }

  /** Start the background process now so the first question does not wait for it. */
  warm() {
    if (!this.proc && !this.stopped) this._spawn();
  }

  /** Queue a turn. `content` is an array of { type: 'text', text } and { type: 'image', path, mediaType, data }. */
  ask(id, content) {
    this.queue.push({ id, content, text: '' });
    this._pump();
  }

  /** Drop everything in flight. The process is restarted on the next question. */
  cancel() {
    const dropped = [this.current, ...this.queue].filter(Boolean);
    this.queue = [];
    this.current = null;
    clearTimeout(this.watchdog);
    this._kill();
    for (const turn of dropped) this.emit('done', { id: turn.id, text: turn.text, cancelled: true });
  }

  /** Shut down for good. Anything still in flight is reported as cancelled first, so no card is left waiting. */
  stop() {
    this.stopped = true;
    this.cancel();
  }

  _kill() {
    const proc = this.proc;
    this.proc = null;
    this.sentIndex = 0;
    this.fresh = true;
    this.buffer = '';
    if (proc) {
      proc.removeAllListeners();
      proc.stdout.removeAllListeners();
      proc.stderr.removeAllListeners();
      try { proc.stdin.end(); } catch { /* already closed */ }
      try { proc.kill('SIGTERM'); } catch { /* already gone */ }
    }
  }

  _spawn() {
    const bin = findBinary(this.binaryName);
    if (!bin) {
      this._failAll(`The "${this.binaryName}" command was not found. ${this.installHint}`);
      return;
    }
    const cwd = this.opts.folder || this.opts.workDir;
    const proc = spawn(bin, this.args(), { cwd, env: { ...childEnv(), ...this.extraEnv() }, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = proc;
    this.buffer = '';
    this.stderrTail = '';
    proc.stdin.on('error', () => {});
    proc.stdout.on('data', (chunk) => this._onData(chunk));
    proc.stderr.on('data', (chunk) => { this.stderrTail = (this.stderrTail + chunk).slice(-1500); });
    proc.on('error', (err) => this._onExit(err.message));
    proc.on('exit', (code) => this._onExit(code === 0 ? null : `exited with code ${code}`));
  }

  _onData(chunk) {
    this.buffer += chunk;
    let nl;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      try { this.onMessage(message); } catch (err) { this.emit('log', `engine message error: ${err.message}`); }
    }
  }

  _onExit(reason) {
    this.proc = null;
    this.sentIndex = 0;
    this.fresh = true;
    if (this.current) {
      const detail = this.stderrTail.trim().split('\n').filter(Boolean).pop();
      this._finish(`${this.label} stopped unexpectedly${reason ? ` (${reason})` : ''}${detail ? `: ${detail}` : ''}`);
    }
  }

  _failAll(message) {
    const turns = [this.current, ...this.queue].filter(Boolean);
    this.queue = [];
    this.current = null;
    for (const turn of turns) this.emit('done', { id: turn.id, text: '', error: message });
  }

  _pump() {
    if (this.current || !this.queue.length || this.stopped) return;
    if (!this.proc) this._spawn();
    if (!this.proc) return;
    this.current = this.queue.shift();
    try {
      this.proc.stdin.write(JSON.stringify(this.encode(this.current.content)) + '\n');
      this.fresh = false;
      this._watch();
    } catch (err) {
      this._finish(`Could not reach ${this.label}: ${err.message}`);
    }
  }

  _delta(text) {
    if (!this.current || !text) return;
    this.current.text += text;
    this._watch();
    this.emit('delta', { id: this.current.id, text });
  }

  _activity(label) {
    if (!this.current) return;
    this._watch();
    this.emit('activity', { id: this.current.id, label });
  }

  _finish(error, finalText) {
    const turn = this.current;
    if (!turn) return;
    this.current = null;
    clearTimeout(this.watchdog);
    const text = finalText && finalText.length >= turn.text.length ? finalText : turn.text;
    this.emit('done', { id: turn.id, text, error: error || null });
    this._pump();
  }
}

// ---------------------------------------------------------------------------------------------

class ClaudeEngine extends Engine {
  get binaryName() { return 'claude'; }
  get label() { return 'Claude'; }
  get installHint() { return 'Install Claude Code and sign in by running "claude" once in Terminal.'; }

  // Fast mode: no thinking step at all, so the first word comes as soon as the model can write it.
  extraEnv() { return this.opts.fast ? { MAX_THINKING_TOKENS: '0' } : {}; }

  args() {
    const { model, systemPrompt, folder, effort } = this.opts;
    const args = [
      '-p', '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--include-partial-messages', '--verbose',
      '--model', model,
      '--system-prompt', systemPrompt,
      // Start clean: none of the user's Claude Code plugins, hooks, MCP servers or project settings.
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
      '--setting-sources', '',
      '--disable-slash-commands', '--no-session-persistence',
    ];
    if (effort) args.push('--effort', effort);
    if (folder) {
      // Read-only access to the attached code folder, nothing else.
      args.push('--tools', 'Read,Grep,Glob', '--allowedTools', 'Read,Grep,Glob', '--add-dir', folder);
    } else {
      args.push('--tools', '');
    }
    return args;
  }

  encode(content) {
    const blocks = content.map((block) => (block.type === 'image'
      ? { type: 'image', source: { type: 'base64', media_type: block.mediaType, data: block.data } }
      : { type: 'text', text: block.text }));
    return { type: 'user', message: { role: 'user', content: blocks } };
  }

  onMessage(m) {
    if (m.type === 'stream_event') {
      const e = m.event || {};
      if (e.type === 'content_block_delta' && e.delta && e.delta.type === 'text_delta') this._delta(e.delta.text);
      // A new assistant message after tool use: separate it from the text before it.
      else if (e.type === 'message_start' && this.current && this.current.text && !this.current.text.endsWith('\n')) this._delta('\n\n');
    } else if (m.type === 'assistant') {
      for (const block of (m.message && m.message.content) || []) {
        if (block.type !== 'tool_use') continue;
        const input = block.input || {};
        const target = input.file_path || input.pattern || input.path || '';
        const verb = { Read: 'Reading', Grep: 'Searching for', Glob: 'Finding' }[block.name] || block.name;
        this._activity(`${verb} ${this._short(target)}`.trim());
      }
    } else if (m.type === 'result') {
      if (m.is_error) this._finish(this._explain(String(m.result || m.subtype || 'failed')));
      else this._finish(null, typeof m.result === 'string' ? m.result : '');
    }
  }

  _short(target) {
    const folder = this.opts.folder;
    return folder && target.startsWith(folder) ? target.slice(folder.length + 1) : target;
  }

  _explain(text) {
    if (/log ?in|authenticat|oauth|credential|401/i.test(text)) {
      return `Claude is not signed in. Run "claude" in Terminal, sign in, then try again. (${text.slice(0, 160)})`;
    }
    if (/limit|quota|429/i.test(text)) return `Claude usage limit reached: ${text.slice(0, 200)}`;
    return `Claude: ${text.slice(0, 300)}`;
  }
}

// ---------------------------------------------------------------------------------------------

class AntigravityEngine extends Engine {
  get binaryName() { return 'agy'; }
  get label() { return 'Antigravity'; }
  get installHint() { return 'Install the Antigravity command-line tool and sign in by running "agy" once in Terminal.'; }

  args() {
    const { model, folder } = this.opts;
    // --sandbox keeps the agent from running commands; the prompt keeps it read-only.
    const args = ['-p=', '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--model', model, '--disable-slash-commands', '--sandbox'];
    if (folder) args.push('--add-dir', folder);
    return args;
  }

  encode(content) {
    // This tool has no system-prompt option and accepts text only, so the instructions ride on the
    // first turn and images are referenced by file path (already included in the text).
    let text = content.filter((b) => b.type === 'text').map((b) => b.text).join('\n\n');
    if (this.fresh) {
      text = `${this.opts.systemPrompt}\n\nNever create, edit or delete files and never run commands. Reply with the answer only.\n\n---\n\n${text}`;
    }
    return { event: 'user', message: { role: 'user', content: [{ type: 'text', text }] } };
  }

  onMessage(m) {
    if (m.event === 'step_update') {
      const step = m.step_update || {};
      if (step.step_type === 'agent_response') this._delta(step.text_delta || '');
      else if (step.step_type && step.step_type !== 'user_input' && step.state === 'ACTIVE') {
        this._activity(String(step.step_type).replace(/_/g, ' '));
      }
    } else if (m.event === 'result') {
      const r = m.result || {};
      if (r.status === 'SUCCESS') this._finish(null, (r.response || '').trim());
      else this._finish(this._explain(String(r.error || r.status || 'failed')));
    }
  }

  _explain(text) {
    if (/log ?in|authenticat|oauth|credential|401|sign in/i.test(text)) {
      return `Antigravity is not signed in. Run "agy" in Terminal, sign in, then try again. (${text.slice(0, 160)})`;
    }
    return `Antigravity: ${text.slice(0, 300)}`;
  }
}

// ---------------------------------------------------------------------------------------------

// Each Claude model at three thinking levels: low answers soonest, high thinks longest before answering.
const CLAUDE_EFFORTS = ['low', 'medium', 'high'];
const CLAUDE_MODELS = [];
for (const [model, title] of [['haiku', 'Claude Haiku'], ['sonnet', 'Claude Sonnet'], ['opus', 'Claude Opus']]) {
  for (const effort of CLAUDE_EFFORTS) {
    CLAUDE_MODELS.push({
      id: `claude:${model}:${effort}`,
      provider: 'claude',
      model,
      effort,
      name: `${title} (${effort[0].toUpperCase()}${effort.slice(1)})`,
      note: model === 'haiku' && effort === 'low' ? 'fastest' : '',
    });
  }
}

/** Models offered by the Antigravity tool on this account, or [] when it is not installed or signed in. */
function listAntigravityModels() {
  return new Promise((resolve) => {
    const bin = findBinary('agy');
    if (!bin) return resolve([]);
    execFile(bin, ['models'], { env: childEnv(), timeout: 20_000 }, (err, stdout) => {
      if (err) return resolve([]);
      const models = [];
      for (const line of String(stdout).split('\n')) {
        const [model, name] = line.split('\t').map((s) => (s || '').trim());
        if (!model || !name || /\s/.test(model)) continue;
        models.push({ id: `agy:${model}`, provider: 'agy', model, name, note: 'Antigravity' });
      }
      resolve(models);
    });
  });
}

function parseModelId(id) {
  const [provider, ...rest] = String(id || '').split(':');
  if (provider === 'agy' && rest.length) return { provider, model: rest.join(':') };
  if (provider === 'claude' && rest[0]) {
    // "claude:sonnet" (older setting) means low effort.
    const effort = CLAUDE_EFFORTS.includes(rest[1]) ? rest[1] : 'low';
    return { provider, model: rest[0], effort };
  }
  return { provider: 'claude', model: 'haiku', effort: 'low' };
}

/** Antigravity builds the thinking level into the model name: the quickest sibling ends in "-low". */
function fastestAntigravity(model, known = []) {
  const low = model.replace(/-(medium|high|xhigh|max)$/, '-low');
  return low !== model && known.includes(low) ? low : model;
}

/**
 * opts.fast: answer as quickly as the chosen model can. Claude runs at its lowest thinking level with
 * thinking switched off; Antigravity is swapped to the low-thinking version of the same model.
 * opts.knownModels: Antigravity model names available on this account.
 */
function createEngine(modelId, opts) {
  const { provider, model, effort } = parseModelId(modelId);
  if (provider === 'agy') {
    return new AntigravityEngine({ ...opts, model: opts.fast ? fastestAntigravity(model, opts.knownModels) : model });
  }
  return new ClaudeEngine({ ...opts, model, effort: opts.fast ? 'low' : (opts.effort || effort) });
}

/** Ask one question on a throwaway engine and resolve with the full reply. */
function askOnce(modelId, opts, text, { timeoutMs = 180_000 } = {}) {
  return new Promise((resolve, reject) => {
    const engine = createEngine(modelId, opts);
    const timer = setTimeout(() => { engine.stop(); reject(new Error('Timed out waiting for the model.')); }, timeoutMs);
    engine.on('done', ({ text: reply, error }) => {
      clearTimeout(timer);
      engine.stop();
      if (error) reject(new Error(error));
      else resolve(reply);
    });
    engine.ask('once', [{ type: 'text', text }]);
  });
}

module.exports = {
  ClaudeEngine, AntigravityEngine, createEngine, askOnce, parseModelId,
  listAntigravityModels, findBinary, CLAUDE_MODELS, fastestAntigravity,
};
