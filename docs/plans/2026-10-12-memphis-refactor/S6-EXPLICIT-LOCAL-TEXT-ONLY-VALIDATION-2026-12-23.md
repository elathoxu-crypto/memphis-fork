# S6 explicit native local text-only conversation — 2026-12-23

**Scope:** opt-in native chat entrypoint for an isolated Memphis-preview, not default behavior change, a cloud test, production activation or full runtime-wide offline sandbox. No actual model call, user session, credentials or live state was accessed by this implementation/test worker. The separate preview worker owns actual local Ollama smoke and packaging.

## Entry point

Use a separate private preview state/launcher. Set:

```text
MEMPHIS_LOCAL_TEXT_ONLY=1
DEFAULT_PROVIDER=ollama
OLLAMA_URL=http://127.0.0.1:11434
OLLAMA_MODEL=qwen2.5:1.5b-instruct
OLLAMA_NUM_CTX=4096
OLLAMA_NUM_PREDICT_OFFLINE=256
```

The model must be installed and report effective declared context 4096 after the configured cap; the preview additionally supplies an isolated environment, no cloud credentials or usable Codex bridge. The profile uses the configured specific model; a selected different model/provider, nonliteral/non-loopback endpoint or configured context other than 4096 is refused before opening the session database. Any nonempty opt-in flag other than explicit 0/false/off/no fails closed to local text-only behavior. Without opt-in, existing local and cloud behavior is unchanged.

`crates/memphis-operator/src/chat.rs` filters native provider statuses to Ollama only while profile enabled (status/prompt builder cannot initialize cloud providers); no tool declarations, skips optional Basal classification, uses compact_offline_prompt with locally projected soul memory and existing guard/history, and uses the existing local text-only completion path with actual window guard, deterministic temperature 0 and output ≤256 (smaller configured cap allowed). No alternate provider on failure; rejects unsolicited structured tool calls before execution/assistant completion. Reuses conversation/session history and normal persistence. Literal-loopback transport enforces no redirect/proxy in current provider implementation. The user-facing banner is `[local text-only] Ollama (<configured model>), verified 4096-token context; no tools or cloud.`.

The profile is a conversation capability restriction, not a global operating-system sandbox or a claim that unrelated TUI slash commands, daemon, tools outside conversation or Ollama itself cannot perform network requests. Keep preview state, HOME, environment and launcher isolated; do not activate against current real runtime/state.

## Synthetic evidence

```sh
CARGO_NET_OFFLINE=true cargo test -p memphis-operator --lib explicit_local_text_only -- --test-threads=1
CARGO_NET_OFFLINE=true cargo test -p memphis-operator --lib offline_ -- --test-threads=1
```

**3/3 explicit profile tests PASS (1.06 s)** and **5/5 previous offline-route tests PASS (1.49 s)**. Restricted sandbox initially refused fixture TCP bind with EPERM; reran authorized loopback-only synthetic HTTP fixture subprocesses, no network/real provider. Explicit success test runs two turns against a temporary Ollama protocol fixture, verifies local provider list, no Codex fixture invocation, compact projected preference and retained first question on continuation, no tool schemas, actual 4096 wire num_ctx, deterministic sampling and output cap, same session and complete answer. A structured unsolicited memphis_exec tool request is refused with zero operation rows and no completed assistant/tool message. Incorrect provider/model/remote or 2048-context configuration is refused before writing fixture session DB. Previous switches after typed preflight failures still work, partial responses never replay, offline fallback remains separately guarded. Git whitespace check clean.

The build source is stable and handed off to the preview worker for separate private artifact build and actual Qwen inference. No real launcher/service change or promotion is implied by these synthetic passes.
