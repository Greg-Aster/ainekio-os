# GGUF Internals, `llama.cpp` Native Tool/Reasoning Support, Provider Stack Audit & Open-Source Agent Loop Feasibility

**Workstream:** `WS-3`  
**Date:** 2026-11-27  
**Scope:** Read-only systems & ML feasibility audit of Qwen3.5 GGUF templates, `llama.cpp` server internals, MetaHuman's LLM provider/router/node stack, live `:8080` empirical benchmarks, and open-source agentic loop patterns. No production source, GGUF artifact, systemd unit, or configuration file was modified.

---

## Executive Verdict

Native multi-step reasoning, structured OpenAI tool calling (`tools` / `tool_calls` / `role: "tool"`), and ~97–100% KV-cache prefix reuse (including already-encoded multimodal vision embeddings) **already work out of the box** on the running local `llama-server` (`:8080`) for both `qwen3.5:9b` and `environment-0.8b-base`.

What is missing is purely in MetaHuman's TypeScript transport and graph layers:

1. **`packages/core/src/providers/llama-cpp.ts`, `types.ts`, `bridge.ts`, `model-router.ts`, and `nodes/llm/*`** drop every tool-calling and multi-step reasoning field (`tools`, `tool_choice`, `tool_calls`, `role: "tool"`, `tool_call_id`, assistant `reasoning_content` round-trip, `finish_reason`, `timings.cache_n`). Two lines actively break tool calls today: `llama-cpp.ts:197` throws whenever `message.content` is empty (standard for `finish_reason: "tool_calls"`), and `model-router.ts:109-111` replaces empty `content` with `"[Response incomplete - thinking exceeded token limit]"` whenever `thinking` is present.
2. **MetaHuman's context builders destroy `llama-server`'s slot KV cache on every turn** by mutating timestamps, status snapshots, and prompt preambles inside a single-turn `[system, user]` rebuild. Live benchmarks on `:8080` prove that keeping an append-only prefix with `role: "tool"` deltas cuts 2,500-token prefill from **682 ms → 102 ms** (**6.7× faster**) on `qwen3.5:9b`, **171 ms → 28 ms** (**6.1× faster**) on `environment-0.8b-base`, and cuts multimodal vision follow-up prefill from **950 ms → 99 ms** (**9.6× faster**) by reusing cached `<|image_pad|>` embeddings without re-running `mmproj`.
3. **Neither GGUF nor `llama-server` executes robot commands inside C++.** Modern agent harnesses (Codex, Gemini CLI, Qwen-Agent, DeepSeek) only need a ~60-line host `while (tool_calls)` driver that executes tools through canonical owners and appends `assistant` (`content`, `reasoning_content`, `tool_calls`) + `role: "tool"` deltas.

---

## 1. Dissection: What Lives in the GGUF vs. `llama.cpp` vs. the Host Driver

### 1.1 GGUF Binary Inspection (`Qwen3.5-0.8B` vs. `Qwen3.5-9B`)

Direct binary header extraction from both GGUF artifacts establishes that both models share the **`qwen35` hybrid recurrent+attention architecture** (3 Gated DeltaNet SSM layers per 1 full attention layer, `full_attention_interval = 4`, 248,320-token vocabulary, 262,144-token trained context):

| GGUF Metadata Key | `models/llama-cpp/Qwen3.5-0.8B/base.BF16.gguf` | `models/llama-cpp/Qwen3.5-9B/Qwen3.5-9B-Q4_K_M.gguf` |
| --- | --- | --- |
| GGUF version / tensors / KV entries | v3 / 320 / 43 | v3 / 427 / 46 |
| `general.architecture` | `qwen35` | `qwen35` |
| `general.size_label` / `file_type` | `752M` / `32` (BF16) | `9B` / `15` (`Q4_K_M`, imatrix calibrated) |
| `qwen35.block_count` / `full_attention_interval` | `24` / `4` (18 SSM + 6 Attn) | `32` / `4` (24 SSM + 8 Attn) |
| `qwen35.embedding_length` / `feed_forward_length` | `1024` / `3584` | `4096` / `12288` |
| `qwen35.attention.head_count` / `head_count_kv` | `8` / `2` | `16` / `4` |
| `qwen35.ssm.{conv_kernel,state_size,group_count,inner_size}` | `4 / 128 / 16 / 2048` | `4 / 128 / 16 / 4096` |
| `qwen35.context_length` (trained) | `262144` (served preset `n_ctx = 8192`) | `262144` (served preset `n_ctx = 8192`) |
| `tokenizer.ggml.{eos_token_id,padding_token_id,add_bos_token}` | `248046` (`<\|im_end\|>`) / `248055` / `False` | `248046` (`<\|im_end\|>`) / `248055` / `False` |
| `tokenizer.chat_template` length | **7,991 chars** (Unsloth patched) | **7,816 chars** (stock Qwen3.5) |

#### What Lives Inside `tokenizer.chat_template` (Plain Explanation)

A GGUF file contains **weights, vocabulary/merges, architecture hyperparameters, and one Jinja2 text-rendering script (`tokenizer.chat_template`)**. It has no code interpreter, network stack, or loop runtime. The embedded Jinja2 program performs five exact formatting transformations on every request:

1. **Tool Schema Injection (`<tools>`):** When `tools` is a non-empty array, the template opens `<|im_start|>system\n`, prints `# Tools\n\nYou have access to the following functions:\n\n<tools>`, serializes each tool with `tool | tojson`, closes `</tools>`, appends the XML tool-call instruction block (`<tool_call>\n<function=name>\n<parameter=k>\nvalue\n</parameter>\n</function>\n</tool_call>`), and appends the caller's system prompt after `\n\n`. **Because `<tools>` precedes the caller's system prompt, the tool schema prefix stays cacheable even if the system prompt changes** (observed directly as `cache_n = 255–257` tokens in Section 3).
2. **Multimodal Vision/Video Marker Injection (`render_content` macro):** Iterates over typed content arrays (`[{type: "text", ...}, {type: "image_url", ...}]`), emits `<|vision_start|><|image_pad|><|vision_end|>` (or `<|video_pad|>`), optionally counts media when `add_vision_id` is set, and **throws `System message cannot contain images.` if media appears in a `system` message**. Notably, `render_content` works identically on `user` and `tool` messages.
3. **XML Tool-Call Serialization on Historical Assistant Messages:** Renders `message.tool_calls` (supporting both OpenAI `{function: {name, arguments}}` and flat `{name, arguments}`) into `<tool_call>\n<function=NAME>\n<parameter=KEY>\nVAL\n</parameter>\n</function>\n</tool_call>`, JSON-encoding mapping/list values and stringifying scalars.
4. **Consecutive `role: "tool"` Coalescing into `<tool_response>`:** Wraps one or more consecutive `role: "tool"` messages into a single `<|im_start|>user\n<tool_response>\n{content}\n</tool_response>...<|im_end|>\n` block so parallel tool results stay grouped without repeating `<|im_start|>user`.
5. **Automatic Interleaved Thinking Retention & Historical Pruning (`ns.multi_step_tool` & `ns.last_query_index`):**
   ```jinja2
   {%- set ns = namespace(multi_step_tool=true, last_query_index=messages|length - 1) %}
   {%- for message in messages[::-1] %}
       {%- set index = (messages|length - 1) - loop.index0 %}
       {%- if ns.multi_step_tool and message.role == "user" %}
           {%- set content = render_content(message.content, false)|trim %}
           {%- if not(content.startswith('<tool_response>') and content.endswith('</tool_response>')) %}
               {%- set ns.multi_step_tool = false %}
               {%- set ns.last_query_index = index %}
           {%- endif %}
       {%- endif %}
   {%- endfor %}
   ```
   When rendering each `assistant` message (lines 93–107 of the 0.8B template):
   - It reads `message.reasoning_content` if present (or extracts `<think>...</think>` from inline `content`).
   - If **`loop.index0 > ns.last_query_index`** (i.e., the assistant message belongs to the **active multi-step tool trajectory** after the latest real human/task user turn), the template emits **`<|im_start|>assistant\n<think>\n{reasoning_content}\n</think>\n\n{content}`** — preserving working hypotheses across every intermediate tool step **and** keeping the token stream byte-identical to what the model just generated (enabling 100% KV-cache reuse!).
   - If **`loop.index0 <= ns.last_query_index`** (i.e., an earlier completed turn before a new `role: "user"` query), the template emits **`<|im_start|>assistant\n{content}`** — automatically stripping old `<think>` traces so stale chain-of-thought does not consume context budget on later turns.
   - Finally, when `add_generation_prompt` is true:
     - `enable_thinking == true` → emits `<|im_start|>assistant\n<think>\n` (forces open thinking block).
     - `enable_thinking == false` (or undefined) → emits `<|im_start|>assistant\n<think>\n\n</think>\n\n` (prefills an empty closed thinking block to bypass reasoning).

