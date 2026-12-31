import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parsePlan } from '@warden/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EditSession, fileEditStore } from './edits/session.js';
import { drawPlan, highlightStep, planStepClass, rasterize } from './plan-picture.js';
import { loadPlan, planTask } from './plan.js';
import { RunStore, parsePersistedTaskRun } from './runs.js';

const text =
  'token: 抽出 token 校验 {class: done}\nrefresh: 自动刷新 {tooltip: 过期前换新 token}\nmigrate: 旧接口迁移\ntest: 补测试\ntoken -> refresh -> test\ntoken -> migrate -> test\n';
const plan = (source = text) => ({ file: 'login.d2', ...parsePlan(source) });

describe('planTask', () => {
  const code = (action: () => unknown) => {
    try {
      action();
    } catch (error) {
      return [(error as { code: string }).code, (error as Error).message];
    }
    return undefined;
  };

  it('tells the agent the step, its tooltip, what is done, the order and what to leave out', () => {
    const { prompt, title, planFile } = planTask(plan(), 'REFRESH');
    expect(title).toBe('自动刷新');
    expect(planFile).toBe('login.d2');
    expect(prompt).toBe(`Propose edits that carry out one step of the plan in login.d2:

refresh: 自动刷新

过期前换新 token

These steps are done, and their changes are in the files:
- token: 抽出 token 校验 (comes before this step)

These steps are not done and not part of this task. Leave their work out:
- migrate: 旧接口迁移
- test: 补测试 (comes after this step)

The plan belongs to the user. Do not propose edits to login.d2.`);
  });

  it("starts a step before the ones ahead of it, and in a circle, because the order is the user's", () => {
    expect(planTask(plan(), 'test').prompt).toContain(
      'Leave their work out:\n- refresh: 自动刷新 (comes before this step)\n- migrate: 旧接口迁移 (comes before this step)',
    );
    expect(planTask(plan('a -> b -> a'), 'a').title).toBe('a');
    expect(planTask(plan('g: 收尾 {tooltip: 最后做; a: 一}\n'), 'g.a').prompt).toContain('This step is part of: 收尾\n最后做');
  });

  it('hands over the notes on the step and on the whole plan, and no others', () => {
    const notes =
      '# 只给自己看\n范围: |md\n  ## 范围\n  只改登录，不动注册\n|\n提醒: |md\n  过期时间从配置读\n|\n提醒 -> refresh\n别的: |md\n  先问后端\n|\n别的 -> migrate\n';
    const { prompt } = planTask(plan(notes + text), 'refresh');
    expect(prompt).toContain(`过期前换新 token

The user's notes on this step:

过期时间从配置读

The user's notes on the whole plan:

## 范围
只改登录，不动注册

These steps are done`);
    expect(prompt).not.toMatch(/先问后端|只给自己看|提醒|别的/);
    expect(planTask(plan(notes + text), 'test').prompt).not.toContain('过期时间从配置读');
    expect(code(() => planTask(plan(notes + text), '提醒'))?.[0]).toBe('plan_step_note');
  });

  it('refuses what it cannot start, and says why', () => {
    expect(code(() => planTask(plan(), 'nope'))).toEqual(['plan_step_not_found', 'login.d2 has no step "nope". Its steps are token, refresh, migrate, test.']);
    expect(code(() => planTask(plan(), 'token'))).toEqual(['plan_step_done', '"token" is marked done. To do it again, remove its class "done" first.']);
    expect(code(() => planTask(plan('a: x\nb: "x'), 'a'))).toEqual(['plan_invalid', 'Fix line 2 of login.d2 first: A " is never closed.']);
  });
});

