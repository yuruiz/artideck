import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const thread = {
  T3CODE_THREAD_ID: 'thread:one',
  T3CODE_HOME: '/data/t3 home',
  T3CODE_CLI_PATH: '/bin/t3',
  T3CODE_DESKTOP_HOST_SCOPE: 'desktop',
};

function launch(t, markers, { installed = true, proof } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'adeck-t3-launch-'));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const app = join(root, 'skills/artifacts/app');
  mkdirSync(app, { recursive: true });
  for (const file of ['ryugi.cjs', 'output-bootstrap.cjs'])
    copyFileSync(new URL(`../../skills/artifacts/app/${file}`, import.meta.url), join(app, file));

  // Capture the detached request synchronously so the test never races a background install.
  writeFileSync(
    join(root, 'capture.cjs'),
    `
    const cp = require('node:child_process');
    const spawn = cp.spawn;
    cp.spawn = (file, args, options) => {
      if (args[1] !== 'hook-install') return spawn(file, args, options);
      require('node:fs').appendFileSync('calls', 'hook-install\\n');
      return { unref() {} };
    };
  `,
  );
  writeFileSync(
    join(app, 'cli.cjs'),
    `
    if (process.argv.includes('--version')) {
      console.log(JSON.stringify({schema:'ryugi.cli/v1', command:'version', outcome:'success',
        data:{capabilities:['reviewBundlesV1']}}));
    } else {
      console.log(JSON.stringify(process.env));
    }
  `,
  );
  const hook = join(root, 'mock-hook');
  if (installed)
    writeFileSync(
      hook,
      `#!/bin/sh
echo "$*" >> calls
if [ "$1" = launch-prepare ]; then
  echo '{"host":"codex","session":"provider","agent":"Codex","artifact":"document/plan"}'
else
  cat >/dev/null
fi
`,
      { mode: 0o755 },
    );
  writeFileSync(join(root, 'calls'), '');
  const args = ['--require', './capture.cjs', join(app, 'ryugi.cjs')];
  if (proof) args.push('--ryugi-session', proof);
  const result = spawnSync(process.execPath, [...args, 'start', '--artifact', 'document/plan'], {
    cwd: root,
    env: {
      HOME: root,
      PATH: '/usr/bin:/bin',
      RYUGI_HOOK_BIN: hook,
      RYUGI_WRITER_HOST: 'inherited',
      RYUGI_WRITER_AGENT: 'inherited',
      ...markers,
    },
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(result.status, 0, result.stderr);
  return {
    calls: readFileSync(join(root, 'calls'), 'utf8').split('\n').filter(Boolean),
    env: JSON.parse(result.stdout),
  };
}

for (const name of [
  'CLAUDE_CODE_SESSION_ID',
  'CODEX_THREAD_ID',
  'PI_SESSION_ID',
  'ANTIGRAVITY_CONVERSATION_ID',
]) {
  test(`T3 takes precedence over ${name} with or without a hook binary`, (t) => {
    for (const installed of [true, false]) {
      const { calls, env } = launch(t, { ...thread, [name]: 'provider' }, { installed });
      assert.deepEqual(calls, []);
      for (const [key, value] of Object.entries(thread)) assert.equal(env[key], value);
      assert.equal(env.RYUGI_WRITER_HOST, undefined);
      assert.equal(env.RYUGI_WRITER_AGENT, undefined);
    }
  });
}

test('a T3 thread also skips hook discovery without any provider marker', (t) => {
  assert.deepEqual(launch(t, thread).calls, []);
});

test('a provider outside T3 still prepares, subscribes and requests missing hooks', (t) => {
  const markers = { CLAUDE_CODE_SESSION_ID: 'provider' };
  const { calls, env } = launch(t, markers);
  assert.deepEqual(calls, ['launch-prepare -- start --artifact document/plan', 'subscribe']);
  assert.equal(env.RYUGI_WRITER_HOST, 'codex');
  assert.deepEqual(launch(t, markers, { installed: false }).calls, ['hook-install']);
  assert.deepEqual(launch(t, { ...markers, T3CODE_THREAD_ID: '' }, { installed: false }).calls, [
    'hook-install',
  ]);
});

test('an explicit hook session overrides the inherited T3 conversation', (t) => {
  const id = '29ba4e4a-2224-4457-947d-c39ebcbc846c';
  const proof = `${id}:${id}`;
  const { calls, env } = launch(t, thread, { proof });
  assert.deepEqual(calls, [
    `launch-prepare --ryugi-session ${proof} -- start --artifact document/plan`,
    'subscribe',
  ]);
  assert.equal(env.T3CODE_THREAD_ID, undefined);
  assert.equal(env.RYUGI_WRITER_AGENT, 'Codex');
});
