import { spawn } from 'node:child_process';
import path from 'node:path';
import { WardenError } from './errors.js';
import { findExecutable, realOrSame, trustedSearchPath, withSearchPath } from './executables.js';

const TIMEOUT_MS = 20_000;

/**
 * The look of a finished step. It is on one line with the first line of the plan, so the line numbers in
 * D2's messages are the user's, and before it, so a `classes.done` of the user's own has the last word.
 */
const DONE_CLASS = 'classes: {done: {style: {fill: "#DAFBE1"; stroke: "#1A7F37"; font-color: "#0B3D1B"}}}; ';

interface ProgramOptions {
  /** The folder whose own files must not be run. */
  folder: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

function program(name: string, { folder, env = process.env, platform = process.platform }: ProgramOptions) {
  const folders = [folder, realOrSame(folder)];
  const searchPath = trustedSearchPath(env, platform, folders);
  const command = findExecutable(name, searchPath, platform, folders);
  return command ? { command, env: withSearchPath(env, platform, searchPath) } : undefined;
}

function run(
  launch: { command: string; env: NodeJS.ProcessEnv },
  args: string[],
  cwd: string,
  input: string,
): Promise<{ code: number | null; stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(launch.command, args, { cwd, env: launch.env, windowsHide: true, stdio: 'pipe', timeout: TIMEOUT_MS });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString('utf8') }));
    // A program that fails before reading its input closes the pipe; its message says why.
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

/** Draws the plan as SVG with the user's own `d2`. The text goes through a pipe and is never saved. */
export async function drawPlan(plan: { file: string; text: string }, options: ProgramOptions & { dark?: boolean }): Promise<string> {
  const d2 = program('d2', options);
  if (!d2) {
    throw new WardenError(
      424,
      'The picture needs D2, and no "d2" was found on PATH. Install it from https://d2lang.com/tour/install. The steps work without it.',
      'd2_missing',
    );
  }
  // The user's own theme wins over the editor's.
  const theme = options.dark && !/\btheme-id\b/.test(plan.text) && !(options.env ?? process.env).D2_THEME ? ['--theme', '200'] : [];
  const cwd = path.dirname(path.join(options.folder, plan.file));
  const { code, stdout, stderr } = await run(d2, ['--pad', '20', '--no-xml-tag', ...theme, '-', '-'], cwd, DONE_CLASS + plan.text.replace(/^\uFEFF/, ''));
  if (code !== 0) throw new WardenError(422, `D2 could not draw ${plan.file}. ${d2Message(stderr)}`, 'd2_failed');
  return stdout.toString('utf8');
}

/** `err: failed to compile -: -:3:2: message` names the pipe; the user knows the file. */
function d2Message(stderr: string): string {
  const lines = stderr
    .split('\n')
    .map((line) => line.replace(/^err: /, '').replace(/^failed to compile -: /, ''))
    .filter((line) => line.trim() && !line.startsWith('success:'));
  return lines
    .map((line) => line.replace(/^-:(\d+):\d+: /, 'Line $1: '))
    .slice(0, 5)
    .join('\n');
}

/** The class D2 gives the group that draws a step: its key, escaped for SVG, in URL-safe base64. */
export function planStepClass(id: string): string {
  const escapes: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&#34;', "'": '&#39;' };
  return Buffer.from(id.replace(/[&<>"']/g, (char) => escapes[char]!))
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

/** Gives one step a thick border, without another run of D2. */
export function highlightStep(svg: string, id: string): string {
  const end = svg.lastIndexOf('</svg>');
  if (end < 0) return svg;
  // A class may not start with a digit unescaped, and base64 padding needs escaping everywhere.
  const name = [...planStepClass(id)].map((char) => (/[A-Za-z_-]/.test(char) ? char : `\\${char.charCodeAt(0).toString(16)} `)).join('');
  return `${svg.slice(0, end)}<style>.${name} .shape &gt; *{stroke-width:5px !important}</style>${svg.slice(end)}`;
}

/** Converts the picture to PNG, no larger than the given pixels, for a terminal. */
export async function rasterize(svg: string, size: { width: number; height: number }, options: ProgramOptions): Promise<Buffer> {
  const width = String(size.width);
  const height = String(size.height);
  const rsvg = program('rsvg-convert', options);
  const magick = rsvg ? undefined : (program('magick', options) ?? (options.platform === 'win32' ? undefined : program('convert', options)));
  if (!rsvg && !magick) {
    throw new WardenError(424, 'The picture needs rsvg-convert (librsvg) or ImageMagick to become a PNG, and neither was found on PATH.', 'converter_missing');
  }
  const { code, stdout, stderr } = rsvg
    ? await run(rsvg, ['--keep-aspect-ratio', '--width', width, '--height', height, '--format', 'png'], options.folder, svg)
    : await run(magick!, ['svg:-', '-resize', `${width}x${height}`, 'png:-'], options.folder, svg);
  if (code !== 0 || stdout.length === 0) {
    throw new WardenError(422, `The picture could not be converted to PNG. ${stderr.trim().split('\n')[0] ?? ''}`.trim(), 'converter_failed');
  }
  return stdout;
}
