.PHONY: serve

serve:
	@npm run build
	@./scripts/serve.sh
