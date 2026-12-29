import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { messageFor } from '../../integrations/t3code/main.mjs';

const plugin = new URL('../../integrations/t3code/', import.meta.url);
const manifest = JSON.parse(readFileSync(new URL('integration.json', plugin), 'utf8'));
const feedback = { conversation: 'thread:one', prompt: '  Try "α"\n雪 🚀 $HOME \'ok\'\n' };

test('T3 Code declares a versioned, feedback-only Artideck integration', () => {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.manifest, 1);
  assert.match(manifest.name, /^[a-z][a-z0-9-]{0,39}$/);
  assert.equal(manifest.name, 't3code');
  assert.equal(manifest.label, 'T3 Code');
  assert.equal(manifest.version, pkg.version);
  assert.deepEqual(manifest.command, ['node', 'main.mjs']);
  assert.equal(manifest.panel, undefined);
  const { id, context, envPrefix, turn } = manifest.conversation;
  assert.equal(id, 'T3CODE_THREAD_ID');
  assert.equal(turn, undefined);
  // The native prefix includes a digit. The callback also clears inherited values.
  assert.equal(envPrefix, 'T3CODE_');
  assert.ok(Object.keys(context).length <= 16);
  assert.deepEqual(context, {
    cli: 'T3CODE_CLI_PATH',
    home: 'T3CODE_HOME',
    hostScope: 'T3CODE_DESKTOP_HOST_SCOPE',
  });
  for (const name of [id, ...Object.values(context)]) {
    assert.match(name, /^[A-Z_][A-Z0-9_]*$/);
    assert.ok(name.startsWith(envPrefix));
  }
});

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'adeck-t3-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cli = join(cwd, 'custom t3');
  const output = join(cwd, 'sent.json');
  copyFileSync(new URL('main.mjs', plugin), join(cwd, 'main.mjs'));
  symlinkSync(process.execPath, join(cwd, 'node'));
  writeFileSync(
    cli,
    `#!/usr/bin/env node
const fs = require('node:fs');
const { MOCK_ERROR, MOCK_STATUS, MOCK_HANG, T3CODE_DESKTOP_HOST_SCOPE: scope } = process.env;
const message = fs.readFileSync(0, 'utf8');
const leaked = Object.keys(process.env).filter(name => name.startsWith('T3CODE_') && name !== 'T3CODE_DESKTOP_HOST_SCOPE');
if (leaked.length) throw new Error('Inherited T3 environment: ' + leaked.join(', '));
fs.writeFileSync('sent.json', JSON.stringify({args: process.argv.slice(2), message, scope}));
if (MOCK_HANG) setInterval(() => {}, 1000);
if (MOCK_ERROR) console.error(MOCK_ERROR);
console.log('T3 CLI output');
process.exitCode = Number(MOCK_STATUS || 0);
`,
    { mode: 0o755 },
  );
  symlinkSync(cli, join(cwd, 't3'));
  return {
    cli,
    cwd,
    sent: () => (existsSync(output) ? JSON.parse(readFileSync(output, 'utf8')) : null),
    run(input, status, env = {}, event = 'feedback') {
      const result = spawnSync(process.execPath, [manifest.command[1], event], {
        cwd,
        env: { HOME: cwd, PATH: cwd, ...env },
        input: typeof input === 'string' ? input : JSON.stringify(input),
        encoding: 'utf8',
        timeout: 5000,
      });
      assert.ifError(result.error);
      assert.equal(result.status, status, result.stderr);
      assert.equal(result.stdout, '');
      if (status === 0) assert.equal(result.stderr, '');
      else assert.match(result.stderr, /^[^\r\n]+\n$/);
      return result.stderr;
    },
  };
}

test('thread send receives the exact prompt on stdin and no provider id', (t) => {
  const f = fixture(t);
  f.run({ ...feedback, context: { cli: ' ' }, comments: [{ text: 'ignored' }] }, 0);
  assert.deepEqual(f.sent(), {
    args: ['thread', 'send', feedback.conversation, '-'],
    message: feedback.prompt,
  });
});

