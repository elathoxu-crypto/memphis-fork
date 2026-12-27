# Ogar S4 P0 — standard archive legacy Tier-2 verifier exclusion

Date: 2026-12-23. Local branch `feat/native-brave-search`, base revision `7a5f7512b7391e5f07351da79bd16656b55df604`. This is evidence for the dirty working-tree implementation, not a deployed release. Original finding: `S4-INDEPENDENT-REVIEW-2026-12-23.md`, P0 legacy verifier eligible for ordinary archives. Other agents' protected-package authentication and isolated-restore changes were preserved and coordinated.

## Finding and repair

The legacy `config/soul-manifest.json:evolution.passphraseHash` is an unsalted SHA-256 Tier-2 verifier actually used by the legacy separate-auth path. Copying that field into an ordinary backup would expose a credential-derived offline guessing target. The original shared exclusion policy covered vault, operator and transient grant files but missed this field and its manifest copies. No actual user manifest, real verifier, existing archive, protected package, or live state was inspected.

- Both CLI (including JSON fallback) and standalone scheduled tar writer share the extended exclusion patterns for `soul-manifest*` and `.soul-manifest*` at root/nested paths. This omits the canonical original, backup/temp/old variants and hidden editor swaps. The canonical source alone may be read into a fixed-bound, no-follow, regular-file snapshot; it is **never** copied directly. Unexpected case variants or reserved archive alias names fail closed when not caught by the portable exclusion globs.
- `scripts/recovery-soul-policy.mjs` validates the currently supported v1 schema with strict allowlisted fields, preserving nonsecret identity, autonomy/cognitive mode, capabilities, boundaries, evolution flags, auth mode and trust-rule metadata. Removes `evolution.passphraseHash` only from the staged representation, never from the source; rejects additional verifier fields (including nested condition metadata) and malformed/unknown schema rather than silently dropping the policy or synthesizing broader approvals.
- The sanitized copy is stored as the reserved root archive member `.memphis-recovery-soul-policy.json`. This ensures both tar exclusion policies can exclude verifier-bearing original basenames without also excluding the sanitized representation. Shared archive readers validate the member before extracting it or hashing it into the returned listing, reject alias/canonical conflicts, directory or variant member names, noncanonical/shadowed-duplicate JSON and any verifier field even if the outer checksum and manifest inventory are recomputed. The new helper is included in the explicit package files allowlist (no dependency/version change).
- Alias-bearing standard archives use **`memphis-standard-backup-v2-soul-policy`** with a mandatory canonical `soulPolicyPlacement` marker identifying the reserved archive member, restored path `config/soul-manifest.json` and excluded legacy verifier. Non-alias archives retain the existing `memphis-standard-backup-v1` format. Alias without a manifest, without the marker, downgraded format, wrong marker and marker on an archive without an alias are refused by the updated validation path. The old strict standard parser checks the literal v1 format and would reject genuine new alias-bearing v2 media before attempting restore. This is structural compatibility evidence, **not** a test of every historical binary.
- Shared inspection materializes the verified redacted canonical manifest only inside the private recovery staging directory after archive validation; it removes the transient staging alias. The separately updated isolated restore logic receives that staging tree unchanged. The auth mode is never auto-switched to operator mode: an explicit original operator mode remains explicit, while separate/absent mode cannot validate a missing legacy verifier and conservatively reports `legacyTier2ReenrollmentRequired: true`.
- CLI creation/drill and standalone verification evidence expose the reenrollment flag. When an authenticated paired protected package verifies, separate/absent legacy mode still produces a recovery-set sidecar with `complete: false`, while accurately reporting verification of the included protected credentials. The authenticated package does not pretend to reconstitute the omitted verifier. Existing v1 canonical media without verifier may be read if strictly valid; media containing it or malformed/unsupported policy are denied, **not** auto-reclassified, upgraded, altered or deleted.
- Retention compatibility narrowly recognizes the two known standard format discriminators, requiring a boolean reenrollment observation for the new v2 sidecar. Last-verified-standard selection is preserved. No new trust in an arbitrary format or change to retention deletion policy or authentication is introduced.

Implementation scope: `scripts/recovery-soul-policy.mjs`, `scripts/backup-exclude-policy.json`, `scripts/recovery-archive.mjs/.d.mts`, standard-only portions of `scripts/recovery-format.mjs/.d.mts` (coordinated after credential agent finished), `scripts/scheduled-backup-runner.mjs`, standard-format re-export and sidecar flag in `src/infra/backup/{recovery-format,sidecars}.ts`, small create/drill-only hunks in `src/infra/cli/commands/backup.ts`, new-known-format retention predicate in `scripts/recovery-retention.mjs`, helper package allowlist in `package.json`, focused tests. No edits to protected credential-package authentication or the restore transaction handler by this task.

