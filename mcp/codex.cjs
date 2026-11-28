#!/usr/bin/env node
const path = require('node:path')
const { spawn } = require('node:child_process')
function profileArgs() {
  return [
    '-c',
    `mcp_servers.scip.command=${JSON.stringify(process.execPath)}`,
    '-c',
    `mcp_servers.scip.args=[${JSON.stringify(path.join(__dirname, 'server.mjs'))}]`,
    '-c',
    'mcp_servers.scip.env_vars=["SCIP_DB","SCIP_SOURCE_ROOT"]',
    '-c',
    'mcp_servers.scip.omit_tools_from=["code_mode","deferred"]',
  ]
}
module.exports = { profileArgs }
if (require.main === module) {
  if (process.argv[2] === '--print-config-args')
    process.stdout.write(JSON.stringify(profileArgs(), null, 2) + '\n')
  else {
    const child = spawn('codex', [...profileArgs(), ...process.argv.slice(2)], {
      stdio: 'inherit',
    })
    child.on('error', error => {
      process.stderr.write(error.message + '\n')
      process.exitCode = 1
    })
    child.on('exit', (code, signal) => {
      process.exitCode = code ?? (signal ? 1 : 0)
    })
  }
}
