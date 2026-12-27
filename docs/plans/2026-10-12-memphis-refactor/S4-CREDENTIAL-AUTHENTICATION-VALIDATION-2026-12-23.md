# S4 protected credential package authentication — 2026-12-23

**Disposition: the whole-package authentication P0 has a bounded implementation and passing focused evidence.** This does not authorize restoration into an existing installation or establish all S4/V08–V09 acceptance. This work used only synthetic credentials, randomly generated fixture keys and isolated temporary directories. No real vault, operator configuration, archive, secret, account, live data, external network, installed runtime or deployment was accessed.

## Format and threat model

New exports have schemaVersion 2 and format `memphis-credential-recovery-v2`. The external original vault pepper (the same trimmed string already needed to decrypt encrypted vault state, minimum 12 characters) anchors a separate HMAC-SHA256 manifest key. A fixed domain-separated scrypt v1 construction is used: 32-byte random per-package salt, scrypt N=16384/r=8/p=1, key length 32 bytes, maxmem 32 MiB. The salt input includes the literal UTF-8 domain `memphis-credential-package-auth-v2` followed by NUL and the raw random salt. HMAC input includes that same domain plus NUL and canonical UTF-8 JSON. Objects are recursively serialized with sorted keys; arrays preserve their order. The only omitted field from the authenticated manifest is the tag itself; authentication algorithm and salt are bound. The MAC key is cleared in a finally block; comparisons use timingSafeEqual on validated equal-length byte buffers. No archive-supplied KDF work factors or embedded secret keys are accepted.

This covers the entire package ID/schema/time/identity, declared coverage, external key declarations, all file paths/roles/lengths and SHA-256 digests, vault state version and full entry count, and paired archive basename/digest. The encrypted entry file's digest commits to its actual complete ordered bytes, including entry identities and all ciphertext metadata; key names need not be disclosed in the manifest. An exact inventory of allowed filenames is required, with no extras, symlinks or duplicates. The validated MAC binds digests before any credential files are read, parsed or decrypted. Each actual file length and digest is matched before structural validation, each encrypted entry is still authenticated by the existing vault primitive, and the newest DID seed still must match the public DID. Restore uses those checked bytes, not a second read of mutable original files.

Verification returns packageAuthenticated:true only after these checks. Bounds: at most four protected filenames, manifest 64 KiB, vault-entries.json 64 MiB, each other credential file 1 MiB. Read size is taken from the opened descriptor; a file growing or shrinking during read is rejected, not read without a limit. File/directory owner-only restrictions, fresh target requirements and private staging remain in place. Pepper values, vault plaintext and operator passphrase are not emitted in reports or audit.

Legacy schemaVersion 1 and format `memphis-credential-recovery-v1` remain parseable for explicit read-only checksum diagnosis (`inspectLegacyCredentialRecoveryPackage`, marked integrityOnly:true, packageAuthenticated:false, restoreAuthorized:false). They are not verified/complete packages. Verify/drill/restore reject legacy versions with PACKAGE_AUTHENTICATION_REQUIRED; stripping the v2 auth field without a format downgrade is malformed. No old package is modified, erased, silently signed or migrated. Re-export from an independently trusted source; the diagnostic API cannot authenticate or authorize old archives. Existing older unkeyed recovery-set sidecars and retention evidence are not upgraded by this change.

The storage-attacker model assumes the pepper is not known to the attacker and the original source at export is trusted. The existing vault minimum length is not an entropy guarantee; weak peppers already allow offline guessing of encrypted vault state. Use high-entropy external recovery secret storage. This change authenticates rather than encrypts the protected package envelope: the optional operator verifier is still sensitive credential-derived material and owner-only package storage and secure backup media remain necessary. A MAC proves possession of the pepper, not an independent time authority or anti-replay for an entire old valid authenticated package under the same pepper. The caller must independently identify the wanted installation/set. The paired CLI drill verifies the authenticated archive reference against actual archive basename/hash and DID. Independent standard archive provenance, anti-rollback and authenticated retention evidence remain separate tasks; ordinary archive hashes alone are not adversarial authentication. Same-user trusted host compromise, source capture races beyond existing check and crash-durable publication are not proven by this slice.

## Verification to date

