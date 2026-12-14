.PHONY: check render
check:
	bun test studio

render:
	cd studio && mkdir -p out && bun render.mjs mix.js "out/$$(bun -p 'crypto.randomUUID()')" pulse.wav air.wav sub.wav bells.wav
