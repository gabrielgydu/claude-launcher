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
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, chmod, rename } from 'node:fs/promises';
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

  const config = {
    ...baseConfig(),
    modes: [
      ...baseConfig().modes,
      OPENCODE_MODE,
      { id: 'typo', agent: 'nope', label: 'Typo', args: [] },
    ],
  };
  const server = await startServer({
    config,
    env: {
      HOME: home,
      PATH: `${bin}:/usr/bin:/bin`,
      SHELL: '/bin/sh',
      TMUX_TMPDIR: tmuxDir,
      INVOCATION_ID: '', // no systemd-run scope: the tmux server stays this test's to kill
      CLAUDE_LAUNCHER_NAMER_TIMEOUT_MS: '1500',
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
  // Started with -p it is the session namer instead: it counts the call and records
  // its pid, working dir, arguments and stdin, then does what record/namer-reply says:
  // hang, fail the way the real claude does when logged out (the reason in the JSON
  // on stdout, exit 1, nothing on stderr), crash (stderr, exit 2), or print that file.
  const fake = async (file) => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `#!/bin/sh
if [ "$1" = -p ]; then
  echo call >> '${record}/namer-calls'
  echo $$ > '${record}/namer-pid'
  pwd > '${record}/namer-cwd'
  printf '%s\\0' "$@" > '${record}/namer-argv'
  cat > '${record}/namer-stdin'
  case "$(cat '${record}/namer-reply' 2>/dev/null)" in
    hang) exec sleep 600 ;;
    fail) echo '{"type":"result","subtype":"success","is_error":true,"result":"Not logged in · Please run /login"}'; exit 1 ;;
    crash) echo 'boom' >&2; exit 2 ;;
  esac
  cat '${record}/namer-reply'
  exit 0
fi
printf '%s\\0' "$(basename "$0")" "$@" > '${record}/.tmp' && mv '${record}/.tmp' '${record}/argv'
exec sleep 600
`);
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
      // A namer timeout that never fires fails here, not after undici's 5 minutes.
      signal: AbortSignal.timeout(15000),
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

  await t.test('sessions list a window each, with the agent it was launched with', async () => {
    await tmux('new-session', '-d', '-s', 'by-hand', '-c', work, 'sleep 600');
    const { sessions } = await (await fetch(server.base + '/api/sessions')).json();
    const named = (name) => sessions.find((s) => s.name === name) || {};
    assert.equal(named('cl').agent, 'claude', JSON.stringify(sessions));
    assert.equal(named('oc').agent, 'opencode');
    assert.equal(named('cl').session, 'work'); // the directory's session
    assert.match(named('cl').target, /^work:\d+$/);
    const hand = sessions.find((s) => s.session === 'by-hand');
    assert.ok(hand && hand.name, JSON.stringify(sessions)); // no launch name: the window's own
    assert.equal(hand.agent, null); // not started here
  });

  // The tmux side of a launch: the session, its start directory, a window's options.
  const sessionPath = async (session) => (await tmux('display', '-p', '-t', `=${session}:`, '#{session_path}')).stdout.trim();
  const windowsOf = async (session) => (await tmux('list-windows', '-t', `=${session}`, '-F', '#{window_id}')).stdout.split('\n').filter(Boolean);
  const windowOption = async (target, option) => (await tmux('show-options', '-wqv', '-t', '=' + target, option)).stdout.trim();

  await t.test('launches in one directory open a window each in its session', async () => {
    const before = (await windowsOf('work')).length;
    const a = await launch({ name: 'win-a', mode: 'normal' });
    const b = await launch({ name: 'win-b', mode: 'opencode' });
    assert.equal(a.status, 200, JSON.stringify(a.json));
    assert.equal(b.status, 200, JSON.stringify(b.json));
    // 'work', not 'by-hand', which starts in the same directory: the sessionizer's name wins.
    assert.match(a.json.target, /^work:\d+$/);
    assert.match(b.json.target, /^work:\d+$/);
    assert.notEqual(a.json.target, b.json.target);
    assert.equal((await windowsOf('work')).length, before + 2);
    assert.equal(await windowOption(a.json.target, '@claude-launcher-name'), 'win-a');
    assert.equal(await windowOption(a.json.target, '@claude-launcher-agent'), 'claude');
    assert.equal(await windowOption(b.json.target, '@claude-launcher-name'), 'win-b');
    assert.equal(await windowOption(b.json.target, '@claude-launcher-agent'), 'opencode');
  });

  await t.test('another directory gets a session of its own, named like the sessionizer names it', async () => {
    const other = path.join(server.dir, 'my.project');
    await mkdir(other);
    const r = await launch({ name: 'elsewhere', mode: 'normal', dir: other });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.match(r.json.target, /^my_project:\d+$/); // tmux refuses '.' in a name
    assert.equal(await sessionPath('my_project'), other);
    assert.equal((await windowsOf('my_project')).length, 1);
    const again = await launch({ name: 'elsewhere-too', mode: 'normal', dir: other });
    assert.match(again.json.target, /^my_project:\d+$/);
    assert.equal((await windowsOf('my_project')).length, 2);
  });

  await t.test('a session named like the directory but started elsewhere is left alone', async () => {
    const twin = path.join(server.dir, 'nested', 'work');
    await mkdir(twin, { recursive: true });
    const r = await launch({ name: 'twin', mode: 'normal', dir: twin });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.match(r.json.target, /^work-2:\d+$/);
    assert.equal(await sessionPath('work-2'), twin);
  });

  await t.test('a launch name is never given to two windows', async () => {
    const a = await launch({ name: 'same', mode: 'normal' });
    const b = await launch({ name: 'same', mode: 'normal' });
    assert.equal(a.json.session, 'same');
    assert.equal(b.json.session, 'same-2');
    assert.deepEqual(b.argv.slice(-2), ['--remote-control', 'same-2']);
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
    const panes = async () => (await tmux('list-panes', '-a', '-F', '#{pane_id}')).stdout.split('\n').filter(Boolean);
    const before = await panes();
    const r = await launch({ name: 'oc-gone', mode: 'opencode' });
    assert.equal(r.status, 400);
    assert.equal(r.json.error, 'opencode not found on PATH or in ~/.opencode/bin/opencode');
    const after = await panes();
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

  // ---------- names from the prompt ----------
  const NAMER_FILES = ['namer-argv', 'namer-stdin', 'namer-calls', 'namer-pid', 'namer-cwd'];
  const namer = {
    // What the fake namer does next: an answer in claude's --output-format json, or
    // 'hang', 'fail', 'crash' or raw text.
    reply: (v) => writeFile(path.join(record, 'namer-reply'), typeof v === 'string' ? v : JSON.stringify(v)),
    async reset() {
      for (const f of NAMER_FILES) await rm(path.join(record, f), { force: true });
    },
    // What the namer was started with and how often, or null when it never ran.
    async call() {
      const read = (f) => readFile(path.join(record, f), 'utf8');
      const calls = await read('namer-calls').catch(() => null);
      if (calls === null) return null;
      return {
        calls: calls.split('\n').filter(Boolean).length,
        argv: (await read('namer-argv')).split('\0').slice(0, -1),
        stdin: await read('namer-stdin'),
        pid: Number(await read('namer-pid')),
        cwd: (await read('namer-cwd')).trim(),
      };
    },
  };
  const answer = (result) => ({ type: 'result', subtype: 'success', is_error: false, result });
  const named = async (body) => {
    await namer.reset();
    const r = await launch(body);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return { ...r, namer: await namer.call() };
  };
  const DIR_NAME = /^work(-\d+)?$/;
  const task = (text) => `<task>\n${text}\n</task>\n`;
  const FULLWIDTH_AT = String.fromCharCode(0xff20);
  const namerDirs = async () => (await readdir(server.tmp)).filter((n) => n.startsWith('claude-launcher-name-'));

  await t.test('off in the config: no Haiku call, the directory names it', async () => {
    const c = await (await fetch(server.base + '/api/config')).json();
    assert.equal(c.nameFromPrompt, false);
    await namer.reply(answer('never-used'));
    const r = await named({ mode: 'normal', prompt: PROMPT });
    assert.equal(r.namer, null);
    assert.match(r.json.session, DIR_NAME);
  });

  await t.test('on by default: a prompt and no name, one Haiku call names the session', async () => {
    // A config without the key, like a config.json from before the feature.
    const { nameFromPrompt: _off, ...withoutKey } = config;
    await server.writeConfig(withoutKey);
    const c = await (await fetch(server.base + '/api/config')).json();
    assert.equal(c.nameFromPrompt, true);
    await namer.reply(answer('Fix Parser Bug'));
    const r = await named({ name: '  ', mode: 'normal', prompt: PROMPT });
    assert.equal(r.json.session, 'fix-parser-bug');
    // Remote Control carries the same name.
    assert.deepEqual(r.argv, ['claude', '--model', 'opus', '--remote-control', 'fix-parser-bug', PROMPT]);
    assert.ok(r.namer, 'the namer never ran');
    assert.equal(r.namer.calls, 1);
    const a = r.namer.argv;
    assert.deepEqual(a.slice(0, 5), ['-p', '--model', 'haiku', '--output-format', 'json']);
    assert.equal(a[a.indexOf('--tools') + 1], '', 'no tools');
    assert.equal(a[a.indexOf('--setting-sources') + 1], '', 'no settings');
    assert.ok(a.includes('--no-session-persistence') && a.includes('--strict-mcp-config'), a.join(' '));
    assert.match(a[a.indexOf('--system-prompt') + 1], /name terminal sessions/);
    // The prompt goes on stdin, verbatim and framed, never on the command line.
    assert.equal(r.namer.stdin, task(PROMPT));
    assert.ok(!a.some((x) => x.includes('second line')));
    // In a private dir of its own, gone once it answered.
    assert.equal(path.dirname(r.namer.cwd), server.tmp);
    assert.match(path.basename(r.namer.cwd), /^claude-launcher-name-/);
    assert.ok(await waitFor(async () => (await namerDirs()).length === 0, { timeout: 2000 }), `namer dirs left: ${await namerDirs()}`);
    assert.match(server.log, /\[name\] "fix-parser-bug" from the prompt/);
    assert.ok(!server.log.includes('second line'), 'the prompt reached the log');
  });

  await t.test('only the first 4000 characters go, and no @ that would attach a file', async () => {
    await namer.reply(answer('long-one'));
    const prompt = `Do what @notes.txt and @${home}/secret.txt say. ${'x'.repeat(5000)}`;
    const r = await named({ mode: 'normal', prompt });
    assert.equal(r.json.session, 'long-one');
    assert.equal(r.namer.stdin, task(prompt.slice(0, 4000).replaceAll('@', FULLWIDTH_AT)));
    assert.ok(!r.namer.stdin.includes('@'));
    // The session itself gets the prompt as it was.
    assert.equal(r.argv.at(-1), prompt);
  });

  await t.test('a name taken already gets the usual suffix', async () => {
    await namer.reply(answer('fix-parser-bug'));
    const r = await named({ mode: 'normal', prompt: 'again' });
    assert.equal(r.json.session, 'fix-parser-bug-2');
  });

  await t.test('a typed name wins, and Haiku is not asked', async () => {
    await namer.reply(answer('never-used'));
    const r = await named({ name: 'typed', mode: 'normal', prompt: PROMPT });
    assert.equal(r.json.session, 'typed');
    assert.equal(r.namer, null);
  });

  await t.test('a typed name with nothing usable in it counts as none', async () => {
    await namer.reply(answer('from-the-prompt'));
    const r = await named({ name: '!!!', mode: 'normal', prompt: 'x' });
    assert.equal(r.json.session, 'from-the-prompt');
  });

  await t.test('no prompt, or only whitespace: the directory names it', async () => {
    await namer.reply(answer('never-used'));
    for (const prompt of [undefined, '', ' \n\t ']) {
      const r = await named({ mode: 'normal', prompt });
      assert.equal(r.namer, null, JSON.stringify(prompt));
      assert.match(r.json.session, DIR_NAME);
    }
  });

  await t.test('the answer is made a session name: accents, case, hyphens, length', async () => {
    const cases = [
      ['Revisar Citações', 'revisar-citacoes'],
      ['`refactor-upload`\nbecause the task is about uploads', 'refactor-upload'],
      ['fix - parser', 'fix-parser'],
      ['-strassenkarte-groesse', 'strassenkarte-groesse'],
      // Over 30: cut between words when that keeps at least half ...
      ['a very long session name that keeps going', 'a-very-long-session-name-that'],
      ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaa--bbbb', 'a'.repeat(29)],
      // ... else at 30.
      ['fix_parser_bug_in_the_upload_handler', 'fix_parser_bug_in_the_upload_h'],
      ['abc-defghijklmnopqrstuvwxyz0123456789', 'abc-defghijklmnopqrstuvwxyz012'],
    ];
    for (const [result, want] of cases) {
      await namer.reply(answer(result));
      const r = await named({ mode: 'normal', prompt: 'x' });
      assert.equal(r.json.session, want, result);
    }
  });

  await t.test('opencode sessions are named by claude too', async () => {
    await fake(path.join(bin, 'opencode')); // the earlier tests took it away
    await namer.reply(answer('parse-logs'));
    const r = await named({ mode: 'opencode', prompt: 'parse the logs' });
    assert.equal(r.json.session, 'parse-logs');
    assert.deepEqual(r.argv, ['opencode', '--prompt', 'parse the logs']);
    assert.equal(r.namer.calls, 1);
  });

  await t.test('every failure falls back to the directory, and the launch goes ahead', async () => {
    const failures = [
      ['fail', /claude exited 1: Not logged in · Please run \/login\)/],
      ['crash', /claude exited 2: boom\)/],
      ['not json', /unreadable answer/],
      [JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Credit balance is too low' }), /error answer: Credit balance is too low/],
      [JSON.stringify(answer('!!! ???')), /answer is no name/],
      ['hang', /timed out after 1500 ms/],
    ];
    for (const [reply, logged] of failures) {
      await namer.reply(reply);
      const t0 = Date.now();
      const r = await named({ mode: 'normal', prompt: 'x' });
      assert.match(r.json.session, DIR_NAME, reply);
      assert.ok(r.namer, `the namer never ran for ${reply}`);
      assert.equal(r.namer.calls, 1, reply);
      assert.match(server.log, logged);
      assert.ok(Date.now() - t0 < 6000, `${reply} took ${Date.now() - t0} ms`);
      if (reply === 'hang') {
        // Killed, not left behind.
        const gone = () => { try { process.kill(r.namer.pid, 0); return false; } catch { return true; } };
        assert.ok(await waitFor(gone, { timeout: 2000 }), `the hung namer (pid ${r.namer.pid}) is still running`);
      }
    }
    assert.ok(await waitFor(async () => (await namerDirs()).length === 0, { timeout: 2000 }), `namer dirs left: ${await namerDirs()}`);
  });

  await t.test('no claude installed: an opencode launch still starts, named after the directory', async () => {
    const away = path.join(scratch, 'claude-away');
    await rename(path.join(bin, 'claude'), away);
    try {
      const r = await named({ mode: 'opencode', prompt: 'hi' });
      assert.match(r.json.session, DIR_NAME);
      assert.equal(r.namer, null);
      assert.match(server.log, /claude not found, so the prompt cannot name the session/);
    } finally {
      await rename(away, path.join(bin, 'claude'));
    }
  });
});
