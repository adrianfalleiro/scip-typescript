#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { execFileSync } = require('node:child_process')
const { DatabaseSync } = require('node:sqlite')

const ignored = new Set([
  '.git',
  '.scip-nav',
  '.crux',
  'node_modules',
  'dist',
  'build',
  'target',
  'vendor',
  'coverage',
])
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
function sourceInventory(root) {
  const files = [],
    configs = []
  function walk(dir) {
    for (const entry of fs
      .readdirSync(path.join(root, dir), { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = path.posix.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!ignored.has(entry.name)) walk(relative)
      } else if (
        entry.isFile() &&
        (/\.[cm]?[jt]sx?$/.test(entry.name) ||
          /^(?:[tj]sconfig.*\.json|package(?:-lock)?\.json|yarn\.lock|pnpm-lock\.yaml)$/.test(
            entry.name
          ))
      ) {
        files.push([relative, sha(fs.readFileSync(path.join(root, relative)))])
        if (/^(?:tsconfig|jsconfig)\.json$/.test(entry.name))
          configs.push(relative)
      }
    }
  }
  walk('')
  return {
    fingerprint: sha(JSON.stringify(files)),
    file_count: files.length,
    configs,
  }
}
function toolchain(backend) {
  const inventory = sourceInventory(path.resolve(__dirname, '../src'))
  return {
    node: process.version,
    typescript: require('typescript/package.json').version,
    indexer: require('../package.json').version,
    backend,
    tsrs: require('../node_modules/tsrs/package.json').version,
    indexer_source: inventory.fingerprint,
    extractor: sha(fs.readFileSync(path.join(__dirname, 'build-graph.cjs'))),
  }
}
function checkGraph({ db, sourceRoot, verifySource = false }) {
  const integrity = db.prepare('PRAGMA quick_check').get().quick_check
  if (integrity !== 'ok')
    throw Error('Graph integrity check failed: ' + integrity)
  const counts = {
    files: db.prepare('SELECT count(*) n FROM files').get().n,
    symbols: db
      .prepare('SELECT count(*) n FROM symbols WHERE file IS NOT NULL')
      .get().n,
    calls: db.prepare('SELECT count(*) n FROM calls').get().n,
  }
  if (!counts.files || !counts.symbols)
    throw Error('Graph has no source files or defined symbols')
  const hasMeta = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='meta'"
    )
    .get()
  const provenance = hasMeta
    ? JSON.parse(
        db.prepare("SELECT value FROM meta WHERE key='provenance'").get()
          ?.value || 'null'
      )
    : null
  const mismatches = []
  let inventoryMatches = null
  if (verifySource) {
    for (const row of db
      .prepare('SELECT path,sha256 FROM files ORDER BY path')
      .all()) {
      try {
        if (
          sha(fs.readFileSync(path.join(sourceRoot, row.path))) !== row.sha256
        )
          mismatches.push(row.path)
      } catch (e) {
        if (e.code !== 'ENOENT') throw e
        mismatches.push(row.path)
      }
    }
    if (provenance)
      inventoryMatches =
        sourceInventory(sourceRoot).fingerprint ===
        provenance.source.fingerprint
  }
  const stale = mismatches.length > 0 || inventoryMatches === false
  return {
    status: stale ? 'stale' : provenance ? 'ready' : 'legacy',
    model_ready: !stale,
    counts,
    provenance,
    validation: {
      integrity: true,
      source_verified: verifySource,
      inventory_matches: inventoryMatches,
      mismatched_files: mismatches,
      passed: !stale,
    },
    limitations: provenance
      ? []
      : [
          'Legacy graph has no preparation provenance; index-to-source correspondence is unknown.',
        ],
  }
}
function prepare({
  sourceRoot,
  outputPath,
  indexPath,
  projects,
  backend = 'tsrs',
}) {
  sourceRoot = fs.realpathSync(sourceRoot)
  // Resolve existing ancestors too: /tmp and /var are symlink aliases on macOS.
  let parent = path.dirname(path.resolve(outputPath))
  const suffix = [path.basename(outputPath)]
  while (!fs.existsSync(parent)) {
    suffix.unshift(path.basename(parent))
    parent = path.dirname(parent)
  }
  outputPath = path.join(fs.realpathSync(parent), ...suffix)
  const relative = path.relative(sourceRoot, outputPath)
  if (
    !relative.startsWith('..' + path.sep) &&
    relative !== '..' &&
    !path.isAbsolute(relative)
  )
    throw Error('Preparation output must be outside the source checkout')
  if (!['tsrs', 'typescript'].includes(backend))
    throw Error('Unsupported compiler backend')
  const source = sourceInventory(sourceRoot),
    tools = toolchain(backend)
  if (indexPath) indexPath = fs.realpathSync(indexPath)
  const requested = {
    sourceRoot,
    source,
    tools,
    projects: projects || source.configs,
    supplied_index: indexPath
      ? { path: indexPath, sha256: sha(fs.readFileSync(indexPath)) }
      : null,
  }
  requested.project_configs = requested.projects.map(project => {
    let config = path.resolve(sourceRoot, project)
    if (fs.statSync(config).isDirectory())
      config = path.join(config, 'tsconfig.json')
    return { path: config, sha256: sha(fs.readFileSync(config)) }
  })
  const cacheKey = sha(JSON.stringify(requested))
  fs.mkdirSync(path.dirname(outputPath), { recursive: true })
  const lock = outputPath + '.lock'
  let lockFd
  try {
    lockFd = fs.openSync(lock, 'wx')
  } catch (e) {
    if (e.code === 'EEXIST')
      throw Error('Preparation already locked: ' + lock, { cause: e })
    throw e
  }
  let temporary
  try {
    if (fs.existsSync(outputPath)) {
      let existing
      try {
        existing = new DatabaseSync(outputPath, { readOnly: true })
        const checked = checkGraph({
          db: existing,
          sourceRoot,
          verifySource: true,
        })
        if (
          checked.validation.passed &&
          checked.provenance?.cache_key === cacheKey
        )
          return { ...checked, cache: 'hit', output: outputPath }
      } catch {
        // Invalid or incomplete older artifacts are rebuilt in a separate file.
      } finally {
        existing?.close()
      }
    }
    temporary = fs.mkdtempSync(
      path.join(path.dirname(outputPath), '.scip-prepare-')
    )
    const generated = !indexPath
    if (generated) {
      if (!requested.projects.length)
        throw Error(
          'No tsconfig.json or jsconfig.json found; provide --project'
        )
      indexPath = path.join(temporary, 'index.scip')
      execFileSync(
        process.execPath,
        [
          require.resolve('tsx/cli'),
          path.resolve(__dirname, '../src/main.ts'),
          'index',
          '--cwd',
          sourceRoot,
          '--backend',
          backend,
          '--no-progress-bar',
          '--output',
          indexPath,
          ...requested.projects,
        ],
        { cwd: sourceRoot, stdio: ['ignore', 2, 2] }
      )
    }
    const indexHash = sha(fs.readFileSync(indexPath))
    if (
      requested.supplied_index &&
      requested.supplied_index.sha256 !== indexHash
    )
      throw Error('SCIP input changed during preparation')
    const provenance = {
      schema: 1,
      created_at: new Date().toISOString(),
      cache_key: cacheKey,
      source_root: sourceRoot,
      source,
      tools,
      projects: requested.projects,
      project_configs: requested.project_configs,
      index: {
        sha256: indexHash,
        origin: generated ? 'generated' : 'provided',
        source_binding_verified: generated,
        limitation: generated
          ? null
          : 'Provided SCIP index freshness is the producer responsibility; source hashes bind this graph to conversion-time files.',
      },
    }
    try {
      provenance.revision = execFileSync(
        'git',
        ['-C', sourceRoot, 'rev-parse', 'HEAD'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
      ).trim()
    } catch {
      provenance.revision = null
    }
    const candidate = path.join(temporary, 'graph.sqlite')
    require('./build-graph.cjs').buildGraph({
      sourceRoot,
      indexPath,
      outputPath: candidate,
      provenance,
    })
    if (sourceInventory(sourceRoot).fingerprint !== source.fingerprint)
      throw Error('Source changed during preparation')
    for (const config of requested.project_configs)
      if (sha(fs.readFileSync(config.path)) !== config.sha256)
        throw Error('Project configuration changed during preparation')
    if (sha(fs.readFileSync(indexPath)) !== indexHash)
      throw Error('SCIP input changed during preparation')
    const db = new DatabaseSync(candidate, { readOnly: true })
    let checked
    try {
      checked = checkGraph({ db, sourceRoot, verifySource: true })
    } finally {
      db.close()
    }
    if (!checked.validation.passed)
      throw Error('Prepared graph failed source validation')
    // Provenance lives inside the SQLite file, so one atomic rename publishes both.
    fs.renameSync(candidate, outputPath)
    return { ...checked, cache: 'miss', output: outputPath }
  } finally {
    if (temporary) fs.rmSync(temporary, { recursive: true, force: true })
    fs.closeSync(lockFd)
    fs.unlinkSync(lock)
  }
}
module.exports = { prepare, checkGraph }
if (require.main === module) {
  try {
    const args = process.argv.slice(2),
      projects = [],
      options = {}
    if (!args.length || args.includes('--help')) {
      process.stdout.write(
        'Usage: node mcp/prepare.cjs prepare --source ROOT --output GRAPH.sqlite [--index INDEX.scip] [--project CONFIG ...] [--backend tsrs|typescript]\n       node mcp/prepare.cjs check --source ROOT --output GRAPH.sqlite\nWithout --index, the existing fork indexer generates SCIP from discovered configs. Output must be outside the source checkout.\n'
      )
    } else {
      const command = args.shift()
      for (let i = 0; i < args.length; i++) {
        const key = {
          '--source': 'sourceRoot',
          '--output': 'outputPath',
          '--index': 'indexPath',
          '--backend': 'backend',
          '--project': 'project',
        }[args[i]]
        if (!key || !args[i + 1] || args[i + 1].startsWith('--'))
          throw Error('Unknown or incomplete argument: ' + args[i])
        const value = args[++i]
        if (key === 'project') projects.push(value)
        else options[key] = value
      }
      if (!options.sourceRoot || !options.outputPath)
        throw Error('--source and --output are required')
      if (projects.length) options.projects = projects
      let result
      if (command === 'prepare') result = prepare(options)
      else if (command === 'check') {
        const db = new DatabaseSync(options.outputPath, { readOnly: true })
        try {
          result = checkGraph({
            db,
            sourceRoot: options.sourceRoot,
            verifySource: true,
          })
        } finally {
          db.close()
        }
        if (!result.validation.passed) process.exitCode = 1
      } else throw Error('Unknown command: ' + command)
      process.stdout.write(JSON.stringify(result) + '\n')
    }
  } catch (e) {
    process.stdout.write(
      JSON.stringify({
        status: 'failed',
        model_ready: false,
        error: e.message,
      }) + '\n'
    )
    process.exitCode = 1
  }
}