#### Critical Differences Between the 0.8B and 9B GGUF Templates

The two templates are **not identical** (`7,991` chars in `0.8B` vs. `7,816` chars in `9B`):

| Behavior | `Qwen3.5-0.8B` (Unsloth-patched template) | `Qwen3.5-9B` (Stock Qwen3.5 template) | Practical Consequence for MetaHuman |
| --- | --- | --- | --- |
| Multiple / `developer` system messages | Merges up to 2 leading `system`/`developer` messages (`num_sys`), silently skips later system messages | Only checks `messages[0].role == 'system'`; **raises `System message must be at the beginning.`** for any later `system` message; **raises `Unexpected message role.`** for `developer` | Always emit **at most one `system` message at index 0** (never mid-conversation `system` or `developer` roles). |
| Conversations with no `user` message | Allowed (`ns.multi_step_tool` stays `true`) | **Raises `No user query found in messages.`** if no non-`<tool_response>` `role: "user"` exists | Always include at least one real `role: "user"` message before tool/assistant turns. |

---

### 1.2 What Lives in `llama.cpp` (`vendor/llama.cpp` & Deployed Shared Host Binary)

> **Version & Deployment Provenance:** The checked-in source reference is `vendor/llama.cpp` at commit `3de52ac38`. The live systemd unit (`llama-cpp.service`) executes the built router binary `external/llama.cpp/dynamic-kv-05c0a5e-r3-vision-demand/bin/llama-server` (`build 261`, commit `9976b6fb`) with `LLAMA_CUDA_DYNAMIC_KV=1`, `--models-preset ~/.config/llama.cpp/models.ini`, `--models-max 0`, and per-model worker presets (`--jinja`, `--mmproj-on-demand`, `--ctx-size 8192`, `--kv-unified`, `--parallel 1`, `--flash-attn on`, `--sleep-idle-seconds 900`). Note that upstream `vendor/llama.cpp` replaced legacy `common/chat-parser.cpp` with `common/chat-peg-parser.cpp`, `common/chat-auto-parser-*.cpp`, and dedicated template handlers in `common/parsers/*.cpp`.

#### 1. Jinja Rendering, Tool Parsing, and Lazy Grammar Constrained Decoding
- **Request Ingestion (`vendor/llama.cpp/tools/server/server-common.cpp:1348-1565`, `oaicompat_chat_params_parse`):**
  - Parses OpenAI `tools`, `tool_choice` (`auto` | `required` | `none`), `parallel_tool_calls`, `reasoning_format`, `reasoning_effort`, `reasoning_budget_tokens`, `chat_template_kwargs` (including `enable_thinking`), and `messages` (including `role: "tool"`, `tool_call_id`, `tool_calls`, `reasoning_content`, and multimodal `image_url` arrays via `oaicompat_content_load_media`, lines `1274-1325`).
  - Requires `--jinja` whenever `tools` or non-default `tool_choice` is supplied (already enabled in both `qwen3.5:9B` and `environment-0.8b-base` presets!).
- **Qwen3.5 Dedicated PEG Parser & Grammar (`vendor/llama.cpp/common/chat.cpp:1412-1420`, `common/parsers/qwen3-coder.cpp:3-208`):**
  - Detects Qwen3.5's XML template (`<tool_call>`, `<function=`, `<parameter=`) and selects `common_chat_params_init_qwen3_coder` (`COMMON_CHAT_FORMAT_PEG_NATIVE`).
  - Registers `thinking_start_tag = "<think>"`, `thinking_end_tags = {"\n</think>", "</think>", "<tool_call>"}`, and `message_delimiters` (`<|im_start|>user\n<tool_response>` as `COMMON_CHAT_ROLE_TOOL`, `<|im_start|>user` as `COMMON_CHAT_ROLE_USER`, etc., lines `32-38`).
  - Builds a **PEG parser + GBNF grammar** directly from the request's `tools` JSON Schemas (`lines 99-205`):
    - Under `tool_choice: "auto"`, enables **`grammar_lazy = true`** triggered on the word `<tool_call>` (`lines 194-204`). Free-form thinking and natural prose run unconstrained; the instant `<tool_call>` is emitted, the GBNF grammar locks generation to valid tool names, required parameters (in any order via `p.permute`, line `153`), and typed JSON/string values.
    - Under `tool_choice: "required"`, enforces `min_calls = 1` with eager grammar constraint (`line 165`), guaranteeing a valid tool call even on small models (`0.8B`).
- **Response Serialization (`vendor/llama.cpp/tools/server/server-task.cpp:159-229, 406-445`):**
  - `common_chat_session` / `common_chat_peg_parse` (`common/chat.cpp:1781-1840`) parses generated tokens into `common_chat_msg { content, reasoning_content, tool_calls[] }`.
  - `to_json_oaicompat_chat()` assigns unique `tool_call.id`s (`set_tool_call_ids`), sets `finish_reason = msg.tool_calls.empty() ? "stop" : "tool_calls"` (`server-task.cpp:416`), and returns OpenAI-standard `choices[0].message.{content, reasoning_content, tool_calls}` plus `timings.{cache_n, prompt_n, prompt_ms, predicted_n, predicted_ms}` (`server-common.cpp:143`).

#### 2. Slot KV Cache, Hybrid SSM Context Checkpoints, and Multimodal Vision Prefix Reuse
- **Default Prompt Caching (`server-task.h:78`):** `task_params::cache_prompt` defaults to `true`.
- **LCP Slot Selection & Prefix Matching (`server-context.cpp:1797-1904, 4103-4106`; `server-common.cpp:821-869`):**
  - `get_available_slot()` computes `lcp_len = slot.prompt.tokens.get_common_prefix(task.tokens)` across slots and picks the slot with highest Longest Common Prefix similarity (`slot_prompt_similarity`).
  - When a task starts on a slot (`server-context.cpp:4103-4327`), `n_past = slot.prompt.tokens.get_common_prefix(input_tokens)`. Only tokens from `n_past` onward are evaluated (at least 1 token is always evaluated for logits via `[TAG_PROMPT_LOGITS]`, line `4316`, so an exact append yields `cache_n = prev_total_tokens - 1`).
- **Why Prefix Caching Still Works on Hybrid SSM+Attention `qwen35` Models (`server-context.cpp:2724-2789, 4252-4298, 4391-4588`):**
  - Three-quarters of Qwen3.5's layers are recurrent Gated DeltaNet SSM layers (`llama_memory_can_shift == false`; recurrent state cannot be sliced back to arbitrary positions via `seq_rm`).
  - For pure append turns (standard multi-step tool loop), the live slot recurrent state sits right at `prev_total_tokens`, so prefix reuse is **exact (`cache_n = prev_total_tokens - 1`) with zero rollback**.
  - When a prompt diverges earlier (e.g., when a new user turn causes `ns.last_query_index` to strip old `<think>` blocks, or when a trailing assistant message changes), `llama-server` searches `slot.prompt.checkpoints` (`lines 4252-4290`) — snapshots automatically created at `COMMON_CHAT_ROLE_USER` boundaries (`spans.is_user_start`) and near prompt end (`4 + n_ubatch` and `4` tokens before end, `lines 4503-4531`) — and restores the nearest valid hybrid recurrent+KV checkpoint instead of reprocessing from token 0!
  - Note one subtle rule (`server-context.cpp:4574-4575`): `do_checkpoint = do_checkpoint && !has_mtmd` (no checkpoint is taken immediately after an `mtmd` media chunk; checkpoints occur at text/user boundaries).
- **Multimodal Vision Embedding Cache (`server-common.cpp:840-859, 1274-1325`; `server-context.cpp:4416-4456`):**
  - `oaicompat_content_load_media` decodes `data:image/...;base64,...` into `out_files` and replaces the content part with `media_marker`.
  - `process_mtmd_chunk()` runs `mmproj` once, writes the vision token embeddings into KV/SSM memory, and pushes a lightweight placeholder (`push_back_placeholder`) into `slot.prompt.tokens` tagged with a deterministic media chunk ID (`mtmd_input_chunk_get_id`).
  - On Turn 2+, `server_tokens::get_common_prefix()` (`server-common.cpp:840-859`) checks `id_ai == id_bi && n_tok_a == n_tok_b` and advances `i += n_tok_a - 1` — **reusing 100% of already-encoded `<|image_pad|>` embeddings without calling `mmproj` or re-prefilling vision tokens**, provided the prefix *before* the image is unchanged!

