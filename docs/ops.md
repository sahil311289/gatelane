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
# after pulling a new copy, on macOS
launchctl bootout gui/$UID/dev.gatelane.bridge
launchctl bootstrap gui/$UID ~/Library/LaunchAgents/dev.gatelane.bridge.plist
# on Linux
systemctl --user restart gatelane.service
```

The process holds nothing important in memory beyond the Telegram offset, so a
restart is safe at any moment. On that start it pulls the queue repo's base
branch when queue commits are pushed to origin, and fetches every selected work
repo, fast-forwarding a clean base branch to match GitHub. It then looks at the
current unfinished task, if there is one, and the model resumes it. A network
drop does not restart the process: the poll waits and tries Telegram again,
backing off up to a minute, and the hub socket is opened again on the next turn.
A laptop restart is the service coming back at login, then that same resume.

## What survives a restart

`.gatelane/state.json` in the queue repo keeps the Telegram offset and the ids of
handled messages, so a restart resumes where it stopped instead of replaying your
last instruction. A long run sends a heartbeat every five minutes
(`HEARTBEAT_MINUTES`, 0 turns it off) so it never looks hung, and Ctrl-C posts
"going down" to the chat before exiting.

## Logs

- bridge: wherever you send stdout (the files above, or `make dev`).
- agent: `--json` lines stay in the run log. The chat does not get them; `logs` does.
- git: `git log --oneline --graph --all` in the work repo is the real history.
- state: `~/.cline` holds Cline's session store; delete it only if you want Cline
  to forget everything (it does not affect the queue).

## Health you can actually check

```sh
make doctor                      # token, chat id, repos, queue, models
curl -s "https://api.telegram.org/bot$TOKEN/getMe" | head -c 200
git -C /path/to/repo status --short
```

`status` in the chat is the cheapest health check: if it answers, the bridge is up,
the .env is readable and the queue is parseable.
