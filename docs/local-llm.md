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

## Any OpenAI-compatible server works

The bridge only calls `POST {base}/v1/chat/completions` and reads
`choices[0].message.content`, and `GET {base}/v1/models` to check. So llama.cpp's
server, LM Studio, vLLM, text-generation-webui and friends all work:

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