#### 3. Local Repository Patches (`external/llama.cpp/*.patch`)
- **`external/llama.cpp/shared-host-kv.patch`:** Guards CUDA demand-paged KV buffer allocation (`LLAMA_CUDA_DYNAMIC_KV=1`) behind `cuda_backend_for_buffer(buft)` in `src/llama-kv-cache.cpp` so GPU generation workers (`qwen3.5:9B`, `environment-0.8b-base`) dynamically page VRAM while CPU embedding workers (`nomic-embed-text-v1.5`, `qwen3-embedding-0.6b`) keep native CPU allocation on the same shared `llama-server` router.
- **`external/llama.cpp/server-cancellation.patch`:** Calls `cli->stop()` inside `server_http_proxy::cleanup_pipes` (`tools/server/server-models.cpp`) on client abort/disconnect and switches `server_response::recv_with_timeout()` (`tools/server/server-queue.cpp`) from a resetting `wait_for` to a monotonic `steady_clock` deadline `wait_until`. This is essential for mid-loop user interruption/steering: aborting an HTTP request cleanly cancels generation on the worker and frees slot 0 immediately.
- **`external/llama.cpp/json-schema-number-sign.patch`:** Adds GBNF grammar rules in `common/json-schema-to-grammar.cpp` enforcing `exclusiveMinimum: 0` and `exclusiveMaximum: 0` for JSON Schema `number` types.

---

### 1.3 Why Neither GGUF Nor `llama-server` Executes Robot Commands — And Why the Host Loop Is ~60 Lines

- **GGUF is passive data:** weights + tokenizer + a Jinja2 string template.
- **`llama-server`'s `/v1/chat/completions` is strictly an inference + structured-output parsing server:** it renders messages, runs the GPU forward pass, parses `<think>` + `<tool_call>` into JSON, and returns `finish_reason: "tool_calls"`. Even though upstream `vendor/llama.cpp` includes optional `server-tools.cpp` / `server-mcp.cpp`, inspection of `tools/server/server.cpp:283-303` and `server-context.cpp` confirms those only expose standalone WebUI `GET/POST /tools` routes (403 unless explicitly opted in via `--tools`/`--mcp-servers-config`) and are **never invoked inside `/v1/chat/completions`**.
- **Executing robot commands belongs in Ainekio OS Core** because tool execution requires profile authentication, durable execution/effect identities (`executions.sqlite`), Body Control Environment Bridge handoffs, speech delivery receipts, memory stores, and mid-loop user cancellation (`AbortSignal`).
- Consequently, the entire host driver used by Codex, Qwen-Agent, Gemini CLI, and DeepSeek reduces to a compact append-only loop:

```ts
// Conceptual ~60-line canonical native tool-calling host loop (no prompt rebuilding)
const messages: ProviderMessage[] = [
  { role: 'system', content: staticSystemPrompt }, // immutable for entire session/goal -> 100% KV prefix hit
  ...priorCompletedTurns,                          // old <think> automatically stripped by GGUF template
  { role: 'user', content: userRequest },          // pins ns.last_query_index for active goal
];

while (!signal?.aborted) {
  // Drain any mid-loop user steering message without resetting state
  if (steeringQueue.length > 0) {
    messages.push({ role: 'user', content: steeringQueue.shift()! });
  }

  const res = await callLLM({
    role, messages, signal,
    options: { tools, toolChoice: 'auto', enableThinking, cachePrompt: true },
  });

  // Preserve reasoning_content + tool_calls verbatim so GGUF renders the exact cached token stream
  messages.push({
    role: 'assistant',
    content: res.content ?? '',
    ...(res.thinking ? { reasoning_content: res.thinking } : {}),
    ...(res.toolCalls?.length ? { tool_calls: res.toolCalls } : {}),
  });

  if (!res.toolCalls?.length) {
    return res; // Final user-facing answer (finish_reason === 'stop')
  }

  // Execute tool calls through existing canonical owners (Bridge, Memory, TTS, etc.)
  // and append ONLY incremental state deltas as role: "tool" messages.
  for (const tc of res.toolCalls) {
    const delta = await executeCanonicalTool(tc.function.name, tc.function.arguments, { signal });
    messages.push({
      role: 'tool',
      tool_call_id: tc.id,
      content: delta, // string JSON delta or [{type:'text',...}, {type:'image_url',...}]
    });
  }
}
```

---

## 2. Audit of MetaHuman's Current LLM Provider, Router & LLM Node Stack

### 2.1 Missing Native Tool-Calling, Reasoning-Preservation & Cache-Stability Matrix

Static verification across `packages/core/src/providers/`, `model-router.ts`, `llm-backend.ts`, and `nodes/llm/*` found **zero references** to `tool_calls`, `tool_choice`, `tool_call_id`, or `cache_prompt`.

| Capability / Wire Field | `providers/types.ts` | `providers/llama-cpp.ts` | `providers/bridge.ts` | `model-router.ts` | `nodes/llm/*` |
| --- | --- | --- | --- | --- | --- |
| Request `tools` (JSON Schema array) | Missing (`ProviderOptions`) | Not forwarded | Not forwarded | Not forwarded | Not exposed on any node |
| Request `tool_choice` / `parallel_tool_calls` | Missing | Not forwarded | Not forwarded | Not forwarded | Not exposed |
| Message `role: 'tool'` & `tool_call_id` | Forbidden (`'system'\|'user'\|'assistant'` only) | Passes raw `messages` but blocked by TS type & `inspectProviderMessages` | Blocked by TS type; Big Brother flattens roles | Forbidden on `RouterMessage` | All nodes emit only `system`/`user`/`assistant` |
| Assistant message `tool_calls` (history round-trip) | Missing on `ProviderMessage`; `content: null` throws in `inspectProviderMessages:144` | Not supported | Not supported | Missing on `RouterMessage` | Not supported |
| Assistant message `reasoning_content` (history round-trip) | Missing on `ProviderMessage` | Not serialized on history turns | Stripped/not typed | Missing on `RouterMessage` | Discarded by `model_router.node.ts:66` |
| Response `tool_calls` & `finish_reason` | Missing on `ProviderResponse` | **Hard-throws at line 197** when `content` is empty (`finish_reason: "tool_calls"`) | `callRemoteServerProvider:406` also throws on empty `content` | Missing on `RouterResponse`; **`normalizeProviderReasoningResponse:109` overwrites empty `content` with fake token-limit error** | Not returned |
| `cache_prompt` / `id_slot` / `timings.cache_n` | Missing | Relies implicitly on server default `true`; discards `response.timings` | Not propagated | `RouterResponse.cached` exists (line 91) but is **never populated** (dead field) | Context builders bust prefix cache every turn |
| Context-window alignment (`n_ctx`) | N/A | Default `4096`; validates against config (`etc/llm-backend.json` says `262144`) instead of live `n_ctx = 8192` | Forwards config value | Forwards registry value | No budget awareness |

---

### 2.2 Per-File Maintained-Source Audit Records (`AUDIT_PROTOCOL.md` Format)

