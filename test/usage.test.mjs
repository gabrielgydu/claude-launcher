// GET /api/usage through the real server.mjs, with stand-ins for both sources: a
// fake ~/.claude/fetch-usage.sh writing a scratch cache file, and a fake
// `codex app-server` speaking its JSON-RPC (test/harness.mjs). Nothing here reads the
// real Claude or Codex account.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, baseConfig, startUsageStubs, claudeCacheLines, codexResult, waitFor } from './harness.mjs';

const SEVEN_RESET = '2026-12-13T17:00:00.419569+00:00';
const FABLE_RESET = '2026-12-14T09:30:00+00:00';

async function usage(server) {
  const r = await fetch(server.base + '/api/usage');
  const json = await r.json();
  const byId = Object.fromEntries(json.providers.map((p) => [p.id, p]));
  return { status: r.status, cacheControl: r.headers.get('cache-control'), json, claude: byId.claude, codex: byId.codex };
}
function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}
// Starts of the fake codex, from its log.
async function codexStarts(stubs) {
  return (await stubs.codexLog()).filter((e) => e.pid);
}

async function setup(t, env = {}) {
  const stubs = await startUsageStubs();
  const server = await startServer({ config: baseConfig(), env: { ...stubs.env, ...env } });
  t.after(async () => {
    await server.stop();
    await stubs.close();
  });
  return { stubs, server };
}

test('both providers: Claude from the fetch script\'s cache, Codex from app-server', async (t) => {
  const { stubs, server } = await setup(t);
  await stubs.setCache(claudeCacheLines({ sevenDay: 5, fable: 1 }));
  await stubs.setNext(claudeCacheLines({ sevenDay: 22, sevenReset: SEVEN_RESET, fable: 20, fableReset: FABLE_RESET }));
  const before = Date.now();
  const u = await usage(server);

  assert.equal(u.status, 200);
  assert.equal(u.cacheControl, 'no-store');
  assert.deepEqual(u.json.providers.map((p) => [p.id, p.label]), [['claude', 'Claude'], ['codex', 'Codex']]);

  assert.equal(await stubs.fetchRuns(), 1, 'the fetch script ran once');
  assert.deepEqual(u.claude.limits, [
    { id: 'seven_day', label: '7d', percent: 22, resetsAt: Date.parse(SEVEN_RESET) },
    { id: 'fable', label: 'Fable', percent: 20, resetsAt: Date.parse(FABLE_RESET) },
  ], 'the numbers the script just wrote, not the older cache');
  assert.equal(u.claude.error, null);
  assert.ok(u.claude.updatedAt >= before - 2000 && u.claude.updatedAt <= Date.now(), 'updatedAt is the cache file\'s mtime');

  assert.deepEqual(u.codex.limits, [
    { id: 'primary', label: '5h', percent: 0, resetsAt: 1796674823000 },
    { id: 'secondary', label: '7d', percent: 15, resetsAt: 1796893447000 },
  ]);
  assert.equal(u.codex.error, null);

  // initialize, initialized, the read, then stdin closed: one short-lived app-server.
  const log = await stubs.codexLog();
  assert.deepEqual(log[0].argv, ['app-server']);
  const received = log.filter((e) => e.received).map((e) => e.received);
  assert.deepEqual(received.map((m) => m.method), ['initialize', 'initialized', 'account/rateLimits/read']);
  assert.equal(received[0].params.clientInfo.name, 'claude-launcher');
  assert.ok(await waitFor(async () => (await stubs.codexLog()).some((e) => e.eof)), 'its stdin was closed');
  assert.ok(await waitFor(() => !alive(log[0].pid)), 'and it exited');

  // Within the minute both come from the server's cache.
  const again = await usage(server);
  assert.deepEqual(again.json, u.json);
  assert.equal(await stubs.fetchRuns(), 1, 'no second fetch within the minute');
  assert.equal((await codexStarts(stubs)).length, 1, 'no second app-server within the minute');
});

test('concurrent requests share one read of each source', async (t) => {
  const { stubs, server } = await setup(t);
  await stubs.setCache(claudeCacheLines());
  await stubs.setFetchSleep(0.4);
  const all = await Promise.all([usage(server), usage(server), usage(server)]);
  assert.equal(await stubs.fetchRuns(), 1);
  assert.equal((await codexStarts(stubs)).length, 1);
  assert.deepEqual(all[1].json, all[0].json);
  assert.deepEqual(all[2].json, all[0].json);
});

