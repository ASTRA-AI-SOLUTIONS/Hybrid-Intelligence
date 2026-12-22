'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Session, SETTLE_MS } = require('../main/session');

function collect(session) {
  const questions = [];
  session.on('question', (q) => questions.push(q.text));
  return questions;
}

test('a settled question from them triggers exactly once', () => {
  const s = new Session();
  const questions = collect(s);
  s.addFinal('them', 'Thanks for joining.');
  s.addFinal('them', 'How would you scale this service?');
  s.addFinal('me', 'How would I scale it, good question');
  assert.deepEqual(questions, ['How would you scale this service?']);
  s.dispose();
});

test('my own questions never trigger an answer', () => {
  const s = new Session();
  const questions = collect(s);
  s.addFinal('me', 'Could you tell me more about the team?');
  assert.deepEqual(questions, []);
  s.dispose();
});

test('a partial ending in a question mark triggers early, and its final does not trigger again', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = new Session();
  const questions = collect(s);
  s.setPartial('them', 'So how would you explain the');
  t.mock.timers.tick(SETTLE_MS + 50);
  assert.deepEqual(questions, [], 'mid-sentence partial must wait');
  s.setPartial('them', 'So how would you explain the difference between a process and a thread?');
  t.mock.timers.tick(SETTLE_MS - 100);
  assert.deepEqual(questions, [], 'not settled yet');
  t.mock.timers.tick(200);
  assert.equal(questions.length, 1);
  s.addFinal('them', 'So, how would you explain the difference between a process and a thread?');
  assert.equal(questions.length, 1);
  s.dispose();
});

test('a final that grew well past the early trigger is answered again', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const s = new Session();
  const questions = collect(s);
  s.setPartial('them', 'Can you describe your approach?');
  t.mock.timers.tick(SETTLE_MS + 10);
  s.addFinal('them', 'Can you describe your approach to testing payment flows across several regions?');
  assert.equal(questions.length, 2);
  s.dispose();
});

test('microphone echo of the other side is dropped', () => {
  let now = 1000;
  const s = new Session({ now: () => now });
  s.addFinal('them', 'We should move the launch to next Tuesday because of the holiday.');
  now += 1500;
  assert.equal(s.addFinal('me', 'we should move the launch to next Tuesday because of the holiday'), null);
  assert.notEqual(s.addFinal('me', 'Tuesday works for me, I will tell the design team.'), null);
  now += 60_000;
  assert.notEqual(s.addFinal('me', 'We should move the launch to next Tuesday because of the holiday.'), null, 'old lines are not echoes');
  s.dispose();
});

test('contextSince returns only unseen lines plus what is being spoken', () => {
  const s = new Session();
  s.addFinal('them', 'First point.');
  s.addFinal('me', 'Agreed.');
  const first = s.contextSince(0);
  assert.equal(first.text, 'Them: First point.\nMe: Agreed.');
  s.addFinal('them', 'Second point.');
  s.setPartial('them', 'And another');
  const next = s.contextSince(first.nextIndex);
  assert.equal(next.text, 'Them: Second point.\nThem (still speaking): And another');
  assert.equal(next.nextIndex, 3);
  s.dispose();
});

test('flush keeps the sentence in progress without triggering', () => {
  const s = new Session();
  const questions = collect(s);
  s.setPartial('them', 'What do you think about');
  s.flush();
  assert.equal(s.fullText(), 'Them: What do you think about');
  assert.deepEqual(questions, []);
  s.dispose();
});