## packages/core/src/providers/types.ts & packages/core/src/providers/bridge.ts
- **Owner:** Core provider contract & unified provider dispatcher (`packages/core/src/providers/`). Real callers: `model-router.ts`, `providers/llama-cpp.ts`, `providers/remote.ts`, `providers/cloud.ts`, `providers/runpod.ts`, `providers/huggingface.ts`, `ollama.ts`.
- **Summary:** Layer: Core engine. `types.ts` defines `ProviderMessage`, `ProviderOptions`, `ProviderResponse`, multimodal image data-URL validation (`inspectProviderMessages`), and provider classification helpers. `bridge.ts` owns `callProvider()` dispatching across `llama-cpp`, `ollama`, `big-brother`, `remote-server`, direct cloud (`gemini`, `openai`, `openrouter`, `claude`), `runpod_serverless`, `huggingface`, and `mock`. Imports follow Blueprint rules (`packages/core` internal only). Exports are stable.
- **Boundary issues:**
  1. `ProviderMessage.role` (`types.ts:25`) restricts roles to `'system' | 'user' | 'assistant'`, omitting `'tool'`, `tool_call_id`, `tool_calls`, and `reasoning_content`.
  2. `inspectProviderMessages` (`types.ts:143-146`) throws `ProviderInputError` if `message.content` is `null` or `undefined` — breaking standard OpenAI assistant tool-call history messages where `content` is `null` or omitted alongside `tool_calls`.
  3. `ProviderOptions` (`types.ts:179-215`) has `toolAccess?: 'read-only'` (CLI Big Brother only) but lacks `tools`, `toolChoice`, `parallelToolCalls`, `cachePrompt`, `idSlot`, and `reasoningFormat`.
  4. `ProviderResponse` (`types.ts:217-228`) omits `toolCalls`, `finishReason`, and `timings` (`cacheN`, `promptN`, `promptMs`, `predictedN`, `predictedMs`).
  5. `callRemoteServerProvider` (`bridge.ts:405-406`) throws if `content` is empty and drops `thinking`, `tool_calls`, and `finish_reason`, so remote-server proxying would break on native tool calls.
- **Technical debt:** `bridge.ts:425-438` retains hardcoded Ollama model-name substring lists (`COEXIST_MODELS`, `EXCLUSIVE_MODELS`) and a 60-second GPU contention polling loop (`bridge.ts:520-539`) specific to legacy Ollama scheduling. `bridge.ts:126-128` rejects images on `openai`, `openrouter`, and `claude` even though those APIs natively accept images. `remote.ts` likewise lacks `tools`/`tool_calls` support across OpenAI, Anthropic, and Gemini transports.
- **Security/privacy notes:** `parseProviderImageDataUrl` strictly rejects remote `http(s)://` image URLs (SSRF prevention) and enforces size/MIME caps. Credential resolution correctly pulls from profile `resolveCredentials()` with env fallback and never logs keys.
- **Test gap:** `provider-contract.spec.ts` and `multimodal.spec.ts` validate text, image, and JSON-schema transport, but have zero coverage for `tools`, `tool_choice`, `role: "tool"`, `tool_calls`, `reasoning_content` round-trip, or `finish_reason: "tool_calls"`.
- **Recommended action:** **Keep and extend** `ProviderMessage`, `ProviderOptions`, and `ProviderResponse` in `types.ts` (and `bridge.ts` passthrough) as the single canonical provider contract for OpenAI-compatible tool calling, multi-step `reasoning_content`, and KV-cache timing telemetry.

## packages/core/src/providers/llama-cpp.ts
- **Owner:** Core native `llama-server` HTTP transport (`callLlamaCpp`, `embedWithLlamaCpp`, `getLlamaCppStatus`, `getLlamaCppAdapters`, `getLlamaCppProperties`). Real callers: `providers/bridge.ts`, `model-router.ts`, `llm-backend.ts`, `adapters.ts`, `api/handlers/model-registry.ts`.
- **Summary:** Layer: Core engine. Uses Node's native `node:http`/`node:https` with `agent: false` (dedicated socket per router-proxied request) and zero artificial inference timeout (caller `AbortSignal` owns cancellation, honoring `AGENTS.md` and `server-cancellation.patch`). Validates endpoint URL, image capabilities, `maxTokens`, per-request `lora` resolution, and response alias matching.
- **Boundary issues:**
  1. **Hard blocker on tool calls (`llama-cpp.ts:197-199`):** `if (typeof message?.content !== 'string' || !message.content.trim()) throw new Error(...)` crashes on every valid tool-call response (`finish_reason: "tool_calls"`), because Qwen3.5 with `enable_thinking: true` routinely emits `content: ""` + populated `tool_calls`.
  2. **Missing request fields (`llama-cpp.ts:174-193`):** Does not serialize `tools`, `tool_choice`, `parallel_tool_calls`, `cache_prompt`, `reasoning_format`, or `id_slot`.
  3. **Missing response fields (`llama-cpp.ts:213-219`):** Discards `message.tool_calls`, `choice.finish_reason`, and `response.timings` (`cache_n`, `prompt_n`, `prompt_ms`, `predicted_n`, `predicted_ms`), making KV-cache hit/miss regressions invisible in audit logs.
  4. **Context-window validation mismatch (`llama-cpp.ts:28, 158`):** `DEFAULT_LLAMA_CPP_CONFIG.contextWindow` is `4096`, `etc/llm-backend.json` sets `262144`, while the live `llama-server` worker presets enforce `n_ctx = 8192`. `callLlamaCpp` validates `maxTokens < config.contextWindow` against a stale config value rather than the serving worker's real `n_ctx`.
- **Technical debt:**
  1. **Unnecessary per-request `/lora-adapters` HTTP round-trip (`llama-cpp.ts:163-164`):** Every call supplying a path-based `options.lora` executes a blocking `GET /lora-adapters?model=...` before `POST /v1/chat/completions`. Caching adapter ID maps per `(endpoint, model)` with invalidation on error/reload would remove an extra HTTP round-trip on every `0.8B` specialist turn.
  2. **Response alias verification round-trip (`llama-cpp.ts:200-207`):** Because `etc/llm-backend.json` configures `"model": "qwen3.5:9b"` (lowercase) while the live preset canonical ID is `"qwen3.5:9B"` (uppercase, alias `"qwen3.5:9b"`), **every single `qwen3.5:9b` completion triggers `response.model !== config.model` and performs an extra `GET /v1/models` HTTP call after every inference!**
- **Security/privacy notes:** Endpoint validation cleanly blocks credentials, query strings, fragments, and non-HTTP(S) schemes (`validateLlamaCppConfig:36-41`). No secrets or user data persisted.
- **Test gap:** `packages/core/src/llama-cpp.spec.ts` (863 lines) thoroughly tests cancellation, LoRA isolation, embeddings, and JSON-schema modes, and explicitly asserts the old defect at line `157` (`await assert.rejects(..., /no assistant text/)` for empty content without checking `tool_calls`). It lacks any test for `tools`, `tool_choice`, `tool_calls` return, `role: "tool"`, `reasoning_content` round-trip, or `timings.cache_n` reporting.
- **Recommended action:** **Keep and repair in place.** Earliest faulty transition: `llama-cpp.ts:174-219`. Pass `tools`, `tool_choice`, `parallel_tool_calls`, `cache_prompt` (default `true`); accept empty `content` when `Array.isArray(message?.tool_calls) && message.tool_calls.length > 0`; return `toolCalls`, `finishReason`, and `timings`; eliminate the case-mismatch `/v1/models` round-trip by caching/matching aliases.

## packages/core/src/model-router.ts
- **Owner:** Core semantic role-based LLM & embedding dispatcher (`callLLM`, `callLLMText`, `callLLMPrompt`, `callLLMJSON`, `callEmbeddings`, `normalizeProviderReasoningResponse`). Real callers: 62 files across `packages/core/src/` (all LLM/environment/autonomy/agency nodes) and `brain/agents/*`.
- **Summary:** Layer: Core engine. Resolves semantic `ModelRole` through `model-resolver.ts`, merges model defaults with call options, delegates to `providers/bridge.ts`, normalizes `<think>` blocks, and writes `llm_call` / `embedding_call` audit events. Imports follow Blueprint rules.
- **Boundary issues:**
  1. **`RouterMessage` (`model-router.ts:27-30`):** Hardcodes `role: 'system' | 'user' | 'assistant'`; omits `'tool'`, `tool_call_id`, `tool_calls`, and `reasoning_content`.
  2. **`normalizeProviderReasoningResponse` (`model-router.ts:96-113`) corrupts tool-call turns:** When `providerResponse.content` is `""` and `providerResponse.thinking` is non-empty (exact shape of Qwen3.5 `enable_thinking: true` tool calls), line `109-111` fabricates `stripped = '[Response incomplete - thinking exceeded token limit]'`. That would poison every thinking tool-call turn unless guarded by `!providerResponse.toolCalls?.length`.
  3. **Option/response drop (`model-router.ts:208-266`):** Does not forward `tools`, `toolChoice`, `parallelToolCalls`, or `cachePrompt` to `callProvider()`; does not return `toolCalls`, `finishReason`, or `timings` on `RouterResponse`.
  4. **Dead `cached` field (`model-router.ts:91, 288`):** `RouterResponse.cached` is declared and logged in `audit` as `response.cached || false`, but is never assigned anywhere in `callLLM()` — losing visibility into `llama-server`'s `timings.cache_n`.
