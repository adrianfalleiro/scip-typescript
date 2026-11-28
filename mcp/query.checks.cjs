const { test, after } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scip-context-test-'))
const file = path.join(root, 'fixture.sqlite'),
  db = new DatabaseSync(file)
db.exec(`CREATE TABLE files(id INTEGER PRIMARY KEY,path TEXT,sha256 TEXT,lines INTEGER);
CREATE TABLE symbols(id INTEGER PRIMARY KEY,key TEXT,name TEXT,file INTEGER,line INTEGER,col INTEGER,end_line INTEGER,start INTEGER,end INTEGER,kind TEXT,test INTEGER);
CREATE TABLE calls(source INTEGER,target INTEGER,file INTEGER,line INTEGER,col INTEGER);
INSERT INTO files VALUES(1,'src/example.ts','fixture',8);
INSERT INTO symbols VALUES(1,'scip first','same',1,1,1,3,0,60,'function',0),(2,'scip second','same',1,5,1,7,61,120,'function',0),(3,'scip callback','callback',1,8,1,8,121,130,'callback',0),(4,'scip test','testOnly',1,8,1,8,121,130,'function',1);
INSERT INTO calls VALUES(1,2,1,2,3),(1,2,1,2,15),(1,4,1,2,30);`)
db.close()
fs.mkdirSync(path.join(root, 'src'))
fs.writeFileSync(
  path.join(root, 'src/example.ts'),
  'function same() {\n  other(); other();\n}\n\nfunction other() {\n  return "é🐈";\n}\n// callback'
)
process.env.SCIP_DB = file
process.env.SCIP_SOURCE_ROOT = root
const q = require('./query.cjs')
after(() => {
  q.db.close()
  fs.rmSync(root, { recursive: true, force: true })
})
test('search IDs select distinct same-named definitions for traversal and caller ranking', () => {
  const rows = q.search({ name: 'same' })
  assert.deepEqual(
    rows.map(x => x.line),
    [1, 5]
  )
  assert.throws(
    () => q.trace({ name: 'same', path: 'src/example.ts' }),
    /Expected exactly one/
  )
  assert.deepEqual(
    q
      .trace({ symbol_id: rows[0].id })
      .edges.map(e => [e.source, e.target, e.line, e.col]),
    [
      [1, 2, 2, 3],
      [1, 2, 2, 15],
    ]
  )
  assert.deepEqual(q.trace({ symbol_id: rows[1].id }).edges, [])
  assert.deepEqual(
    q.rank({ symbol_id: 2 }).map(row => ({ ...row })),
    [{ id: 1, name: 'same', path: 'src/example.ts', line: 1, calls: 2 }]
  )
  assert.deepEqual(q.rank({ symbol_id: 1 }), [])
  assert.equal(
    q.context({ symbol_id: 2 }).definition.source,
    '5:function other() {\n6:  return "é🐈";\n7:}'
  )
})
test('exact SCIP keys select identities; invalid IDs and contradictory selectors fail', () => {
  assert.equal(q.trace({ symbol_id: 'scip second' }).root.line, 5)
  for (const symbol_id of [999, 3, 'missing'])
    assert.throws(() => q.context({ symbol_id }), /Unknown callable/)
  assert.throws(() => q.trace({ symbol_id: 1, name: 'wrong' }), /conflicts/)
  assert.throws(() => q.trace({ symbol_id: 1, path: 'wrong.ts' }), /conflicts/)
  assert.throws(() => q.trace({}), /Provide symbol_id/)
})
test('budget packets retain whole source lines, exact graph evidence and related source when they fit', () => {
  const p = q.context({ symbol_id: 1, budget_tokens: 3000 })
  assert.equal(
    p.definition.source,
    '1:function same() {\n2:  other(); other();\n3:}'
  )
  assert.deepEqual(
    p.graph.edges.map(e => e.col),
    [3, 15]
  )
  assert.equal(
    p.related_source[0].excerpt.source,
    '5:function other() {\n6:  return "é🐈";\n7:}'
  )
  assert.deepEqual(p.omitted, {
    binding_declarations: 0,
    definition_lines: 0,
    graph_edges: 0,
    related_symbols: 0,
  })
  assert.equal(p.related_source[0].excerpt.omitted_lines, 0)
})
test('small budgets enforce serialized UTF-8 ceiling, report omissions, and never leave dangling graph edges', () => {
  fs.writeFileSync(
    path.join(root, 'src/example.ts'),
    'function same() {\n' +
      'é🐈'.repeat(2000) +
      '\n}\n\nfunction other() {\n' +
      'é🐈'.repeat(2000) +
      '\n}\n'
  )
  for (const budget_tokens of [256, 300, 512, 1000, 3000]) {
    const p = q.context({ symbol_id: 1, budget_tokens })
    const bytes = Buffer.byteLength(JSON.stringify(p))
    assert.ok(bytes <= budget_tokens * 4)
    assert.equal(p.budget.used_utf8_bytes, bytes)
    assert.equal(p.budget.estimated_tokens, Math.ceil(bytes / 4))
    assert.ok(p.omitted.definition_lines > 0)
    const ids = new Set(p.graph.nodes.map(n => n.id))
    for (const e of p.graph.edges) {
      assert.ok(ids.has(e.source))
      assert.ok(ids.has(e.target))
    }
    assert.equal(p.omitted.graph_edges + p.graph.edges.length, 2)
    const wire = q.wirePacket(p)
    assert.equal(wire.omitted.definition_lines, 2)
    assert.equal(wire.budget.used, Buffer.byteLength(JSON.stringify(wire)))
  }
  const partial = q.wirePacket(
    q.context({ symbol_id: 1, budget_tokens: 3000, format: 'compact' })
  )
  assert.equal(partial.related_source.length, 1)
  assert.equal(partial.related_source[0].omitted_lines, 2)
})
test('section selection avoids unrequested evidence, traversal caps flag incompleteness, bad budgets fail', () => {
  const p = q.context({ symbol_id: 1, include: ['graph'], limit: 1 })
  assert.equal(p.definition, null)
  assert.deepEqual(p.related_source, [])
  assert.equal(p.graph.edges.length, 1)
  assert.equal(p.graph.truncated, true)
  const withTests = q.context({
    symbol_id: 1,
    include: ['graph'],
    includeTests: true,
  })
  assert.deepEqual(
    withTests.graph.edges.map(e => e.target),
    [2, 2, 4]
  )
  const sourceOnly = q.context({ symbol_id: 2, include: ['definition'] })
  assert.deepEqual(sourceOnly.graph.edges, [])
  assert.deepEqual(sourceOnly.related_source, [])
  const relatedOnly = q.context({ symbol_id: 1, include: ['related_source'] })
  assert.equal(relatedOnly.definition, null)
  assert.deepEqual(relatedOnly.graph.edges, [])
  assert.equal(relatedOnly.related_source[0].symbol.id, 2)
  for (const budget_tokens of [0, 255, 32001, 300.5]) {
    assert.throws(
      () => q.context({ symbol_id: 1, budget_tokens }),
      /budget_tokens/
    )
    assert.throws(
      () => q.rankEvidence({ symbol_id: 2, budget_tokens }),
      /budget_tokens/
    )
  }
})

