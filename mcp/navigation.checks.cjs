const { test, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const { execFileSync } = require('node:child_process')
const { prepare, checkGraph } = require('./prepare.cjs')
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'scip-navigation-'))
function fixture(name) {
  const root = path.join(temporary, name)
  fs.mkdirSync(path.join(root, 'packages/one'), { recursive: true })
  fs.mkdirSync(path.join(root, 'packages/two'), { recursive: true })
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ name: 'navigation-fixture', version: '1.0.0' })
  )
  fs.writeFileSync(
    path.join(root, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'commonjs',
        skipLibCheck: true,
      },
      include: ['packages/**/*.ts'],
    })
  )
  fs.writeFileSync(
    path.join(root, 'packages/one/package.json'),
    JSON.stringify({ name: 'one', version: '1.0.0' })
  )
  fs.writeFileSync(
    path.join(root, 'packages/two/package.json'),
    JSON.stringify({ name: 'two', version: '1.0.0' })
  )
  fs.writeFileSync(
    path.join(root, 'packages/one/a.ts'),
    [
      "import { b } from '../two/b'",
      'export function a() {',
      '  return b()',
      '}',
      'export function getB() { return b }',
      'export interface Options { value: string }',
      'export class Client { run() { return a() } }',
    ].join('\n')
  )
  fs.writeFileSync(
    path.join(root, 'packages/two/b.ts'),
    ["import { a } from '../one/a'", 'export function b() { return a() }'].join(
      '\n'
    )
  )
  fs.writeFileSync(
    path.join(root, 'packages/one/a.test.ts'),
    "import { b } from '../two/b'\nexport function testOnly() { return b() }\n"
  )
  return {
    sourceRoot: root,
    outputPath: path.join(temporary, name + '.sqlite'),
    backend: 'typescript',
  }
}
const options = fixture('queries')
const initial = prepare(options)
process.env.SCIP_DB = options.outputPath
process.env.SCIP_SOURCE_ROOT = options.sourceRoot
const q = require('./query.cjs')
after(() => {
  q.db.close()
  fs.rmSync(temporary, { recursive: true, force: true })
})

