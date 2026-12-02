import { readFileSync } from 'node:fs';
import path from 'node:path';

export function printConfig(scenario) {
  if (scenario === 'config-unknown') {
    console.log(JSON.stringify({ unrecognized: 'private-config-sentinel' }));
    return;
  }
  const directory = path.join(process.env.XDG_CONFIG_HOME, 'opencode');
  const file = path.join(directory, 'opencode.json');
  const policy = JSON.parse(readFileSync(file, 'utf8'));
  const info = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
  if (scenario === 'config-residual-mcp') {
    info.mcp = { servers: { 'private-config-sentinel': { type: 'local', command: ['private-command'] } } };
  }
  if (scenario === 'config-residual-plugin') info.plugins = ['private-config-sentinel'];
  if (scenario === 'config-unexpected-tool') info.permissions.push({ action: 'shell', resource: '*', effect: 'allow' });
  console.log(JSON.stringify([
    { type: 'document', path: file, info: policy },
    { type: 'directory', path: directory },
    { type: 'document', info },
  ]));
}