test('definition-line selectors bypass name ambiguity and compact graphs preserve every call site', () => {
  const exact = q.trace({ path: 'src/example.ts', line: 5 })
  assert.equal(exact.root.id, 2)
  assert.deepEqual(exact.edges, [])
  assert.equal(
    q.rank({ name: 'same', path: 'src/example.ts', line: 5 })[0].calls,
    2
  )
  assert.throws(() => q.trace({ symbol_id: 1, line: 5 }), /conflicts/)
  const compact = q.trace({ symbol_id: 1, format: 'compact' })
  assert.deepEqual(compact.files, ['src/example.ts'])
  assert.deepEqual(compact.symbols, [
    [1, 'same', 0, 1],
    [2, 'same', 0, 5],
  ])
  assert.deepEqual(compact.edge_columns, [
    'caller',
    'callee',
    'file',
    'line',
    'col',
    'hop',
  ])
  assert.deepEqual(compact.edges, [
    [1, 2, 0, 2, 3, 1],
    [1, 2, 0, 2, 15, 1],
  ])
  assert.equal(compact.truncated, false)
  assert.equal(
    q.trace({ symbol_id: 1, format: 'compact', limit: 1 }).truncated,
    true
  )
})
test('source packets include referenced constants and transitive import aliases while omitting unrelated declarations', () => {
  const source = [
    "import trim from 'external-trim'",
    "import type { Phantom } from 'types'",
    "const UNUSED = 'noise'",
    'const PATTERN = /[{}]/g',
    'const alias = trim',
    'export function clean(value: Phantom) {',
    "  return alias(value).replace(PATTERN, '')",
    '}',
  ].join('\n')
  fs.writeFileSync(path.join(root, 'src/bindings.ts'), source)
  const write = new DatabaseSync(file)
  write
    .prepare('INSERT INTO files VALUES(?,?,?,?)')
    .run(2, 'src/bindings.ts', 'fixture', 8)
  write
    .prepare('INSERT INTO symbols VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run(
      5,
      'scip clean',
      'clean',
      2,
      6,
      17,
      8,
      source.indexOf('export function'),
      source.length,
      'function',
      0
    )
  write.close()
  const packet = q.context({ symbol_id: 5 })
  assert.deepEqual(
    packet.bindings.map(b => b.source),
    [
      "1:import trim from 'external-trim'",
      '4:const PATTERN = /[{}]/g',
      '5:const alias = trim',
    ]
  )
  assert.equal(packet.omitted.binding_declarations, 0)
  const compact = q.context({
    path: 'src/bindings.ts',
    line: 6,
    format: 'compact',
  })
  assert.equal(compact.root, 5)
  assert.equal(compact.files[compact.definition.file], 'src/bindings.ts')
  assert.equal(compact.definition.source, packet.definition.source)
  assert.deepEqual(
    compact.bindings.map(b => b.source),
    packet.bindings.map(b => b.source)
  )
  assert.equal(
    compact.budget.used_utf8_bytes,
    Buffer.byteLength(JSON.stringify(compact))
  )
  const selected = q.context({
    symbol_id: 5,
    include: ['bindings'],
    format: 'compact',
  })
  assert.equal(selected.definition, null)
  assert.deepEqual(selected.edges, [])
  assert.deepEqual(
    selected.bindings.map(b => b.source),
    packet.bindings.map(b => b.source)
  )
  const changed = source.replace('.replace(PATTERN,', '.replace(UNUSED,')
  fs.writeFileSync(path.join(root, 'src/bindings.ts'), changed)
  const update = new DatabaseSync(file)
  update.prepare('UPDATE symbols SET end=? WHERE id=5').run(changed.length)
  update.close()
  const refreshed = q.context({ symbol_id: 5 })
  assert.deepEqual(
    refreshed.bindings.map(b => b.source),
    [
      "1:import trim from 'external-trim'",
      "3:const UNUSED = 'noise'",
      '5:const alias = trim',
    ]
  )
})
test('large binding omissions remain explicit and compact packets obey byte budgets', () => {
  const source =
    'const LARGE = "' +
    'é🐈'.repeat(2000) +
    '"\nexport function readLarge() {\n  return LARGE\n}'
  fs.writeFileSync(path.join(root, 'src/largeBindings.ts'), source)
  const write = new DatabaseSync(file)
  write
    .prepare('INSERT INTO files VALUES(?,?,?,?)')
    .run(3, 'src/largeBindings.ts', 'fixture', 4)
  write
    .prepare('INSERT INTO symbols VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run(
      6,
      'scip readLarge',
      'readLarge',
      3,
      2,
      17,
      4,
      source.indexOf('export function'),
      source.length,
      'function',
      0
    )
  write.close()
  for (const budget_tokens of [256, 512, 1000, 3000]) {
    const p = q.context({ symbol_id: 6, format: 'compact', budget_tokens })
    assert.deepEqual(p.bindings, [])
    assert.equal(p.omitted.binding_declarations, 1)
    const bytes = Buffer.byteLength(JSON.stringify(p))
    assert.ok(bytes <= budget_tokens * 4)
    assert.equal(p.budget.used_utf8_bytes, bytes)
  }
})

