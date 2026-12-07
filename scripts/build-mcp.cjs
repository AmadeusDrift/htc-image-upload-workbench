'use strict';

const path = require('node:path');
const { buildSync } = require('esbuild');
const root = path.resolve(__dirname, '..');
buildSync({
  entryPoints: [path.join(root, 'electron/mcp-server.cjs')],
  outfile: path.join(root, 'build/mcp/server.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['sharp'],
  legalComments: 'eof',
});
require('./build-mcp-transfer.cjs');
