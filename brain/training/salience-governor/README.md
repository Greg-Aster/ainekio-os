# Salience Governor Training (`salience_gru_v2`)

`brain/training/salience-governor` trains and exports the 1 Hz recurrent neural Salience Governor (`SalienceGovernorGRU`) consumed by `packages/core/src/active-operator/salience-gru.ts`.

## Architecture & Contract

- **Feature Contract:** `SALIENCE_FEATURE_SPEC_V1` (`44` normalized `Float32` features + `44` `validMask` floats = `88` inputs per 1 Hz tick) defined in `packages/core/src/active-operator/salience-features.ts`.
- **Recurrent Backbone:** `Linear(88 -> 96)` -> `LayerNorm(96)` -> `SiLU` -> 2-layer `GRU(96 -> 96)` -> `LayerNorm(96)`.
- **Outputs:**
  - `gate_logits` (`[1, 3]`): `['continue', 'stay_available', 'propose_switch']`
  - `activity_scores` (`[1, 8]` in `[0, 100]`):
    `['robot-autonomy-executor', 'reflector', 'curiosity', 'train-of-thought', 'desire-agent', 'dreamer', 'mood', 'sleep-workflow']`
  - `h_out` (`[2, 1, 96]`): next recurrent hidden state
- **Deterministic Safety & Queue Boundary:** Layer A (`packages/core/src/active-operator/governor.ts`) and `UnifiedQueueManager` own hard safety, in-flight deduplication, single embodied-goal continuity, curiosity `max-open` admission, and unchanged-evidence rumination gates. Layer B (`salience_gru_v2`) governs 1 Hz autonomous salience across both `Semi-Auto` (smooth `[0..100%]` integration) and `Full Auto` (authoritative `continue` / `stay_available` / `propose_switch`), yielding cleanly whenever direct human speech or requests are active.

## Output Location

Generated datasets, checkpoints, ONNX graphs, and IEEE-754 Float32 weight bundles belong exclusively under ignored `out/salience-governor/` (never committed into `brain/` or `packages/`):

- `out/salience-governor/active/salience_gru_v2.onnx` — static opset-17 ONNX graph verified with `onnx.checker` and `onnxruntime`
- `out/salience-governor/active/salience_gru_v2.weights.bin` — IEEE-754 little-endian `Float32` weight bundle
- `out/salience-governor/active/salience_gru_v2.manifest.json` — tensor shapes, offsets, SHA-256, feature/action spec, evaluation metrics, and `onnxruntime` golden rollout parity vectors

## Commands

Run training + ONNX/weight export (requires PyTorch + `onnx` + `onnxruntime`):

```bash
/home/greggles/Ainekio/build/microduck-training-env/bin/python \
  brain/training/salience-governor/train_salience_gru.py \
  --output-dir out/salience-governor/active
```
