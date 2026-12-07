// POST /api/launch for each agent, through the real server.mjs and a real tmux on a
// socket dir of its own (TMUX_TMPDIR), with fake `claude` and `opencode` binaries
// that record the arguments they were started with. Nothing here touches the user's
// tmux server, the live service, a real agent or a provider.
//
// The server runs with HOME and PATH of its own, so the agents' install locations
// (~/.local/bin/claude, ~/.opencode/bin/opencode) are scratch paths the test fills.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, mkdir, writeFile, readFile, rm, chmod, rename } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startServer, baseConfig, waitFor, missingTools } from './harness.mjs';

const execFileP = promisify(execFile);
const missing = await missingTools(['tmux']);
const skip = missing.length ? `missing: ${missing.join(', ')}` : false;

const OPENCODE_MODE = { id: 'opencode', agent: 'opencode', label: 'OpenCode', subtitle: 'last-used model', args: [] };
// Quotes, a newline and shell syntax: the prompt must arrive as one verbatim argument.
const PROMPT = 'it\'s a "test" with $HOME and `uname`\nsecond line';

test('each agent starts with its own command line', { skip }, async (t) => {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'claude-launcher-launch-test-'));
  const home = path.join(scratch, 'home');
  const bin = path.join(scratch, 'bin');
  const record = path.join(scratch, 'record');
  const tmuxDir = path.join(scratch, 'tmux');
  for (const d of [home, bin, record]) await mkdir(d, { recursive: true });
  await mkdir(tmuxDir, { mode: 0o700 });

  // tmux calls of the test itself: never $TMUX, always the scratch socket dir.
  const { TMUX: _real, TMUX_PANE: _pane, ...env } = process.env;
  const tmux = (...args) => execFileP('tmux', args, { env: { ...env, TMUX_TMPDIR: tmuxDir }, timeout: 4000 });

  const server = await startServer({
    config: {
      ...baseConfig(),
      modes: [
        ...baseConfig().modes,
        OPENCODE_MODE,
        { id: 'typo', agent: 'nope', label: 'Typo', args: [] },
      ],
    },
    env: {
      HOME: home,
      PATH: `${bin}:/usr/bin:/bin`,
      SHELL: '/bin/sh',
      TMUX_TMPDIR: tmuxDir,
      INVOCATION_ID: '', // no systemd-run scope: the tmux server stays this test's to kill
    },
  });
  t.after(async () => {
    await tmux('kill-server').catch(() => {});
    await server.stop();
    await rm(scratch, { recursive: true, force: true });
  });
  const work = path.join(server.dir, 'work');
  await mkdir(work);

  // Records its name and arguments (NUL-separated), then idles like a real agent.
  const fake = async (file) => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `#!/bin/sh\nprintf '%s\\0' "$(basename "$0")" "$@" > '${record}/.tmp' && mv '${record}/.tmp' '${record}/argv'\nexec sleep 600\n`);
    await chmod(file, 0o755);
  };
  await fake(path.join(bin, 'claude'));
  await fake(path.join(bin, 'opencode'));

  const launch = async (body) => {
    await rm(path.join(record, 'argv'), { force: true });
    const r = await fetch(server.base + '/api/launch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dir: work, ...body }),
    });
    const json = await r.json();
    if (r.status !== 200) return { status: r.status, json };
    const raw = await waitFor(() => readFile(path.join(record, 'argv'), 'utf8').catch(() => ''), { timeout: 5000 });
    assert.ok(raw, `the fake agent never ran: ${JSON.stringify(json)}\n${server.log}`);
    return { status: r.status, json, argv: raw.split('\0').slice(0, -1) };
  };

  await t.test('/api/config lists the agents and tags each mode', async () => {
    const c = await (await fetch(server.base + '/api/config')).json();
    assert.deepEqual(c.agents, [
      { id: 'claude', label: 'Claude', models: true },
      { id: 'opencode', label: 'OpenCode', models: false },
    ]);
    assert.deepEqual(c.modes.map((m) => [m.id, m.agent]), [['normal', 'claude'], ['ultracode', 'claude'], ['opencode', 'opencode']]);
    assert.match(server.log, /mode "typo" names an unknown agent "nope"/);
  });

  await t.test('claude: model, Remote Control and the prompt as its last argument', async () => {
    const r = await launch({ name: 'cl', mode: 'normal', model: 'fable', prompt: PROMPT });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.argv, ['claude', '--model', 'fable', '--remote-control', 'cl', PROMPT]);
    assert.equal(r.json.agent, 'claude');
    assert.equal(r.json.model, 'fable');
    assert.equal(r.json.remoteControl, true);
    assert.match(r.json.command, /^claude /); // found on PATH: the bare name
  });

  await t.test('opencode: --prompt only, and a model sent anyway is ignored', async () => {
    const r = await launch({ name: 'oc', mode: 'opencode', model: 'opus', prompt: PROMPT });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.argv, ['opencode', '--prompt', PROMPT]);
    assert.equal(r.json.agent, 'opencode');
    assert.equal(r.json.label, 'OpenCode');
    assert.equal(r.json.model, null);
    assert.equal(r.json.remoteControl, false);
    assert.match(r.json.command, /^opencode /);
  });

  await t.test('opencode without a prompt starts with no arguments', async () => {
    const r = await launch({ name: 'oc-bare', mode: 'opencode' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.argv, ['opencode']);
  });

  await t.test('sessions name the agent they were launched with', async () => {
    await tmux('new-session', '-d', '-s', 'by-hand', '-c', work, 'sleep 600');
    const { sessions } = await (await fetch(server.base + '/api/sessions')).json();
    const agentOf = (name) => (sessions.find((s) => s.name === name) || {}).agent;
    assert.equal(agentOf('cl'), 'claude', JSON.stringify(sessions));
    assert.equal(agentOf('oc'), 'opencode');
    assert.equal(agentOf('by-hand'), null); // not started here
  });

  await t.test('opencode off PATH is found where its installer puts it', async () => {
    const installed = path.join(home, '.opencode', 'bin', 'opencode');
    await mkdir(path.dirname(installed), { recursive: true });
    await rename(path.join(bin, 'opencode'), installed);
    const r = await launch({ name: 'oc-home', mode: 'opencode', prompt: 'hi' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.deepEqual(r.argv, ['opencode', '--prompt', 'hi']);
    assert.ok(r.json.command.startsWith(installed + ' '), r.json.command);
    await rm(installed);
  });

  await t.test('a missing agent is refused before tmux is touched', async () => {
    const before = (await tmux('list-sessions', '-F', '#{session_name}')).stdout.split('\n').filter(Boolean);
    const r = await launch({ name: 'oc-gone', mode: 'opencode' });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'opencode not found on PATH or in ~/.opencode/bin/opencode');
    const after = (await tmux('list-sessions', '-F', '#{session_name}')).stdout.split('\n').filter(Boolean);
    assert.deepEqual(after, before);
  });

  await t.test('an unknown mode is refused, not swapped for the first one', async () => {
    for (const mode of ['nonexistent', 'typo']) {
      const r = await launch({ name: 'x', mode });
      assert.equal(r.status, 400, mode);
      assert.equal(r.json.error, `unknown mode: ${mode}`);
    }
  });

  await t.test('no mode starts the first one', async () => {
    const r = await launch({ name: 'first' });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.mode, 'normal');
    assert.equal(r.argv[0], 'claude');
  });

});
