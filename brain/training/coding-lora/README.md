# Coding LoRA

Run commands from the MetaHuman repository root. Keep local transcripts, schema,
benchmarks, datasets, adapters and logs in ignored `out/coding-lora/`.
The original plan there records historical paths. The existing dataset owner
identifier `ainekio-coding-lora` is part of the trainer's manifest contract.

Run `node --import tsx brain/training/coding-lora/launch_runpod_coding_lora.mjs --check-local`
to check the inputs, scan both datasets and check manifest flags offline.
Without that flag the launcher can contact RunPod and incur charges.
It packages `docker/runpod-trainer/train_coding_loop.py`, also used by serverless training.

`inspect_transcripts.py` inventories local sessions. `extract_episodes.py` scrubs
and extracts examples. `build_windows.py` consumes the canonical episodes,
captured Qwen schema and tokenizer to rebuild supervised windows.
`run_benchmark.py` uses the checked-in evaluation tasks. Check each script's
`--help` before regenerating existing datasets or evaluation results.

The user service assumes a checkout at `~/metahuman` and the Ainekio profile.
Install the service file in `~/.config/systemd/user/`, reload the user manager
and restart `ainekio-coding-proxy.service` after changes. It reads the profile's
default coder path and scale per request, resolves the adapter against the
local llama-server on port 8080, and serves Qwen Code on 127.0.0.1:48416.
GET /proxy-status shows configuration. A chat completion exercises adapter lookup.
