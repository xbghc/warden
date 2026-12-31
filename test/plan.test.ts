import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { drainInProcessCliWorkers, runCli } from '../packages/cli/src/index.js';

const fixtureAgent = fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url));
const tools = (...calls: [string, object][]) => `fixture-tools ${JSON.stringify(calls)}`;
const plan = `test: 补测试
token: 抽出 token 校验 {
  tooltip: ||md
    把校验放进自己的文件。
    ${tools(['set_title', { title: 'Renamed by the agent' }], ['add_edit', { path: 'login.d2', old_text: '抽出 token 校验', new_text: 'x' }], ['add_file', { path: 'token.js', content: 'ok\n' }], ['submit', { summary: 'Extract the check' }])}
  ||
}
refresh: 自动刷新 {
  tooltip: ||md
    ${tools(['add_file', { path: 'refresh.js', content: 'ok\n' }], ['submit', { summary: 'Refresh the token' }])}
  ||
}
migrate: 旧接口迁移
token -> refresh -> test
token -> migrate -> test
`;

let root: string;
let project: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'warden-plan-cli-'));
  project = path.join(root, 'project');
  await mkdir(path.join(project, '.git'), { recursive: true });
  await writeFile(path.join(project, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await writeFile(path.join(project, 'login.d2'), plan);
  await writeFile(
    path.join(root, 'config.json'),
    JSON.stringify({ acpAgents: { fixture: { command: process.execPath, args: [fixtureAgent, path.join(root, 'journal.jsonl'), 'workbench'] } } }),
  );
});
afterEach(async () => {
  await drainInProcessCliWorkers();
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function warden(...argv: string[]) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  stdout.on('data', (chunk: Buffer) => out.push(chunk));
  stderr.on('data', (chunk: Buffer) => err.push(chunk));
  const stdin = new PassThrough();
  stdin.end();
  const env = { ...process.env, XDG_DATA_HOME: path.join(root, 'data'), NO_COLOR: '1' };
  const code = await runCli([...argv, '--config', path.join(root, 'config.json')], { stdin, stdout, stderr, cwd: project, homeDir: root, env });
  return { code, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() };
}

describe('warden plan', () => {
  it('lists the steps in their order and starts any of them as an ordinary task', async () => {
    const listed = `  token    抽出 token 校验
  refresh  自动刷新         after token
  migrate  旧接口迁移       after token
  test     补测试           after refresh, migrate
`;
    expect(await warden('plan', 'login.d2')).toEqual({ code: 0, stderr: '', stdout: listed });

    const started = await warden('plan', 'login.d2', '--start', 'token', '--wait');
    expect(started.stdout).toContain('Extract the check');
    // The step keeps the user's own name, and the agent could not touch the plan.
    expect(started.stdout).toContain('抽出 token 校验');
    expect(started.stdout).not.toContain('login.d2');
    // A step can start before the one ahead of it is done.
    expect((await warden('plan', 'login.d2', '--start', 'refresh', '--wait')).stdout).toContain('Refresh the token');
    const tasks = (await warden('list')).stdout;
    expect(tasks).toContain('抽出 token 校验');
    expect(tasks).toContain('自动刷新');

    const id = JSON.parse((await warden('list', '--json')).stdout).tasks.find((row: { title: string }) => row.title === '抽出 token 校验').id;
    expect((await warden('accept', id)).code).toBe(0);
    expect(await readFile(path.join(project, 'token.js'), 'utf8')).toBe('ok\n');
    // Accepting marks nothing: done is the user's word.
    expect((await warden('plan', 'login.d2')).stdout).toBe(listed);
    expect(await readFile(path.join(project, 'login.d2'), 'utf8')).toBe(plan);
  });

  it('keeps the plan out of reach of a revision too', async () => {
    const started = await warden('plan', 'login.d2', '--start', 'token', '--wait', '--json');
    expect(started.code).toBe(0);
    const id = JSON.parse((await warden('list', '--json')).stdout).tasks[0].id;
    const revised = await warden(
      'comment',
      id,
      `fixture-tools ${JSON.stringify([
        ['add_edit', { path: 'login.d2', old_text: '补测试', new_text: 'x' }],
        ['submit', { summary: 'Revised' }],
      ])}`,
      '--wait',
    );
    expect(revised.stdout + revised.stderr).not.toContain('login.d2');
    expect((await warden('accept', id)).code).toBe(0);
    expect(await readFile(path.join(project, 'login.d2'), 'utf8')).toBe(plan);
  });

  it('follows the user through done, new names, a new order, a removed step, a circle and a broken line', async () => {
    const list = async (text: string) => {
      await writeFile(path.join(project, 'login.d2'), text);
      return (await warden('plan', 'login.d2')).stdout;
    };
    expect(await list('refresh: 换个说法\ntoken: 抽出校验 {class: done}\ntoken -> refresh\n')).toBe('+ token    抽出校验\n  refresh  换个说法  after token\n');
    // A new key takes the mark along, because the mark is on the node.
    expect(await list('check: 抽出校验 {class: [ui; done]}\nother -> check\n')).toBe('  other  other\n+ check  抽出校验  after other\n');
    expect(await warden('plan', 'login.d2', '--start', 'check')).toMatchObject({
      code: 1,
      stderr: 'Error: "check" is marked done. To do it again, remove its class "done" first.\n',
    });

    await list('a -> b -> c -> b\na.class: done\n');
    const circle = await warden('plan', 'login.d2', '--json');
    expect(circle).toMatchObject({ code: 0, stderr: 'Warning: login.d2:1: These arrows form a circle: b -> c -> b.\n' });
    expect(JSON.parse(circle.stdout)).toEqual({
      file: 'login.d2',
      steps: [
        { id: 'a', label: 'a', done: true, line: 2, after: [] },
        { id: 'b', label: 'b', done: false, line: 1, after: ['c', 'a'] },
        { id: 'c', label: 'c', done: false, line: 1, after: ['b'] },
      ],
      notes: [],
      problems: [{ kind: 'cycle', line: 1, message: 'These arrows form a circle: b -> c -> b.' }],
    });

    await list('a: x\nb: {\n');
    expect(await warden('plan', 'login.d2', '--start', 'a')).toMatchObject({
      code: 1,
      stderr: 'Error: Fix line 2 of login.d2 first: This "{" is never closed.\n',
    });
  });

  it('explains wrong arguments', async () => {
    expect((await warden('plan')).code).toBe(2);
    expect((await warden('plan', 'a.d2', 'b.d2')).stderr).toContain('Usage: warden plan <file.d2> [--start <step>]');
    expect((await warden('list', '--start', 'x')).stderr).toContain('--start is only valid with "warden plan"');
    expect((await warden('plan', 'login.d2', '--start', 'nope')).stderr).toContain('Its steps are token, refresh, migrate, test.');
    await writeFile(path.join(project, 'login.d2'), `说明: |md\n  只改登录\n|\n${plan}`);
    expect((await warden('plan', 'login.d2')).stdout).not.toContain('说明');
    expect((await warden('plan', 'login.d2', '--start', '说明')).stderr).toContain('"说明" is a note, not a step.');
    expect(JSON.parse((await warden('plan', 'login.d2', '--json')).stdout).notes).toEqual([{ id: '说明', text: '只改登录', line: 1 }]);
  });
});
