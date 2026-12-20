import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
const workspace = JSON.parse(await readFile(new URL('package.json', root), 'utf8'));
const cli = JSON.parse(await readFile(new URL('packages/cli/package.json', root), 'utf8'));
const extension = JSON.parse(await readFile(new URL('packages/vscode/package.json', root), 'utf8'));

assert.equal(workspace.private, true, 'The workspace root must remain private.');
assert.equal(workspace.bin, undefined, 'The workspace root must not ship a CLI directly.');
assert.equal(cli.name, '@xbghc/warden', 'The CLI package must publish as @xbghc/warden.');
assert.match(cli.version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/, 'Releases require a stable X.Y.Z version.');
assert.equal(extension.version, cli.version, 'The npm CLI package and VS Code extension must have the same version.');
if (process.env.GITHUB_REF_TYPE === 'tag') {
  assert.equal(process.env.GITHUB_REF_NAME, `v${cli.version}`, 'The release tag must match both package versions.');
}
console.log(`Release metadata checked: ${cli.name} and ${extension.publisher}.${extension.name} ${cli.version}.`);
