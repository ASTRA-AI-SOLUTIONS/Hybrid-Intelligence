'use strict';
// The live transcript of one meeting, and the logic for deciding when "they" just asked something.

const { EventEmitter } = require('events');
const { looksLikeQuestion, containment, sameUtterance, formatLines, wordCount } = require('./text');

const ECHO_WINDOW_MS = 12_000; // how far back to look for the mic re-hearing the speakers
const SETTLE_MS = 350; // a partial that stops changing for this long is treated as finished

class Session extends EventEmitter {
  constructor({ now = () => Date.now() } = {}) {
    super();
    this.now = now;
    this.startedAt = now();
    this.lines = []; // { t, source: 'them'|'me', text }
    this.partial = { them: '', me: '' };
    this.settleTimer = null;
    this.lastTriggered = '';
  }

  /** Text still being spoken. Fires `question` early if it looks complete and they stop talking. */
  setPartial(source, text) {
    this.partial[source] = text;
    this.emit('partial', { source, text });
    if (source !== 'them') return;
    clearTimeout(this.settleTimer);
    // Only a partial that already ends in a question mark is safe to answer early; anything else may
    // still be mid-sentence, so it waits for the recognizer to settle it.
    if (/\?\s*$/.test(text) && looksLikeQuestion(text)) {
      this.settleTimer = setTimeout(() => this._trigger(text), SETTLE_MS);
    }
  }

  /** A settled piece of speech. Returns the stored line, or null if it was dropped as an echo. */
  addFinal(source, text) {
    this.partial[source] = '';
    if (source === 'them') clearTimeout(this.settleTimer);
    if (source === 'me' && this._isEcho(text)) {
      this.emit('partial', { source, text: '' });
      return null;
    }
    const line = { t: this.now(), source, text };
    this.lines.push(line);
    this.emit('line', line);
    if (source === 'them' && looksLikeQuestion(text)) this._trigger(text);
    return line;
  }

  /** With speakers instead of headphones, the microphone re-hears the other side. Drop those copies. */
  _isEcho(text) {
    if (wordCount(text) < 3) return false;
    const since = this.now() - ECHO_WINDOW_MS;
    const recent = this.lines.filter((l) => l.source === 'them' && l.t >= since).map((l) => l.text);
    if (this.partial.them) recent.push(this.partial.them);
    if (!recent.length) return false;
    return containment(text, recent.join(' ')) >= 0.8;
  }

  _trigger(text) {
    // The early (settled partial) trigger and the final usually carry the same words: fire once.
    // If the settled sentence turned out clearly longer than what was answered early, answer again.
    const grew = wordCount(text) - wordCount(this.lastTriggered) >= 4;
    if (this.lastTriggered && sameUtterance(text, this.lastTriggered) && !grew) return;
    this.lastTriggered = text;
    this.emit('question', { text });
  }

  /**
   * Transcript text an engine has not seen yet, starting at line `fromIndex`.
   * `maxChars` trims from the front (oldest first) for a freshly started engine.
   */
  contextSince(fromIndex, maxChars = 14_000) {
    let text = formatLines(this.lines.slice(fromIndex));
    const speaking = [];
    if (this.partial.them) speaking.push(`Them (still speaking): ${this.partial.them}`);
    if (this.partial.me) speaking.push(`Me (still speaking): ${this.partial.me}`);
    if (speaking.length) text += (text ? '\n' : '') + speaking.join('\n');
    if (text.length > maxChars) {
      text = '[…earlier conversation omitted…]\n' + text.slice(text.length - maxChars);
    }
    return { text, nextIndex: this.lines.length };
  }

  /** Keep whatever was still being spoken when listening stopped. Never triggers an answer. */
  flush() {
    clearTimeout(this.settleTimer);
    for (const source of ['them', 'me']) {
      const text = this.partial[source];
      this.partial[source] = '';
      if (!text) continue;
      if (source === 'me' && this._isEcho(text)) continue;
      const line = { t: this.now(), source, text };
      this.lines.push(line);
      this.emit('line', line);
    }
  }

  fullText() {
    return formatLines(this.lines);
  }

  dispose() {
    clearTimeout(this.settleTimer);
    this.removeAllListeners();
  }
}

module.exports = { Session, SETTLE_MS };
