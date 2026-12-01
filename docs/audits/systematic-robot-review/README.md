# Systematic robot review

This is coverage and repair evidence for the Installation Owner's cross-repository
review request of 2026-10-29. It is not another runtime authority or team backlog.
The review is incomplete. A file census is not a code review.

## Coverage and resume

`inventory.json` records authored source, configuration and tests, content hashes,
review status and reviewed ranges. `exclusions.json` records excluded Git candidate
paths and the ignored-tree boundary. Generated evidence classification is still
being refined; current counts are provisional. No whole-repository review is claimed.
On resumption, refresh hashes before trusting reviewed status: changed reviewed
files require another review. Partial call-path reads never count as whole files.

Current checkpoint: **paused at the user's explicit request**. Receipt recovery and
Bridge observation delivery candidates pass isolated checks; neither repair has
been integrated into the working repositories. Resume only when the user requests it.
Next: finish the corrected Bridge regression, review both complete diffs, coordinate
integration, update coverage, then continue unowned robot execution paths.

Ownership coordination is with the existing Coding Agent Orchestrator and Code
Repair lead. Their backlog remains authoritative for team assignments. Six files
are reserved for this reviewer in an isolated candidate: MetaHuman's
`brain/agents/environment-bridge/{core.ts,core-lifecycle.spec.ts,feedback-correlation.ts,feedback-correlation.spec.ts}`
and Ainekio's `Master/gateway/environment_adapter/action_receipts.py` and
`Emulator/tests/test_action_receipts.py`. Feedback-correlation currently needs no edit.
Do not overlap speech, context, Freestyle, Robot Status, Goal Review or autonomy
startup work assigned to other agents. Reconfirm reservations before integration.

Machine-local candidate, baseline hashes and test evidence live under
`/home/greggles/Documents/Codex/2026-10-29/task/systematic-robot-review/`.
Inventory refresh currently uses `/tmp/systematic-robot-inventory.py` and the existing
`scripts/create-audit-inventory.ts --list` command. Preserve unrelated working changes.

## Repair ledger

| ID / owner | Defect, cause and consequence | Repair and verification | Remaining uncertainty |
| --- | --- | --- | --- |
| R1 — Ainekio `Master/gateway/environment_adapter/action_receipts.py`, `_queue` (baseline lines 271–279); regression `Emulator/tests/test_action_receipts.py` | An observation carrying an older result marks the current action result observed. A newer terminal result can then lose its recovery obligation across restart and become eligible for pruning. Adapter feedback and observation producers are asynchronous. | Candidate ties the flag to exact current receipt content in the existing SQLite transaction. Regression reproduces completed and cancelled cases across restart, acknowledgement, pruning and repeated recovery, without rerunning physical work. Both subcases fail before repair; all 26 receipt tests pass afterward with socket/process audit hooks. | Candidate only. Combined suite also preserves another writer's COMMIT-failure rollback fix: 27/27 pass. Writer identification blocks integration; no live activation or hardware qualification. |
| R2 — MetaHuman `brain/agents/environment-bridge/core.ts`, observation/feedback delivery (baseline lines 846–1000); regression `core-lifecycle.spec.ts` | Bridge computes observation timing then posts the original observation. Diagnostics are discarded. Feedback enrichment is also computed then discarded, but posting that enrichment would break immutable feedback replay identity. | Candidate forwards timed observations, removes abandoned feedback enrichment/clone/duration work, and preserves exact raw feedback and local timing bookkeeping. Core strips delivery timing for immutable observation comparison; receipt events require exact payload identity. Corrected regression fails on original observation timing and passes with the repair; 24/24 bridge tests pass, including unchanged immutable receipt replay assertions. | Initial experiment enriching feedback correctly failed existing replay coverage and was discarded. Two image assertions now check unchanged image evidence plus permitted timing metadata. No claim of improved physical latency. |

Tests use temporary storage and fake transport. Node tests run in isolated network
and PID namespaces; Python tests reject socket connections/binds and process launch.
No services, training, firmware or hardware are started or operated. Passing isolated
tests establishes the tested handoffs, not that the live robot works.

Paused checkpoint: inventory currently contains 1,747 MetaHuman and 1,829 Ainekio candidate authored files; 2,536 Git candidate paths are excluded. Generated research-data classification remains incomplete. Full-file reads have not yet been reconciled into inventory review status, so no completed coverage count is claimed. Do not mistake zero marked rows for no work, or the census for review. Candidate patches and before/after logs are preserved in the machine-local location above. No test process from this batch remains running.
