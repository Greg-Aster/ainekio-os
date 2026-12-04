# Training

`brain/training` contains three finite, explicitly launched training systems. They
share this umbrella because they produce model artifacts, while keeping separate
datasets, scheduling, ownership, and deployment decisions.

- `personalization/` builds profile-owned datasets from the canonical Curator
  store and launches local LoRA, remote LoRA, or full fine-tuning. The Training
  Wizard, automatic-training policy, and Sleep Workflow (`training.personalization`)
  share the one Core launch owner; nothing in this directory schedules itself.
- `environment-action-selector/` owns the sanitized system dataset, independent
  folds, evaluation, scoring, and export for the environment action selector.
  Its candidates are not deployed automatically.
- `salience-governor/` synthesizes 1 Hz salience episodes matching
  `SALIENCE_FEATURE_SPEC_V1` and trains/exports the recurrent `salience_gru_v1`
  ONNX + Float32 policy bundle under `out/salience-governor/` for Active Operator.

Generated runs belong under ignored output/profile locations, not in this source
tree. See each subfolder's README or the user training guide for commands.
