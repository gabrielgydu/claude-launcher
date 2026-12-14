# Claude Launcher

A tiny installable iOS PWA that starts Claude Code or OpenCode sessions on this machine from your phone, one `tmux` window each, in one `tmux` session per directory.

You pick a directory (favorites, frecency search, or browse), an agent (**Claude** or **OpenCode**), for Claude a model (**Opus** or **Fable**), optionally a name and an initial prompt, then tap **Claude** or **Ultracode**, or **OpenCode**.

With a prompt and no name, the session is named after the prompt by one Haiku call; see [Session names](#session-names).

A line under the title shows how much of the Claude plan (7-day and Fable limits) and the Codex plan (5-hour and weekly) is used; see [Usage limits](#usage-limits).

The session is created here; you attach to a Claude session from the **Claude app** (Remote Control is already on by default in your settings), and to an OpenCode session with `tmux attach` (see [OpenCode](#opencode)).

The initial prompt can also be dictated: tap the mic, speak, and the text is transcribed on this machine and dropped into the prompt for you to edit or launch.

Or stop with **▶** instead, and the session starts by itself as soon as the text is in.

## How it works

```
iPhone (Safari PWA)
   │  HTTPS  (tailscale serve, valid cert)
   ▼
https://<machine>.<tailnet>.ts.net/    ──► 127.0.0.1:8838  (node server.mjs)
                                              │
                                              ├─ GET  /api/config    favorites + agents + modes + dictation status
                                              ├─ GET  /api/dirs?q=    zoxide (frecency) + fd (filesystem)
                                              ├─ GET  /api/browse     drill-down folder picker
                                              ├─ GET  /api/sessions   running tmux windows, one per agent
                                              ├─ GET  /api/usage      Claude + Codex plan usage
                                              ├─ POST /api/launch     tmux new-window (or new-session) + claude or opencode
                                              ├─ POST /api/transcribe       dictated audio -> 202 { id }
                                              └─ GET  /api/transcribe/<id>  processing | done + text | error
                                                        │
                                                        ▼
                                              ffmpeg -> stt transcribe (Soniox by default)
```

`POST /api/launch` opens a new window for the agent in the tmux session of the chosen directory, a Claude mode as:

```
tmux new-window -d -t =<dir session>: -c <dir> -e DISPLAY=… 'claude [mode args] --model <model> --remote-control <name> ["$(cat <promptfile>)"]; exec $SHELL -i'
```

and an OpenCode mode as:

```
tmux new-window -d -t =<dir session>: -c <dir> -e DISPLAY=… 'opencode [mode args] [--prompt "$(cat <promptfile>)"]; exec $SHELL -i'
```

One tmux session per directory, one window per agent:

- **The directory's session** is the one that starts in it (its `session_path`, so where its panes went later does not count).

  Two such sessions: the one named as `tmux-sessionizer` names the directory wins, else the one used last.
- **No session starts there yet:** `tmux new-session -d -s <dir session> -c <dir> '…'` makes one.

  Its name is `tmux-sessionizer`'s, the directory's basename with `.` turned into `_`, so the sessionizer and the launcher find the same session.

  When another directory has that name already (`~/lumino` beside `~/notes/lumino`), it gets `-2`, `-3`, and so on.
- **`-d`:** a launch never moves a terminal that is looking at that session.
- **The window's name** is left to tmux's `automatic-rename`.

  With `automatic-rename-format` pointed at `#{pane_title}` in `~/.tmux.conf`, a window shows the title Claude gives the conversation.
- **`-e DISPLAY=…`:** `new-window` takes no environment from the client, so the display goes in by hand (see [Manage](#manage)).
- Launches run one at a time from picking the name to tagging the window, so two at once never take the same name or make the same session twice.

The agent is the pane's own command rather than keystrokes typed into a shell, so it can't race a shell still sourcing its rc; `exec $SHELL -i` leaves a normal shell in the pane when the agent exits.

Under systemd the `tmux` call is wrapped in `systemd-run --user --scope` (see [Manage](#manage)).

- **Model** selector adds `--model <opus|fable>` (defaults to the first entry in `models`).
- **Ultracode** button adds `--settings {"ultracode":true}` (xhigh + dynamic workflow orchestration).
- `--remote-control <name>` names the agent so it shows up in the Claude app.

  The name is the one you typed, else one made from the prompt, else the directory's (see [Session names](#session-names)).
- The initial prompt is written to a temp file and read with `$(cat …)`, so the typed command stays one line and is safe with any quotes/newlines.
- Each window gets two tmux options: `@claude-launcher-name`, the launch's name, and `@claude-launcher-agent` (`claude` or `opencode`).

  The sessions list shows a window by its launch name (else the window's own name) and its agent next to the directory.

  Windows launched before windows existed have the agent on their session; a window option falls back to its session's, so both read the same.
- The answer carries `session`, the launch's name, and `target`, the window as `<dir session>:<index>`.

## OpenCode

With more than one agent in `config.json`, the title's first word names the agent and switches it: tap **Claude** in **Claude Launcher** and the title becomes **OpenCode Launcher**; tap **OpenCode** to go back.

The word looks like the rest of the title, with no pill or border around it.

Choosing OpenCode hides the model picker and the Claude buttons and shows the **OpenCode** button; **▶** (stop & send) then starts OpenCode too.

It also switches the app to OpenCode's theme: black, white and gray, with a black status bar.

Only the recording red stays, so a live microphone is never mistaken for an idle one.

The page always opens on the first agent (Claude).

On a screen narrower than 375 px the sessions button shows only the count, so the title and the button keep to one line.

- **Model:** opencode starts on the model you used last in it, and `alt+p` in the TUI switches.

  Its interactive TUI has no `--model` flag (opencode 2.3 refuses it), so the launcher can't choose one.
- **Prompt:** `--prompt` submits the initial prompt as soon as the TUI is up, like Claude's.
- **Reaching it:** opencode has nothing like Remote Control, so attach to its window with `tmux attach -t <dir session>:<index>`, as the toast gives it (over SSH from the phone, or at the PC).

  The session itself lives in opencode's background service, like every opencode session on this machine.
- **Binary:** opencode's installer puts it in `~/.opencode/bin` and adds that to the shell rc only, so the service's `PATH` (and a tmux server the launcher started) lacks it.

  The server uses a bare `opencode` when its own `PATH` has one, and otherwise `~/.opencode/bin/opencode` by its full path.

  Neither there: the launch is refused with "opencode not found…" before any tmux session is made.

  The same lookup applies to `claude` (`~/.local/bin/claude`, `~/.claude/local/claude`).

## Session names

A name you type is used as it is: letters, digits, `-` and `_`, anything else turned into `-`, no `-` at either end, at most 40 characters.

A typed name with nothing left after that counts as none.

Leave it empty and give a prompt, and the server asks Haiku for a name for the task, such as `fix-parser-bug`, before it creates the session.

The name is the Remote Control name and the window's `@claude-launcher-name`; the tmux session is the directory's (see [How it works](#how-it-works)).

No two live windows get the same name: a second `fix-parser-bug` becomes `fix-parser-bug-2`.

Without a prompt, or when naming fails, the session takes the directory's name, as before.

A name already in use gets `-2`, `-3`, … either way.

- **The call:** `claude -p --model haiku --output-format json --tools "" --strict-mcp-config --setting-sources "" --no-session-persistence --system-prompt …`, with the prompt on stdin.

  It uses the Claude login this machine already has (no API key in the launcher), runs no tools, hooks or MCP servers, and saves no transcript.

  It runs in an empty private dir (`claude-launcher-name-*` in the temp dir, `0700`, removed afterwards), not in the shared temp dir, because `claude -p` reads settings and files relative to where it runs.

  It takes about 2–3 s, and the page says "Naming the session from the prompt…" until the launch answers.
- **What is sent:** the first 4000 characters of the prompt, wrapped in `<task>` tags with an instruction never to act on them.

  Every `@` in it becomes a fullwidth `＠`: claude attaches any file an `@path` names, whole, even with no tools, so an `@` would send that file to Anthropic.

  OpenCode sessions are named the same way, so their prompt reaches Anthropic too; set `nameFromPrompt` to `false` if that matters.
- **The answer:** its first line, lowercased, accents dropped (`citações` → `citacoes`), then the same rules as a typed name, runs of `-` made one, and at most 30 characters, cut between words when that keeps at least half.

  The name comes in the prompt's language.
- **Failures:** `claude` missing or logged out, an error answer, no usable name, or no answer within 20 s (the process is killed) all fall back to the directory's name.

  Naming can make a launch slower, never make it fail.

  Each launch the prompt names gets one `[name]` line in the journal: the name and how long it took, or why there is none (claude's own reason, such as "Not logged in"); never the prompt.
- **Off:** `"nameFromPrompt": false` in `config.json` (re-read per request) names sessions after the directory again, and the name field's placeholder says so.

## Usage limits

The line under the title shows how much of each plan is used: **Claude** 7d and Fable (the weekly limits the Claude Code status line shows), and **Codex** 5h and 7d.

Each limit has a thin bar, which turns the accent colour at 75 % and red at 90 % (white in OpenCode's theme, which stays black, white and gray).

A tap on the line shows when each limit resets and how old the numbers are.

The page asks for them on load, every minute while it is open, and when it comes back to the foreground.

`GET /api/usage` reuses an answer for a minute, so each source is read at most once a minute however many pages are open, and never while none is.

- **Claude** — the server runs `~/.claude/fetch-usage.sh`, the script the status line's `PreToolUse` hook runs, then reads the cache it writes, `/tmp/.claude_usage_cache`.

  The script asks Anthropic's OAuth usage endpoint with Claude Code's token, and skips the network while its cache is under a minute old.

  Without the script the server still reads the cache, which the hook keeps fresh while Claude Code is in use.
- **Codex** — the server starts `codex app-server`, asks `account/rateLimits/read` over its JSON-RPC, and closes its stdin, which ends it: about a second in all, and it is killed if it lingers.

  Codex owns the ChatGPT login and refreshes its token itself.

A failed read keeps the last good numbers on screen, dimmed once they are over 10 minutes old; the tap says why, and the journal gets the same line once per distinct failure.

A provider with nothing to show is left out, and the line is hidden when neither has anything.

## One-handed layout

On a touch screen the title row and the usage line stay at the top, and everything else (directory, name, prompt, model, launch buttons) sits at the bottom, within reach of a thumb.

The space between them is whatever height is spare, so it grows with the screen and is nothing on a short one.

While a text field has focus, which on a phone means the keyboard is up, the space goes and the page packs at the top, so the field and the search results stay above the keyboard; open search results keep it packed after the keyboard hides.

It comes back when the field loses focus, after a short pause, so a tap that ends the typing lands on what was under the finger before anything moves.

A tap into a field moves the page only once the tap is over, for the same reason.

With a mouse and no touch screen the page stays packed at the top.

## Directory navigation

One field at the top shows the directory the session will start in, and is also the search box.

- **Favorites** — chips under the field; edit them in `config.json`.
- **Search** — tap the field (its path is selected, so typing replaces it) and type any fragment.

  Results come from `zoxide` (ranked by how often you actually `cd` there) merged with a live `fd` filesystem search, so even an obscure subdir you rarely touch is one fuzzy query away.

  Tap a result, or press Enter for the first one.

  Enter on a typed path (`~/…` or `/…`) that finds nothing takes the path as it is; the launch checks that it exists and is allowed.

  A tap anywhere else, or Escape, ends the search and puts the selected directory back.

  Hiding the keyboard does not, so the results can still be scrolled.
- **Browse** — the folder button next to the field drills down folder by folder when you don't remember the name.

All directory access is restricted to `allowedRoots` in `config.json` (default `~`).

## Dictation

Tap the mic in the prompt box, speak, tap it again.

The words land in the prompt at the cursor (at the end if you never placed one), with a space added where they meet other words; edit them or launch straight away.

While you record, a second button sits next to the stop button: **▶** (stop & send) stops the same way, then launches the selected agent's first mode in `config.json` (**Claude** or **OpenCode** in the shipped one) once the transcript is in the prompt.

The launch uses the prompt as it stands then, typed text included, and whatever directory, model and name are selected at that moment.

Stop & send only launches straight from that tap.

No speech detected, a failed transcription, or **Cancel** while it transcribes means no launch; **Retry** after either only inserts the text.

A reload mid-transcription also forgets it, because the directory and model it was meant with are gone; the resumed text is only appended.

If the launch itself fails, the dictated prompt stays where it is.

The language is identified per clip, guided by stt's language hints (Portuguese, English and German by default), so you can switch between them freely.

The mic only works through the `https://…ts.net` URL: browsers expose the microphone to secure pages only.

### How a clip travels

1. The phone records with `MediaRecorder` (AAC in fragmented MP4 on iOS, Opus in MP4 on current desktop Chrome, Opus in WebM on Firefox and older Chrome) and, on stop, POSTs the raw bytes to `/api/transcribe`, which answers `202 { id }` once the whole clip has arrived.

2. The server streams the body into a private temp dir (`0700`, files `0600`) and runs one `ffmpeg` pass to mono 16 kHz mp3.

    `ffmpeg` only accepts the containers browsers record (MP4, WebM/Matroska, Ogg, WAV, AAC, MP3); anything else, a playlist included, is "no audio captured".

3. `ffprobe` measures the result, and that duration is the only success check.

    A clip that is nothing but a container header converts "successfully" into an empty mp3, so exit codes and file sizes prove nothing (lesson from `../audiorecorder`).

    Under 0.5 s is "no audio captured"; more than 5 s over `maxSeconds` is refused.

4. The mp3 is read into memory and the temp dir is deleted before `stt` starts, so the clip is off the disk before any network traffic.

5. The mp3 goes on stdin to `stt transcribe --json --no-speakers --timeout 240 -`, which sends it to the configured provider (Soniox by default) with stt's language hints and key terms.

    stt retries a failed upload twice, waits out up to a minute of failing status checks, and gives up after 4 minutes, the phone's own deadline.

    stt writes the transcript before it deletes the provider's copy, and the job is done as soon as the transcript arrives, so the phone never waits for that clean-up.

    If `stt` itself hangs, the server stops it after 6 minutes (`SIGTERM`, then `SIGKILL` 3 s later), and the job fails with "transcription timed out" unless its transcript had already arrived.

6. The phone polls `GET /api/transcribe/<id>` until it reads `done` (with `text`, `language`, `durationMs`) or `error`.

    `done` with an empty `text` means no speech was detected.

    `error` always carries `retryable`.

    It is `false` when sending the same clip again would fail the same way, and then a `code` says why: `no_audio` (too short or not audio), `too_long` (over `maxSeconds`), `conversion` (ffmpeg choked on the clip) or `config` (stt is missing or its config needs fixing on the PC).

    Every other failure past `ffmpeg` is retryable, and its `error` is stt's own one-line reason (its last `stt: ` line, cut to 300 characters).

7. stt deletes the provider's copy of the audio and the transcript once the text is back, and also when the job fails, times out or is stopped.

The prompt draft is autosaved in the phone's localStorage, and so is the id of a pending transcription, so a reload or a killed app during transcription doesn't lose the text: reopen it within 30 minutes and the transcript still arrives, appended at the end with a note saying so.

Reopened later than that, the app says the dictation expired instead of leaving it out silently.

A recording still in progress lives only in the phone's memory, though, and dies with the app.

The launch buttons are disabled while recording or transcribing.

**Cancel** works in both: while recording it throws the clip away; while transcribing it stops waiting, frees the launch buttons at once, and keeps the dictation for Retry.

### When a dictation fails

A failed dictation stays in the bar under the prompt with **Retry** and **Discard**, and the launch buttons and the mic stay usable meanwhile.

Retry sends the same recording again, or, when the PC was only unreachable, keeps waiting on the job already running there instead of paying for a second transcription.

A new recording or a successful launch discards it, pending id included, so its text can't turn up in a later prompt.

Retry isn't offered when the same clip would fail the same way: too short, over the length limit, too large to send, or dictation turned off on the PC (no `stt` or a broken stt config, no `ffmpeg`).

Those show a message and nothing more.

### Requirements

- `ffmpeg` and `ffprobe` on the service's `PATH`, with the `libmp3lame` encoder (Arch's `ffmpeg` package has it).
- `stt` on the service's `PATH` (`~/development/stt/install.sh` links it into `~/.local/bin`), with a config that `stt check` accepts.

The mic button is hidden while either is missing.

`GET /api/config` says why in `transcribe.reason`.

### Provider, key and key terms

Dictation is transcribed by `stt`, the speech-to-text command every transcription tool on this machine shares: Soniox by default, AssemblyAI selectable.

stt owns the provider, the API key, the language hints and the key terms, all in `~/.config/stt/config` (see `~/development/stt/README.md`), so they are set once for every tool.

The launcher never reads the key.

It runs `stt check` (no network, about 0.1 s) to decide whether the mic is shown, and reuses an OK answer for a minute.

A broken stt config turns the mic off with stt's own message as the reason, and fixing it turns the mic back on with the next request, without a restart.

A dictation that hits a config problem drops the reused answer, so the next request checks again.

The key never leaves this machine and is never logged; the phone holds no secret.

### Settings

```json
"transcription": { "enabled": true, "maxSeconds": 600, "maxBytes": 26214400 }
```

- `enabled` — `false` hides the mic.
- `maxSeconds` — the longest dictation; the phone stops recording there.
- `maxBytes` — upload size cap, 25 MB (a ten-minute clip is about 5 MB).

Every key is optional and defaults to the value shown.

A `keyFile` left in the block from before stt is ignored.

Like the rest of `config.json`, the block is re-read on each request.

At most 4 transcriptions run at once; a fifth upload gets `429`.

An `stt` that has delivered its transcript and is only deleting the provider's copy no longer counts.

### Retention

Nothing is kept on this PC.

The audio lives in the temp dir only until it has been converted, and the dir is removed on every path, success or failure.

Stopping the service (`SIGTERM`, or `^C` by hand) removes the temp dirs of uploads still in progress before it exits.

Temp dirs orphaned by a crash are swept at the next start and every 10 minutes after.

The transcript is held in memory only, until 30 minutes after its job finished (a restart drops it sooner).

The logs record job ids, sizes, durations, timings, language, provider and status — never the transcript text.

`stt` reads the mp3 from stdin and keeps it in memory; nothing it does writes the audio to disk.

At the provider, stt deletes the job (the uploaded audio and the transcript) as soon as the text is back, and also when the job fails, times out or is cancelled.

Stopping the service sends `SIGTERM` to every `stt` still running, and stt deletes its job on the way out.

The server's 6-minute backstop sends `SIGKILL` 3 s after its `SIGTERM`, which can cut that clean-up short when the network has stalled.

What stt cannot always delete (a job the provider still refuses to delete because it is processing, an upload interrupted before its id came back) is described in `~/development/stt/README.md`.

On the phone, the prompt draft stays in localStorage until you launch or clear it.

The id of a pending transcription goes when its text lands, when you launch, record again, Discard, or Cancel while it transcribes.

## Install

```bash
cd ~/development/claude-launcher
./install.sh
```

This writes a systemd **user** service (auto-starts on boot, restarts on failure), starts it, and runs `tailscale serve` to expose it over HTTPS.

On the first run it creates `config.json` from `config.example.json` and adds the machine's tailnet name to `allowedHosts`.

Then on your iPhone: open the printed `https://…ts.net/` URL in Safari → **Share → Add to Home Screen**.

Dictation also needs `ffmpeg` and a working `stt` on this machine; see [Requirements](#requirements).

> HTTPS needs Tailscale HTTPS certificates enabled for your tailnet (one toggle
> in the admin console). The installer tells you if it isn't.

## Configure

Everything lives in `config.json` (re-read on each request — no restart needed for favorites/modes).

It is your local copy and is not tracked by git; `config.example.json` is the template `install.sh` starts from.

Keys:

- `favorites` — pinned directory chips (`~` is expanded).
- `models` — the model choices for Claude (`id` = `--model` value + `label`; first is the default).

  Each has an optional `arg` if the CLI value differs from the `id`.
- `modes` — the launch buttons and the args they add to their agent's command.

  `agent` picks the agent: `claude` (the default when absent) or `opencode`.

  The agent toggle lists the agents in the order their first mode appears, and shows only when there are two.

  A mode naming another agent is left out, with one line in the journal.
- `allowedRoots` — directories the launcher may touch.
- `token` — optional shared secret (`x-launcher-token` header / `?token=`).

  Off by default; the tailnet is the auth boundary.
- `remoteControl` — append `--remote-control <name>` (default `true`).
- `nameFromPrompt` — name a session after its prompt when no name is typed, with one Haiku call (default `true`); see [Session names](#session-names).
- `transcription` — dictation, see [Dictation](#dictation).

## Manage

```bash
systemctl --user status claude-launcher
systemctl --user restart claude-launcher
journalctl --user -u claude-launcher -f
tailscale serve status
```

A restart never touches your tmux sessions.

The launcher runs `tmux new-session` inside a transient systemd scope (`systemd-run --user --scope`), so a tmux server it happens to start gets a cgroup of its own.

Without that, the first session after boot would fork the tmux server inside `claude-launcher.service`'s cgroup, and a restart (`KillMode=control-group`) would kill it together with every session on it.

A tmux server started before this change may still sit in the service's cgroup.

Check with `systemctl --user status claude-launcher`: the `CGroup:` tree must list only `node … server.mjs`.

Each launch also copies `DISPLAY`, `XAUTHORITY` and `WAYLAND_DISPLAY` from the systemd user manager (`systemctl --user show-environment`) into the new session or window (`new-window -e`), so Claude Code can open links in the browser.

The service starts a few seconds before X, so it never has these itself, and tmux would leave them out of a session whose client lacks them.

It needs the graphical session to export them to the manager, which `~/.xprofile` does with `dbus-update-activation-environment --systemd DISPLAY XAUTHORITY`.

## Security model

- The server binds `127.0.0.1`.

  That is reachable by **any process or browser tab on this machine** (not only the tailnet) and is fronted by `tailscale serve` for remote access.

  So two boundaries matter:
  - **Tailnet** — anyone on your tailnet who opens the URL can launch sessions.
  - **Local browser** — a malicious page you open could otherwise POST to `127.0.0.1:8838`.

    The server blocks this with a `Sec-Fetch-Site` cross-site guard, a JSON-only content-type requirement on `/api/launch`, and a `Host` allowlist (`allowedHosts`, also stops DNS-rebinding).

    For stronger isolation set `token` in `config.json` and send it as `x-launcher-token`.
- `POST /api/transcribe` accepts only `Content-Type: audio/*`.

  That is not a CORS-safelisted type, so a cross-origin page can't send the request without a preflight, and the preflight is never answered — the same reasoning as the JSON requirement on `/api/launch`.

  A plain HTML form can't produce it at all.
- Uploads are capped at `maxBytes`.

  An oversized `Content-Length` is refused before a byte is read, and a body that grows past the cap mid-stream is cut off.

  Every refusal of an unread body also closes the connection, so leftover audio can never be parsed as the next request on a keep-alive socket.
- The dictation endpoints sit behind the same `Sec-Fetch-Site` guard, `Host` allowlist and optional `token` as the rest of `/api/*`.

  Job ids are random UUIDs, and job results are sent with `Cache-Control: no-store`.
- `ffmpeg` and `ffprobe` run without a shell (argument arrays) and with timeouts; the uploaded bytes are only ever data to them.

  `ffmpeg` is limited to the containers browsers record (`-format_whitelist`).

  Left to probe, it also accepts playlists: an uploaded DASH manifest would make it open and decode any local audio or video file it names, and the transcript would come back to the phone.
- Directory access is confined to `allowedRoots` (default `~`) on the **real** path, so symlinks can't escape.
- The launcher talks to your normal tmux server (`/tmp/tmux-$(id -u)/default`), so sessions appear in your interactive `tmux ls` too.
- `GET /api/usage` runs `bash ~/.claude/fetch-usage.sh` and `codex app-server` without a shell and with timeouts.

  It sends the phone percentages, reset times and short error lines, never a token; codex's stderr goes to the journal only.
- Zero npm dependencies — pure Node standard library.

  Dictation runs `ffmpeg`, `ffprobe` and `stt` as child processes, without a shell.

  Session naming runs `claude -p` the same way, with the prompt on stdin, never on a command line.

## Tests

```bash
node --test test/transcribe.test.mjs   # the dictation API (about 20 s)
node test/browser.mjs                  # the PWA in headless Chromium with a fake microphone (about 45 s)
node --test test/systemd-scope.test.mjs  # a service stop leaves the tmux server alive; sessions get DISPLAY (about 1 s)
node --test test/launch.test.mjs       # each agent's command line and session naming, through a real tmux (about 4 s)
node --test test/usage.test.mjs        # the usage line's endpoint, with stand-in sources (about 4 s)
```

`launch.test.mjs` runs `server.mjs` with its own `HOME`, `PATH` and tmux socket dir, and fake `claude` and `opencode` binaries that record their arguments.

It checks each agent's command line (model, Remote Control and the prompt for Claude; only `--prompt` for OpenCode, even when a model is sent), the prompt arriving as one verbatim argument, `/api/config`'s agents, the sessions list with one entry per window and its agent tag, launches in one directory opening a window each in its session, another directory getting a session of its own under the sessionizer's name, a session of the same name started elsewhere left alone, no launch name given twice, opencode found in `~/.opencode/bin` when it is not on `PATH`, a missing agent and an unknown mode refused, and no mode starting the first one.

Its fake `claude` is also the session namer: started with `-p` it records its arguments and stdin and answers as told (a name, an error answer, garbage, a failure or a hang).

Those cases check that a prompt with no name gives a Haiku-made name to both the tmux session and Remote Control, with exactly one call, and that a config without the key has naming on.

They check what the namer gets: its flags, the prompt on stdin framed in `<task>` tags and never on its command line, at most 4000 characters with no `@` left, and a private working dir that is gone afterwards.

They check that a typed name, no prompt or `nameFromPrompt: false` makes no call, that a typed name with nothing usable counts as none, how an answer becomes a name, and that OpenCode sessions are named too.

They check that every failure falls back to the directory's name with its reason in the journal (logged out the way the real claude reports it, a crash, garbage, an error answer, no usable name), and that a hung namer is killed at the timeout.

It never talks to your tmux server, and it skips itself without `tmux`.

`usage.test.mjs` runs `server.mjs` with stand-ins for both usage sources: a fake fetch script that writes a scratch cache file, and a fake `codex` that speaks app-server's JSON-RPC and logs what it was sent.

`systemd-scope.test.mjs` runs `server.mjs` as a throwaway transient user service with its own tmux socket dir (`TMUX_TMPDIR`) and a fake `claude` on `PATH`, launches one session, stops the service and checks the tmux server survived.

A second test runs the unit without `DISPLAY` and checks that the fake `claude` still starts with the manager's `DISPLAY`, first in a new session and then in a new window of it with `DISPLAY` removed from the session and the server; it skips itself when the manager has none.

It never talks to your tmux server, and it skips itself without a systemd user manager or `tmux`.

Name the file: on Node 26 `node --test test/` fails with "Cannot find module", because a directory argument is loaded as a module.

A bare `node --test` from the project root also works; it picks up every `.mjs` under `test/` and runs `browser.mjs` as one more test.

Both need `espeak-ng` and `ffmpeg`/`ffprobe` (with the `aac`, `libopus` and `libmp3lame` encoders), because the audio is generated at test time.

Without them the audio cases are skipped, and `browser.mjs` prints `SKIPPED` and exits 0.

`browser.mjs` also needs Playwright's Chromium: a local `playwright` install if there is one, otherwise the global one (`npm install -g playwright && npx playwright install chromium`).

It prints one `ok`/`FAIL` line per check, then `PASS` or `FAIL` with the counts, and exits non-zero on any failure.

### What they touch

Nothing of the live setup.

Each test starts its own `server.mjs` on a free port, with a throwaway `config.json`, its own `TMPDIR`, an `STT_CONFIG` that does not exist, and a stand-in `stt`: a small script that asks a `node:http` stub inside the test process what to answer.

Even the real `stt` reached by mistake would stop at "no key" before any network.

Each server's usage sources are paths that do not exist unless the test passes stand-ins, so no test reads a real Claude or Codex account.

One case runs the real `stt` with a throwaway config holding `provider = fake`, which needs no key and never touches the network; it is skipped when `stt` is not on `PATH`.

`launch.test.mjs` and `systemd-scope.test.mjs` are the only ones that reach `/api/launch`, and they only ever start fake agents on their own tmux socket.

The test config turns `nameFromPrompt` off, and only `launch.test.mjs` turns it on, with its fake `claude` first on a `PATH` that has no real one, so no test ever asks the real Haiku.

The browser test aborts `/api/launch` at the network layer, and answers it itself where a launch is the point (stop & send, the OpenCode button), and the test config's `allowedRoots` is a scratch dir, so even a stray launch would be refused.

`test/harness.mjs` holds that shared plumbing: the stand-in `stt`, the server spawner and the clip generator.

### What they cover

`transcribe.test.mjs` sends an iOS-shaped fragmented MP4/AAC clip and a WebM/Opus clip (Firefox, older Chrome) through the real server and `ffmpeg`; current Chrome's Opus in MP4 is covered by `browser.mjs`.

It checks the mp3 `stt` got on stdin (mono 16 kHz, full length, the temp dir already gone) and the arguments it was run with, and that an empty transcript (silence) is a finished job with empty text.

It checks when the mic is on: `stt check` failing turns it off with stt's message and passing turns it back on without a restart, a missing `stt` says how to install it, and an OK check is reused for the upload but dropped once a job hits a config problem.

It checks failures at `stt`: its `stt: ` line carried to the phone and cut to 300 characters, a config problem (exit 3) not retryable, output that is not a JSON transcript or is over 1 MB, a crash without stt's own line, and a hung `stt` stopped by the backstop with `SIGTERM` and, when that is ignored, `SIGKILL`.

It checks that a job is done as soon as `stt` writes its transcript, while stt is still deleting the provider's copy, and that a backstop cutting that clean-up short keeps the transcript.

Through the real `stt` and its fake provider it checks a transcript, a provider refusal (retryable) and a config problem (not retryable, mic off).

It checks bad audio (0.2 s, not audio at all, over `maxSeconds`), including which of them are marked not retryable.

It checks that an uploaded DASH manifest can't make `ffmpeg` read a local file, that `ffmpeg` killed for flooding its log is a failed conversion rather than a truncated transcript, that a stop mid-upload leaves no clip behind, and that a stop while `stt` runs stops `stt` too.

It checks that a broken `transcription` block only turns dictation off, with `/api/config` still answering.

It checks every refusal: 415, 413 by header and by stream (with the socket closed rather than drained), 400, 403 cross-site, 404, and 429 past four concurrent jobs.

After every case it checks that no dictation temp dir is left, and at the end that no transcript text reached the server log.

`browser.mjs` dictates into the middle of a typed prompt and checks the text lands at the caret with one space each side.

It checks the recording UI (timer, level meter, launch buttons disabled), the draft surviving a reload, and Cancel uploading nothing.

It checks a failure kept in the bar (launch buttons usable and uncovered at 390×844 and 375×667, surviving other toasts), Retry re-sending the same recording, a new recording or Discard replacing it, and Retry left out for a too-short clip, 503, 413 and 415 but kept for 429, 502 and network errors.

It checks a reload mid-transcription resuming the job 15 minutes on, one past 30 minutes reported as expired, Cancel freeing the page from a hung poll with Retry then waiting on the same job, a failed first poll after a long suspend not ending the dictation, a new recording dropping an old pending id, an old cached `index.html` still giving working launch buttons (every mode's, when it predates the agent toggle or has the earlier pill), and no console errors.

It checks the agent toggle: the title's first word, styled like the rest of it (no fill, border or padding, the h1's font and colour), "Claude Launcher" and "OpenCode Launcher" each on one line with the sessions button from 320 to 430 px, a tap switching the agent and another switching it back, Claude selected first with its modes and the model picker, OpenCode showing only its button without the picker, every colour on screen a shade of gray under OpenCode (with a black status bar), its launch sending no model and its toast pointing at `tmux attach`, stop & send starting OpenCode, and the switch back restoring Claude's colours and keeping the model choice.

It checks the usage line: both providers on one line from 375 to 430 px and on screen at 320, each bar's fill and level, the live config's five short favorites on one row at 375×667 with the launch buttons still on screen, the tap's reset times, numbers over 10 minutes old dimmed, a provider without limits left out, and the line hidden when there is nothing.

It checks that the launch buttons sit 18 px under the model row from 320 to 430 px wide, and 18 px under the prompt for OpenCode.

It checks the one-handed layout: the launch buttons at the bottom with the spare height above the fields from 375 to 430 px tall, growing with the screen; a tap into a field focusing it before the page packs at the top; a tap that takes the focus away landing on its button; the space back after that; open search results keeping it packed; and no spacer without a touch screen.

It checks session names: the name field's placeholder with naming off and on, the "Naming the session from the prompt…" toast for a launch with a prompt and no usable name, staying up past an ordinary toast's 4.5 s until the launch answers, and no such toast for a typed name or an empty prompt.

It checks the directory field: the path selected by a tap so typing replaces it, a picked result shown in the field, results kept when the keyboard hides and closed by a tap elsewhere, Enter on a result and on a typed path, Escape, a launch with a query in the field starting in the selected directory, and Browse ending a search.

`usage.test.mjs` checks both sources end to end: the fetch script run and its fresh cache read, app-server sent `initialize`, `initialized` and `account/rateLimits/read` and then its stdin closed, the 5h and 7d labels taken from the window lengths, and one read per source for concurrent requests and within the minute.

It checks failures: a failing script or a logged-out codex keeping the last good numbers with their age and the error (logged once), recovery clearing it, no Fable limit, no script, an unreadable cache, a missing `codex`, one that exits early, and one that hangs and ignores its stdin closing, killed two seconds later.

None of them covers a real iPhone: Chromium never records AAC, so iOS recorder behaviour (chunk timing, a `stop` event that never fires) still needs a check on the phone.

### Test hooks in the server

These environment variables let a test run its own server without touching the live service, its config, a provider or a real account:

- `CLAUDE_LAUNCHER_CONFIG` — the `config.json` to use instead of the one next to `server.mjs`.
- `CLAUDE_LAUNCHER_STT` — the `stt` command to run (default `stt` from `PATH`), for pointing at a stand-in.
- `CLAUDE_LAUNCHER_STT_BACKSTOP_MS` — how long one `stt` run may take before the server stops it (default 6 minutes).
- `CLAUDE_LAUNCHER_CLAUDE_USAGE_FETCH` and `CLAUDE_LAUNCHER_CLAUDE_USAGE_CACHE` — the Claude fetch script and the cache it writes (default `~/.claude/fetch-usage.sh` and `/tmp/.claude_usage_cache`).
- `CLAUDE_LAUNCHER_CODEX` — the `codex` command (default `codex` from `PATH`).
- `CLAUDE_LAUNCHER_USAGE_TTL_MS` — how long a usage read is reused (default 1 minute).
- `CLAUDE_LAUNCHER_CODEX_USAGE_TIMEOUT_MS` — how long `codex app-server` gets to answer (default 15 s).
- `CLAUDE_LAUNCHER_NAMER_TIMEOUT_MS` — how long the Haiku call that names a session may take before it is killed (default 20 s).

`STT_CONFIG` belongs to stt itself: the config file it reads instead of `~/.config/stt/config`.

## Teardown

```bash
systemctl --user disable --now claude-launcher
tailscale serve reset   # stop exposing it over HTTPS
```

## License

[MIT](LICENSE)
