# S2 native persisted-policy validation — 2026-12-23

## Scope and evidence

This is a bounded implementation and local fixture validation of the native-policy P0 finding in `OGAR-INDEPENDENT-REVIEW-2026-12-23.md` (S2.4/V05 partial coverage). Native tool execution previously enforced the generated tier ceiling and an explicit SQLite row, but treated the absence of that row or store as unconditional permission. The TS resolver (`src/gateway/authorization.ts`) combines explicit SQLite policy, persisted soul-manifest trust rules, and autonomy mode/tier defaults. The fix is at the native execution boundary, not a catalog-only restriction.

Production changes are limited to `crates/memphis-operator/src/chat_tool_executor.rs`'s native policy decision/read boundary. `crates/memphis-operator/src/chat.rs` changes for this slice are test-only fixture permission/isolation wiring; other independently developed S6/offline changes remain separate. No live operator config, vault, credentials, actual conversation state, production service, deployment, commit or push was touched for this slice. No actual provider model/generation was used. This does not certify full S2, shared grant lifecycle, or production acceptance.

## Native policy contract now enforced

At each native execution, including a tool call emitted from a resumed model turn:

1. Reject unknown tool names and enforce the existing generated maximum tool tier/surface restriction first. Native-only deliberate tool exposure remains; unavailable gateway-only operations are not registered/executed natively.
2. Read the actual configured SQLite permission store using a read-only connection. A valid explicit `allow`, `deny`, or `require-approval` row retains the highest precedence (after the tier gate), as in TS. Valid operator-configured explicit allows are not replaced with a blanket approval prompt, including when a lower-priority manifest cannot be loaded. Invalid row policy, duplicate rows, unavailable/invalid database, non-table policy object or non-regular store path produce a fixed structured denial. No row in an intact table is a legitimate absence of an override, not unconditional permission.
3. For absence of a row/permission store, resolve against the **persisted** v1 `MEMPHIS_DATA_DIR/config/soul-manifest.json`, bounded to 1 MiB and read-only; final-component symlinks are not followed on Unix. Validate the v1 envelope and authorization fields rather than synthesizing an allow from the generated view (`ensure_soul_manifest` creates default trust rules for a missing file). Unknown schema, corrupt/unreadable contents, invalid mode or malformed trust list fail closed. Genuine missing manifest uses balanced mode and an empty trust list, the same conservative baseline as TS `defaultManifest`, never generated auto-approvals. A valid operator-configured runtime mode override applies to a valid persisted manifest; an invalid override does not replace a valid persisted mode.
4. First matching exact or wildcard trust rule wins in persisted order, as TS `findMatchingRule` does. Explicit `autoApprove=false` requires approval. An unconditional `autoApprove=true` permits subject to store/tier checks. **A nonempty conditional auto-approve rule deliberately requires approval on native** because its condition/scope has no authoritative evaluator here; TS currently ignores condition contents. Native must not silently turn a scoped approval into a global allow. This stricter behavior is intentional pending shared condition evaluation. An empty condition object carries no constraint.
5. Without an explicit row or matching trust rule, mode defaults match TS:

   | Mode     | Tier 0            | Tier 1            | Tier 2+                  |
   | -------- | ----------------- | ----------------- | ------------------------ |
   | full     | allow             | allow             | allow subject to surface |
   | quiet    | allow             | allow             | approval required        |
   | balanced | allow             | approval required | approval required        |
   | paranoid | approval required | approval required | approval required        |

   Native catalog presently classifies its known tools at tier 0 or 2; the tier-1 rule is included in the decision fixture for contract parity. A genuinely absent permission database/table does not authorize a privileged tier>0 operation even if the lower-priority persisted mode/trust would allow it, because a lost store could have contained an explicit denial. Repair/initialize the supported permission store first. The deliberate tier-0 balanced baseline (including the existing tier-0 local memory operations) remains available on genuinely missing state; corrupt/unavailable state is distinguished and denied, not treated as an empty override. This is intentionally more conservative than a TS resolver called without a permission repository. A fixed `policy_denied` or `approval_required` DTO names the actual gate and narrow remedy, without telling the model to raise a global tier or invent an approval.

