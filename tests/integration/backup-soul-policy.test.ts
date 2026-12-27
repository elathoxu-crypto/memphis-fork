import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';

import { inspectRecoveryArchive, readRecoveryArchive } from '../../scripts/recovery-archive.mjs';
import {
  STANDARD_ARCHIVE_FORMAT,
  buildStandardRecoveryManifest,
  parseStandardRecoveryManifest,
} from '../../scripts/recovery-format.mjs';
import { validateTier2Passphrase } from '../../src/infra/auth/tier2-auth.js';
import { createCredentialRecoveryPackage } from '../../src/infra/backup/credential-package.js';
import {
  buildRecoverySetManifest,
  readRecoverySetSidecar,
} from '../../src/infra/backup/sidecars.js';
import { createBackup, drillBackup, verifyBackup } from '../../src/infra/cli/commands/backup.js';
import type { SoulManifest } from '../../src/soul/types.js';
import { writeBackupChain } from '../helpers/backup-chain.js';
import { writeCredentialPackageFixture } from '../helpers/credential-package-fixture.js';

const alias = '.memphis-recovery-soul-policy.json';
const canonical = 'config/soul-manifest.json';
const passphrase = 'synthetic-tier2-fixture-only';
const fakeVerifier = createHash('sha256').update(passphrase).digest('hex');
const now = '2026-12-01T10:00:00.000Z';
const roots: string[] = [];

function fixturePolicy(): SoulManifest {
  return {
    schemaVersion: 1,
    generatedAt: now,
    identity: { agentName: 'fixture', ownerName: 'test', runtimeMode: 'test', createdAt: now },
    capabilities: {
      tools: ['memphis_journal'],
      chains: ['journal'],
      channels: [],
      providers: [],
      rustBridge: false,
    },
    boundaries: {
      tier0: { auth: 'none', scope: 'test' },
      tier1: { auth: 'none', scope: 'test' },
      tier2: { auth: 'passphrase', scope: 'test' },
    },
    evolution: {
      autoApproveReflections: false,
      requirePassphraseForTier2: true,
      passphraseHash: fakeVerifier,
      tier2AuthMode: 'separate',
      snapshotBeforeEvolution: true,
    },
    mode: 'paranoid',
    cognitiveMode: 'D',
    trustRules: [
      { tool: 'memphis_journal', autoApprove: false, condition: { surface: 'cli' }, addedAt: now },
    ],
  };
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'memphis-soul-recovery-fixture-'));
  roots.push(root);
  const source = join(root, 'source');
  writeBackupChain(source);
  mkdirSync(join(source, 'config'), { recursive: true });
  const policy = fixturePolicy();
  const original = JSON.stringify(policy, null, 2);
  writeFileSync(join(source, canonical), original, { mode: 0o600 });
  const scratch = (name: string) => {
    const path = join(root, name);
    mkdirSync(path);
    return path;
  };
  return { root, source, policy, original, scratch };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function sha(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex');
}

function fallbackArchive(
  path: string,
  entries: Array<{ kind: 'file'; path: string; contentBase64: string }>,
) {
  const bytes = gzipSync(JSON.stringify({ format: 'memphis-backup-v1', entries }));
  writeFileSync(path, bytes);
  writeFileSync(path + '.sha256', sha(bytes) + '\n');
  return sha(bytes);
}

function member(path: string, value: string | Buffer) {
  return { kind: 'file' as const, path, contentBase64: Buffer.from(value).toString('base64') };
}

