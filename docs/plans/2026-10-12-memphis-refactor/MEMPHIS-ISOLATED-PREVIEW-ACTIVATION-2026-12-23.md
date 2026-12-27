# Isolated live-local conversational preview activation — 2026-12-23

**Preview activated and real user entrypoint verified. Production remains unchanged under the transactional deployment hold.** The user authorized activation. Because the existing service still uses old production artifacts and no safe transactional live cutover/rollback exists, this activates the newly verified local-only conversation mode in a separate durable, owner-only runtime, with its own data. It does not expose the real operator's existing memory, vault or account to the preview.

## Existing installation evidence and hold

Actual launcher `/home/memphis/.local/bin/memphis` defaults MEMPHIS_RUNTIME_ROOT to `$HOME/memphis` and loads its .env. Actual systemd user unit `/home/memphis/.config/systemd/user/memphis.service` points ExecStart to the live checkout's `dist/infra/cli/index.js serve`, WorkingDirectory is `/home/memphis/memphis`, EnvironmentFile is the live .env. Read-only service status before and after the isolated test was active/running, unchanged PID 1049. Original live dist CLI and target/debug/memphis-tui artifacts dated Dec22, distinct from validated Dec23 candidates; hashes checked before and after preview activation were unchanged. The previously saved live model config alone does not install new fallback/guard code. No action bypassed deployment or rollback hold; no live artifact, data directory, database, config, vault, account, service unit, launcher or autostart was overwritten or restarted.

## What was activated

Durable path `/home/memphis/Memphis-preview`, fresh exclusive 0700 directory. Owner-only launcher, isolated home/data/state/tmp directories 0700 and preview.env/.env 0600. It is now available:

```sh
~/Memphis-preview/chat
# Or one short turn:
~/Memphis-preview/chat "Przywitaj się krótko po polsku."
# Machine-readable native report:
~/Memphis-preview/chat --json "Przywitaj się krótko po polsku."
```

Actual new native TUI was built privately, offline and single worker (`CARGO_TARGET_DIR=/tmp/ogar-s6-target CARGO_INCREMENTAL=0 CARGO_PROFILE_DEV_DEBUG=0 CARGO_BUILD_JOBS=1 cargo build --locked --offline -p memphis-tui`, exit 0, 18.95 s) after the independently tested explicit local-only source slice was stable. This is the real native `--run-command <text> --json` entrypoint, not a simulated response. The parent test mode `MEMPHIS_LOCAL_TEXT_ONLY=1` requires configured exact literal-loopback local Ollama model and verified effective context, no provider substitution, compact no-tools prompt, no cloud or Basal classification; ordinary automatic fallback remains a distinct path. Preview .env and wrapper set DEFAULT_PROVIDER=ollama; OLLAMA_URL=http://127.0.0.1:11434; OLLAMA_MODEL=qwen2.5:1.5b-instruct; OLLAMA_NUM_CTX=4096; OLLAMA_NUM_PREDICT_OFFLINE=256; MEMPHIS_GEN_MAX_TOKENS=256; MEMPHIS_PROVIDER_AUTO_FAILOVER=0. Wrapper uses allowlisted synthetic/private environment, nonexistent CODEX_BIN and empty disabled Codex home. No fake bridge is in the preview, no real Codex account access, no paid fallback. It rejects slash commands and invalid/control/large input before running text chat; no shell interpolation. The user can type ordinary text in repeat prompt loop or one-shot. It requires the native explicit local no-tool/cloud banner and completed reply via expected model before reporting success.

Verified private candidate TS dist, scripts, package and bin support copied to the fresh root (not to production), standalone node_modules copied with reflink where available (681M; 36 relative symlinks all resolve inside copied tree), existing read-only NAPI binary copied separately. All 625 copied compiled dist/NAPI artifact SHA-256s matched tested candidate. New TUI binary fingerprints stored in preview build-entrypoints.sha256. No source .env, source runtime DB, login files or vault material copied. The actual first-run minimal baseline implementation created 2 initial chains/2 blocks in preview only, closed loopback guard, no model call or vault initialization. User README written in preview. Scope is conversational preview only; copied support modules are not authorization to execute any restore, deploy, admin or service commands. The wrapper's data separation is not an OS-level sandbox for arbitrary same-UID commands.

## Actual user-entrypoint verification — PASS

Actual reviewed local-loopback run:

```sh
/home/memphis/Memphis-preview/chat --json 'Przywitaj się krótko po polsku.'
```

Exit 0. Real native route and visible output:

```
[Memphis] [local text-only] Ollama (qwen2.5:1.5b-instruct), verified 4096-token context; no tools or cloud.
Cześć! Jak mogę Ci pomóc dzisiaj?
reply complete via ollama / qwen2.5:1.5b-instruct · tok p:137 c:14 t:151
```

Actual preview-local aggregate-only telemetry and SQLite read-only checks: one provider completion by exact Ollama model, provider.tools.count=0, provider.messages.count=1; context guard declared 4096, reserved output 256, no trimmed/truncated messages; tool-schema token estimate 1 is empty-schema serialization overhead, not a nonzero tool count. Actual usage 137 prompt + 14 completion = 151, estimated=false; provider completion 27.481 s; preview DB has exactly one user and one assistant message, zero tool-operation rows, one turn checkpoint. A separate actual Ollama /api/ps metadata check verified loaded context_length=4096, size 1,169,980,128 bytes (~1.17 GB), size_vram=0. Model is usable for short conversational Polish answers on this hardware. No claim of exact instruction-following benchmark pass: prior native tests had literal greeting misses. Actual sample used a natural open greeting, not an exact-literal quality requirement.

Existing explicit local-mode unit tests reported 3/3 PASS by implementation owner, separate from the real preview scenario. No service/config restart, cloud request, real user record or actual account material accessed by this preview run; verified real model local process and owner-only isolated output. No push or commit.

## Limits

Preview is initialized for local conversation, not full production-memory migration/recovery or all-surface release. The native headless command has fixed 30-second wait, so longer local CPU answers may be interrupted; this cold/warm sample happened to complete within the limit. The wrapper reports incomplete response as an error, never a successful cloud fallback. The original default memphis command/service still runs the old artifacts. A verified atomic live cutover with writer exclusion and durable crash recovery remains a separate release blocker; do not activate by copying files into live dist or restarting systemd manually.