The native decision reads the current state at each invocation; a changed manifest or SQLite row affects the next tool call in the same process, without needing restart. An invalid storage/manifest outcome does not expose file bytes, raw DB errors, passphrase/verifier text, rule condition contents or credential data in the denial. The tests execute only fixture state: denied synthetic `memphis_exec` calls never create their temporary marker. This decision still does not implement a cross-process transaction across the two policy sources, a signed scoped grant or a native per-call approval queue; see remaining work.

## Test evidence

Initial isolated native compilation and **13/13 focused tests passed**: four new mode/policy decision and execution-path fixture tests; three preceding explicit policy DTO tests; authorized synthetic exec and action-specific Git restrictions; four context/prompt/route regressions. The final expanded build passed **18/18 no-network tests** (whole 14-test `chat_tool_executor::tests` module + four S6 prompt/offline regression tests), then **4/4 existing mock-loopback native flow tests** after tightening fixture isolation. Thus the final expanded targeted result is **22/22 distinct tests passed**; the earlier 13 are a subset, not an additional 13 unique tests. `git diff --check` was clean.

### New native policy coverage

- `native_policy_modes_and_first_match_follow_gateway_with_conditional_rule_fail_closed`: all four modes across tier 0/1/2, valid/invalid mode override, first wildcard/exact precedence, unconditional grant, deliberately conservative conditional grant, unknown version/malformed rules.
- `missing_native_policy_store_never_grants_privileged_execution`: absent file/table cannot cause synthetic privileged exec, even with valid full-mode manifest; no marker effect.
- `intact_policy_store_applies_persisted_mode_and_refreshes_policy_before_each_call`: balanced approval for tier-2; tier-0 read reaches known argument validation; persisted mode/rule changes immediately affect the current runtime; explicit operator allow still overrides paranoid; explicit deny on the next invocation is enforced; no unauthorized marker effect.
- `malformed_native_policy_state_fails_closed_without_tool_effects`: malformed manifest and duplicate/ambiguous SQLite rows denied before a synthetic shell effect.

Existing explicit allow/deny/require-approval/unrecognized-policy DTO, synthetic exec output/timeout/unknown-outcome, Git read-only restriction, tool-call telemetry and structured outcome tests remain green. Previously privileged functional tool fixtures now grant only their intended individual tool names in a temporary SQLite store; these are synthetic approvals, not a change to production defaults. The old executor fixture could resolve its default database relative to live repository cwd; this has been replaced by an explicit fixture DB. Known intentionally tier-constrained fixtures still pass through the generated tier gate before any override.

### Four existing native tool/checkpoint integration regressions

| Test                                                                  | Final result |
| --------------------------------------------------------------------- | ------------ |
| `failed_web_read_is_returned_to_the_model_without_stranding_the_turn` | PASS         |
| `earlier_interrupted_turn_does_not_block_a_safe_web_read`             | PASS         |
| `earlier_interrupted_turn_does_not_block_shell_effects`               | PASS         |
| `failed_checkpoint_keeps_the_tool_outcome_unknown`                    | PASS         |

These tests grant only the two intended fixture tools (`memphis_web_fetch`, `memphis_exec`), run a temporary fake provider listener on literal 127.0.0.1, and verify failure/operation/checkpoint behavior with synthetic requests and temporary effects. The first expanded run exposed an existing fixture-isolation gap on inspection: provider-status construction could have queried the host's default local Ollama `/api/tags` metadata because the older fixtures omitted its URL. This was not a model generation, credential access, user-record access or live write, but that run is not claimed to be free of possible live status metadata access. The fixture was strengthened to explicitly use a closed literal `OLLAMA_URL=http://127.0.0.1:0` and a temporary runtime root, and all four tests were rerun successfully in that isolated configuration. No real model/account/service is necessary for the final tests.

