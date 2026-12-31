# Training

`brain/training` contains four finite, explicitly launched training systems. They
share this umbrella because they produce model artifacts, while keeping separate
datasets, scheduling, ownership, and deployment decisions.

- [Coding LoRA](coding-lora/README.md) prepares coding episodes, launches the shared Docker trainer and connects Qwen Code to the selected coder adapter.
- `personalization/` builds profile-owned datasets from the canonical Curator
  store and launches local LoRA, remote LoRA, or full fine-tuning. The Training
  Wizard, automatic-training policy, and Sleep Workflow (`training.personalization`)
  share the one Core launch owner; nothing in this directory schedules itself.
- `environment-action-selector/` owns the sanitized system dataset, independent
  folds, evaluation, scoring, and export for the environment action selector.
  Its candidates are not deployed automatically.
- `subconscious-governor/` synthesizes 5 Hz multimodal companion episodes
  (`world_simulator.py`, `contract.py`) and trains/exports the 15.05M-parameter
  recurrent `SubconsciousCore` (`subconscious_core_v1`) ONNX + Float32 policy
  bundle under `out/subconscious-governor/active/` for Active Operator.

Generated runs belong under ignored output/profile locations, not in this source
tree. See each subfolder's README or the user training guide for commands.
