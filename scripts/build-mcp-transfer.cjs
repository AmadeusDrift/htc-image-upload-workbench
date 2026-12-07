'use strict';

const path = require('node:path');
const {buildSync} = require('esbuild');

const root = path.resolve(__dirname, '..');
buildSync({
  entryPoints: [path.join(root, 'electron', 'mcp-transfer.cjs')],
  outfile: path.join(root, 'build', 'mcp', 'transfer.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  logLevel: 'info',
});
