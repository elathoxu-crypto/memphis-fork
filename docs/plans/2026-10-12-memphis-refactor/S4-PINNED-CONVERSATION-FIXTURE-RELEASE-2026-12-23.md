# Pinned narrow native conversation artifact — 2026-12-23

**Fixture-only immutable artifact prepared and actual isolated local-model conversation passed. NOT a production release or activation.** The user ultimately wants their real history, not a second preview. This preparation deliberately does not point any process at their live database, change their launcher or service, or bypass the transactional deployment hold.

## Composition

Versioned artifact:

```
/home/memphis/Memphis-releases-fixture-only/versions/conversation-local-fixture-20261223-7a5f7512-04c559d29831
```

- Binary SHA-256: `04c559d29831e96ded6d35a346905ba41f69f866b81b4c335ad2dba8c31ead8c`
- Manifest SHA-256: `a71811fa9bbdf09dfeb716399bc50f4ea33790d75be743b5a9d1422b0ea791bb`
- Release directory and binary 0500; manifest/provenance/overlay/base/README files 0400. Exact manifest inventory 5 files; hash verification repeated after tests. No production current pointer or enrollment marker created in this root.
- Private source stage `/tmp/ogar-memphis-conversation-source.YIlPvc`: archived tracked baseline commit `7a5f7512b7391e5f07351da79bd16656b55df604` workspace and test fixtures, plus 12 explicitly enumerated current native operator overlay files (Cargo package configuration, chat, context guard, prompt, tool-policy executor, lib, OpenAI transport, provider, breaker, runtime, dedicated cutover guard and dedicated binary). Overlay hashes and tracked base workspace config/Cargo hashes bundled. The old installed live artifact's precise source equivalence to HEAD is not asserted. Live build timestamps predate the final Dec22 commit; exact schema compatibility is tested separately below.
- Tracked .cargo/config.toml from baseline retained: x86_64 Sandy Bridge baseline and serial curve25519 backend. A preliminary generic-flags source-stage build was stopped before publication after identifying the config dependency. Final build from pinned stage with existing isolated target, no network, one worker:

```sh
CARGO_TARGET_DIR=/tmp/ogar-s6-target CARGO_INCREMENTAL=0 \
 CARGO_PROFILE_DEV_DEBUG=0 CARGO_BUILD_JOBS=1 \
 cargo build --locked --offline -p memphis-operator --bin memphis-conversation-cutover
```

Final build passed (24.49 s, 17 compiler warnings). This bundle is the dedicated native local-text-only conversation executable, not the general native TUI or full TS service. The bridge/online route is not required by the dedicated local-only entrypoint. No unfinished S4 backup/restore/deploy implementation, TS dist, service, runtime state, user database, .env, auth tokens, real model-account data or legacy scripts included. Existing production holds are not replaced with old executable deployment paths.

## Actual schema compatibility, without private rows

Read-only live metadata snapshot using SQLite mode=ro/query_only against existing committed WAL:

- Canonical schema SHA-256 **9a880a74ca48869021b128bdeec1d932958f13c4a35d129a2697417e3c5e3302**, 87 SQLite schema objects, application_id 0/user_version 0; required unique running-turn index present. Owner-only live DB, WAL and SHM, existing WAL active. This metadata was observed, not migrated.
- Created a wholly synthetic database at `/tmp/ogar-memphis-schema-fixture.lmpibgvg/state.sqlite` by executing schema definitions only, not copying database pages or records. Regenerated the four FTS shadow-table definitions; exact 87-object schema hash matched production. Inserted two synthetic historical messages, fake fixture session and timestamp. Owner600, quick_check OK, no companions. No source database row or actual history was copied.

The immutable release was copied into this synthetic store's versions directory and the actual cutover supervisor initialized the **fixture-only** store. Status: current manifest matched, pending:false, productionReady:false, scope synthetic-only. Default sandbox maps ancestor ownership unusually (UID 65534 root and /tmp), so initial supervisor refused unsafe ancestry; reviewed normal host execution of the same isolated fake store succeeded. No loosened production path checks.

Dedicated real binary health under actual inherited exclusive fixture lease:

- Missing fixture enrollment marker refused, exit75.
- With correct marker and canonical fixture runtime/data/db/lease paths, exact activation-health response matched pinned release/schema/protocol/no-ddl.
- Synthetic DB bytes unchanged by health, no SQLite companion files created.

## Actual Qwen conversation on exact schema replica — PASS

Dedicated binary command was `memphis-conversation-cutover --chat release-fixture-history`, with synthetic prompt from stdin: “Przywitaj się krótko po polsku.” and inherited shared private fixture lease. Config explicitly local-only, DEFAULT_PROVIDER=ollama, OLLAMA_MODEL=qwen2.5:1.5b-instruct, loopback http://127.0.0.1:11434, NUM_CTX=4096, offline output ceiling=256, no fake Codex bridge or real account. Synthetic enrollment marker and fixture store layout required. This was reviewed local model/fixture execution only; not a production launcher.

Real result: **exit 0, Cześć! Jak mogę Ci pomóc dzisiaj?**, provider ollama/exact Qwen, effective context 4096, 178 prompt + 14 completion = 192 actual non-estimated tokens; elapsed 37.034 s. Two pre-existing synthetic history rows preserved exactly, 2 new rows, 0 tool operations, exact schema hash unchanged, quick_check OK, no soul-manifest migration. This dedicated command is not constrained by the existing headless TUI 30 s run-command timeout; it completed the real response. Aggregate result only: `/tmp/ogar-memphis-release-fixture-result.json`. Earlier actual TS/native preview results remain separate.

## Real-history cutover blockers remain

The existing old service/launcher and writer surfaces have not adopted the new lease/cutover protocol. The actual live database has an active WAL; it is not the synthetic fixture store. There is one interrupted checkpoint in the real default conversation (observed by metadata-only read). Under the explicit global/turn safety gate, activation must refuse until that prior state is reviewed and reconciled through a separately authorized and verified production operation. Selecting a different session to evade the guard would fail the user's real-history request. The current native fixture-only enrollment marker cannot be used to claim real production compatibility or safe ownership. The dedicated local-only artifact also does not activate the full online/TS service or cloud fallback in production.

Production live dist/native TUI hashes verified unchanged against pre-preview hashes, no service restart or live configuration, data, database, credential, launcher, systemd, commit or push changes in this work. No production pointer/enrollment. Do not copy pinned fixture artifact over the live binary or fabricate a marker around actual state. A future real production enrollment and code cutover must prove old-writer exclusion, exact current-state compatibility, explicit reconciliation, lease adoption and reversible artifact switch; those are not implied by the schema replica and actual local-model test.
