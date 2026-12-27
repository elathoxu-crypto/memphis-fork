import * as crypto from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { hashBlock } from '../../src/infra/storage/chain-adapter.js';

export function writeBackupChain(root: string) {
  const block = {
    index: 1,
    chain: 'journal',
    timestamp: '2026-12-01T10:00:00.000Z',
    prev_hash: '0'.repeat(64),
    data: { type: 'journal', content: 'genesis', tags: ['synthetic'] },
  };
  const path = join(root, 'chains', 'journal', '000001.json');
  mkdirSync(join(root, 'chains', 'journal'), { recursive: true });
  const value = { ...block, hash: hashBlock(block, crypto) };
  writeFileSync(path, JSON.stringify(value));
  return value;
}
