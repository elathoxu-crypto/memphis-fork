// Standard archive only. Never copy a legacy Tier-2 credential verifier.
// Kept as plain JS for both CLI and standalone Node backup writers.
import { Buffer } from 'node:buffer';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { TextDecoder } from 'node:util';

import { z } from 'zod';

export const SOUL_POLICY_ARCHIVE_PATH = '.memphis-recovery-soul-policy.json';
const CANONICAL_PATH = 'config/soul-manifest.json';
const MAX_POLICY_BYTES = 4 * 1024 * 1024;

// Mirror the currently supported v1 SoulManifest shape, but reject unknown
// fields rather than accidentally preserving an unreviewed alternate secret.
const text = z.string().min(1);
const tier = z.object({ auth: text, scope: text }).strict();
const shape = z
  .object({
    schemaVersion: z.literal(1),
    generatedAt: text,
    identity: z
      .object({
        agentName: text,
        ownerName: text,
        did: z.string().optional(),
        runtimeMode: text,
        createdAt: text,
      })
      .strict(),
    capabilities: z
      .object({
        tools: z.array(z.string()),
        chains: z.array(z.string()),
        channels: z.array(z.string()),
        providers: z.array(z.string()),
        rustBridge: z.boolean(),
      })
      .strict(),
    boundaries: z.object({ tier0: tier, tier1: tier, tier2: tier }).strict(),
    evolution: z
      .object({
        autoApproveReflections: z.boolean(),
        requirePassphraseForTier2: z.boolean(),
        snapshotBeforeEvolution: z.boolean(),
        tier2AuthMode: z.enum(['operator', 'separate']).optional(),
        passphraseHash: z.string().optional(),
      })
      .strict(),
    mode: z.enum(['full', 'quiet', 'balanced', 'paranoid']).default('balanced'),
    cognitiveMode: z.enum(['A', 'B', 'C', 'D', 'E']).optional(),
    cognitiveModeUpdatedAt: z.string().optional(),
    trustRules: z
      .array(
        z
          .object({
            tool: text,
            autoApprove: z.boolean(),
            condition: z.record(z.string(), z.unknown()).optional(),
            addedAt: text,
          })
          .strict(),
      )
      .default([]),
  })
  .strict();

function reject() {
  throw new Error('Unrecognized or credential-bearing standard recovery soul policy');
}

function hasVerifier(value) {
  // Iterative walk (untrusted condition payloads can be nested).
  const queue = [value];
  while (queue.length) {
    const node = queue.pop();
    if (!node || typeof node !== 'object') continue;
    for (const [key, child] of Object.entries(node)) {
      if (key.toLowerCase() === 'passphrasehash') return true;
      if (child && typeof child === 'object') queue.push(child);
    }
  }
  return false;
}

function readPolicy(bytes, allowSourceVerifier) {
  let manifest;
  if (bytes.length > MAX_POLICY_BYTES) reject();
  try {
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    manifest = JSON.parse(raw);
    // Archive bytes must have no shadowed duplicate JSON keys (JSON.parse
    // alone accepts them). New staging uses the pretty encoding; the old
    // writer used the same encoding. Also allow canonical compact legacy
    // documents, otherwise deny rather than risk hidden verifier bytes.
    if (
      !allowSourceVerifier &&
      raw.trim() !== JSON.stringify(manifest) &&
      raw.trim() !== JSON.stringify(manifest, null, 2)
    )
      reject();
    if (!allowSourceVerifier && hasVerifier(manifest)) reject();
    const validated = shape.safeParse(manifest);
    if (!validated.success) reject();
    manifest = validated.data;
  } catch {
    // Never log a Zod / JSON error: it can contain credential-derived text.
    reject();
  }
  if (allowSourceVerifier) delete manifest.evolution.passphraseHash;
  if (hasVerifier(manifest)) reject();
  return manifest;
}

export function isSoulManifestPath(path) {
  return /^\.?soul-manifest/i.test(basename(path));
}

export function isReservedSoulPolicyPath(path) {
  return /^\.memphis-recovery-soul-policy/i.test(basename(path));
}

/** Validate archive members before hashing or extracting even for list/verify. */
export function validateSoulPolicyMember(path, directory, bytes) {
  if (!isSoulManifestPath(path) && !isReservedSoulPolicyPath(path)) return;
  if (directory || (path !== CANONICAL_PATH && path !== SOUL_POLICY_ARCHIVE_PATH)) reject();
  // Legacy canonical manifests are admitted only if strictly valid and
  // already free of verifier fields; no implicit upgrade/authentication.
  readPolicy(bytes, false);
}

/** Snapshot exactly the canonical source, never aliases, backup variants, or
 * links. The original remains unchanged and is excluded by the tar policy. */
export function stageRecoverySoulPolicy(root, extraDir) {
  const config = join(root, 'config');
  let configStat;
  try {
    configStat = lstatSync(config);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (!configStat.isDirectory()) reject();
  let fd;
  try {
    fd = openSync(
      join(root, CANONICAL_PATH),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if (error.code === 'ENOENT') return;
    reject();
  }
  let manifest;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_POLICY_BYTES) reject();
    // Bound the read even if a concurrent writer grows the file after fstat.
    const bytes = Buffer.alloc(MAX_POLICY_BYTES + 1);
    let read = 0;
    while (read < bytes.length) {
      const count = readSync(fd, bytes, read, bytes.length - read, null);
      if (!count) break;
      read += count;
    }
    manifest = readPolicy(bytes.subarray(0, read), true);
  } finally {
    closeSync(fd);
  }
  writeFileSync(
    join(extraDir, SOUL_POLICY_ARCHIVE_PATH),
    JSON.stringify(manifest, null, 2) + '\n',
    {
      flag: 'wx',
      mode: 0o600,
    },
  );
}

/** Only after full archive verification, place redacted policy in private
 * staging for restore. Never promote legacy separate auth to operator auth.
 * Even a verifier-less separate policy needs trusted reenrollment before
 * the legacy passphrase gate can be used again. */
export function materializeRecoverySoulPolicy(root, files) {
  const canonical = files.some((file) => file.path === CANONICAL_PATH);
  const staged = files.some((file) => file.path === SOUL_POLICY_ARCHIVE_PATH);
  if (canonical && staged) reject();
  if (!canonical && !staged) return false;
  const path = join(root, staged ? SOUL_POLICY_ARCHIVE_PATH : CANONICAL_PATH);
  const manifest = readPolicy(readFileSync(path), false);
  if (staged) {
    const target = join(root, CANONICAL_PATH);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    writeFileSync(target, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    unlinkSync(path);
  }
  return manifest.evolution.tier2AuthMode !== 'operator';
}
