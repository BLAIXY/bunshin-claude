const test = require('node:test');
const assert = require('node:assert');
const { isClaudeAppExe } = require('../src/claude');
const { exeGlob } = require('../src/intercept');

const store = {
  kind: 'msix',
  exe: 'C:\\Program Files\\WindowsApps\\Claude_18.35363.0.0_x64__pzs8sxrjxfjjc\\app\\Claude.exe',
};

test('any installed Store version counts as the Claude app', () => {
  assert.ok(isClaudeAppExe(store, store.exe));
  assert.ok(isClaudeAppExe(store, 'C:\\Program Files\\WindowsApps\\Claude_18.35363.2.0_x64__pzs8sxrjxfjjc\\app\\Claude.exe'),
    'still matches after an update changed the path');
});

test('the Claude Code CLI never counts as the Claude app', () => {
  assert.ok(!isClaudeAppExe(store, 'C:\\Users\\me\\AppData\\Roaming\\Claude-Work\\claude-code\\2.1.299\\abc\\claude.exe'));
  assert.ok(!isClaudeAppExe(store, null));
});

test('the link watcher matches every Store version', () => {
  assert.strictEqual(exeGlob(store), 'C:\\Program Files\\WindowsApps\\Claude_*\\app\\Claude.exe');
  const classic = { kind: 'squirrel', exe: 'C:\\Users\\me\\AppData\\Local\\AnthropicClaude\\claude.exe' };
  assert.strictEqual(exeGlob(classic), classic.exe);
  assert.ok(isClaudeAppExe(classic, classic.exe));
});