test('preparation produces a validated graph with real compiler identities and exact call sites', () => {
  assert.equal(initial.status, 'ready')
  assert.equal(initial.cache, 'miss')
  assert.equal(initial.provenance.index.origin, 'generated')
  assert.equal(initial.provenance.index.source_binding_verified, true)
  assert.equal(initial.validation.passed, true)
  const graph = q.trace({ name: 'a', path: 'packages/one/a.ts', depth: 1 })
  assert.deepEqual(
    graph.edges.map(e => [e.path, e.line, e.col]),
    [['packages/one/a.ts', 3, 10]]
  )
  const ranking = q.rank({
    name: 'b',
    path: 'packages/two/b.ts',
    scope: 'packages/',
  })
  assert.deepEqual(
    ranking.map(r => [r.name, r.calls]),
    [['a', 1]]
  )
  assert.deepEqual(
    q.trace({ name: 'getB', path: 'packages/one/a.ts' }).edges,
    []
  )
})
test('batch preserves selector identity and isolates ambiguity or missing symbols within one shared budget', () => {
  const a = q.resolve('a', 'packages/one/a.ts')
  const packet = q.batch({
    selectors: [
      { symbol_id: a.id },
      { path: 'packages/two/b.ts', line: 2 },
      { name: 'missing' },
    ],
    operation: 'calls',
    budget_tokens: 6000,
  })
  assert.equal(packet.results.length, 3)
  assert.equal(packet.results[0].result.root, a.id)
  assert.equal(
    packet.results[1].result.symbols.find(
      s => s[0] === packet.results[1].result.root
    )[1],
    'b'
  )
  assert.match(packet.results[2].error, /Expected exactly one/)
  assert.deepEqual(packet.omitted, [])
  assert.equal(
    packet.budget.used_utf8_bytes,
    Buffer.byteLength(JSON.stringify(packet))
  )
  assert.throws(() => q.batch({ selectors: [] }), /one to eight/)
  assert.throws(
    () => q.batch({ selectors: Array(9).fill({ name: 'a' }) }),
    /one to eight/
  )
  assert.throws(
    () => q.batch({ selectors: [{ name: 'a' }], operation: 'read' }),
    /batch operation/
  )
  for (const budget_tokens of [256, 512, 1000]) {
    const small = q.batch({
      selectors: Array(8).fill({ symbol_id: a.id }),
      budget_tokens,
    })
    assert.ok(Buffer.byteLength(JSON.stringify(small)) <= budget_tokens * 4)
    assert.equal(small.results.length + small.omitted.length, 8)
  }
  const callers = q.batch({
    selectors: [{ name: 'b', path: 'packages/two/b.ts' }],
    operation: 'callers',
    scope: 'packages/',
  })
  assert.deepEqual(
    callers.results[0].result.rows.map(r => [r.name, r.calls]),
    [['a', 1]]
  )
})
test('file outlines retain nested declaration structure and paginate without losing identities', () => {
  const full = q.outline({ path: 'packages/one/a.ts' })
  assert.deepEqual(
    full.rows.map(r => [r.name, r.depth]),
    [
      ['a', 0],
      ['getB', 0],
      ['Options', 0],
      ['value', 1],
      ['Client', 0],
      ['run', 1],
    ]
  )
  assert.equal(full.rows[0].symbol_id, q.resolve('a', 'packages/one/a.ts').id)
  assert.equal(full.source_matches_index, true)
  const first = q.outline({ path: 'packages/one/a.ts', limit: 2 })
  assert.equal(first.next_offset, 2)
  assert.equal(first.omitted, 4)
  const rest = q.outline({
    path: 'packages/one/a.ts',
    offset: first.next_offset,
  })
  assert.deepEqual([...first.rows, ...rest.rows], full.rows)
  for (const budget_tokens of [256, 512])
    assert.ok(
      Buffer.byteLength(
        JSON.stringify(q.outline({ path: 'packages/one/a.ts', budget_tokens }))
      ) <=
        budget_tokens * 4
    )
  assert.throws(() => q.outline({ path: 'missing.ts' }), /not in index/)
  assert.throws(
    () => q.outline({ path: 'packages/one/a.ts', offset: -1 }),
    /Invalid outline/
  )
})
test('architecture reports reference dependencies, package boundaries and cycles with component-aware scope', () => {
  const graph = q.architecture({ scope: 'packages/one' })
  assert.equal(graph.totals.edges, 2)
  assert.deepEqual(graph.edges.map(e => [e.source, e.target]).sort(), [
    ['packages/one/a.ts', 'packages/two/b.ts'],
    ['packages/two/b.ts', 'packages/one/a.ts'],
  ])
  assert.deepEqual(graph.cycles, [['packages/one/a.ts', 'packages/two/b.ts']])
  assert.deepEqual(
    graph.package_boundaries.map(b => [b.source.name, b.target.name]).sort(),
    [
      ['one', 'two'],
      ['two', 'one'],
    ]
  )
  assert.ok(
    graph.edges.find(e => e.source === 'packages/one/a.ts').references > 1
  )
  assert.deepEqual(q.architecture({ scope: 'packages/on' }).edges, [])
  assert.deepEqual(
    q.architecture({ scope: 'packages/one/a.test.ts' }).edges,
    []
  )
  const withTests = q.architecture({
    scope: 'packages/one/a.test.ts',
    includeTests: true,
  })
  assert.deepEqual(
    withTests.edges.map(e => [e.source, e.target]),
    [['packages/one/a.test.ts', 'packages/two/b.ts']]
  )
  assert.deepEqual(withTests.cycles, [])
  assert.deepEqual(
    q
      .architecture({ scope: 'packages/one', relation: 'out' })
      .edges.map(e => e.source),
    ['packages/one/a.ts']
  )
  assert.deepEqual(
    q
      .architecture({ scope: 'packages/one', relation: 'in' })
      .edges.map(e => e.target),
    ['packages/one/a.ts']
  )
  const alias = q.architecture({ path: './packages/one/', relation: 'out' })
  assert.equal(alias.scope, 'packages/one')
  assert.deepEqual(
    alias.edges.map(e => [e.source, e.target]),
    [['packages/one/a.ts', 'packages/two/b.ts']]
  )
  assert.throws(
    () => q.architecture({ path: 'packages/one', scope: 'packages/two' }),
    /conflicts/
  )
  const page = q.architecture({ limit: 1 })
  assert.equal(page.next_offset, 1)
  assert.equal(q.architecture({ limit: 1, offset: 1 }).edges.length, 1)
  for (const budget_tokens of [256, 512, 1000]) {
    const small = q.architecture({ budget_tokens })
    assert.ok(Buffer.byteLength(JSON.stringify(small)) <= budget_tokens * 4)
    assert.equal(small.edges.length + small.omitted.edges, 2)
    assert.equal(small.cycles.length + small.omitted.cycles, 1)
  }
  assert.throws(
    () => q.architecture({ relation: 'sideways' }),
    /Invalid architecture/
  )
})
test('prepared cache validates contents and new files; failures preserve the last usable artifact and release the lock', () => {
  const opts = fixture('cache')
  prepare(opts)
  const before = fs.readFileSync(opts.outputPath)
  assert.equal(prepare(opts).cache, 'hit')
  fs.writeFileSync(
    path.join(opts.sourceRoot, 'packages/one/new.ts'),
    'export const added = 1'
  )
  const old = new DatabaseSync(opts.outputPath, { readOnly: true })
  try {
    assert.equal(
      checkGraph({ db: old, sourceRoot: opts.sourceRoot, verifySource: true })
        .status,
      'stale'
    )
  } finally {
    old.close()
  }
  assert.equal(prepare(opts).cache, 'miss')
  assert.notDeepEqual(fs.readFileSync(opts.outputPath), before)
  const valid = fs.readFileSync(opts.outputPath)
  const invalid = path.join(temporary, 'invalid.scip')
  fs.writeFileSync(invalid, Buffer.from([18, 100, 1]))
  assert.throws(() => prepare({ ...opts, indexPath: invalid }), /Truncated/)
  assert.deepEqual(fs.readFileSync(opts.outputPath), valid)
  assert.equal(fs.existsSync(opts.outputPath + '.lock'), false)
  fs.writeFileSync(opts.outputPath + '.lock', 'locked')
  assert.throws(() => prepare(opts), /already locked/)
  fs.unlinkSync(opts.outputPath + '.lock')
  assert.throws(
    () =>
      prepare({
        ...opts,
        outputPath: path.join(opts.sourceRoot, 'bad.sqlite'),
      }),
    /outside/
  )
  assert.throws(() => prepare({ ...opts, backend: 'unknown' }), /Unsupported/)
})
test('architecture supplies bounded reference witnesses and reports changed or missing indexed source honestly', () => {
  const args = { path: 'packages/one/a.ts', relation: 'out' }
  const graph = q.architecture(args)
  assert.equal(graph.source_validation.source_matches_index, true)
  assert.equal(graph.source_validation.source_files_checked, 2)
  assert.equal(graph.edges.length, 1)
  const edge = graph.edges[0]
  assert.equal(edge.target, 'packages/two/b.ts')
  assert.equal(edge.witnesses.length, 2)
  const call = edge.witnesses.find(w => w.line === 3)
  assert.equal(call.symbol, 'b')
  assert.equal(call.source, '3:  return b()')
  assert.equal(call.definition_line, 2)
  assert.equal(call.definition, '2:export function b() { return a() }')
  const target = path.join(options.sourceRoot, 'packages/two/b.ts'),
    original = fs.readFileSync(target)
  try {
    fs.appendFileSync(target, '\n// edited')
    const stale = q.architecture(args)
    assert.equal(stale.source_validation.source_matches_index, false)
    assert.deepEqual(stale.source_validation.source_mismatches, [
      'packages/two/b.ts',
    ])
  } finally {
    fs.writeFileSync(target, original)
  }
  const unused = path.join(options.sourceRoot, 'packages/one/a.test.ts'),
    saved = fs.readFileSync(unused)
  try {
    fs.unlinkSync(unused)
    const stale = q.architecture({ scope: 'packages/one' })
    assert.equal(stale.source_validation.source_matches_index, false)
    assert.deepEqual(stale.source_validation.source_mismatches, [
      'packages/one/a.test.ts',
    ])
  } finally {
    fs.writeFileSync(unused, saved)
  }
  for (const budget_tokens of [256, 512, 1000]) {
    const small = q.architecture({ ...args, budget_tokens })
    assert.ok(Buffer.byteLength(JSON.stringify(small)) <= budget_tokens * 4)
    assert.equal(
      small.edges.reduce((n, e) => n + e.witnesses.length, 0) +
        small.omitted.reference_witnesses,
      2
    )
  }
  // A cycle listing must not evict the reference witnesses it competes with.
  let preserved = false
  for (let budget_tokens = 256; budget_tokens <= 1024; budget_tokens += 4) {
    const small = q.architecture({ ...args, budget_tokens })
    if (small.omitted.cycles === 1 && small.edges[0]?.witnesses.length === 2) {
      preserved = true
      break
    }
  }
  assert.equal(preserved, true)
})
test('wire packets preserve call evidence, nonzero omissions, nested batch results and exact byte ceilings', () => {
  const args = {
    name: 'a',
    path: 'packages/one/a.ts',
    format: 'compact',
    explain_scope: true,
  }
  const raw = q.context(args),
    packet = q.wirePacket(raw)
  const names = new Map(packet.symbols.map(s => [s[0], s[1]]))
  assert.deepEqual(
    packet.edges.map(e => [
      names.get(e[0]),
      names.get(e[1]),
      packet.files[e[2]],
      ...e.slice(3),
    ]),
    [
      ['a', 'b', 'packages/one/a.ts', 3, 10, 1],
      ['b', 'a', 'packages/two/b.ts', 2, 30, 2],
    ]
  )
  assert.equal(
    packet.definition.source,
    '2:export function a() {\n3:  return b()\n4:}'
  )
  assert.equal(packet.definition.start_line, undefined)
  assert.equal(q.wirePacket(packet).budget.max, 12000)
  assert.equal(packet.omitted, 0)
  assert.equal(packet.coverage.source_matches_index, true)
  assert.ok(
    Buffer.byteLength(JSON.stringify(packet)) <
      Buffer.byteLength(JSON.stringify(raw))
  )
  assert.equal(packet.budget.used, Buffer.byteLength(JSON.stringify(packet)))
  assert.equal(packet.budget.max, 12000)
  const capped = q.wirePacket(q.context({ ...args, limit: 1 }))
  assert.equal(capped.truncated, true)
  assert.equal(capped.coverage.index_traversal_limited, true)
  const small = q.wirePacket(
    q.architecture({
      path: 'packages/one/a.ts',
      relation: 'out',
      budget_tokens: 256,
    })
  )
  assert.equal(small.omitted.reference_witnesses, 2)
  assert.ok(Buffer.byteLength(JSON.stringify(small)) <= 1024)
  const batch = q.wirePacket(
    q.batch({
      selectors: [
        { name: 'a', path: 'packages/one/a.ts' },
        { name: 'b', path: 'packages/two/b.ts' },
      ],
      operation: 'calls',
    })
  )
  assert.equal(batch.results.length, 2)
  assert.equal(
    batch.results[0].result.budget.used,
    Buffer.byteLength(JSON.stringify(batch.results[0].result))
  )
  assert.equal(batch.budget.used, Buffer.byteLength(JSON.stringify(batch)))
  const ranked = q.wirePacket(
    q.rankEvidence({ name: 'b', path: 'packages/two/b.ts', scope: 'packages/' })
  )
  assert.deepEqual(
    ranked.rows.map(r => [r.name, r.calls]),
    [['a', 1]]
  )
  assert.equal(
    ranked.ranking_order,
    'call-site count desc, path asc (binary), definition line asc'
  )
})
test('status detects source drift and the check CLI exits nonzero for a stale graph', () => {
  assert.equal(q.provenance({ verify_source: true }).status, 'ready')
  const file = path.join(options.sourceRoot, 'packages/two/b.ts'),
    original = fs.readFileSync(file)
  try {
    fs.appendFileSync(file, '\n// changed')
    const stale = q.provenance({ verify_source: true })
    assert.equal(stale.status, 'stale')
    assert.deepEqual(stale.validation.mismatched_files, ['packages/two/b.ts'])
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [
            path.join(__dirname, 'prepare.cjs'),
            'check',
            '--source',
            options.sourceRoot,
            '--output',
            options.outputPath,
          ],
          { stdio: 'pipe' }
        ),
      e => e.status === 1 && JSON.parse(e.stdout).model_ready === false
    )
  } finally {
    fs.writeFileSync(file, original)
  }
})
test('provided SCIP is validated without claiming producer freshness, and malformed inputs never replace a usable graph', () => {
  const { scip } = require('tsx/cjs/api').require('../src/scip.ts', __filename)
  const opts = fixture('provided'),
    indexPath = path.join(temporary, 'provided.scip')
  execFileSync(
    process.execPath,
    [
      require.resolve('tsx/cli'),
      path.resolve(__dirname, '../src/main.ts'),
      'index',
      '--cwd',
      opts.sourceRoot,
      '--backend',
      'typescript',
      '--output',
      indexPath,
    ],
    { stdio: 'pipe' }
  )
  const result = prepare({ ...opts, indexPath })
  assert.equal(result.provenance.index.origin, 'provided')
  assert.equal(result.provenance.index.source_binding_verified, false)
  assert.equal(prepare({ ...opts, indexPath }).cache, 'hit')
  const valid = fs.readFileSync(opts.outputPath)
  const empty = new scip.Index().serializeBinary()
  const unsafe = new scip.Index({
    documents: [new scip.Document({ relative_path: '../escape.ts' })],
  }).serializeBinary()
  const missing = new scip.Index({
    documents: [new scip.Document({ relative_path: 'missing.ts' })],
  }).serializeBinary()
  for (const [bytes, reason] of [
    [empty, /no source/],
    [unsafe, /Unsafe/],
    [missing, /missing/],
    [Buffer.from([9, 1]), /Truncated/],
    [Buffer.from([13, 1]), /Truncated/],
    [Buffer.from([0, 0]), /Invalid SCIP/],
    [Buffer.from([11]), /wire type/],
  ]) {
    fs.writeFileSync(indexPath, bytes)
    assert.throws(() => prepare({ ...opts, indexPath }), reason)
    assert.deepEqual(fs.readFileSync(opts.outputPath), valid)
    assert.equal(fs.existsSync(opts.outputPath + '.lock'), false)
  }
})
test('new navigation actions are available through the single MCP tool without changing call semantics', async () => {
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js')
  const {
    StdioClientTransport,
  } = require('@modelcontextprotocol/sdk/client/stdio.js')
  const client = new Client({ name: 'navigation-contract', version: '1' })
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [path.join(__dirname, 'server.mjs')],
      env: { ...process.env },
      stderr: 'pipe',
    })
  )
  try {
    assert.deepEqual(
      (await client.listTools()).tools.map(t => t.name),
      ['inspect_symbol']
    )
    const call = async args => {
      const r = await client.callTool({
        name: 'inspect_symbol',
        arguments: args,
      })
      assert.equal(r.isError, false)
      return JSON.parse(r.content[0].text)
    }
    assert.equal(
      (
        await call({
          action: 'batch',
          selectors: [{ name: 'a', path: 'packages/one/a.ts' }],
        })
      ).results.length,
      1
    )
    assert.equal(
      (await call({ action: 'outline', path: 'packages/one/a.ts' })).total,
      6
    )
    assert.equal(
      (await call({ action: 'architecture', scope: 'packages/one' })).totals
        .edges,
      2
    )
    const scoped = await call({
      action: 'architecture',
      path: 'packages/one',
      relation: 'out',
    })
    assert.equal(scoped.scope, 'packages/one')
    assert.equal(scoped.source_validation.source_matches_index, true)
    assert.equal(scoped.edges[0].witnesses[1].source, '3:  return b()')
    assert.deepEqual(
      scoped.edges.map(e => [e.source, e.target]),
      [['packages/one/a.ts', 'packages/two/b.ts']]
    )
    assert.equal(
      (await call({ action: 'status', verify_source: true })).status,
      'ready'
    )
    assert.equal(
      (
        await client.callTool({
          name: 'inspect_symbol',
          arguments: { action: 'outline' },
        })
      ).isError,
      true
    )
  } finally {
    await client.close()
  }
})

test('server requires explicit graph and source configuration before accepting queries', () => {
  for (const missing of ['SCIP_DB', 'SCIP_SOURCE_ROOT']) {
    assert.throws(
      () =>
        execFileSync(process.execPath, [path.join(__dirname, 'server.mjs')], {
          env: { ...process.env, [missing]: '' },
          stdio: 'pipe',
        }),
      error =>
        error.status === 1 &&
        /SCIP_DB and SCIP_SOURCE_ROOT are required/.test(
          error.stderr.toString()
        )
    )
  }
})
