# T3 Code

Artideck can send a comment, a submitted choice or question, or a verify verdict
back to the T3 Code thread that opened the artifact. The same plugin works with
Claude, Codex, Antigravity, Pi and other providers that inherit the thread environment.
It needs no provider hooks, MCP panel or Cloud account.

## Install

Use Node.js 20.12 or newer, Artideck 2.3.6 or newer and a T3 Code installation
with `t3 thread send`. Open a regular terminal outside the provider session.
Run these commands from the root of this checkout on the agent's machine.

```bash
npx artideck install --mode artifacts --harness none
adeck integration add ./integrations/t3code
adeck integration list
```

Follow the installer's PATH instructions if needed. Look for `t3code` and
`T3 Code` in the list. The installer with `none` installs only the CLI.
The integration adds feedback delivery. For providers that discover
[`~/.agents/skills`](install.md), you can also install the artifact skills
without provider hooks using `adeck install --mode artifacts --harness agents --plugin-source .`
from this checkout.
`add` copies the plugin, so repeat it after updating this checkout.
Use `adeck integration remove t3code` to disconnect it.

### Moving from provider hooks

Existing provider plugins can still start watchers independently. Run
`adeck doctor` and remove only the targets you previously installed for this
purpose. For example, to keep the CLI and remove two installer-managed plugins:

```bash
adeck uninstall --harness claude-code,codex
```

Other target names include `agy`, `pi` and `omp`. For a manual install, disable
or uninstall the Artideck plugin in the provider's plugin manager, including any
old `ryugi` or `ryugi-artifacts` entry. Remove only Artideck entries from any
hand-written hook configuration. This also affects standalone sessions using the
same provider configuration. Close old sessions and start a fresh T3 thread.

## Bind an artifact

Run `start` or `check` **inside the intended T3 thread**. Opening the library in a
separate terminal doesn't identify the thread. For example, in a project with an
existing `document/plan` and a running server, have the agent run:

```bash
node /path/to/artideck/skills/artifacts/app/ryugi.cjs check --artifact document/plan
```

The launcher in this checkout keeps `T3CODE_*` and skips hook installation,
preparation and subscription when `T3CODE_THREAD_ID` is set. An explicit
`--ryugi-session` selects the provider hook instead. Outside T3 Code the usual
provider behavior applies.

The standalone npm CLI has its own provider detection. If calling it directly
from a provider that sets session IDs, omit those IDs for that command to keep
it hook-free. For example, on macOS or Linux:

```bash
env -u CODEX_THREAD_ID -u CODEX_SESSION_ID -u CLAUDE_CODE_SESSION_ID \
  -u PI_SESSION_ID -u ANTIGRAVITY_CONVERSATION_ID \
  adeck check --artifact document/plan
```

Add a comment in the viewer. Check that the originating thread receives it
once. Try submitting a choice or answering a question too. An unsubmitted
selection stays in the viewer.

## Delivery

Artideck records `T3CODE_THREAD_ID` as the conversation and saves three optional
values for the later [feedback event](integrations.md#the-events). The callback
uses `T3CODE_CLI_PATH` (default `t3` on PATH), passes `T3CODE_HOME` as
`--base-dir` when present and restores `T3CODE_DESKTOP_HOST_SCOPE` for the child.
The manifest uses the native `T3CODE_` prefix, which includes a digit outside
the documented prefix syntax. Artideck 2.3.18 accepts the plugin but can pass
along the first thread's variables. The plugin
clears inherited `T3CODE_*` values before applying the saved context.
It pipes the exact prompt to `t3 thread send [--base-dir <home>] <thread-id> -`.
T3 chooses the provider and can queue the next turn. An accepted send exits
successfully without waiting for the agent's reply.

The plugin ignores other events. A timeout after 60 seconds or a transient
failure returns 75. Artideck retries every 15 seconds for up to 30 minutes.
For a permanent error, check the reason on the artifact, fix the CLI path or
thread binding and submit again.

### Self-hosted Cloud (Scheme A)

Set `RYUGI_CLOUD_ORIGIN` consistently in the environment that starts the hub
and in the T3 agent environment before running Artideck commands. For example:

```bash
export RYUGI_CLOUD_ORIGIN=https://artideck.example.org
```

Use your deployment's origin for sign-in, publishing and sync. Changing the
origin can replace the [running server](artifacts-cli.md#one-server-for-the-machine).
Keep the local server and T3 Code available. Synced feedback follows the same
local delivery path. The plugin needs no Cloud credentials or public T3 endpoint.

## Smoke test

From this checkout, run the isolated tests with a fake CLI:

```bash
node --test tests/t3code/*.mjs
```

To test a real send, replace `YOUR_TEST_THREAD_ID` with a disposable thread ID
on the default T3 installation. This sends one message and can start a turn.

```bash
node integrations/t3code/main.mjs feedback <<'JSON'
{"conversation":"YOUR_TEST_THREAD_ID","context":{},"project":"/tmp/demo","artifact":"document/plan","title":"Plan","comments":[],"prompt":"Artideck smoke test. Reply OK."}
JSON
```

Success is silent. For a non-default T3 installation, supply `cli`, `home`
and `hostScope` in `context` as needed.
