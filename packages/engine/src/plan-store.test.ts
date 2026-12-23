import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PlanStore } from './plan-store.js';

let tempDir: string;
let projectDir: string;
let stateDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(path.join(os.tmpdir(), 'warden-plan-store-'));
  projectDir = path.join(tempDir, 'project');
  stateDir = path.join(tempDir, 'state');
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

describe('PlanStore', () => {
  it('isolates plans per branch (including slash vs hyphen names and null branch) outside the project folder', async () => {
    const store = new PlanStore(projectDir, stateDir);

    expect(store.filePath('feat/auth')).not.toBe(store.filePath('feat-auth'));
    expect(store.filePath(null)).toBe(path.join(stateDir, 'plans', 'no-branch', 'plan.md'));

    await store.write('main', '# Main Plan\n\n- [ ] Ship main\n');
    await store.write('feat/auth', '# Auth Plan\n\n- [ ] Add token check\n');
    await store.write('feat-auth', '# Hyphen Plan\n\n- [ ] Separate branch\n');
    await store.write(null, '# Detached Plan\n\n- [ ] Local experiment\n');

    expect(await store.read('main')).toContain('# Main Plan');
    expect(await store.read('feat/auth')).toContain('# Auth Plan');
    expect(await store.read('feat-auth')).toContain('# Hyphen Plan');
    expect(await store.read(null)).toContain('# Detached Plan');

    // No files or directories are created inside the user's project folder.
    await expect(readdir(projectDir)).rejects.toThrow(/ENOENT/);

    await store.clear('feat/auth');
    expect(await store.read('feat/auth')).toBeUndefined();
    expect(await store.read('feat-auth')).toContain('# Hyphen Plan');
    expect(await store.read('main')).toContain('# Main Plan');
  });

  it('treats blank placeholder files from ensureFile as empty and clears when writing whitespace', async () => {
    const store = new PlanStore(projectDir, stateDir);
    const file = await store.ensureFile('main');
    expect(await readFile(file, 'utf8')).toBe('');
    expect(await store.read('main')).toBeUndefined();

    await store.write('main', '# Active Plan\n- [ ] Step 1\n');
    expect(await store.read('main')).toBe('# Active Plan\n- [ ] Step 1\n');

    await store.write('main', '   \n  ');
    expect(await store.read('main')).toBeUndefined();
  });
});
