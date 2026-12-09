.PHONY: help wizard doctor dev lint test smoke local stop logs clean license

NODE ?= node

help:
	@echo "Gatelane"
	@echo "  make wizard   ask for every value, check it, write .env"
	@echo "  make doctor   check an existing setup without changing anything"
	@echo "  make dev      run the bridge in the foreground"
	@echo "  make local    start a local model with docker compose"
	@echo "  make lint     parse every file (what CI runs first)"
	@echo "  make test     run the bridge tests"
	@echo "  make smoke    the whole loop end to end, with fakes and no network"
	@echo "  make license  run the seat service on localhost"
	@echo "  make stop     stop the local model"
	@echo "  make clean    remove logs and the local model volume"

wizard:
	@$(NODE) scripts/wizard.mjs

doctor:
	@$(NODE) scripts/doctor.mjs

dev:
	@$(NODE) bridge/src/bridge.mjs

lint:
	@for f in $$(find bridge scripts seats -name '*.mjs'); do $(NODE) --check $$f || exit 1; done

test:
	@cd bridge && $(NODE) --test test/*.test.mjs
	@$(NODE) --test seats/test/*.test.mjs

license:
	@$(NODE) seats/src/server.mjs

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
	@rm -rf logs/ evidence/
