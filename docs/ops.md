# Ops: keep it running

One process. Supervise it with whatever your machine already has.

```sh
make dev        # foreground, Ctrl-C stops it (good for the first day)
```

## systemd (Linux)

`/etc/systemd/system/gatelane.service`:

```ini
[Unit]
Description=Gatelane: Telegram to Cline bridge
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=youruser
WorkingDirectory=/home/youruser/gatelane
ExecStart=/usr/bin/node /home/youruser/gatelane/bridge/src/bridge.mjs
Restart=always
RestartSec=10
# the agent needs your git and cline on PATH
Environment=PATH=/usr/local/bin:/usr/bin:/bin:/home/youruser/.local/bin
StandardOutput=append:/home/youruser/gatelane/logs/bridge.log
StandardError=append:/home/youruser/gatelane/logs/bridge.log

[Install]
WantedBy=multi-user.target
```

```sh
mkdir -p ~/gatelane/logs
sudo systemctl daemon-reload
sudo systemctl enable --now gatelane
sudo systemctl status gatelane
tail -f ~/gatelane/logs/bridge.log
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
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>/Users/youruser/gatelane/logs/bridge.log</string>
  <key>StandardErrorPath</key><string>/Users/youruser/gatelane/logs/bridge.log</string>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>/opt/homebrew/bin:/usr/bin:/bin</string></dict>
</dict>
</plist>
```

```sh
launchctl load ~/Library/LaunchAgents/dev.gatelane.bridge.plist
launchctl list | grep gatelane
tail -f ~/gatelane/logs/bridge.log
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
# after pulling a new copy
git pull && make test && make restart      # or: sudo systemctl restart gatelane
```

The process holds nothing important in memory beyond the Telegram offset, so a
restart is safe at any moment. A task that was mid-run when you restarted is still
in In Progress in the queue: reply `rework <note>` to run it again, or write the
Done record yourself.

## What survives a restart

`.gatelane/state.json` in the queue repo keeps the Telegram offset and the ids of
handled messages, so a restart resumes where it stopped instead of replaying your
last instruction. A long run sends a heartbeat every five minutes
(`HEARTBEAT_MINUTES`, 0 turns it off) so it never looks hung, and Ctrl-C posts
"going down" to the chat before exiting.

## Logs

- bridge: wherever you send stdout (the files above, or `make dev`).
- agent: `--json` lines are in the same stream; the last 20 also go to the chat.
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