test('uses the captured executable, home and desktop scope', (t) => {
  const f = fixture(t);
  const context = { cli: f.cli, home: '/some path', hostScope: 'desktop-1' };
  rmSync(join(f.cwd, 't3'));
  f.run({ ...feedback, context }, 0);
  assert.deepEqual(f.sent(), {
    args: ['thread', 'send', '--base-dir', context.home, feedback.conversation, '-'],
    message: feedback.prompt,
    scope: context.hostScope,
  });
});

test('never passes another thread’s environment from the hub to t3', (t) => {
  const f = fixture(t);
  f.run(feedback, 0, {
    T3CODE_THREAD_ID: 'stale',
    T3CODE_CLI_PATH: 'other-t3',
    T3CODE_HOME: '/other/home',
    T3CODE_DESKTOP_HOST_SCOPE: 'other-desktop',
  });
  assert.equal(f.sent().scope, undefined);
});

test('comments supply readable feedback when the prompt is blank', (t) => {
  const f = fixture(t);
  f.run(
    {
      conversation: 'two',
      prompt: ' ',
      title: 'Plan',
      artifact: 'document/plan',
      comments: [{ name: 'Jo', text: 'First' }, { text: 'Next' }, {}],
    },
    0,
  );
  assert.match(f.sent().message, /Plan.*document\/plan.*Jo: First.*Next/s);
});

test('submitted answers and verdicts only need the supplied prompt', () => {
  for (const prompt of ['Choice q1 → b', 'Ask q2 → daily', 'Verify c1 → rejected']) {
    assert.equal(messageFor({ prompt, comments: [] }), prompt);
  }
  assert.equal(
    messageFor({ comments: [{ text: 'Adjust spacing' }] }),
    'Artideck feedback\n- Adjust spacing',
  );
});

test('waiting, settled, checked and future events have no side effects or state', (t) => {
  const f = fixture(t);
  for (const event of ['waiting', 'settled', 'checked', 'future']) f.run(feedback, 0, {}, event);
  assert.equal(f.sent(), null);
});

test('reports transient CLI errors as retryable', (t) => {
  const f = fixture(t);
  for (const error of [
    'connect ECONNREFUSED',
    'Connection refused',
    'Thread busy',
    '409 Conflict',
    'temporarily unavailable',
    'request timed out',
  ]) {
    f.run(feedback, 75, { MOCK_ERROR: error, MOCK_STATUS: '1' });
  }
  f.run(feedback, 75, { MOCK_STATUS: '75' });
});

test('kills a stalled CLI before the hub deadline and asks for retry', (t) => {
  const f = fixture(t);
  assert.match(
    f.run(feedback, 75, { MOCK_HANG: '1', ARTIDECK_T3_TIMEOUT_MS: '300' }),
    /timed out/i,
  );
});

test('rejects malformed data without sending a message', (t) => {
  const f = fixture(t);
  assert.match(f.run('{', 1), /JSON/);
  for (const conversation of [undefined, ' ', 1, '--help']) {
    assert.match(f.run({ ...feedback, conversation }, 1), /thread|conversation/i);
  }
  assert.match(f.run({ conversation: 'one', comments: [{ text: '  ' }] }, 1), /prompt|comments/i);
  assert.equal(f.sent(), null);
});

test('permanent failures give the artifact one actionable line', (t) => {
  const f = fixture(t);
  assert.match(
    f.run({ ...feedback, context: { cli: join(f.cwd, 'missing') } }, 1),
    /not found|ENOENT/i,
  );
  const error = f.run(feedback, 1, {
    MOCK_ERROR: 'diagnostics\nInvalid thread id',
    MOCK_STATUS: '2',
  });
  assert.match(error, /Invalid thread id\n$/);
});