test('default MCP server exposes all query actions with correct selection and source evidence', async () => {
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js')
  const {
    StdioClientTransport,
  } = require('@modelcontextprotocol/sdk/client/stdio.js')
  const client = new Client({ name: 'single-profile-contract', version: '1' })
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [path.join(__dirname, 'server.mjs')],
      env: {
        ...process.env,
        SCIP_DB: file,
        SCIP_SOURCE_ROOT: root,
      },
      stderr: 'pipe',
    })
  )
  try {
    const listed = await client.listTools()
    assert.deepEqual(
      listed.tools.map(t => t.name),
      ['inspect_symbol']
    )
    const call = async args => {
      const result = await client.callTool({
        name: 'inspect_symbol',
        arguments: args,
      })
      assert.equal(result.isError, false)
      return JSON.parse(result.content[0].text)
    }
    const graph = await call({
      action: 'calls',
      path: 'src/example.ts',
      line: 1,
    })
    assert.deepEqual(graph.edges, [
      [1, 2, 0, 2, 3, 1],
      [1, 2, 0, 2, 15, 1],
    ])
    const ranking = await call({ action: 'callers', symbol_id: 2 })
    assert.deepEqual(
      ranking.rows.map(({ id, name, path, line, calls }) => ({
        id,
        name,
        path,
        line,
        calls,
      })),
      [{ id: 1, name: 'same', path: 'src/example.ts', line: 1, calls: 2 }]
    )
    const found = await call({ action: 'find', name: 'same' })
    assert.deepEqual(
      found.map(r => r.id),
      [1, 2]
    )
    const excerpt = await call({
      action: 'read',
      path: 'src/bindings.ts',
      start_line: 3,
      end_line: 3,
    })
    assert.equal(excerpt.source, "3:const UNUSED = 'noise'")
    const context = await call({
      action: 'context',
      path: 'src/bindings.ts',
      line: 6,
    })
    assert.ok(
      context.bindings.some(b => b.source === "3:const UNUSED = 'noise'")
    )
    const hubs = await call({ action: 'hubs', scope: 'src/' })
    assert.deepEqual(hubs, [
      {
        id: 2,
        name: 'same',
        path: 'src/example.ts',
        line: 5,
        callers: 1,
        calls: 2,
      },
    ])
    const missing = await client.callTool({
      name: 'inspect_symbol',
      arguments: { action: 'read' },
    })
    assert.equal(missing.isError, true)
    assert.equal(
      JSON.parse(missing.content[0].text).error,
      'read requires path'
    )
  } finally {
    await client.close()
  }
})

