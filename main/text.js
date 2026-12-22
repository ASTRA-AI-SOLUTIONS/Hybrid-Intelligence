'use strict';
// Small pure helpers for working with transcript text. No Electron imports, so they are unit-testable.

const LEAD_IN = '(?:(?:so|and|but|okay|ok|well|now|alright|right|great|cool|um|uh)[,.]?\\s+)*';
const ASKING = [
  'what', 'why', 'how', 'when', 'where', 'who', 'which', 'whose',
  'can', 'could', 'would', 'will', 'should', 'shall',
  'do', 'does', 'did', 'is', 'are', 'was', 'were', 'have', 'has',
  'tell me', 'tell us', 'explain', 'describe', 'walk me through', 'walk us through',
  'talk me through', 'talk about', 'give me', 'give us', 'share', 'define', 'compare',
  'imagine', 'suppose', "let's say", 'any thoughts', 'any questions', 'thoughts on',
];
const ASK_RE = new RegExp(`^${LEAD_IN}(?:${ASKING.join('|')})\\b`, 'i');

function sentences(text) {
  return String(text).split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
}

function wordCount(text) {
  const t = String(text).trim();
  return t ? t.split(/\s+/).length : 0;
}

/** True when the spoken text is asking for something: a question mark, or a sentence that opens like a question. */
function looksLikeQuestion(text) {
  const t = String(text || '').trim();
  if (wordCount(t) < 3) return false;
  if (t.includes('?')) return true;
  return sentences(t).some((s) => wordCount(s) >= 4 && ASK_RE.test(s));
}

function normalize(text) {
  return String(text || '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}

/** Fraction of the words in `a` that also appear in `b` (0..1). */
function containment(a, b) {
  const wa = normalize(a).split(' ').filter(Boolean);
  if (!wa.length) return 0;
  const wb = new Set(normalize(b).split(' ').filter(Boolean));
  let hit = 0;
  for (const w of wa) if (wb.has(w)) hit += 1;
  return hit / wa.length;
}

/** True when two pieces of text are near-identical, ignoring case and punctuation. */
function sameUtterance(a, b) {
  const na = normalize(a);
  const nb = normalize(b);
  if (!na || !nb) return false;
  if (na === nb || na.includes(nb) || nb.includes(na)) return true;
  return containment(a, b) >= 0.85 && containment(b, a) >= 0.85;
}

const LABEL = { them: 'Them', me: 'Me' };

function formatLines(lines) {
  return lines.map((l) => `${LABEL[l.source] || l.source}: ${l.text}`).join('\n');
}

function clock(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

module.exports = { looksLikeQuestion, normalize, containment, sameUtterance, formatLines, clock, wordCount };
