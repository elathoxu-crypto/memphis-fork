# S2–S9 — upstream integration and release plan

**Status: draft for review; not a release claim.** Base: Memphis-Chains/memphis main `ecd38ad92d7c3250ab07abcc991246cfdc07f024`. Integration candidate observed on 29 December 2026: `0a67155b1a9d4c5b1f5bbe89c6f0a283f9e69165`. This document consolidates the canonical repair/refactor sprints and shifts acceptance from isolated component checks to the exact candidate artifact. Infrastructure-specific paths, operator state, private applications and credentials are intentionally excluded.

## Objective and dependencies

One coherent reviewable upstream PR, with individually reviewable changes and evidence that preserves existing upstream capabilities. S1 runtime configuration and vault lifecycle remain prerequisites rather than implicitly accepted work. Start with reproducible package and launch checks, then verify conversation, memory and recovery, then combined acceptance and release. A PR candidate, accepted distribution, and operator-controlled production activation are separate milestones.

| Sprint | Goal and acceptance | Gates |
| --- | --- | --- |
| S2 | Versioned capability manifest, parity of CLI/TUI/API/tool interfaces, scoped decisions, explainable denials, revocation and approval across sessions. Preserve existing operator controls; no blanket capability elevation. | V05 |
| S3 | Separate configuration readiness, local credential usability, remote provider response and measured usage; bounded diagnostics, cancellation, typed errors, and auditable results without exposing secret material. | V03–V07 |
| S4 | Document recovery coverage and scheduling; validate backup/restore on isolated synthetic data, consistency of records and derived indexes, freshness and retention after restart; protect live state. | V08–V09 |
| S5 | A shared diagnostic model with explicit health, readiness, optional and unknown states, verification source and age. Do not equate configured with working. | V10 |
| S6 | Lean native conversation, fresh/resumable sessions and durable goals; segment token telemetry and context retention; preserve continuity and controlled cancellation. Cold offline behavior needs its own evidence. | V12–V13 |
| S7 | Durable memory and provenance, consistent append/read/index rebuild and multilingual retrieval after restart; preserve source history when derived indexes fail. | V11, V14 |
| S8 | Repeatable isolated clean install, reinstall, upgrade, rollback, reboot/login/logout and uninstall; identify exact runtime/native artifact, preserve operator state. | V15 |
| S9 | Generated capability matrix, evidence-linked outcomes, integrated TS/Rust/CLI/TUI/packaging verification, migration/rollback notes, and a declared canary covering at least one backup cycle plus restart. Report skips and warnings. | V01–V15 |

## Candidate evidence and open checks

The candidate contains eight commits relative to the stated base. The preceding revision `c0416dbc` has a reported full TypeScript suite (5506 passing, 4 skipped), Rust, WAL, lint, doctor and source-checkout TUI checks. These are historical evidence for that revision only. The package dependency change at `0a67155b` updates Transformers to `^4.3.2`, declares Sharp `^0.35.5`, and keeps ONNX at `1.21.0`. Recorded package-artifact validation passed a bounded CLI distribution check (completion, help, SQLite-backed vault listing); targeted Kartograf tests 19/19 and typecheck/lint passed. The validator explicitly defers source-checkout TUI coverage; this is not an end-to-end cold install or full release acceptance.

Next gate: reconcile the tracked shrinkwrap root with the changed dependency manifest. Pin the source revision, resolved graph, actual package checksum and install environment. Run the existing supported artifact validator and a clean consumer install with its expected lifecycle; verify native dependencies and a real image operation using synthetic input. Verify the intended TUI distribution separately and rerun affected tests on the same inspected candidate. Preserve the baseline; do not treat an omitted test, skipped dependency or prior commit as a new pass.

## Integration sequence

1. Establish exact baseline and make packaging reproducible (S8/S9).
2. Close launch/readiness and diagnostic contracts (S1/S2/S3/S5) on isolated fixtures.
3. Verify conversation and offline continuity, followed by memory/index and recovery under supported isolated restart and upgrade conditions (S4/S6/S7).
4. Review the combined diff against upstream and rerun applicable full gates on the same artifact (S9). Record missing evidence explicitly.
5. Prepare a reviewable PR with exact base and tested head, evidence, scope, limitations, and rollback notes. Publication/merge and production activation are separate decisions.

## Application boundary

Keep Memphis as a standalone runtime for operator-owned memory, reasoning, identity, governed execution and auditable evidence. Domain-specific applications should use a documented, versioned integration boundary and retain their own business state. A merchant or marketplace application is not the core runtime, and its payment/customer data must not become public-chain material. Preserve the existing meaning of public artifact discovery/marketplace and separate any private commerce application from it. Start with read-only or synthetic workflows; real changes require scoped operator authority, explicit review and verifiable results.

## Acceptance rule

Record the exact commit, artifact digest, environment, tested entry point, result, skips and scope. No gate may be declared complete from a historical count, intention, draft or successful partial check. Maintain separate PR-readiness, distribution and production records.