test('scope evidence counts indexed exclusions and flags source mismatches', () => {
  const write = new DatabaseSync(file)
  write.exec('INSERT INTO calls VALUES(3,2,1,8,5)')
  write.close()
  const packet = q.context({
    symbol_id: 2,
    direction: 'in',
    depth: 1,
    format: 'compact',
    explain_scope: true,
  })
  assert.equal(packet.coverage.indexed_sites_considered, 3)
  assert.equal(packet.coverage.eligible_sites, 2)
  assert.equal(packet.coverage.excluded.anonymous_or_module, 1)
  assert.equal(packet.coverage.source_matches_index, false)
  assert.deepEqual(packet.coverage.excluded_owners[0].slice(0, 4), [
    'src/example.ts',
    8,
    'callback',
    8,
  ])
  for (const budget_tokens of [256, 512, 1000]) {
    const p = q.context({
      symbol_id: 2,
      direction: 'in',
      depth: 1,
      format: 'compact',
      explain_scope: true,
      budget_tokens,
    })
    assert.ok(Buffer.byteLength(JSON.stringify(p)) <= budget_tokens * 4)
  }
})
test('call evidence preserves enclosing object identity and ranking exposes the actual call sites', () => {
  const crypto = require('node:crypto')
  const source = [
    'export const Client = {',
    '  execute(value: string) {',
    '    return helper(value)',
    '  }',
    '}',
    'export function helper(value: string) {',
    '  return value',
    '}',
  ].join('\n')
  fs.writeFileSync(path.join(root, 'src/owners.ts'), source)
  const write = new DatabaseSync(file)
  write
    .prepare('INSERT INTO files VALUES(?,?,?,?)')
    .run(
      4,
      'src/owners.ts',
      crypto.createHash('sha256').update(source).digest('hex'),
      8
    )
  write
    .prepare('INSERT INTO symbols VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run(
      7,
      'scip execute',
      'execute',
      4,
      2,
      3,
      4,
      source.indexOf('execute('),
      source.indexOf('\n  }') + 4,
      'function',
      0
    )
  write
    .prepare('INSERT INTO symbols VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run(
      8,
      'scip helper',
      'helper',
      4,
      6,
      17,
      8,
      source.indexOf('export function'),
      source.length,
      'function',
      0
    )
  write.exec('INSERT INTO calls VALUES(7,8,4,3,12)')
  write.close()
  const packet = q.context({
    symbol_id: 7,
    format: 'compact',
    explain_scope: true,
  })
  assert.equal(packet.coverage.source_matches_index, true)
  assert.ok(packet.bindings.some(b => b.source === '1:export const Client = {'))
  const ranked = q.rankEvidence({ symbol_id: 8 })
  assert.equal(ranked.total_matching_callers, 1)
  assert.equal(ranked.rows[0].signature, '2:  execute(value: string) {')
  assert.equal(ranked.rows[0].owners[0].source, '1:export const Client = {')
  assert.equal(ranked.rows[0].sites[0].line, 3)
  assert.ok(
    ranked.rows[0].sites[0].source.includes('3:    return helper(value)')
  )
  assert.equal(ranked.coverage.source_matches_index, true)
})
test('context includes source documentation within the same enforced byte budget', () => {
  const crypto = require('node:crypto')
  const source = [
    '/** Pattern contract. */',
    'const PATTERN = /x/g',
    '/** Function contract. */',
    'export function documented(value: string) {',
    "  return value.replace(PATTERN, '')",
    '}',
  ].join('\n')
  fs.writeFileSync(path.join(root, 'src/documented.ts'), source)
  const write = new DatabaseSync(file)
  write
    .prepare('INSERT INTO files VALUES(?,?,?,?)')
    .run(
      5,
      'src/documented.ts',
      crypto.createHash('sha256').update(source).digest('hex'),
      6
    )
  write
    .prepare('INSERT INTO symbols VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run(
      9,
      'scip documented',
      'documented',
      5,
      4,
      17,
      6,
      source.indexOf('export function'),
      source.length,
      'function',
      0
    )
  write.close()
  const p = q.context({
    symbol_id: 9,
    format: 'compact',
    include_documentation: true,
  })
  assert.equal(p.documentation[0].source, '3:/** Function contract. */')
  assert.equal(p.bindings[0].documentation, '1:/** Pattern contract. */')
  assert.equal(p.omitted.documentation_lines, 0)
  for (const budget_tokens of [256, 512, 1000]) {
    const small = q.context({
      symbol_id: 9,
      format: 'compact',
      include_documentation: true,
      budget_tokens,
    })
    assert.ok(Buffer.byteLength(JSON.stringify(small)) <= budget_tokens * 4)
    assert.equal(
      small.budget.used_utf8_bytes,
      Buffer.byteLength(JSON.stringify(small))
    )
  }
})

