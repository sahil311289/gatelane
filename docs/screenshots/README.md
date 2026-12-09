# Screenshots

The two images in the README (`telegram.svg`, `terminal.svg`) are **placeholders**
that render as a mock of what the real thing looks like. Replace them with real
captures and the README gets the one thing it is missing.

## 1. The chat

What to capture: a real exchange, top to bottom, in the Telegram app on any device.

```
you:  start next
bot:  On it: start next
bot:  Finished: **<your task title>**
      Branch `agent/<slug>`.
      Pushed `agent/<slug>`.
      Gate passed.
      Reply "ship it" to merge, or "rework <note>" to try again.

      approved 0 · in progress 1 · done 0 · backlog 0
you:  ship it
bot:  Shipped. `agent/<slug>` is merged and the task is in Done.
```

Rules: mask the bot username if you care, no tokens anywhere, and pick a task that
looks like real work (not "hello world"). Save as `telegram.png` at 2x if you can -
it stays sharp on retina screens.

## 2. The terminal

```sh
cd gatelane
make smoke 2>&1 | tail -12
```

Capture that, or `make test` if you prefer the suite. Save as `terminal.png`.

## 3. Wire them up

```sh
cd docs/screenshots
mv telegram.png telegram-real.png   # keep the placeholder out of the way
mv terminal.png terminal-real.png
```

Then in the root `README.md` change the two image paths:

```diff
-![The chat: start a task, see the result, ship it](docs/screenshots/telegram.svg)
-![The end-to-end smoke run in a terminal](docs/screenshots/terminal.svg)
+![The chat: start a task, see the result, ship it](docs/screenshots/telegram-real.png)
+![The end-to-end smoke run in a terminal](docs/screenshots/terminal-real.png)
```

Commit, push, and the README is done. GitHub also uses the first image as the
social preview if you set it under Settings -> General -> Social preview, which is
what shows up when someone pastes the link.