test('a failed refresh keeps the last good numbers, with their age and the error', async (t) => {
  const { stubs, server } = await setup(t, { CLAUDE_LAUNCHER_USAGE_TTL_MS: '1' });
  await stubs.setNext(claudeCacheLines({ sevenDay: 40, fable: 60 }));
  const good = await usage(server);
  assert.equal(good.claude.limits[0].percent, 40);
  assert.equal(good.codex.limits[1].percent, 15);

  // The script now fails without touching the cache; app-server says not logged in.
  await stubs.setNext(null);
  await stubs.setFetchExit(1);
  await stubs.setCodexPlan({ error: 'not logged in' });
  await new Promise((r) => setTimeout(r, 20));
  const bad = await usage(server);
  assert.deepEqual(bad.claude.limits, good.claude.limits, 'Claude: the cache as it was');
  assert.equal(bad.claude.updatedAt, good.claude.updatedAt, 'dated by the cache, not by this request');
  assert.equal(bad.claude.error, 'fetch-usage.sh failed (status 1)');
  assert.deepEqual(bad.codex.limits, good.codex.limits, 'Codex: the last good answer');
  assert.equal(bad.codex.updatedAt, good.codex.updatedAt);
  assert.equal(bad.codex.error, 'codex: not logged in');

  await new Promise((r) => setTimeout(r, 20));
  await usage(server);
  assert.equal(server.log.split('[usage] codex: codex: not logged in').length - 1, 1, 'a repeated failure is logged once');

  // Recovery clears the error.
  await stubs.setFetchExit(0);
  await stubs.setNext(claudeCacheLines({ sevenDay: 41, fable: 61 }));
  await stubs.setCodexPlan({ result: codexResult({ primary: 3, secondary: 16 }) });
  await new Promise((r) => setTimeout(r, 20));
  const back = await usage(server);
  assert.equal(back.claude.error, null);
  assert.equal(back.claude.limits[0].percent, 41);
  assert.equal(back.codex.error, null);
  assert.deepEqual(back.codex.limits.map((l) => l.percent), [3, 16]);
});

test('Claude: no Fable limit, no fetch script, an unreadable cache', async (t) => {
  const { stubs, server } = await setup(t, { CLAUDE_LAUNCHER_USAGE_TTL_MS: '1' });

  await stubs.setNext(claudeCacheLines({ sevenDay: 7, fable: null }));
  const noFable = await usage(server);
  assert.deepEqual(noFable.claude.limits.map((l) => l.id), ['seven_day'], 'empty Fable lines: no Fable meter');

  // Without the script the cache is still read (the status line's hook keeps it fresh).
  await stubs.removeFetchScript();
  await stubs.setCache(claudeCacheLines({ sevenDay: 9, fable: 3 }));
  await new Promise((r) => setTimeout(r, 20));
  const noScript = await usage(server);
  assert.deepEqual(noScript.claude.limits.map((l) => l.percent), [9, 3]);
  assert.equal(noScript.claude.error, null);

  await stubs.setCache('garbage\n');
  await new Promise((r) => setTimeout(r, 20));
  const garbage = await usage(server);
  assert.deepEqual(garbage.claude.limits.map((l) => l.percent), [9, 3], 'unreadable cache: the last good numbers');
  assert.match(garbage.claude.error, /holds no usage/);
});

test('without stand-ins the sources are scratch paths that do not exist', async (t) => {
  const server = await startServer({ config: baseConfig() });
  t.after(() => server.stop());
  const u = await usage(server);
  assert.equal(u.status, 200, 'a missing source is not an error of the endpoint');
  assert.deepEqual(u.claude.limits, []);
  assert.ok(u.claude.error.includes(server.dir), u.claude.error);
  assert.deepEqual(u.codex.limits, []);
  assert.match(u.codex.error, /no-codex not found$/);
});

test('Codex: app-server exiting early, or hanging, ends in an error and no process left', async (t) => {
  const { stubs, server } = await setup(t, { CLAUDE_LAUNCHER_USAGE_TTL_MS: '1', CLAUDE_LAUNCHER_CODEX_USAGE_TIMEOUT_MS: '500' });
  await stubs.setCache(claudeCacheLines());

  await stubs.setCodexPlan({ mode: 'exit' });
  const exited = await usage(server);
  assert.equal(exited.codex.error, 'codex app-server exited (status 3) before answering');
  assert.match(server.log, /codex app-server stderr: fake codex: refusing to start/);

  await stubs.clearLogs();
  await stubs.setCodexPlan({ mode: 'hang' });
  const t0 = Date.now();
  const hung = await usage(server);
  assert.equal(hung.codex.error, 'codex app-server did not answer within 0.5 s');
  assert.ok(Date.now() - t0 < 3000, 'answered at the timeout');
  assert.deepEqual(hung.claude.limits.map((l) => l.percent), [22, 20], 'Claude unaffected by Codex hanging');
  const [start] = await codexStarts(stubs);
  assert.ok(await waitFor(async () => (await stubs.codexLog()).some((e) => e.eof)), 'its stdin was closed');
  // It ignores EOF, so this is the SIGKILL two seconds on.
  assert.ok(await waitFor(() => !alive(start.pid), { timeout: 5000 }), 'killed after ignoring EOF');
});
