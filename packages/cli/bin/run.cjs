#!/usr/bin/env node

// DO NOT REMOVE: Update NODE_ENV for executable
// ensure that we're running within a supported node version; keep this file parseable by old
// versions of Node, or they fail with a syntax error before they can print this message
var version = process.versions.node.split('.').map(Number);

if (version[0] < 24 || (version[0] === 24 && version[1] < 5)) {
  console.error('Node ' + process.version + ' is not supported. @percy/cli requires Node 24.5.0 or ' +
    'later. Upgrade Node, or pin @percy/cli to the previous major version (e.g. "@percy/cli": "^1").');
  process.exit(1);
}

import('../dist/index.js')
  .then(async ({ percy, checkForUpdate }) => {
    await checkForUpdate();
    await percy(process.argv.slice(2));
  })
  .catch(error => {
    console.error(`Percy CLI exited with an error: ${(error && error.stack) || error}`);
    process.exit(1);
  });
