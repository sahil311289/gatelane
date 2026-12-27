# Ops: keep it running

One process. `make wizard` installs it as a user service (a LaunchAgent on macOS, a systemd user unit on Linux) so a reboot starts it again at login, and so a crash starts it again. A dropped Telegram poll, Cline hub socket, or closed session reconnects on its own. The process does not need to be restarted for that.

```sh
make wizard     # the last question installs the service and starts it
make dev        # foreground, Ctrl-C stops it (good for the first day)
```

## systemd (Linux)

`make wizard` writes `~/.config/systemd/user/gatelane.service` and enables it for your user. It starts at login. A system unit under `/etc/systemd/system` is only needed if the bridge must run before anyone logs in.

```sh
systemctl --user status gatelane.service
tail -f ~/gatelane/logs/bridge.log
# stop it (a crash comes back; a clean exit, including a cancelled seat, stays down)
systemctl --user disable --now gatelane.service
```

## launchd (macOS)

`~/Library/LaunchAgents/dev.gatelane.bridge.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.gatelane.bridge</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/node</string>
    <string>/Users/youruser/gatelane/bridge/src/bridge.mjs</string>
  </array>
  <key>WorkingDirectory</key><string>/Users/youruser/gatelane</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key><false/>
    <key>Crashed</key><true/>
  </dict>
  <key>StandardOutPath</key><string>/Users/youruser/gatelane/logs/bridge.log</string>
  <key>StandardErrorPath</key><string>/Users/youruser/gatelane/logs/bridge.log</string>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>/opt/homebrew/bin:/usr/bin:/bin</string></dict>
</dict>
</plist>
```

`make wizard` writes this file and loads it. Do not also `launchctl load` it: that is the old command and it fights `bootstrap`.

```sh
launchctl bootstrap gui/$UID ~/Library/LaunchAgents/dev.gatelane.bridge.plist
launchctl list | grep gatelane
tail -f ~/gatelane/logs/bridge.log
# stop it (a crash comes back; a clean exit, including a cancelled seat, stays down)
launchctl bootout gui/$UID/dev.gatelane.bridge
```

## cron (anywhere)

cron is fine if you accept a restart every few minutes. Keep one instance with a
lock file:

```cron
*/5 * * * * cd /home/you/gatelane && flock -n /tmp/gatelane.lock /usr/bin/node bridge/src/bridge.mjs >> logs/bridge.log 2>&1
```

`flock -n` makes a second run exit immediately instead of polling Telegram twice.
On macOS use `npx -y flock` or the `lockf` equivalent.

## Restart and update

```sh
# after pulling a new copy, restart every bridge on this machine
make restart
```

`make restart` runs a detached worker and asks the supervisor to relaunch each
bridge with `launchctl kickstart -k` (macOS) or `systemctl --user restart`
(Linux). The job is never unloaded, so even if the bridge running the agent that
asked for the restart stops mid-command, launchd/systemd still brings it back,
and the worker finishes the other bridges. A bridge that was booted out is
bootstrapped again. The outcome is appended to `logs/restart.log`.

Do not restart with `launchctl bootout` followed by `launchctl bootstrap`.
`bootout` unloads the job and stops KeepAlive; when the command runs inside a
bridge's own agent, booting out that bridge kills the agent before the
`bootstrap` line runs and the machine is left with every bridge down. To
restart one bridge manually, use `launchctl kickstart -k gui/$UID/<label>` (or
`systemctl --user restart gatelane.service`). `bootout` is only for leaving a
bridge stopped.

The process holds nothing important in memory beyond the Telegram offset, so a
restart is safe at any moment. On that start it pulls the queue repo's base
branch when queue commits are pushed to origin, and fetches every selected work
repo, fast-forwarding a clean base branch to match GitHub. It then looks at the
current unfinished task, if there is one, and the model resumes it. The same work
is not resumed again inside `RESUME_COOLDOWN_MINUTES` (default 180), and a resume
prompt left as the active turn is ignored so it cannot loop on every restart. A
network drop does not restart the process: the poll waits and tries Telegram
again, backing off up to 15s, and the hub socket is opened again on the next turn.
A laptop restart is the service coming back at login, then that same resume. A
pid lock per bot token in `~/.config/gatelane/locks/` stops a second bridge polling
the same token (409 Conflict).

## What survives a restart

`.gatelane/state.json` in the queue repo keeps the Telegram offset and the ids of
handled messages, the session rotation signatures and turn counts, per-session and
per-day token usage, the durable inbox/outbox, the last resume fingerprint and the
last failed request. A restart resumes where it stopped instead of replaying your
last instruction, replays a fetched-but-undispatched message, and sends a queued
reply once Telegram answers again. A long run (chat or task) updates its live
progress bubble in place and posts a new "Still working" message every five
minutes (`HEARTBEAT_MINUTES` in `.env`, 0 turns it off); Ctrl-C posts "going down"
to the chat before exiting.

## Logs

- bridge: wherever you send stdout (the files above, or `make dev`).
- agent: `--json` lines stay in the run log. The chat does not get them; `logs` does.
- git: `git log --oneline --graph --all` in the work repo is the real history.
- state: `~/.cline` holds Cline's session store; delete it only if you want Cline
  to forget everything (it does not affect the queue).
- prune: `make prune` removes local `~/.cline/data/sessions` folders and log files
  older than 7 days (`PRUNE_DAYS=N make prune` changes the age). Sessions that are
  running, referenced by any bridge `.gatelane/state.json`, or recent are kept;
  `node scripts/prune.mjs --dry-run` previews it.
- voice model: the local Whisper model lives in `~/.config/gatelane/models/` and is
  downloaded once from the free
  [`gatelane-models`](https://github.com/sahil311289/gatelane-models) GitHub repo
  (split parts verified by sha256). No transcription API is called. `make wizard`
  checks for `whisper-cli` and `ffmpeg` and offers `brew install whisper.cpp
  ffmpeg` when either is missing; if that fails it saves `VOICE_TRANSCRIBE=false`
  so the bridge stays healthy until the tools are installed.
- CLI cap: on start the bridge writes `CLI_MAX_OUTPUT_TOKENS` as `maxTokens` into
  `~/.cline/data/settings/providers.json` for the provider in `CLINE_PROVIDER`
  (default `openrouter`), so CLI task and CLI chat calls are capped like hub turns.

## Health you can actually check

```sh
make doctor                      # token, chat id, repos, queue, models, voice tooling
make prune PRUNE_DAYS=7          # clean old local Cline session artifacts
curl -s "https://api.telegram.org/bot$TOKEN/getMe" | head -c 200
git -C /path/to/repo status --short
```

`status` in the chat is the cheapest health check: if it answers, the bridge is up,
the .env is readable and the queue is parseable.