- `node_modules/.bin/tsc -p tsconfig.json --noEmit` exit 0.
- **18/18** credential-package integration tests passed (one file, 70.65 s; 66.60 s test time). Includes new valid substituted operator verifier plus rehashed manifest rejection; optional encrypted entry omission with matching count/hash and no requiredKeys override; mixing IDs/paired archive references between two independently exported fixtures sharing a pepper; wrong/missing pepper and tag stripping/downgrade; oversized manifest; independently reproduced canonical MAC and order-independent JSON object serialization. Existing valid export/verify/restore fixture matched all source bytes, operated with regenerated synthetic keys, validated the restored operator passphrase and secret/identity, and checked no pepper/passphrase/plaintext leaked. Existing AEAD failure and DID mismatch are separately exercised by signing intentionally malformed **trusted synthetic fixtures only**, demonstrating the outer MAC does not replace inner cryptographic and identity checks.
- No production restoration, live archive verification or actual credential migration occurred.

Exact focused command, run from checkout (private environment with local worker/native fixture support):

```sh
D=$(mktemp -d /tmp/ogar-s4-auth-fixture.XXXXXX)
mkdir -p "$D/home" "$D/memphis" "$D/tmp"
env -i PATH="$PATH" LANG=C.UTF-8 HOME="$D/home" MEMPHIS_HOME="$D/memphis" \
  MEMPHIS_DATA_DIR="$D/memphis" TMPDIR="$D/tmp" DATABASE_URL="file:$D/runtime.sqlite" \
  NODE_ENV=test node_modules/.bin/vitest run tests/integration/credential-package.test.ts \
  --reporter=verbose --maxWorkers=1
```

The test output is in the temporary local log `/tmp/ogar-s4-credential-tests.log`. The private compiled CLI smoke (separate outDir, no shared dist changes) is tracked below after completion.

## Private compiled CLI smoke — PASS

Compiled a private copy of the current coordinated worktree, not the live installation, using a distinct build output. The compiled synthetic CLI fixture now explicitly checks schema v2 on export and verify, temporarily downgrades its own fixture manifest to v1, asserts verify and paired drill refuse it and no recovery-set completion marker is written, restores the original authenticated bytes, and then drills successfully. No actual user package is modified. The test also checks archive identity/case index/committed SQLite rows, successful verified retention marker, live restore refusal, unchanged source fixture bytes and no fixture network-denial marker.

```sh
B=$(mktemp -d /tmp/ogar-s4-auth-private-build.XXXXXX)
mkdir -p "$B/home" "$B/tmp"
cp package.json "$B/package.json"
cp -a bin scripts "$B/"
ln -s "$PWD/node_modules" "$B/node_modules"
ln -s "$PWD/crates" "$B/crates"
env HOME="$B/home" TMPDIR="$B/tmp" \
 node_modules/.bin/tsc -p tsconfig.json --outDir "$B/dist"
cd "$B"
env -i PATH="$PATH" LANG=C.UTF-8 HOME="$B/home" TMPDIR="$B/tmp" \
 MEMPHIS_HOME="$B/home/.memphis" MEMPHIS_DATA_DIR="$B/home/.memphis" \
 DATABASE_URL="file:$B/home/runtime.sqlite" NODE_ENV=test \
 node --import tsx /home/memphis/memphis/tests/integration/backup-recovery-cli.mts
```

Actual result, exit 0:

```
create 0
verify 0
export-credentials 1
export-credentials 0
verify-credentials 1
drill 1
verify-credentials 0
drill 0
list 0
clean 0
restore 1
S4_CLI_OK
```

Expected negative exits (wrong operator auth, unauthenticated legacy verify/drill, unsafe live restore) are deliberate assertions, not failed tests. The CLI smoke is one distinct additional scenario, not another 11 unit tests. It ran with a reviewed subprocess-capable local environment and fixture network-denial hook; no real service or network request was made. Existing local compiled Rust bridge was used read-only. Source checkout and shared dist were not built or deployed. Log: `/tmp/ogar-s4-auth-private-cli.log`. Focused whitespace checks on new files and `git diff --check` were clean.

Remaining independent review and broader integrated gates still required before full S4 release. In particular do not infer anti-replay, third-party media provenance, crash durability or trusted retention from the MAC success.
