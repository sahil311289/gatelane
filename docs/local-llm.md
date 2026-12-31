# A local model instead of OpenRouter

Everything works the same; only the model call changes. Useful when you want zero
marginal cost, or your code cannot leave the machine.

## Start one

```sh
make local            # ollama + pull qwen2.5-coder:7b (the first run downloads it)
make logs             # watch it
```

Then point Gatelane at it — easiest through the wizard:

```sh
make wizard           # choose "A local model" when it asks where the thinking happens
```

If nothing is answering, the wizard offers to start Ollama (as a login service when the
native `ollama` binary is installed, otherwise with `docker compose`), and when the
model you pick is not in the server's list it downloads it for you (`ollama pull`, or
`docker exec gatelane-ollama ollama pull`, and `magnitude models pull` for Magnitude).
If no download command is available it prints the exact manual command.

or by hand in `.env`:

```sh
MODEL_ORDER=local
LOCAL_LLM_BASE_URL=http://localhost:11434
LOCAL_LLM_MODEL=qwen2.5-coder:7b
OPENROUTER_API_KEY=
```

`make doctor` confirms the server answers and lists the models it has.

## Pick a bigger model

The compose file pulls `${LOCAL_MODEL:-qwen2.5-coder:7b}`:

```sh
cd stack && LOCAL_MODEL=qwen2.5-coder:32b docker compose up -d pull
```

Or pull it directly:

```sh
docker exec -it gatelane-ollama ollama pull qwen2.5-coder:32b
```

Then set `LOCAL_LLM_MODEL` to the same name. The wizard lists whatever the server
has, so you can pick from it rather than typing.

## GPU

Uncomment the `deploy:` block in `stack/docker-compose.yml` if you have an NVIDIA
card and the container toolkit installed. On macOS there is no GPU passthrough in
Docker; either run Ollama natively (`brew install ollama && ollama serve`) and keep
`LOCAL_LLM_BASE_URL=http://localhost:11434`, or accept CPU speed.


## Magnitude: a bigger model on the same laptop

Magnitude (https://magnitude.dev) is an inference engine that splits a
mixture-of-experts model across VRAM, RAM and SSD, and prefetches the experts each
token needs. That lets an everyday Mac or PC run a model several times larger than
its memory would otherwise hold. It is Apache-2.0, and gatelane does not install
it for you.

```sh
# install it from magnitude.dev, then:
magnitude serve                     # the API comes up on port 10100
magnitude models pull <model-id>    # or pick one in its app
magnitude models list               # the ids that are ready
```

Point Gatelane at its OpenAI API. The base URL carries a path, not just a port:

```sh
MODEL_ORDER=local
LOCAL_LLM_BASE_URL=http://127.0.0.1:10100/inference
LOCAL_LLM_MODEL=<the exact id from `magnitude models list`>
```

`make wizard` offers Magnitude by name and fills that base URL in, so typing the
bare host only bites outside the wizard. A bare `http://127.0.0.1:10100` answers
404: the root is the app, and the API lives under `/inference`. `make doctor`
names the engine once it answers.

**Keeping it up.** When the wizard finds nothing on the port it offers to start
Magnitude and keep it running, with no sudo: a launchd agent at
`~/Library/LaunchAgents/dev.gatelane.local.magnitude.plist` on macOS, or a
systemd user unit at `~/.config/systemd/user/dev.gatelane.local.magnitude.service`
on Linux. It starts at login, comes back after a crash, and logs to
`~/.gatelane/logs/magnitude.log`. `make doctor` says whether it is installed and
running. Stop it with `launchctl bootout gui/$(id -u)/dev.gatelane.local.magnitude`
(Linux: `systemctl --user disable --now dev.gatelane.local.magnitude.service`).
A machine that must serve before anyone logs in needs Magnitude's own LaunchDaemon
instead: it is in their CLI-only guide and needs `sudo`, so Gatelane never installs
it for you.

Two things to know:

- **The first request loads the model** and can take a minute. Warm it before a
  task with `magnitude models load <model-id>`, or the first task eats that time.
- **Only the exact id works.** Magnitude rejects display names, so copy the id from
  `models list`, not the name shown in its app.

Magnitude and Ollama are interchangeable from Gatelane's side: both speak
`{base}/v1/chat/completions` and `{base}/v1/models`. Pick Magnitude when the model
you want does not fit in memory, Ollama when you want one `make local` command.

## Any OpenAI-compatible server works

The bridge only calls `POST {base}/v1/chat/completions` and reads
`choices[0].message.content`, and `GET {base}/v1/models` to check. So llama.cpp's
server, Magnitude, LM Studio, vLLM, text-generation-webui and friends all work:

```sh
LOCAL_LLM_BASE_URL=http://localhost:8080    # /v1 is added for you if missing
LOCAL_LLM_MODEL=whatever-the-server-calls-it
```

## What a local model can and cannot do

**Can**: rename things, add a test, fix a failing test with the error in hand,
small UI tweaks, writing a doc, following an explicit recipe in the task.

**Cannot reliably**: hold a large file in its head, jump across five files to find
the root cause, or recover from a broken build twice in a row. Those are the tasks
to send to a frontier model.

A practical split: `MODEL_ORDER=local,openrouter`. The cheap local model takes the
routine work; when it is not enough, switch the coding model for a task or run it
with OpenRouter again. The tasks themselves do not change.

## Speed and memory notes

- 7B at Q4 needs about 5 GB of RAM; 32B needs about 20 GB. Docker adds a little.
- `OLLAMA_KEEP_ALIVE=30m` is set in the compose file so the model is not reloaded
  between tasks; raise it for a long session.
- First token latency dominates a task's wall time on CPU. If a task feels slow,
  check whether the agent is re-reading the same files repeatedly — a tighter task
  brief fixes that more than a bigger model does.