- **Technical debt:** `isModelAvailable` (`model-router.ts:375-395`) only probes Ollama and blindly returns `true` for `llama-cpp` and other providers, inconsistent with `isEmbeddingServiceAvailable` (`lines 526-548`) which properly checks `getLlamaCppStatus`. `RouterCallOptions.options` uses `[key: string]: any` (`line 55`), weakening type safety for new options like `tools`.
- **Security/privacy notes:** Audit event (`lines 274-293`) logs only metadata (role, modelId, latency, token counts, image boolean), never raw prompts, memories, or user PII.
- **Test gap:** `model-router-embeddings.spec.ts` covers embeddings and `llama-cpp.spec.ts` exercises `callLLM` routing, while `multimodal.spec.ts:115-118` locks in the empty-content thinking fallback string without testing the `tool_calls`-present case.
- **Recommended action:** **Keep and extend** `RouterMessage`, `RouterCallOptions`, `RouterResponse`, `normalizeProviderReasoningResponse` (only emit the incomplete-thinking sentinel when `toolCalls` is absent/empty), and wire `timings.cacheN` into `RouterResponse` and the `llm_call` audit event.

## packages/core/src/llm-backend.ts
- **Owner:** Local/remote backend config persistence (`etc/llm-backend.json`), status detection, and authenticated startup (`startAssignedModelServices`, `startAuthenticatedModelServices`). Real callers: `providers/bridge.ts`, `model-router.ts`, `adapters.ts`, `embeddings.ts`, `api/handlers/llm-backend-*.ts`, Site auth lifecycle.
- **Summary:** Layer: Core engine. Manages backend selection (`llama-cpp` | `ollama` | `remote` | `auto`), caches `etc/llm-backend.json` for 5 s, validates `llamaCpp` config, and delegates local `llama-cpp.service` startup to `bin/llama-cpp-services`.
- **Boundary issues:**
  1. `etc/llm-backend.json` currently records `llamaCpp.contextWindow: 262144` and `llamaCpp.model: "qwen3.5:9b"`, whereas the live `llama-server` preset enforces `n_ctx: 8192` and canonical ID `"qwen3.5:9B"`. Because `llm-backend.ts` treats static `etc/llm-backend.json` as the source of truth for `contextWindow` instead of querying `/props?model=...` (or aligning presets), callers cannot accurately detect when a multi-step agent loop approaches the real `8192`-token limit.
- **Technical debt:** Significant Ollama-centric fallback/auto-start branching remains (`resolveAutoBackend`, `autoSelectBackend`, `ensureBackendRunning`, lines `305-531`) even when `activeBackend` is `llama-cpp`. `startAssignedModelServices` spawns `bin/llama-cpp-services` via `execFile` on every authenticated session change without deduplicating unchanged assignments.
- **Security/privacy notes:** `RemoteBackendConfig.credentials` stores session references in system `etc/llm-backend.json` if configured; keep remote-safe (`etc/llm-backend.json` in this checkout holds no API keys/secrets, only provider/URL metadata).
- **Test gap:** `llama-cpp.spec.ts:336-354` tests config validation and `auto` resolution, but no test checks divergence between configured `contextWindow` and live server `/props.default_generation_settings.n_ctx`.
- **Recommended action:** **Keep;** add read-only `/props` `n_ctx` awareness (on demand, never waking unloaded models on health checks) so an agent loop knows the real serving context window before compaction/overflow.

## packages/core/src/nodes/llm/model-router.node.ts & model-router.schema.ts
- **Owner:** Generic workflow graph inference node (`model_router`), used across **9 active cognitive graphs** (`environment-mode.json`, `robot-autonomy-controller-mode.json`, `robot-goal-review-mode.json`, `robot-status-mode.json`, `fast-body-event-mode.json`, `body-event-trigger-mode.json`, `big-brother-tool-mode.json`, `environment-training-curator-mode.json`, `system-code-review-mode.json`).
- **Summary:** Layer: Core graph node. Accepts upstream `messages`, optional `role`, `jsonSchema`, `precomputedResponse`, `enableThinking`, and `toolAccess`, invokes `callLLM`, and appends validation feedback on retry (`context.modelOutputFeedback`).
- **Boundary issues:**
  1. **Drops `response.thinking` and cannot return `toolCalls` (`model-router.node.ts:66`):** Returns only `{ response: response.content }`. Any downstream node or multi-step loop cannot inspect `thinking`, `toolCalls`, `finishReason`, or `timings`.
  2. **No `tools` or `toolChoice` inputs** in `model-router.schema.ts` or `execute()`.
  3. **Couples generic router node to domain schema (`model-router.node.ts:10, 57-59`):** Imports `ENVIRONMENT_SELECTOR_JSON_SCHEMA` directly to special-case `role === 'environmentActionSelector'` when `jsonSchema` input is unconnected.
- **Technical debt:** Because `model_router` only executes a single stateless inference and discards `thinking`, multi-step workflows are forced to build massive multi-node graph loops (`environment-mode.json`, `robot-goal-review-mode.json`) that rebuild full `[system, user]` prompts each pass, guaranteeing 0% KV-cache reuse across steps.
- **Security/privacy notes:** Clean; delegates user/profile scoping via `context.userId || context.username`.
- **Test gap:** `model-router.node.spec.ts` covers `enableThinking` override precedence, but has zero tests for `tools`, `toolCalls`, `thinking` output, or multi-turn message preservation.
- **Recommended action:** **Keep and upgrade** (or pair with a single unified native tool-loop node if approved by the Owner) so `model_router` exposes `tools`, `toolChoice`, `thinking`, `toolCalls`, `finishReason`, and `timings` without discarding reasoning state.

## packages/core/src/nodes/llm/orchestrator-llm.node.ts
- **Owner:** Intent & routing classifier node (`orchestrator_llm`), used in **4 active cognitive graphs** (`environment-mode.json`, `robot-autonomy-controller-mode.json`, `dual-mode.json`, `emulation-mode.json`).
- **Summary:** Layer: Core graph node (605 lines). Implements 4 distinct output contracts (`general`, `environment`, `environment-request`, `autonomy-context`), builds a 2-message `[system, user]` call to `callLLM`, and parses strict JSON routing flags (`needsResponse`, `needsAction`, `needsGoalReview`, `needsToolUse`, `taskPlanner`, `taskContext`, `conversationContext`, temporal memory scopes).
- **Boundary issues:**
  1. **Context-rebuilding & prefix-busting design:** In `general` and `environment` contracts (`lines 383-456`), injects dynamic `new Date().toISOString()`, recent conversation history, and `inputs.execution` directly inside the system/user template strings every turn, eliminating KV-cache prefix reuse when using the full prompt. (In `promptDistilled` 0.8B mode, system header shrinks to `'Role: environment_intent_specialist'`, which is short and cache-friendly, but blind to camera/execution state.)
  2. **Architectural root of the "blind Intent" problem:** Because `environment-request` mode runs **before** inspecting camera or execution state (`conversationHistory = []`, `executionSection = ''` when `requestOnly === true`, lines `343, 417`), a blind 0.8B classifier must guess upfront whether `needsGoalReview` or `taskPlanner: 'vision'` is required — whereas a native tool-calling model simply inspects state/camera via tools and continues until done.
- **Technical debt:** Carries 180+ lines of legacy `general`-mode regex fallback JSON parsing (`lines 535-581`) and `complexity > 0.7` Big Brother escalation (`lines 219-228`) alongside Environment-mode strict JSON schemas, mixing 4 unrelated contracts inside one 605-line file.
- **Security/privacy notes:** Clean; validates ISO-8601 timestamps and strict enum whitelists.
- **Test gap:** `orchestrator-llm.node.spec.ts` and `intent-temporal-memory.spec.ts` test schema parsing only (pure functions), never executing `OrchestratorLLMNode.execute` through `callLLM` or testing prompt-distilled vs. full-prompt routing.
- **Recommended action:** **Simplify / narrow** (keep fast 0.8B `promptDistilled` classifier only where ultra-low-latency pre-routing is genuinely warranted by WS-4/WS-5; remove legacy regex fallback and collapse redundant contracts once the unified tool loop replaces multi-hop `Intent → Task → Goal Review` chains).

