.PHONY: help wizard doctor prune dev cli lint test smoke local stop logs clean restart tune model-sync

NODE ?= node

help:
	@echo "Gatelane"
	@echo "  make wizard   ask for every value, check it, write .env"
	@echo "  make doctor   check an existing setup without changing anything"
	@echo "  make prune    remove local Cline session artifacts older than 7 days (PRUNE_DAYS=N to change)"
	@echo "  make dev      run the bridge in the foreground"
	@echo "  make cli ARGS='status'  run the terminal/CI CLI without Telegram"
	@echo "  make tune ARGS='--task \"...\"'  improve the queue harness from finished tasks (harness2 sidecar)"
	@echo "  make model-sync  switch every bridge to OpenRouter's most popular model now"
	@echo "  make watchdog  check every bridge for stuck sessions, dead processes and queued replies"
	@echo "  make restart  restart every bridge without unloading it"
	@echo "  make local    start a local model with docker compose"
	@echo "  make lint     parse every file (what CI runs first)"
	@echo "  make test     run the bridge tests"
	@echo "  make smoke    the whole loop end to end, with fakes and no network"
	@echo "  make stop     stop the local model"
	@echo "  make clean    remove logs and the local model volume"

wizard:
	@$(NODE) scripts/wizard.mjs

doctor:
	@$(NODE) scripts/doctor.mjs

PRUNE_DAYS ?= 7
prune:
	@$(NODE) scripts/prune.mjs --days $(PRUNE_DAYS)

dev:
	@$(NODE) bridge/src/bridge.mjs

restart:
	@$(NODE) scripts/restart.mjs

ARGS ?= help
cli:
	@$(NODE) bridge/src/cli.mjs $(ARGS)

tune:
	@$(NODE) scripts/tune.mjs $(ARGS)

model-sync:
	@$(NODE) scripts/model-sync.mjs $(ARGS)

watchdog:
	@$(NODE) scripts/watchdog.mjs $(ARGS)

lint:
	@for f in $$(find bridge scripts -name '*.mjs'); do $(NODE) --check $$f || exit 1; done

test:
	@cd bridge && $(NODE) --test test/*.test.mjs

smoke:
	@$(NODE) scripts/smoke.mjs

local:
	@cd stack && docker compose up -d
	@echo "Local model starting. Check it with: curl -s localhost:11434/api/tags"

stop:
	@cd stack && docker compose down

logs:
	@cd stack && docker compose logs -f --tail=50

clean:
	@cd stack && docker compose down -v
	@rm -rf logs/ .evidence/