describe('plan files', () => {
  let root: string;
  let folder: string;
  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'warden-plan-')));
    folder = path.join(root, 'project');
    await mkdir(path.join(folder, 'docs'), { recursive: true });
    await writeFile(path.join(folder, 'docs', 'login.d2'), text);
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it('reads only D2 files in the folder', async () => {
    await writeFile(path.join(root, 'outside.d2'), 'a');
    await writeFile(path.join(folder, 'notes.md'), 'a');
    await expect(loadPlan(folder, '../outside.d2')).rejects.toThrow('outside the project folder');
    await expect(loadPlan(folder, 'notes.md')).rejects.toMatchObject({ code: 'plan_invalid' });
    await expect(loadPlan(folder, 'missing.d2')).rejects.toMatchObject({ code: 'plan_not_found' });
    const loaded = await loadPlan(folder, path.join(folder, 'docs', 'login.d2'));
    expect(loaded).toMatchObject({ file: 'docs/login.d2', text });
    expect(loaded.steps.map((step) => step.done)).toEqual([true, false, false, false]);
  });

  it('refuses edits to the plan the task came from', async () => {
    const session = new EditSession({ root: folder, store: fileEditStore(path.join(root, 'edits.json')), planFile: 'docs/login.d2' });
    const signal = new AbortController().signal;
    const refused = await session.call('add_edit', { path: './docs/login.d2', old_text: 'token: ', new_text: 'done: ' }, signal);
    expect(refused).toMatchObject({ isError: true, text: expect.stringContaining('Only the user changes it') });
    expect((await session.call('add_file', { path: 'docs/new.md', content: 'x' }, signal)).isError).toBe(false);
  });

  it('remembers the plan with the run, for the revisions that follow', async () => {
    const runs = new RunStore(folder, path.join(root, 'data'));
    const candidate = {
      runId: 'run-1',
      label: '#1',
      agentLabel: 'ACP',
      target: { kind: 'acp' as const },
      phase: 'review' as const,
      updatedAt: '',
      queuedComments: [],
    };
    const saved = { schemaVersion: 1 as const, taskId: 'a', prompt: 'x', planFile: 'docs/login.d2', multi: false, candidates: [candidate] };
    await runs.create(saved);
    expect((await runs.load('a'))?.planFile).toBe('docs/login.d2');
    expect(() => parsePersistedTaskRun({ ...saved, planFile: 1 })).toThrow('invalid');
  });

  // A stand-in for d2 and the converter: shell scripts keep the test independent of what is installed.
  describe.skipIf(process.platform === 'win32')('pictures', () => {
    const install = async (directory: string, name: string, script: string) => {
      await mkdir(directory, { recursive: true });
      const file = path.join(directory, name);
      await writeFile(file, `#!/bin/sh\n${script}\n`);
      await chmod(file, 0o755);
    };
    const withPath = (...directories: string[]) => ({ PATH: [...directories, '/usr/bin', '/bin'].join(path.delimiter) });
    const loaded = () => loadPlan(folder, 'docs/login.d2');

    it('sends the plan, with a look for done, to d2 through a pipe and leaves the file alone', async () => {
      const bin = path.join(root, 'bin');
      await install(bin, 'd2', 'echo "<svg>$PWD $*"; cat; echo "</svg>"');
      const svg = await drawPlan(await loaded(), { folder, env: withPath(bin), dark: true });
      expect(svg).toContain(`<svg>${path.join(folder, 'docs')} --pad 20 --no-xml-tag --theme 200 - -\nclasses: {done: {style: {fill: "#DAFBE1"; `);
      // On the first line of the plan, so that D2 counts lines as the user does.
      expect(svg.split('\n')[1]).toMatch(/\}; token: 抽出 token 校验 \{class: done\}$/);
      expect(svg.endsWith(`${text.slice(text.indexOf('\n') + 1)}</svg>\n`)).toBe(true);
      expect(await drawPlan({ ...(await loaded()), text: 'vars: {d2-config: {theme-id: 3}}' }, { folder, env: withPath(bin), dark: true })).not.toContain(
        '--theme',
      );
      expect(await readFile(path.join(folder, 'docs', 'login.d2'), 'utf8')).toBe(text);
    });

    it('names what is missing or wrong', async () => {
      await expect(drawPlan(await loaded(), { folder, env: { PATH: root } })).rejects.toMatchObject({ code: 'd2_missing' });
      // An executable that the folder supplies is not run.
      await install(path.join(folder, 'bin'), 'd2', 'echo "<svg></svg>"');
      await expect(drawPlan(await loaded(), { folder, env: { PATH: path.join(folder, 'bin') } })).rejects.toMatchObject({ code: 'd2_missing' });
      const bin = path.join(root, 'bin');
      await install(bin, 'd2', 'echo "err: failed to compile -: -:3:2: unexpected text after map" >&2; exit 1');
      await expect(drawPlan(await loaded(), { folder, env: withPath(bin) })).rejects.toThrow(
        'D2 could not draw docs/login.d2. Line 3: unexpected text after map',
      );
      await expect(rasterize('<svg/>', { width: 1, height: 1 }, { folder, env: { PATH: root } })).rejects.toMatchObject({ code: 'converter_missing' });
    });

    it('converts with rsvg-convert, or with ImageMagick when that is all there is', async () => {
      const rsvg = path.join(root, 'rsvg');
      const magick = path.join(root, 'magick');
      await install(rsvg, 'rsvg-convert', 'echo "rsvg $*"');
      await install(magick, 'magick', 'echo "magick $*"');
      const size = { width: 640, height: 480 };
      expect((await rasterize('<svg/>', size, { folder, env: { PATH: [magick, rsvg].join(':') } })).toString()).toContain(
        'rsvg --keep-aspect-ratio --width 640',
      );
      expect((await rasterize('<svg/>', size, { folder, env: { PATH: magick } })).toString()).toContain('magick svg:- -resize 640x480 png:-');
    });
  });

  it('marks one step', () => {
    expect(planStepClass('refresh')).toBe('cmVmcmVzaA==');
    expect(planStepClass('"x->y"')).toBe(Buffer.from('&#34;x-&gt;y&#34;').toString('base64url').concat('='));
    expect(highlightStep('<svg><svg></svg></svg>', 'refresh')).toBe(
      '<svg><svg></svg><style>.cmVmcmVzaA\\3d \\3d  .shape &gt; *{stroke-width:5px !important}</style></svg>',
    );
  });
});
