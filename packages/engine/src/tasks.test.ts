import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withFileLock } from './lock.js';
import { TaskStore } from './tasks.js';

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'warden-tasks-'));
});
afterEach(() => rm(directory, { recursive: true, force: true }));

const store = () => new TaskStore('/projects/app', path.join(directory, 'data'));

describe('TaskStore', () => {
  it('creates, renames, orders, finishes and removes tasks', async () => {
    const tasks = store();
    expect((await tasks.load()).tasks).toEqual([]);
    const a = await tasks.create({ title: '  First  ', agent: { kind: 'acp' } });
    const b = await tasks.create({ title: 'Second', agent: { kind: 'anthropic', model: 'claude-haiku-5-5' } });
    expect(a).toMatchObject({ title: 'First', status: 'open', agent: { kind: 'acp' } });
    await tasks.move(b.id, a.id);
    await tasks.rename(a.id, 'Renamed');
    await tasks.markApplied(b.id);
    // A second store on the same folder reads what the first one wrote.
    expect((await store().load()).tasks.map((task) => [task.title, task.status])).toEqual([
      ['Second', 'applied'],
      ['Renamed', 'open'],
    ]);
    await tasks.move(b.id, null);
    expect((await tasks.load()).tasks.map((task) => task.title)).toEqual(['Renamed', 'Second']);
    await tasks.remove(a.id);
    expect((await tasks.load()).tasks.map((task) => task.id)).toEqual([b.id]);
  });

  it('rejects invalid titles and missing tasks without changing the file', async () => {
    const tasks = store();
    const task = await tasks.create({ title: 'Kept', agent: { kind: 'acp' } });
    const before = await readFile(tasks.file, 'utf8');
    for (const title of ['', '   ', 'two\nlines', 'x'.repeat(201)]) await expect(tasks.rename(task.id, title)).rejects.toMatchObject({ code: 'invalid_title' });
    await expect(tasks.create({ title: '', agent: { kind: 'acp' } })).rejects.toMatchObject({ code: 'invalid_title' });
    // Start each call only when it is awaited: a rejection nobody waits on yet is reported as unhandled.
    for (const action of [
      () => tasks.rename('missing', 'x'),
      () => tasks.remove('missing'),
      () => tasks.markApplied('missing'),
      () => tasks.move('missing', null),
      () => tasks.task('missing'),
    ])
      await expect(action()).rejects.toMatchObject({ code: 'task_not_found' });
    await expect(tasks.move(task.id, 'missing')).rejects.toMatchObject({ code: 'task_not_found' });
    expect(await readFile(tasks.file, 'utf8')).toBe(before);
  });

  it('refuses to change a saved list it cannot read, leaving it for inspection', async () => {
    const tasks = store();
    await mkdir(tasks.directory, { recursive: true });
    for (const saved of ['{not json', JSON.stringify({ schemaVersion: 1, tasks: [] }), JSON.stringify({ schemaVersion: 2, tasks: [{ id: 'x' }] })]) {
      await writeFile(tasks.file, saved);
      await expect(tasks.load()).rejects.toMatchObject({ code: 'state_invalid' });
      await expect(tasks.create({ title: 'New', agent: { kind: 'acp' } })).rejects.toMatchObject({ code: 'state_invalid' });
      expect(await readFile(tasks.file, 'utf8')).toBe(saved);
    }
  });

  it('keeps every task when two stores create at the same time', async () => {
    const created = await Promise.all(Array.from({ length: 12 }, (_, index) => store().create({ title: `Task ${index}`, agent: { kind: 'acp' } })));
    const saved = (await store().load()).tasks;
    expect(saved.map((task) => task.id).sort()).toEqual(created.map((task) => task.id).sort());
  });
});

describe('withFileLock', () => {
  it('runs holders one at a time and releases after a failure', async () => {
    const lock = path.join(directory, 'state.lock');
    let active = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 8 }, () =>
        withFileLock(lock, async () => {
          peak = Math.max(peak, ++active);
          await new Promise((resolve) => setTimeout(resolve, 5));
          active--;
        }),
      ),
    );
    expect(peak).toBe(1);
    await expect(
      withFileLock(lock, async () => {
        throw new Error('failed inside');
      }),
    ).rejects.toThrow('failed inside');
    expect(await withFileLock(lock, async () => 'free')).toBe('free');
  });

  it('reclaims a lock whose owner exited or never recorded itself, once', async () => {
    const lock = path.join(directory, 'state.lock');
    await mkdir(lock);
    await writeFile(path.join(lock, 'owner'), '2147483647');
    await utimes(lock, new Date(Date.now() - 10_000), new Date(Date.now() - 10_000));
    let active = 0;
    let peak = 0;
    // Two contenders see the same dead owner; only one may hold the lock at a time.
    await Promise.all(
      [0, 1].map(() =>
        withFileLock(lock, async () => {
          peak = Math.max(peak, ++active);
          await new Promise((resolve) => setTimeout(resolve, 20));
          active--;
        }),
      ),
    );
    expect(peak).toBe(1);
    await mkdir(lock);
    await utimes(lock, new Date(Date.now() - 10_000), new Date(Date.now() - 10_000));
    expect(await withFileLock(lock, async () => 'reclaimed')).toBe('reclaimed');
  });

  it('waits for a live owner and reports the lock instead of taking it', async () => {
    const lock = path.join(directory, 'state.lock');
    await mkdir(lock);
    await writeFile(path.join(lock, 'owner'), String(process.pid));
    await expect(withFileLock(lock, async () => 'taken')).rejects.toMatchObject({ code: 'operation_locked' });
  }, 10_000);
});
