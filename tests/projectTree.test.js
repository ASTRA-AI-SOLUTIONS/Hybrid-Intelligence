'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { projectTree } = require('../main/projectTree');

test('outline lists code, skips dependencies and hidden files, and respects limits', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aside-tree-'));
  fs.mkdirSync(path.join(root, 'src/deep/deeper'), { recursive: true });
  fs.mkdirSync(path.join(root, 'node_modules/pkg'), { recursive: true });
  fs.mkdirSync(path.join(root, '.git'));
  fs.writeFileSync(path.join(root, 'README.md'), '');
  fs.writeFileSync(path.join(root, '.env'), 'SECRET=1');
  fs.writeFileSync(path.join(root, 'src/index.js'), '');
  fs.writeFileSync(path.join(root, 'src/deep/deeper/x.js'), '');
  fs.writeFileSync(path.join(root, 'node_modules/pkg/index.js'), '');
  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(root, 'src', `f${i}.js`), '');

  assert.equal(projectTree(root), 'src/\n  deep/\n    deeper/\n      x.js\n  f0.js\n  f1.js\n  f2.js\n  f3.js\n  f4.js\n  index.js\nREADME.md');
  assert.match(projectTree(root, { maxPerDir: 3 }), /… 4 more/);
  assert.doesNotMatch(projectTree(root, { maxDepth: 2 }), /deeper/);
  fs.rmSync(root, { recursive: true, force: true });
});