describe('standard recovery excludes legacy credential verifier but keeps policy', () => {
  it('ships the shared plain-Node policy helper in the existing package allowlist', () => {
    const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8'));
    expect(pkg.files).toContain('scripts/recovery-soul-policy.mjs');
  });

  it.each(['cli', 'standalone'] as const)(
    'publishes a sanitized %s standard archive and reopens only a verifier-free policy',
    async (writer) => {
      const { root, source, policy, original, scratch } = fixture();
      // Exclude the canonical original plus legacy basename variants, at root
      // and nested locations, without touching or deleting any source copy.
      const variants = [
        'soul-manifest.json.bak',
        'config/soul-manifest.json.old',
        'config/soul-manifest.json.tmp-x',
        'config/.soul-manifest.json.swp',
        'config/soul-manifest.bak.json',
      ];
      for (const path of variants) writeFileSync(join(source, path), original);
      let archive: string;
      if (writer === 'cli') {
        const result = await createBackup({ memphisRoot: source, showProgress: false });
        archive = result.backupPath;
        expect(result.legacyTier2ReenrollmentRequired).toBe(true);
      } else {
        const result = spawnSync(
          process.execPath,
          [
            resolve('scripts/scheduled-backup-runner.mjs'),
            '--data-dir',
            source,
            '--tag',
            'soul-fixture',
            '--keep',
            '8',
          ],
          {
            cwd: root,
            env: { PATH: process.env.PATH, HOME: root, TMPDIR: root },
            encoding: 'utf8',
          },
        );
        expect(result.error).toBeUndefined();
        expect(result.status).toBe(0);
        const output = JSON.parse(result.stdout);
        expect(output.ok).toBe(true);
        archive = output.path;
        const evidence = JSON.parse(readFileSync(archive + '.verification.json', 'utf8'));
        expect(evidence.legacyTier2ReenrollmentRequired).toBe(true);
      }
      const bytes = readFileSync(archive);
      expect(gunzipSync(bytes).includes(fakeVerifier)).toBe(false);
      const extracted = scratch('archive-members');
      const files = readRecoveryArchive(archive, sha(bytes), extracted);
      expect(files.some((file) => file.path === canonical || variants.includes(file.path))).toBe(
        false,
      );
      expect(files.some((file) => file.path === alias)).toBe(true);
      const restored = scratch('verified-staging');
      const inspected = inspectRecoveryArchive(archive, sha(bytes), restored);
      expect(inspected.results.legacyTier2ReenrollmentRequired).toBe(true);
      expect(inspected.manifest).toMatchObject({
        format: 'memphis-standard-backup-v2-soul-policy',
        soulPolicyPlacement: {
          archivePath: alias,
          restorePath: canonical,
          legacyTier2Verifier: 'excluded',
        },
      });
      // Prior strict v1 parser rejects any format other than this constant.
      expect(inspected.manifest?.format).not.toBe(STANDARD_ARCHIVE_FORMAT);
      expect(existsSync(join(restored, alias))).toBe(false);
      const actual = JSON.parse(readFileSync(join(restored, canonical), 'utf8')) as SoulManifest;
      const expected = structuredClone(policy);
      delete expected.evolution.passphraseHash;
      expect(actual).toEqual(expected);
      expect(validateTier2Passphrase(passphrase, policy)).toBe('ok');
      expect(validateTier2Passphrase(passphrase, actual)).toBe('missing');
      expect(await drillBackup(archive, { recordVerification: true })).toMatchObject({
        manifestVerified: true,
        credentialRecovery: 'not-included',
        legacyTier2ReenrollmentRequired: true,
      });
      expect(readFileSync(join(source, canonical), 'utf8')).toBe(original);
      for (const path of variants) expect(readFileSync(join(source, path), 'utf8')).toBe(original);
    },
    30_000,
  );

  it('requires the new format and exact placement marker if and only if a redacted alias is present', () => {
    const common = {
      createdAt: now,
      archiveFile: 'fixture.tar.gz',
      watermark: { capturedAt: now, chains: [], projections: { embeddings: [], caseIndex: null } },
    };
    const newManifest = buildStandardRecoveryManifest({
      ...common,
      files: [{ path: alias, bytes: 42, sha256: 'a'.repeat(64) }],
    });
    const oldManifest = buildStandardRecoveryManifest({ ...common, files: [] });
    expect(parseStandardRecoveryManifest(oldManifest).format).toBe(STANDARD_ARCHIVE_FORMAT);
    expect(oldManifest).not.toHaveProperty('soulPolicyPlacement');
    expect(parseStandardRecoveryManifest(newManifest)).toEqual(newManifest);
    // This is the exact previous reader's format predicate; the genuine
    // alias-bearing archive fails it explicitly, irrespective of hashes.
    expect(newManifest.format === STANDARD_ARCHIVE_FORMAT).toBe(false);
    const { soulPolicyPlacement, ...withoutPlacement } = newManifest;
    expect(() => parseStandardRecoveryManifest(withoutPlacement)).toThrow(
      'Inconsistent standard manifest',
    );
    expect(() =>
      parseStandardRecoveryManifest({ ...newManifest, format: STANDARD_ARCHIVE_FORMAT }),
    ).toThrow('Inconsistent standard manifest');
    expect(() => parseStandardRecoveryManifest({ ...oldManifest, soulPolicyPlacement })).toThrow(
      'Inconsistent standard manifest',
    );
    expect(() =>
      parseStandardRecoveryManifest({
        ...newManifest,
        soulPolicyPlacement: { ...soulPolicyPlacement, restorePath: 'wrong.json' },
      }),
    ).toThrow('Inconsistent standard manifest');
  });

  it('rejects a verifier-free alias without its declared new-format manifest, even in checksum-only verification', async () => {
    const { root, policy } = fixture();
    delete policy.evolution.passphraseHash;
    const archive = join(root, 'unmarked.tar.gz');
    const digest = fallbackArchive(archive, [member(alias, JSON.stringify(policy))]);
    expect(() => readRecoveryArchive(archive, digest)).toThrow('soul policy placement');
    expect((await verifyBackup({ file: archive })).valid).toBe(false);
    await expect(drillBackup(archive)).rejects.toThrow('soul policy placement');
  });

  it('refuses verifier-bearing contents even after recomputing the standard inventory and outer checksum', async () => {
    const { root, source, original, scratch } = fixture();
    const archived = await createBackup({ memphisRoot: source, showProgress: false });
    const extracted = scratch('extract');
    const files = readRecoveryArchive(
      archived.backupPath,
      sha(readFileSync(archived.backupPath)),
      extracted,
    );
    const manifestFile = '.memphis-recovery-manifest.json';
    const manifest = JSON.parse(readFileSync(join(extracted, manifestFile), 'utf8'));
    const forged = Buffer.from(original);
    manifest.files = manifest.files.map((file: { path: string }) =>
      file.path === alias ? { path: alias, bytes: forged.length, sha256: sha(forged) } : file,
    );
    const path = join(root, 'forged', archived.file);
    mkdirSync(join(root, 'forged'));
    const entries = files.map((file) => {
      if (file.path === alias) return member(alias, forged);
      if (file.path === manifestFile) return member(manifestFile, JSON.stringify(manifest));
      return member(file.path, readFileSync(join(extracted, file.path)));
    });
    const digest = fallbackArchive(path, entries);
    const before = readFileSync(path);
    expect(() => readRecoveryArchive(path, digest)).toThrow('soul policy');
    expect((await verifyBackup({ file: path })).valid).toBe(false);
    await expect(drillBackup(path)).rejects.toThrow('soul policy');
    expect(readFileSync(path)).toEqual(before);
  });

  it.each([
    [canonical, 'verifier'],
    ['config/soul-manifest.json.bak', 'safe'],
    ['config/.soul-manifest.json.swp', 'safe'],
    ['soul-manifest.bak.json', 'safe'],
    [alias, 'duplicate'],
    [alias, 'unknown'],
    [alias, 'nested verifier'],
  ])('rejects unsafe legacy/member %s (%s) even with valid outer digest', async (path, variant) => {
    const { root, policy } = fixture();
    let value = JSON.stringify(policy);
    const safe = structuredClone(policy);
    delete safe.evolution.passphraseHash;
    if (variant === 'safe') value = JSON.stringify(safe);
    if (variant === 'duplicate')
      value = value.replace(
        /"evolution":\{[^}]+\}/,
        '$&,"evolution":' + JSON.stringify(safe.evolution),
      );
    if (variant === 'unknown') value = JSON.stringify({ ...safe, schemaVersion: 2 });
    if (variant === 'nested verifier')
      value = JSON.stringify({
        ...safe,
        trustRules: [
          {
            ...safe.trustRules[0],
            condition: { passphraseHash: fakeVerifier },
          },
        ],
      });
    const archive = join(root, 'legacy.tar.gz');
    const digest = fallbackArchive(archive, [member(path, value)]);
    const before = readFileSync(archive);
    expect(() => readRecoveryArchive(archive, digest)).toThrow('soul policy');
    await expect(drillBackup(archive)).rejects.toThrow('soul policy');
    expect(readFileSync(archive)).toEqual(before);
  });

  it('admits strict legacy canonical metadata without any verifier, but does not restore legacy credential access', async () => {
    const { root, policy, scratch } = fixture();
    delete policy.evolution.passphraseHash;
    const archive = join(root, 'legacy-safe.tar.gz');
    const digest = fallbackArchive(archive, [member(canonical, JSON.stringify(policy))]);
    const staged = scratch('legacy');
    expect(
      inspectRecoveryArchive(archive, digest, staged).results.legacyTier2ReenrollmentRequired,
    ).toBe(true);
    expect(
      validateTier2Passphrase(
        passphrase,
        JSON.parse(readFileSync(join(staged, canonical), 'utf8')),
      ),
    ).toBe('missing');
    expect(await drillBackup(archive)).toMatchObject({
      manifestVerified: false,
      legacyTier2ReenrollmentRequired: true,
    });
  });

  it('rejects duplicate canonical and staged representations even if both are verifier-free', () => {
    const { root, policy } = fixture();
    delete policy.evolution.passphraseHash;
    const path = join(root, 'dual.tar.gz');
    const digest = fallbackArchive(path, [
      member(canonical, JSON.stringify(policy)),
      member(alias, JSON.stringify(policy)),
    ]);
    expect(() => readRecoveryArchive(path, digest)).toThrow(
      'Conflicting standard recovery soul policy',
    );
  });

  it('refuses unknown or malformed source policy and never publishes or rewrites source', async () => {
    const { source } = fixture();
    for (const raw of ['{', JSON.stringify({ schemaVersion: 9 })]) {
      writeFileSync(join(source, canonical), raw);
      await expect(createBackup({ memphisRoot: source, showProgress: false })).rejects.toThrow(
        'soul policy',
      );
      expect(readdirSync(join(source, 'backups')).some((file) => file.endsWith('.tar.gz'))).toBe(
        false,
      );
      expect(readFileSync(join(source, canonical), 'utf8')).toBe(raw);
    }
  });

  it('refuses a linked canonical source without following it', async () => {
    const { root, source, original } = fixture();
    const outside = join(root, 'decoy.json');
    writeFileSync(outside, original);
    rmSync(join(source, canonical));
    symlinkSync(outside, join(source, canonical));
    await expect(createBackup({ memphisRoot: source, showProgress: false })).rejects.toThrow(
      'soul policy',
    );
    expect(readFileSync(outside, 'utf8')).toBe(original);
  });

  it('a real paired synthetic authenticated package is verified but the separate-policy recovery set remains incomplete', async () => {
    const { root, source } = fixture();
    const protection = writeCredentialPackageFixture(source);
    const db = new Database(join(source, 'memphis.db'));
    db.exec('CREATE TABLE memory (id INTEGER); INSERT INTO memory VALUES (1)');
    db.close();
    const archive = await createBackup({ memphisRoot: source, showProgress: false });
    const packageDir = join(root, 'protected-package');
    await createCredentialRecoveryPackage({
      outDir: packageDir,
      dataDir: source,
      archivePath: archive.backupPath,
      rawEnv: protection.rawEnv,
    });
    const result = await drillBackup(archive.backupPath, {
      credentialPackageDir: packageDir,
      rawEnv: protection.rawEnv,
      recordVerification: true,
    });
    expect(result).toMatchObject({
      credentialRecovery: 'verified',
      legacyTier2ReenrollmentRequired: true,
    });
    expect(readRecoverySetSidecar(archive.backupPath)).toMatchObject({
      complete: false,
      verification: { credentialOk: true, drillOk: true },
    });
    expect(
      JSON.parse(readFileSync(archive.backupPath + '.verification.json', 'utf8')),
    ).toMatchObject({ legacyTier2ReenrollmentRequired: true });
  }, 120_000);

  it('preserves explicit original operator auth mode without silently converting a separate gate', async () => {
    const { source, policy, scratch } = fixture();
    policy.evolution.tier2AuthMode = 'operator';
    writeFileSync(join(source, canonical), JSON.stringify(policy));
    const archive = await createBackup({ memphisRoot: source, showProgress: false });
    const staged = scratch('operator-policy');
    const inspected = inspectRecoveryArchive(
      archive.backupPath,
      sha(readFileSync(archive.backupPath)),
      staged,
    );
    expect(inspected.results.legacyTier2ReenrollmentRequired).toBe(false);
    const expected = structuredClone(policy);
    delete expected.evolution.passphraseHash;
    expect(JSON.parse(readFileSync(join(staged, canonical), 'utf8'))).toEqual(expected);
  });

  it('paired credential evidence does not falsely mark a legacy separate-policy recovery set complete', () => {
    const data = {
      archivePath: 'fixture.tar.gz',
      archiveSha256: 'a'.repeat(64),
      credentialManifest: {
        packageId: 'fixture',
        manifestSha256: 'b'.repeat(64),
        entriesDecrypted: 2,
      },
      legacyTier2ReenrollmentRequired: true,
    };
    expect(buildRecoverySetManifest(data)).toMatchObject({
      complete: false,
      verification: { credentialOk: true, drillOk: true },
    });
    expect(
      buildRecoverySetManifest({ ...data, legacyTier2ReenrollmentRequired: false }).complete,
    ).toBe(true);
  });
});
