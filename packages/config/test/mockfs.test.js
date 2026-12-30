import path from 'path';
import { mockfs } from './helpers.js';

describe('Unit / Test helpers', () => {
  it('lets virtual modules import each other by relative path', async () => {
    let dir = path.resolve('virtual');

    await mockfs({
      [path.join(dir, 'main.mjs')]: "import { value } from './lib/dep.mjs';\nexport default value + 1;",
      [path.join(dir, 'lib/dep.mjs')]: "export { value } from '../base.mjs';",
      [path.join(dir, 'base.mjs')]: 'export const value = 1;'
    });

    // a relative path, since only modules known to the test loader exist here
    let { default: result } = await import('../virtual/main.mjs');
    expect(result).toBe(2);
  });
});