## packages/core/src/nodes/llm/persona-llm.node.ts & reflector-llm.node.ts
- **Owner:** Legacy chat/reflection LLM nodes (`persona_llm` in 2 active graphs: `agent-mode.json`, `emulation-mode.json`; `reflector_llm` in 1 active graph: `reflector-mode.json` and `brain/agents/reflector/core.ts`).
- **Summary:** Layer: Core graph nodes. Both build `[system, ...history?, user]` arrays and call `callLLM`, returning `{ response, thinking }`.
- **Boundary issues:**
  1. **Duplicate LLM-invocation wrappers:** Both duplicate `model_router.node.ts`'s exact responsibility (calling `callLLM` with `role`, `temperature`, `maxTokens`, `repeatPenalty`, `enableThinking`) while hardcoding different prompt assembly (`persona_llm` injects `personaText`, `memoryContext`, and `orchestratorSection` directly into the system prompt on every turn — busting KV cache whenever retrieved memories change!).
  2. **Silent error masking (`persona-llm.node.ts:176-190`, `reflector-llm.node.ts:116-119`):** Both catch LLM transport errors and return fake conversational/empty responses (`{ response: 'I apologize, ...', error }` or `{ response: '', error }`) instead of propagating failures cleanly through the graph executor, contradicting `AGENTS.md` ("Do not mask failures").
  3. **Missing `signal: context.abortSignal`:** Neither `persona-llm.node.ts:158` nor `reflector-llm.node.ts:98` forwards `context.abortSignal` to `callLLM`! Cancelling a graph executing either node cannot cancel the in-flight `llama-server` generation.
- **Technical debt:** Unnecessary parallel wrappers over `model_router` with inconsistent error handling and missing abort propagation.
- **Security/privacy notes:** No credential leakage.
- **Test gap:** Zero dedicated unit tests for `persona-llm.node.ts` or `reflector-llm.node.ts` (`brain/agents/reflector/core.spec.ts` mocks graph outputs without executing `ReflectorLLMNode`).
- **Recommended action:** **Merge/consolidate** into `model_router` (with prompt assembly in explicit context nodes and proper `context.abortSignal` forwarding) during workflow consolidation; delete redundant LLM node wrappers once `agent-mode`, `emulation-mode`, and `reflector-mode` are migrated.

## packages/core/src/nodes/llm/model-resolver.node.ts & packages/core/src/nodes/llm/index.ts
- **Owner:** Workflow node exposing `model-resolver.ts` outputs (`model_resolver`) and barrel export (`nodes/llm/index.ts`).
- **Summary:** Layer: Core graph node. Resolves `modelId`, `model`, `provider`, `usingLora`, and `includePersonaSummary` for a given role.
- **Boundary issues:** Static search across all 39 active cognitive graphs in `etc/cognitive-graphs/*.json` shows **0 active graphs reference `model_resolver`**. The only direct runtime/test callers are `nodes/llm/index.ts` (registration barrel) and `packages/core/src/adapters-review.spec.ts:134-144`.
- **Technical debt:** Retained node definition with zero active workflow consumers; duplicates `model-resolver.ts` resolution already performed automatically inside `callLLM()`.
- **Security/privacy notes:** Clean; requires authenticated profile username.
- **Test gap:** Covered only incidentally by `adapters-review.spec.ts`.
- **Recommended action:** **Defer / candidate for deletion** after confirming no user-created custom graph JSONs or UI palette workflows depend on `model_resolver` (per `AUDIT_PROTOCOL.md`, confirm runtime/profile graphs before removal).

---

## 3. Live Non-Destructive Empirical Benchmarks (`http://127.0.0.1:8080`)

All tests were executed via read-only Python `urllib` `POST /v1/chat/completions` against the live local `llama-server` (`b261-9976b6fb`, `n_ctx = 8192`, `parallel = 1`, `--jinja`, `LLAMA_CUDA_DYNAMIC_KV=1`). Zero physical robot commands were sent.

### 3.1 Experiment A: 3–4 Step Simulated `"Find My Keys"` Tool-Calling Loop

**Setup:** 5 OpenAI function tools (`capture_image`, `move_robot`, `inspect_object`, `speak`, `finish_goal`), `tool_choice: "auto"`, `temperature: 0.2`, `seed: 42`, `cache_prompt: true`. After each turn, the host appended the assistant message preserving `content`, `reasoning_content`, and `tool_calls`, followed by a compact `role: "tool"` JSON sensor delta.

#### A1. `qwen3.5:9b` — `enable_thinking: true`

| Turn | `finish_reason` | `cache_n` | `prompt_n` | `prompt_ms` | `predicted_n` | `predicted_ms` | Wall ms | Think chars | Parsed Tool Call (`valid_json`) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Turn 1 (cold) | `tool_calls` | 0 | 769 | 320.49 | 117 | 2035.83 | 2581.9 | 270 | `capture_image(camera="wide")` (`True`) |
| Turn 2 (delta) | `tool_calls` | **885** | **83** | **123.21** | 149 | 2588.91 | 2725.3 | 337 | `move_robot(direction="turn_left", amount=45)` (`True`) |
| Turn 3 (delta) | `tool_calls` | **1116** | **107** | **115.91** | 110 | 1843.10 | 1970.0 | 274 | `inspect_object(object_name="silver keychain...")` (`True`) |
| Turn 4 (delta) | `tool_calls` | **1332** | **64** | **111.37** | 123 | 2107.67 | 2235.0 | 263 | `speak(text="I found your keys!...")` (`True`) |
| *Next User Turn* (post-goal `<think>` strip) | `tool_calls` | **257** | 1027 | 367.29 | 154 | — | — | >0 | `move_robot(...)` (`True`) |

**Key Observations:**
- **100.0% prefix cache hit (`N_prev - 1`)** across every intermediate step (`769+117-1 = 885`; `885+83+149-1 = 1116`; `1116+107+110-1 = 1332`). Every prefill after Turn 1 dropped to **111–123 ms**.
- **Spatial reasoning quality was high:** saw desk at 45° left in Turn 1's delta → turned left 45° in Turn 2 → inspected the keychain on the right side of the desk in Turn 3 → spoke detailed findings in Turn 4.
- **Post-goal `<think>` stripping verified live:** When a brand-new `role: "user"` query was appended after Turn 4, Qwen3.5's `ns.last_query_index` advanced past Turns 1–4 and automatically stripped all 4 historical `<think>` blocks (`~1,144` chars), saving context tokens while dropping `cache_n` cleanly back to the static `<tools>` prefix (`257` tokens).

#### A2. `qwen3.5:9b` — `enable_thinking: false`

| Turn | `finish_reason` | `cache_n` | `prompt_n` | `prompt_ms` | `predicted_n` | `predicted_ms` | Wall ms | Think chars | Parsed Tool Call (`valid_json`) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Turn 1 | `tool_calls` | 257 | 514 | 276.54 | 98 | 1696.36 | 1981.9 | 0 | `capture_image(camera="wide")` (`True`) |
| Turn 2 | `tool_calls` | **868** | **85** | **109.65** | 124 | 2090.72 | 2210.5 | 0 | `move_robot(direction="forward", amount=1.0)` (`True`) |
| Turn 3 | `tool_calls` | **949** | 232 | 165.56 | 93 | 1605.51 | 1788.1 | 0 | `inspect_object(object_name="silver keychain...")` (`True`) |
| Turn 4 | `tool_calls` | **1273** | **66** | **113.26** | 103 | 1815.25 | 1942.3 | 0 | `speak(text="I found your keys!...")` (`True`) |

**Key Observations:**
- ~15–20% faster wall time (`1.79–2.21 s/turn` vs. `1.97–2.73 s/turn`) and structured JSON still parsed cleanly (`4/4` `valid_json=True`).
- Notice the planning quality tradeoff: without thinking, Turn 2 moved `forward 1.0` toward the coffee table instead of turning `45° left` toward the desk, and emitted verbose prose before every tool call (`content` + `tool_calls`).

#### A3. `environment-0.8b-base` (`lora: []`) — `enable_thinking: false` vs. `enable_thinking: true`