## Reproduction (isolated target only)

Compile exactly the current native crate sources, with no network dependency resolution and no shared/live target:

```sh
CARGO_TARGET_DIR=/tmp/ogar-s6-target CARGO_INCREMENTAL=0 \
  CARGO_PROFILE_TEST_DEBUG=0 CARGO_BUILD_JOBS=2 \
  cargo test --locked --offline -p memphis-operator --lib --no-run
```

The executable printed by this build was `/tmp/ogar-s6-target/debug/deps/memphis_operator-fe0b6e7ad0771efe`. Its suffix can change; use the actual path printed by cargo. The initial focused 13-test slice can be reproduced with:

```sh
/tmp/ogar-s6-target/debug/deps/memphis_operator-fe0b6e7ad0771efe \
  native_policy_modes_and_first_match missing_native_policy_store \
  intact_policy_store_applies malformed_native_policy_state explicit_operator_policy \
  unrecognized_explicit_policy exec_handles_multibyte_output git_refuses_mutating_forms \
  native_greeting_cost_fixture runtime_prompt_reports_native_tools_not_stale_manifest_tools \
  alternate_route_requires_typed_initial offline_route_requires_literal_loopback --nocapture
```

Final expanded 18 non-network regressions:

```sh
/tmp/ogar-s6-target/debug/deps/memphis_operator-fe0b6e7ad0771efe \
  chat_tool_executor::tests native_greeting_cost_fixture \
  runtime_prompt_reports_native_tools_not_stale_manifest_tools \
  alternate_route_requires_typed_initial offline_route_requires_literal_loopback \
  --nocapture --test-threads=1
```

Final four mock-loopback regressions, in a test environment permitted to bind a disposable local 127.0.0.1 listener only (the default executor sandbox denies local bind; the isolated fixture execution used narrowly reviewed permission, not access to a paid/external provider):

```sh
/tmp/ogar-s6-target/debug/deps/memphis_operator-fe0b6e7ad0771efe \
  failed_web_read_is_returned_to_the_model_without_stranding_the_turn \
  earlier_interrupted_turn_does_not_block_a_safe_web_read \
  earlier_interrupted_turn_does_not_block_shell_effects \
  failed_checkpoint_keeps_the_tool_outcome_unknown \
  --nocapture --test-threads=1

git diff --check
```

Do not run an indiscriminate native test suite against a real operator HOME or runtime database: some unrelated legacy fixtures use process HOME/cwd for filesystem or service access. This slice corrected the touched fixture helpers; broad isolation cleanup and full-suite acceptance are distinct work.

## Remaining S2 parity / operational gaps

- Complete shared TS/Rust policy decision contract, including an authoritative evaluator for conditional trust rules; the current TS resolver ignores condition contents, the native path now refuses nonempty conditional auto-approvals. Reconcile this deliberately stricter behavior with TS/MCP fixtures rather than making native optimistic.
- Native execution still needs the full principal/session/surface/capability/effects/scope/grant/revocation intersection; enforcement of expiry and cross-process revocation and an actual supported scoped approval flow are separate. A structured `approval_required` is a refusal, not evidence that a native approval queue or grant was created.
- SQLite explicit policy and soul-manifest are read at invocation, but not under a common atomic authorization generation/transaction. Change races across processes remain to be reviewed; do not claim instantaneous revocation against an already authorized/in-flight call.
- Missing/corrupt permission stores are no longer an allow path for privileged tools. Ensure fresh native installs can initialize/repair their supported permission-store schema through the authorized setup workflow. Do not fix missing store by restoring blanket tier-2 allows or by silently writing default grants. Operator-specific permissions for read or edit must remain explicit/intentionally enabled.
- Validate actual controlled TUI/CLI/MCP/HTTP ports and all deliberate surface restrictions after coordinated build/install, with independently reviewed fixtures for shared grants, policy transitions, unknown/corrupt state and no unauthorized effects. Complete V05 before marking all S2 accepted. No deployment or production test occurred here.