## Final exact regression command

Run from the checkout root with installed local dependencies and a fresh isolated fixture environment. The local subprocess-capable execution was approved for synthetic tar/Node writer fixtures; the tests do not contact providers or use real credentials.

```sh
cd /home/memphis/memphis
t=$(mktemp -d)
env -i PATH="$PATH" LANG=C.UTF-8 HOME="$t" TMPDIR="$t" \
  MEMPHIS_HOME="$t/.memphis" DATABASE_URL="file:$t/runtime.sqlite" NODE_ENV=test \
  node_modules/.bin/vitest run \
  tests/integration/backup-soul-policy.test.ts \
  tests/unit/backup-exclude-policy-contract.test.ts \
  tests/unit/backup-publish-atomic.test.ts \
  tests/integration/backup-list-verify.test.ts \
  tests/integration/scheduler-backup.test.ts \
  tests/unit/backup-retention-s4.test.ts \
  --maxWorkers=1

# Actual final run: exit 0, 6 files, 48/48 tests passed
# Counts in command order: 20 + 11 + 7 + 3 + 1 + 6 = 48

env -i PATH="$PATH" LANG=C.UTF-8 HOME="$t" TMPDIR="$t" \
  MEMPHIS_HOME="$t/.memphis" DATABASE_URL="file:$t/runtime.sqlite" NODE_ENV=test \
  node_modules/.bin/tsc -p tsconfig.json --noEmit
node_modules/.bin/eslint --no-cache \
  scripts/recovery-soul-policy.mjs tests/integration/backup-soul-policy.test.ts \
  tests/unit/backup-retention-s4.test.ts src/infra/backup/sidecars.ts \
  src/infra/backup/recovery-format.ts
git diff --check
# All exit 0; legacy .eslintignore notice only
```

Actual final test duration 24.62 s. This single final run covers all earlier focused reruns without summing repeated cases.

An intermediate run of 42 selected cases had 41 passes and one **explicit 30-second timeout**, not an assertion failure, in the new real paired synthetic package fixture while other KDF/compile work ran concurrently. The new expensive fixture received a bounded 120-second test timeout (not a production timeout change). It passed in the rerun in 47.05 s under load and in the final run in 9.884 s. Later intermediate format/retention/fault sub-selections also passed. Final stable selection is 48/48; no remaining failure or skipped case.

## New evidence and limits

The focused fixture creates a fake SHA-256 legacy verifier from a synthetic passphrase, proves the original separate gate accepts the synthetic passphrase, captures original bytes, runs each actual writer, checks the decompressed archive does not contain the verifier and the original/variants are unchanged, then inspects private staging and checks exact redacted policy equality and restored auth result `missing`. Explicit operator mode stays unchanged. Verifier-bearing archives, rehashed inventory and checksum, duplicate-shadowed JSON, nested verifier field, variant path, linked source, unknown/malformed source or alias, dual representation, missing/malformed placement and downgraded marker are rejected. Genuine alias-bearing new format fails the old reader's exact v1 discriminator predicate. Tests also verify the helper is packaged, the last verified new-format standard selection stays protected, and all synthetic archive copies in the selector test remain byte-identical.

A real authenticated protected package made entirely from independent synthetic vault/operator/DID fixture material is paired with the redacted standard archive. Drill returns `credentialRecovery: verified` and reenrollment required; the actual recovery-set and verification sidecars report incomplete set and omitted legacy access. That is stronger than only testing the sidecar constructor. No real legacy archive was read, altered or deleted.

The intentional scope is known soul-manifest filenames/variants and the named legacy verifier field, not a forensic whole-source secret scan, arbitrary renamed plaintext, general host symlink/parent-race protection, complete standard archive authenticity against hostile rehashing, whole-system snapshot consistency, or full production restore/recovery. Separate-auth re-enrollment requires trusted operator action; it is not included in protected-package verification. Older strict v1 restore/drill readers refuse this new discriminator; substantially older readers which ignore manifests altogether are unsupported and must not be used. Because standard archives are still integrity-only, a hostile attempt to rewrite both format/marker and hashes is not made safe for old binaries; updated validation rejects an unmarked/downgraded alias. No previous archive is retroactively sanitized or authenticated.

No deployment, live archive inspection/deletion, actual credential read, release package build, model call, network, or production restore was performed. Prior legacy verifier-bearing archives may still exist and are **not** claimed safe to distribute. Their handling/retirement must be a separate explicit operator-approved, independently verified operation. This P0 scoped repair is locally green; entire S4 and live release acceptance remain pending.
