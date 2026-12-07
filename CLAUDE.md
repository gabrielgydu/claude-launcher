# Claude Launcher

## Ship every change: commit, push, restart

After a change passes its checks, commit it to `main`, push to `origin main`, and restart the live service, without asking first.

This repo has no PRs; every commit goes straight to `main`.

The checks (see README § Tests):

```bash
node --check server.mjs
node --test test/systemd-scope.test.mjs
node --test test/launch.test.mjs
node --test test/transcribe.test.mjs
node --test test/usage.test.mjs
node test/browser.mjs
```

Deploy and verify:

```bash
systemctl --user restart claude-launcher
systemctl --user is-active claude-launcher
curl -s localhost:8838/api/health   # {"ok":true}
```

A restart is safe: the tmux server lives in its own systemd scope, so no session dies (README § "A restart never touches your tmux sessions").

Restart after any change to `server.mjs`.

`public/` and `config.json` are read from disk on every request, so they need no restart, except `port` and `host` in `config.json`, which are read once at startup.

A docs or test-only change needs no restart.

If a check fails, do not commit; report the failure instead.

Never commit `config.json`: it is local and gitignored.