| Mode & Turn | `finish_reason` | `cache_n` | `prompt_n` | `prompt_ms` | `predicted_n` | `predicted_ms` | Wall ms | Think chars | Parsed Tool Call (`valid_json`) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| **`thinking=false`, `auto`** Turn 1 | `stop` | 0 | 771 | 102.02 | 29 | 179.97 | 3151.3* | 0 | **None (`[]`)** — replied asking user where keys are |
| **`thinking=false`, `required`** Turn 1 | `tool_calls` | 0 | 439 | **53.33** | 76 | — | **696.3** | 0 | `capture_image(reason="coffee table or desk area")` (`True`) |
| **`thinking=true`, `auto`** Turn 1 | `tool_calls` | **767** | **2** | **27.41** | 209 | 1315.62 | 1350.9 | 780 | `capture_image(...)` (`True`) |
| **`thinking=true`, `auto`** Turn 2 | `tool_calls` | **977** | **83** | **33.50** | 160 | 946.75 | 992.8 | 475 | `inspect_object(object_name="desk", region="left")` (`True`) |
| **`thinking=true`, `auto`** Turn 3 | `tool_calls` | **1219** | **73** | **37.88** | 143 | 858.09 | 914.0 | 354 | `speak(text="I found the keys on the desk!...")` (`True`) |
| **`thinking=true`, `auto`** Turn 4 | `tool_calls` | **1434** | **27** | **38.85** | 120 | 805.49 | 859.8 | 209 | `finish_goal(found=true, summary="...")` (`True`) |
| **`thinking=true`** *Next User Turn* | `tool_calls` | **255** | 938 | 104.58 | 118 | — | — | >0 | `capture_image(...)` (`True`) |

*\*Includes ~2.87 s one-time cold worker startup (`environment-0.8b-base` started `unloaded`).*

**Key Observations:**
- Unadapted `environment-0.8b-base` **without thinking (`tool_choice: "auto"`)** is unreliable for zero-shot multi-step tool calling (it refused on the concise prompt and repeated `inspect_object` twice on the 2.5k prompt below). With `tool_choice: "required"`, `llama.cpp`'s GBNF grammar cleanly forces a valid tool call in `696 ms`.
- Unadapted `environment-0.8b-base` **with `enable_thinking: true`** surprisingly completed the entire 4-step workflow cleanly (`capture_image` → `inspect_object` → `speak` → `finish_goal`, `4/4` `valid_json=True`, **27–39 ms prefill**, **0.86–1.35 s/turn**, **95–98% cache reuse**), though its spatial reasoning was coarser than `9B` (it skipped `move_robot` and attempted to `inspect_object("desk")` directly from 2 m away).

---

### 3.2 Experiment B: ~2,000-Token Context-Builder KV-Cache Hit vs. Cache-Busted Rebuild

**Setup:** Synthetic 2,518-token prompt (5 tool schemas + realistic ~2,200-token persona/capability system prompt with a header timestamp `[Runtime Snapshot Timestamp: ...]`, `enable_thinking: false`). Turns 1–3 append `assistant` + ~80-token `role: "tool"` deltas with an immutable system prompt. Turn 4 simulates MetaHuman's current context builders by mutating **one 5-second timestamp** at the top of the system prompt.

| Model | Condition / Turn | Total Prompt Tokens | `cache_n` | Cache Hit % | `prompt_n` (Evaluated) | `prompt_ms` | Prefill Speedup vs. Rebuild |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| **`qwen3.5:9b`** | Turn 1 (cold system prompt) | 2,518 | 257 | 10.2% | 2,261 | 578.07 ms | 1.18× |
| **`qwen3.5:9b`** | **Turn 2 (stable append)** | 2,650 | **2,565** | **96.8%** | **85** | **104.86 ms** | **6.51× faster** |
| **`qwen3.5:9b`** | **Turn 3 (stable append)** | 2,794 | **2,715** | **97.2%** | **79** | **102.36 ms** | **6.66× faster** |
| **`qwen3.5:9b`** | **Turn 4 (timestamp mutated)** | 2,911 | **257** | **8.8%** | **2,654** | **682.12 ms** | 1.00× (baseline) |
| **`environment-0.8b-base`** | Turn 1 (cold system prompt) | 2,518 | 255 | 10.1% | 2,263 | 142.61 ms | 1.20× |
| **`environment-0.8b-base`** | **Turn 2 (stable append)** | 2,635 | **2,550** | **96.8%** | **85** | **31.04 ms** | **5.51× faster** |
| **`environment-0.8b-base`** | **Turn 3 (stable append)** | 2,749 | **2,674** | **97.3%** | **75** | **27.91 ms** | **6.12× faster** |
| **`environment-0.8b-base`** | **Turn 4 (timestamp mutated)** | 2,854 | **255** | **8.9%** | **2,599** | **170.93 ms** | 1.00× (baseline) |

Changing a single timestamp at the top of the system prompt wiped **2,458 cached tokens** on `qwen3.5:9b` and added **+580 ms of pure wasted prefill compute** on a single turn. Across a 4-step goal in MetaHuman's current multi-node pipeline (`Active Operator` → `Intent` → `Task` → `Goal Review` → `Conversation`), rebuilding context 4–5 times burns ~2.5–3.5 seconds of redundant prefill latency alone before generating a single token.

---

### 3.3 Experiment C: Multimodal Image KV-Cache Reuse & `reasoning_content` Drop Penalty (`qwen3.5:9b`)

Tested using the repository's public JPEG fixture (`vendor/whisper.cpp/examples/whisper.android.java/README_files/1.jpg`):

| Experiment | Turn | `cache_n` | `prompt_n` | `prompt_ms` | Wall ms | Observed Result |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| **C1: Image inside `role: "tool"`, SAME-goal multi-step (`thinking=true`)** | Step 2 (cold image encode) | 0 | 965 | **949.74 ms** | 2055.4 | Parsed image, called `move_robot` |
| **C1: Image inside `role: "tool"`, SAME-goal multi-step (`thinking=true`)** | **Step 3 (tool delta append)** | **1018** | **27** | **99.09 ms** | 4250.7 | **9.58× faster prefill!** Reused 100% of vision tokens and accurately summarized text from the cached image in `finish_goal` |
| **C2: Image inside `role: "tool"`, NEW `role: "user"` turn (`thinking=false`)** | Turn 1 (includes `mmproj-on-demand` load) | 257 | 1011 | 2426.99 ms | 3716.9 | Described image |
| **C2: Image inside `role: "tool"`, NEW `role: "user"` turn (`thinking=false`)** | Turn 2 (new `role: "user"` appended) | **756** | **591** | **858.02 ms** | 1595.4 | **Cache busted before image!** New user turn moved `ns.last_query_index`, stripping `<think>\n\n</think>\n\n` from Turn 1's preceding assistant tool-call message and forcing full image re-encode |
| **C3: Image inside `role: "user"`, follow-up `role: "user"` (`thinking=false`)** | Turn 1 (cold image encode, `mmproj` warm) | 257 | 956 | **1094.14 ms** | 2762.8 | Described image |
| **C3: Image inside `role: "user"`, follow-up `role: "user"` (`thinking=false`)** | **Turn 2 (new `role: "user"` appended)** | **1209** | **75** | **178.52 ms** | 832.8 | **6.13× faster prefill!** Image preceded first assistant turn so all ~700 vision tokens stayed cached |
| **C4: Dropping `reasoning_content` on Turn 2 (`thinking=true`)** | Turn 1 (`pred_n = 115`, 319 think chars) | 0 | 427 | 207.75 ms | — | Called `capture_image` |
| **C4: Dropping `reasoning_content` on Turn 2 (`thinking=true`)** | **Turn 2 (omitted `reasoning_content`)** | **423** | **63** | 93.14 ms | — | Lost all 115 Turn-1 tokens (rolled back to checkpoint at `427 - 4 = 423`), erased working hypothesis, re-prefilled own tool call |

