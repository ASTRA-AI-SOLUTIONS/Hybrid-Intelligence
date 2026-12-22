'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { looksLikeQuestion, containment, sameUtterance, formatLines } = require('../main/text');

test('question marks and question openers count as questions', () => {
  assert.equal(looksLikeQuestion('So, can you walk me through your last project?'), true);
  assert.equal(looksLikeQuestion('Tell me about a time you disagreed with your manager'), true);
  assert.equal(looksLikeQuestion('Okay, how would you design a rate limiter'), true);
  assert.equal(looksLikeQuestion('That sounds good. What trade-offs did you consider'), true);
});

test('statements and fragments are not questions', () => {
  assert.equal(looksLikeQuestion('Thanks for joining today.'), false);
  assert.equal(looksLikeQuestion('We agreed to ship the beta on Friday.'), false);
  assert.equal(looksLikeQuestion('What?'), false, 'too short to answer');
  assert.equal(looksLikeQuestion('Is it'), false);
  assert.equal(looksLikeQuestion(''), false);
});

test('containment and sameUtterance ignore case and punctuation', () => {
  assert.equal(containment('the quick brown fox', 'A quick, brown FOX ran past the dog'), 1);
  assert.equal(containment('totally different words', 'the quick brown fox'), 0);
  assert.equal(sameUtterance('How do you handle retries?', 'how do you handle retries'), true);
  assert.equal(sameUtterance('How do you handle retries?', 'What is your favourite database?'), false);
});

test('formatLines labels each side', () => {
  assert.equal(formatLines([{ source: 'them', text: 'Hi' }, { source: 'me', text: 'Hello' }]), 'Them: Hi\nMe: Hello');
});
