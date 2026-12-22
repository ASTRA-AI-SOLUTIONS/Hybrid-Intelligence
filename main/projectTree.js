'use strict';
// A compact outline of a code folder, given to the model so it knows where to look.

const fs = require('fs');
const path = require('path');

const SKIP = new Set([
  'node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'out', 'target', '.next', '.nuxt', '.turbo',
  '.cache', '.venv', 'venv', 'env', '__pycache__', '.idea', '.vscode', 'Pods', 'DerivedData', '.gradle',
  'coverage', 'vendor', '.DS_Store', '.pytest_cache', '.mypy_cache', 'bower_components',
]);

/**
 * Returns an indented outline, breadth-limited so huge repositories stay small.
 * Directories come first, then files; anything over the limits is summarized as "… N more".
 */
function projectTree(root, { maxDepth = 4, maxPerDir = 40, maxLines = 400 } = {}) {
  const out = [];
  let truncated = false;

  function walk(dir, depth) {
    if (out.length >= maxLines) { truncated = true; return; }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries = entries
      .filter((e) => !SKIP.has(e.name) && !(e.name.startsWith('.') && e.name !== '.github' && !e.name.startsWith('.env.example')))
      .sort((a, b) => (b.isDirectory() - a.isDirectory()) || a.name.localeCompare(b.name));
    const shown = entries.slice(0, maxPerDir);
    for (const entry of shown) {
      if (out.length >= maxLines) { truncated = true; return; }
      const pad = '  '.repeat(depth);
      if (entry.isDirectory()) {
        out.push(`${pad}${entry.name}/`);
        if (depth + 1 < maxDepth) walk(path.join(dir, entry.name), depth + 1);
      } else if (entry.isFile()) {
        out.push(`${pad}${entry.name}`);
      }
    }
    if (entries.length > shown.length) out.push(`${'  '.repeat(depth)}… ${entries.length - shown.length} more`);
  }

  walk(root, 0);
  if (truncated) out.push('… (outline cut short; the folder is larger than shown)');
  return out.join('\n');
}

module.exports = { projectTree, SKIP };