**Two High-Value Engineering Takeaways from Experiment C:**
1. **`role: "tool"` natively accepts `[{type: "text", ...}, {type: "image_url", ...}]` on the live `llama-server`** despite `/props` reporting `chat_template_caps.supports_typed_content: false` (because `oaicompat_content_load_media` runs before Jinja and replaces `image_url` with `media_marker`, and Qwen3.5's `render_content` macro handles content arrays on `tool` messages identically to `user` messages). Within a single active goal, returning camera captures directly inside `role: "tool"` yields **9.6× faster follow-up prefill (`99 ms`)** with zero redundant `mmproj` invocations.
2. **Preserve `reasoning_content` verbatim within an active goal, and evict/summarize completed-turn raw images when a new user turn begins:** Omitting `reasoning_content` mid-goal breaks both reasoning continuity and KV cache (`C4`). Conversely, once a goal ends and a new `role: "user"` turn arrives, Qwen3.5's template strips prior `<think>` blocks from Turn 1 onward (`A1`, `C2`), which already invalidates KV cache past the first assistant turn — making completed-goal boundaries the exact zero-waste point to replace raw base64 images from completed tool turns with compact text observations so `n_ctx = 8192` stays clean.

---

## 4. Open-Source Agentic Loop Design Comparison & MetaHuman Applicability

### 4.1 Architectural Comparison (Codex, Gemini CLI, Qwen-Agent, DeepSeek)

| Dimension | OpenAI Codex (`codex-rs/core`) | Google Gemini CLI (`packages/core/src`) | Qwen-Agent (`FnCallAgent` + Qwen3.5) | DeepSeek V3/R1 Tool Loop | Optimal Design for MetaHuman / Ainekio OS |
| --- | --- | --- | --- | --- | --- |
| **1. Prefix-Stable State Deltas** | Static system instructions + tool schemas + sandbox rules fixed at prefix; dynamic cwd/mode changes appended as trailing items (`codex.rs`) | Static system + tool declarations; tools return compact structured `llmContent` deltas separate from verbose UI `returnDisplay` | Immutable `<tools>` + system prompt; tool outputs appended as `role: "tool"` (`<tool_response>`) while preserving `reasoning_content` | Strict append-only history; `reasoning_content` kept across tool steps of the active turn and omitted once a new user turn starts | Keep persona, capability/tool schemas, and core instructions **immutable at `messages[0]`**. Never put wall-clock timestamps, battery %, or live telemetry in `messages[0]`; return them as compact JSON deltas inside `role: "tool"` responses (and initial `role: "user"` turn envelope). |
| **2. Mid-Loop User Interruption & Steering** | Submission/event queue supports cancelling in-flight generation/tools (`Interrupt`) and injecting live user guidance (`Steering`) into the active thread without resetting state | `AbortSignal` propagates to model stream & `CoreToolScheduler`; cancelled/interrupted turns keep completed tool history intact | Caller cancels in-flight HTTP call and appends the new `role: "user"` turn to `messages` | Same OpenAI append pattern; new `role: "user"` cleanly starts a fresh reasoning phase while retaining prior tool facts | Leverage existing `AbortSignal` + `server-cancellation.patch` to cancel active `llama-server` generation cleanly, let physical commands follow existing `environment-interface` cancellation/reconciliation contracts (never fabricate outcomes), and append the user's steering message as `role: "user"` directly into the active durable execution's message array. |
| **3. Context Compaction Near `n_ctx`** | `compact.rs` monitors real token count against `auto_compact_limit`; summarizes older turns into a single continuation handoff only when approaching model limit | `ChatCompressionService` triggers only near context threshold, compressing older dialogue + heavy tool payloads while preserving recent turns | Relies on GGUF's automatic old-`<think>` stripping plus sliding/summarized old tool outputs when approaching `n_ctx` | Relies on automatic stripping of completed-turn `reasoning_content` + host compaction only near `n_ctx` | Query real serving `n_ctx` (`8192` from `/props`, not stale `262144` in `etc/llm-backend.json`). Rely first on Qwen3.5's zero-cost automatic `<think>` pruning across user turns and evicting superseded raw images after goal completion. **Per `AGENTS.md`, any automatic compaction or context-dropping policy requires explicit Installation Owner authorization**; until approved, report real token usage vs. `n_ctx` transparently and surface overflow errors honestly rather than silently truncating. |
| **4. Bounded Protection Against Unproductive Loops** | Turn-level cancellation + explicit tool error payloads; avoids wall-clock cutoffs that kill slow valid commands | `LoopDetectionService` hashes `(tool_name, args)` (SHA-256); on repeated identical calls, injects a model-visible warning and optionally halts persistent loops | Harness tracks repeated `[tool_name + args]` calls and returns explicit structured status (`already_tried: true`, previous result) so the model pivots | Explicit structured tool errors + deterministic call IDs; no hidden time cutoffs | **Strictly honor `AGENTS.md`:** zero hardcoded elapsed-time cutoffs and zero unsolicited automatic stops/clamps. Instead, annotate repeated identical tool calls with **accurate, factual evidence inside the `role: "tool"` response** (e.g., `duplicateOfCallId`, `previousResult`, `unchangedObservationSince`) so the LLM immediately sees the repetition and decides its next action; any hard max-iteration breaker or automatic halt must be presented to and explicitly authorized by the Installation Owner first. |

### 4.2 Concrete Integration Constraints Specific to Ainekio OS

1. **Preserve Single-Owner Execution & Hardware Concurrency (`AGENTS.md` & `ROBOT_BIBLE.md`):**
   - A native tool-calling loop must remain a thin coordinator over existing owners: `move_robot` / `request_motion` still go through `packages/core/src/environment-interface/` → Environment Bridge → Body Control → Freestyle/`NeuralPose` (50 Hz closed-loop execution stays on Body Control/P4; the LLM loop never clocks servo frames or recalculates trajectories!).
   - Speech (`speak`) and camera capture (`capture_image`) remain asynchronous/concurrent where hardware allows; the loop only awaits a tool receipt when the model actually needs that tool's observation to choose the next step (e.g., `capture_image` before deciding where to turn).
2. **Respect Single-Slot (`parallel = 1`) Realities on Local `llama-server`:**
   - Live `/props` confirms both `qwen3.5:9B` and `environment-0.8b-base` run with `total_slots = 1`.
   - If an unrelated background agent (e.g., `Reflector`, `Curiosity`, or `Active Operator`) fires a prompt at `qwen3.5:9B` *between* Step 2 and Step 3 of an active `"Find my keys"` loop, it will overwrite slot 0's KV cache unless either:
     - `--cache-ram` (prompt cache in host RAM, default 8192 MiB in `llama-server`) saves and reloads slot 0's prefix automatically (`server-context.cpp:1886-1900`), **or**
     - lightweight background checks run on `environment-0.8b-base` (separate worker process + separate slot 0) while active foreground multi-step tasks own `qwen3.5:9B`'s slot!
   - Separating `0.8B` background/fast tasks from `9B` foreground reasoning loops naturally protects `9B`'s hot KV/vision cache without adding VRAM for `parallel = 2`.
3. **LoRA Switching vs. KV-Cache Reuse on `environment-0.8b-base`:**
   - Switching `lora` scales between requests (`intent` adapter → `task` adapter → `lora: []`) invalidates slot KV cache because different LoRA weights produce different activations. Running a multi-step tool loop on **one consistent model+adapter selection** (e.g., `qwen3.5:9b`, or a single dedicated tool-loop adapter on `0.8B` for weak/CPU hosts) preserves 100% prefix reuse across every step of the goal.

---

## 5. Summary of Required Minimal Transport Changes (For WS-5 Synthesis)

No new inference daemon, custom parser, or secondary framework is needed. Unlocking native GGUF/`llama.cpp` reasoning + tool loops in MetaHuman requires targeted, additive edits to **four existing owners** (pending Owner approval of the WS-5 implementation plan):

1. **`packages/core/src/providers/types.ts`:** Add optional `tools`, `toolChoice`, `parallelToolCalls`, `cachePrompt` to `ProviderOptions`; add `role: 'tool'`, `tool_call_id`, `tool_calls`, `reasoning_content`, and nullable `content` (when `tool_calls` present) to `ProviderMessage`; add `toolCalls`, `finishReason`, and `timings` to `ProviderResponse`.
2. **`packages/core/src/providers/llama-cpp.ts`:** Forward `tools`, `tool_choice`, `parallel_tool_calls`, `cache_prompt` to `/v1/chat/completions`; allow empty `message.content` when `message.tool_calls` is non-empty; return `toolCalls`, `finishReason`, and `timings`; remove redundant per-call `/v1/models` alias lookups and `/lora-adapters` lookups.
3. **`packages/core/src/model-router.ts` & `providers/bridge.ts`:** Propagate the new message/option/response fields; fix `normalizeProviderReasoningResponse` so empty `content` with `toolCalls` is never overwritten with `[Response incomplete - thinking exceeded token limit]`; populate `RouterResponse.cached` / `timings` in `llm_call` audit logs.
4. **`packages/core/src/nodes/llm/model-router.node.ts` (and `model-router.schema.ts`):** Expose `tools`, `toolChoice`, `toolCalls`, `thinking`, `finishReason`, and `timings` so cognitive graphs can run a single native tool-calling loop with immutable system prefixes and incremental `role: "tool"` deltas instead of rebuilding full context across 43 nodes.