test('ranked scope prefixes treat underscores literally and agree with coverage evidence', () => {
  const crypto = require('node:crypto'),
    write = new DatabaseSync(file)
  for (const [id, p] of [
    [10, 'src/scoped_name/a.ts'],
    [11, 'src/scopedXname/b.ts'],
  ]) {
    const text = 'export function scoped() { return helper("x") }'
    fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true })
    fs.writeFileSync(path.join(root, p), text)
    write
      .prepare('INSERT INTO files VALUES(?,?,?,?)')
      .run(id, p, crypto.createHash('sha256').update(text).digest('hex'), 1)
    write
      .prepare('INSERT INTO symbols VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(
        id,
        'scip scoped ' + id,
        'scoped',
        id,
        1,
        17,
        1,
        0,
        text.length,
        'function',
        0
      )
    write.prepare('INSERT INTO calls VALUES(?,?,?,?,?)').run(id, 8, id, 1, 35)
    write.prepare('INSERT INTO calls VALUES(?,?,?,?,?)').run(8, id, 4, 7, 10)
  }
  write.close()
  const result = q.rankEvidence({ symbol_id: 8, scope: 'src/scoped_name/' })
  assert.deepEqual(
    result.rows.map(r => r.path),
    ['src/scoped_name/a.ts']
  )
  assert.equal(result.total_matching_callers, 1)
  assert.equal(result.coverage.eligible_sites, 1)
  assert.deepEqual(
    q.hubs({ scope: 'src/scoped_name/' }).map(r => r.path),
    ['src/scoped_name/a.ts']
  )
})
test('context reports snapshot-local Node dependency resolution and declared constraints without executing dependencies', () => {
  const crypto = require('node:crypto')
  const source = [
    'import missing from "scip-missing-fixture-dependency"',
    'import { basename } from "node:path"',
    'import local from "scip-snapshot-fixture-dependency"',
    'export function dependencies(value: string) { return missing(value) + basename(value) + local(value) }',
  ].join('\n')
  const packageFile = path.join(root, 'package.json')
  fs.writeFileSync(
    packageFile,
    JSON.stringify({
      dependencies: {
        'scip-missing-fixture-dependency': '1.2.3',
        'scip-snapshot-fixture-dependency': '4.5.6',
      },
    })
  )
  const local = path.join(root, 'node_modules/scip-snapshot-fixture-dependency')
  fs.mkdirSync(local, { recursive: true })
  fs.writeFileSync(
    path.join(local, 'package.json'),
    JSON.stringify({
      name: 'scip-snapshot-fixture-dependency',
      main: 'index.js',
      version: '4.5.6',
    })
  )
  fs.writeFileSync(
    path.join(local, 'index.js'),
    'throw new Error("Dependency implementation must not execute")'
  )
  fs.writeFileSync(path.join(root, 'src/dependencies.ts'), source)
  const write = new DatabaseSync(file)
  write
    .prepare('INSERT INTO files VALUES(?,?,?,?)')
    .run(
      30,
      'src/dependencies.ts',
      crypto.createHash('sha256').update(source).digest('hex'),
      4
    )
  write
    .prepare('INSERT INTO symbols VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .run(
      30,
      'scip dependency fixture',
      'dependencies',
      30,
      4,
      17,
      4,
      source.indexOf('export function'),
      source.length,
      'function',
      0
    )
  write.close()
  const packet = q.context({ symbol_id: 30, include_documentation: true })
  const dependencies = packet.bindings
    .filter(b => b.dependency)
    .map(b => b.dependency)
  assert.deepEqual(dependencies, [
    {
      module: 'scip-missing-fixture-dependency',
      declared: '1.2.3',
      node_resolution: 'not_found',
    },
    { module: 'node:path', node_resolution: 'builtin' },
    {
      module: 'scip-snapshot-fixture-dependency',
      declared: '4.5.6',
      node_resolution: 'snapshot',
      path: 'node_modules/scip-snapshot-fixture-dependency/index.js',
    },
  ])
  assert.equal(
    q.context({ symbol_id: 30 }).bindings.some(b => b.dependency),
    false
  )
})
