import fs from 'fs';
import os from 'os';
import path from 'path';
import url from 'url';
import cp from 'child_process';

const BIN = path.resolve(url.fileURLToPath(import.meta.url), '../../bin/run.cjs');

describe('percy bin', () => {
  let dir;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'percy-bin-'));
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.mkdirSync(path.join(dir, 'dist'));
    fs.copyFileSync(BIN, path.join(dir, 'bin/run.cjs'));
    fs.writeFileSync(path.join(dir, 'package.json'), '{ "type": "module" }');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // runs a copy of the bin file against a stand-in for dist, optionally as another Node version
  function run(dist, version = process.versions.node) {
    fs.writeFileSync(path.join(dir, 'dist/index.js'), dist);
    fs.writeFileSync(path.join(dir, 'version.cjs'), `
      Object.defineProperty(process, 'version', { value: 'v${version}' });
      Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '${version}' } });
    `);

    return cp.spawnSync(process.execPath, [
      '--require', path.join(dir, 'version.cjs'), path.join(dir, 'bin/run.cjs'), 'foo', '--bar'
    ], { encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } });
  }

  const DIST = `
    export const checkForUpdate = async () => console.log('checked');
    export const percy = async args => console.log(args.join(' '));
  `;

  for (let version of ['14.21.3', '22.20.0', '24.4.1']) {
    it(`refuses to start on Node ${version}`, () => {
      let { status, stdout, stderr } = run(DIST, version);

      expect(status).toBe(1);
      expect(stdout).toBe('');
      expect(stderr).toContain(`Node v${version} is not supported. @percy/cli requires Node 24.5.0 or later.`);
    });
  }

  for (let version of ['24.5.0', '25.0.0']) {
    it(`runs the CLI with its arguments on Node ${version}`, () => {
      let { status, stdout, stderr } = run(DIST, version);

      expect(stderr).toBe('');
      expect(stdout).toBe('checked\nfoo --bar\n');
      expect(status).toBe(0);
    });
  }

  it('prints the error and exits 1 when the CLI fails to load', () => {
    let { status, stderr } = run('throw new Error("broken install");');

    expect(status).toBe(1);
    expect(stderr).toContain('Percy CLI exited with an error: Error: broken install');
  });

  it('prints the error and exits 1 when a command rejects without an Error', () => {
    let { status, stderr } = run(`
      export const checkForUpdate = async () => {};
      export const percy = () => Promise.reject('no stack');
    `);

    expect(status).toBe(1);
    expect(stderr).toBe('Percy CLI exited with an error: no stack\n');
  });
});
