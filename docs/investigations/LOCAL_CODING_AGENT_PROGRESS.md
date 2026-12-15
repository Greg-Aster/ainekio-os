# Ainekio local coding agent progress

## Intent

Give Ainekio a local coding workflow that can inspect its current source, trace
an incident through the running system, and propose and test a scoped repair.
Evaluate stock Qwen4-35B-A3B first, then use reviewed coding examples to train a
candidate LoRA and compare it on held-out incidents.

## Current state

- Qwen4-35B-A3B is available through local llama.cpp on DNDIY. A direct text
  smoke prompt returned successfully. The Ainekio 35B preset uses this base
  with companion and tool-loop adapters for embodied roles, with separate
  0.8B routing specialists. That preset does not establish a local coding run.
- Ainekio OS already owns terminal sessions through
  [TerminalRuntime](../../packages/core/src/terminal/runtime.ts). The
  [provider directory](../../packages/core/src/terminal/providers/) contains
  existing coding-agent integrations. A Qwen-backed terminal session has yet
  to be validated.
- The existing [system architecture](../robot/SYSTEM_ARCHITECTURE.md),
  [maintained source map](../technical/MAINTAINED_SURFACE.md), and both repos'
  `AGENTS.md` provide the starting map. The
  [Companion Notebook](COMPANION_NOTEBOOK.md) and [Known Issues](../KNOWN_ISSUES.md)
  provide dated incident context. This progress file links to those owners.
- No local coding harness was installed or configured for this work. No
  baseline, dataset, or coding LoRA has been produced.

## First milestone

Run stock Qwen4-35B-A3B through a local coding harness against one read-only
case. [Pi](https://pi.dev/packages/pi-llama-cpp) is a candidate because it can
connect to the existing llama.cpp server. Use a coding session distinct from
the companion's persona and tool-loop roles. Record the base artifact,
quantization, adapter state, harness, reasoning settings, and available tools
so the run can be repeated.

Give the agent a saved simulator action ID and ask it to trace the request
from Environment Mode through Active Task, the Work Coordinator, Environment
Bridge, and Body Control. A passing answer identifies the producer and
consumer at each handoff, cites current source and corroborating receipts,
and identifies the first missing evidence without inferring physical
completion. No source edits or movement are needed for this case.

Start with the existing owner documents plus repository search. If the run
shows difficulty finding symbols, try the compact
[Aider repository map](https://aider.chat/docs/faq.html) and repeat with the
same prompt and model. Changes to repository structure should follow a
demonstrated discovery problem.

## Training and evaluation

Choose the harness and baseline before collecting examples. Capture reviewed
incidents with the source revision, supplied evidence, files and tools used,
owner diagnosis, scoped patch, and actual test results. Keep related incidents
and variants together when splitting training from evaluation. Exclude
credentials, private profile content, and unreviewed robot claims.

Evaluate stock 35B and the candidate coding LoRA with the same harness, model
settings, and frozen cases. Score owner identification, evidence accuracy,
scope, regression reproduction, and test results. Keep the coding adapter
assigned to a coding role and make activation a separate owner decision after
evaluation.

## Progress log

- 2026-12-14 Pacific. Recorded the current local model and terminal owners,
  candidate harness, first read-only case, and LoRA evaluation criteria.
  The next work is the stock-model baseline.
