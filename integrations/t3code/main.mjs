import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const BUSY = 75;
const TIMEOUT_MS = 60_000;
const text = (value) => (typeof value === 'string' ? value.trim() : '');

export function messageFor({ prompt, comments, title, artifact }) {
  if (text(prompt)) return prompt;
  const lines = [];
  if (Array.isArray(comments)) {
    for (const comment of comments) {
      const body = text(comment?.text);
      const name = text(comment?.name);
      if (body) lines.push(`- ${name ? name + ': ' : ''}${body}`);
    }
  }
  if (!lines.length) throw new Error('Expected a feedback prompt or comments with text');
  const source = [text(title), text(artifact)].filter(Boolean).join(' · ');
  return [source ? `Artideck feedback on ${source}` : 'Artideck feedback', ...lines].join('\n');
}

// T3 normally queues a busy thread. Retry only when the CLI failed to accept the message.
const transient =
  /\b(?:busy|conflict|409|429|502|503|504|temporarily unavailable|connection refused|timed? ?out|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAGAIN)\b/i;

function cliEnvironment(scope) {
  // Hub versions that don't recognize digits in envPrefix can retain the first thread's values.
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('T3CODE_')) delete env[key];
  }
  if (scope) env.T3CODE_DESKTOP_HOST_SCOPE = scope;
  return env;
}

export function sendFeedback(data) {
  const thread = text(data?.conversation);
  if (!thread || thread.startsWith('-')) throw new Error('Expected a T3 thread id in conversation');
  const message = messageFor(data);
  const context = data.context;
  const cli = text(context?.cli) || 't3';
  const home = text(context?.home);
  const scope = text(context?.hostScope);
  const args = ['thread', 'send'];
  if (home) args.push('--base-dir', home);
  args.push(thread, '-');

  const timeout = Number(process.env.ARTIDECK_T3_TIMEOUT_MS);
  const { status, signal, error, stderr } = spawnSync(cli, args, {
    env: cliEnvironment(scope),
    input: message,
    encoding: 'utf8',
    stdio: ['pipe', 'ignore', 'pipe'],
    timeout: Number.isInteger(timeout) && timeout > 0 ? Math.min(timeout, TIMEOUT_MS) : TIMEOUT_MS,
    killSignal: 'SIGKILL',
    windowsHide: true,
  });
  if (status === 0 && !error) return 0;
  if (error?.code === 'ENOENT') throw new Error(`T3 CLI not found: ${cli}`);
  if (error?.code === 'ETIMEDOUT') {
    console.error('T3 thread send timed out');
    return BUSY;
  }
  const reason =
    text(stderr || error?.message)
      .split(/[\r\n]/)
      .at(-1) || `exit ${signal ?? status}`;
  console.error(`T3 thread send failed: ${reason}`);
  return status === BUSY || transient.test(stderr || error?.code) ? BUSY : 1;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain && process.argv[2] === 'feedback') {
  try {
    process.exitCode = sendFeedback(JSON.parse(readFileSync(0, 'utf8')));
  } catch (error) {
    const message = error instanceof SyntaxError ? 'Invalid Artideck feedback JSON' : error.message;
    console.error(message.replaceAll(/[\r\n]+/g, ' '));
    process.exitCode = 1;
  }
}
