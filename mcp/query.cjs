const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')
if (!process.env.SCIP_DB || !process.env.SCIP_SOURCE_ROOT)
  throw Error(
    'SCIP_DB and SCIP_SOURCE_ROOT are required; prepare an index first'
  )
const sourceRoot = fs.realpathSync(process.env.SCIP_SOURCE_ROOT)
const db = new DatabaseSync(process.env.SCIP_DB, { readOnly: true })
const info = db.prepare(
  'SELECT s.*,f.path FROM symbols s JOIN files f ON f.id=s.file WHERE s.id=?'
)
const brief = s => ({
  id: s.id,
  name: s.name,
  path: s.path,
  line: s.line,
  kind: s.kind,
})
function search({ name = '', path: prefix = '', limit = 20 }) {
  const rows = db
    .prepare(
      `SELECT s.*,f.path FROM symbols s JOIN files f ON f.id=s.file WHERE s.name LIKE ? AND f.path LIKE ? AND s.kind != 'module' ORDER BY s.name=? DESC,s.kind='function' DESC,f.path,s.line LIMIT ?`
    )
    .all('%' + name + '%', prefix + '%', name, limit)
  return rows.map(brief)
}
function resolve(name, p, symbol_id, line) {
  if (symbol_id !== undefined) {
    const row =
      typeof symbol_id === 'number'
        ? info.get(symbol_id)
        : db
            .prepare(
              'SELECT s.*,f.path FROM symbols s JOIN files f ON f.id=s.file WHERE s.key=?'
            )
            .get(symbol_id)
    if (!row || row.kind !== 'function')
      throw Error('Unknown callable symbol ID')
    if (
      (name && name !== row.name) ||
      (p && p !== row.path) ||
      (line && line !== row.line)
    )
      throw Error('Symbol ID conflicts with name, path or line')
    return row
  }
  if (!name && !(p && line))
    throw Error('Provide symbol_id, name, or path and line')
  const rows = db
    .prepare(
      `SELECT s.*,f.path FROM symbols s JOIN files f ON f.id=s.file WHERE (?='' OR s.name=?) AND (?='' OR f.path=?) AND (? IS NULL OR s.line=?) AND s.kind='function' ORDER BY f.path,s.line`
    )
    .all(name || '', name || '', p || '', p || '', line ?? null, line ?? null)
  if (rows.length !== 1)
    throw Error(
      JSON.stringify({
        error: 'Expected exactly one callable symbol',
        candidates: search({ name, path: p || '', limit: 20 }),
      })
    )
  return rows[0]
}
function neighbors(id, direction, includeTests) {
  const inbound = direction === 'in',
    field = inbound ? 'source' : 'target',
    other = inbound ? 'target' : 'source'
  return db
    .prepare(
      `SELECT s.*,f.path,c.line call_line,c.col call_col,cf.path call_file FROM calls c JOIN symbols s ON s.id=c.${field} JOIN files f ON f.id=s.file JOIN files cf ON cf.id=c.file WHERE c.${other}=? AND (? OR s.test=0) AND s.kind='function' ORDER BY f.path,s.line,c.line,c.col`
    )
    .all(id, Number(!!includeTests))
}
function trace({
  name,
  path: p,
  symbol_id,
  line,
  direction = 'out',
  depth = 2,
  includeTests = false,
  limit = 200,
  format = 'full',
}) {
  const root = resolve(name, p, symbol_id, line),
    nodes = new Map([[root.id, brief(root)]]),
    edges = [],
    seenEdges = new Set(),
    visited = new Set([root.id])
  let queue = [root.id],
    truncated = false
  for (let hop = 1; hop <= depth; hop++) {
    const next = []
    for (const current of queue)
      for (const n of neighbors(current, direction, includeTests)) {
        const source = direction === 'in' ? n.id : current,
          target = direction === 'in' ? current : n.id
        const key = `${source}:${target}:${n.call_file}:${n.call_line}:${n.call_col}`
        if (seenEdges.has(key)) continue
        if (edges.length >= limit) {
          truncated = true
          continue
        }
        seenEdges.add(key)
        nodes.set(n.id, brief(n))
        edges.push({
          source,
          target,
          path: n.call_file,
          line: n.call_line,
          col: n.call_col,
          hop,
        })
        if (!visited.has(n.id)) {
          visited.add(n.id)
          next.push(n.id)
        }
      }
    queue = next
    if (!queue.length) break
  }
  const result = {
    root: brief(root),
    nodes: [...nodes.values()],
    edges,
    truncated,
    scope:
      'Direct static calls between named functions; callbacks and runtime dispatch excluded.',
  }
  return format === 'compact' ? compactGraph(result) : result
}
function rank({ name, path: p, symbol_id, line, scope = 'src/', limit = 5 }) {
  const root = resolve(name, p, symbol_id, line)
  return db
    .prepare(
      `SELECT s.id,s.name,f.path,s.line,count(*) calls FROM calls c JOIN symbols s ON s.id=c.source JOIN files f ON f.id=s.file WHERE c.target=? AND s.kind='function' AND s.test=0 AND instr(f.path,?)=1 GROUP BY s.id ORDER BY calls DESC,f.path,s.line LIMIT ?`
    )
    .all(root.id, scope, limit)
}
function hubs({ scope = 'src/util/', limit = 5 }) {
  return db
    .prepare(
      `SELECT t.id,t.name,f.path,t.line,count(DISTINCT c.source) callers,count(*) calls FROM calls c JOIN symbols t ON t.id=c.target JOIN files f ON f.id=t.file JOIN symbols s ON s.id=c.source JOIN files sf ON sf.id=s.file WHERE t.kind='function' AND s.kind='function' AND t.test=0 AND s.test=0 AND instr(f.path,?)=1 AND sf.path LIKE 'src/%' GROUP BY t.id ORDER BY callers DESC,f.path,t.line LIMIT ?`
    )
    .all(scope, limit)
}
function snippet({ path: p, start_line = 1, end_line = start_line + 79 }) {
  const row = db.prepare('SELECT path,sha256 FROM files WHERE path=?').get(p)
  if (!row) throw Error('File not in index')
  if (end_line < start_line || end_line - start_line > 200)
    throw Error('Request at most 201 lines')
  const text = fs.readFileSync(path.join(sourceRoot, p), 'utf8').split('\n')
  return {
    path: p,
    start_line,
    end_line: Math.min(end_line, text.length),
    source: text
      .slice(start_line - 1, end_line)
      .map((s, i) => `${i + start_line}:${s}`)
      .join('\n'),
  }
}
function context({
  name,
  path: p,
  symbol_id,
  line,
  direction = 'out',
  depth = 2,
  limit = 100,
  includeTests = false,
  budget_tokens = 3000,
  include = ['definition', 'graph', 'related_source', 'bindings'],
  format = 'full',
  explain_scope = false,
  include_documentation = false,
}) {
  const budget = budgetMetadata(budget_tokens)
  const root = resolve(name, p, symbol_id, line),
    maxBytes = budget_tokens * 4
  const graph =
    include.includes('graph') || include.includes('related_source')
      ? trace({ symbol_id: root.id, direction, depth, limit, includeTests })
      : null
  const bindingCandidates = include.includes('bindings')
    ? moduleBindings(
        [
          root,
          ...(include.includes('related_source')
            ? (graph?.nodes || [])
                .filter(n => n.id !== root.id)
                .map(n => ({ ...info.get(n.id), path: n.path }))
            : []),
        ],
        include_documentation
      )
    : []
  if (explain_scope && include.includes('bindings')) {
    for (const node of [
      root,
      ...(graph?.nodes || [])
        .filter(n => n.id !== root.id)
        .map(n => ({ ...info.get(n.id), path: n.path })),
    ]) {
      for (const owner of declarationOwners(node))
        if (
          !bindingCandidates.some(
            b => b.path === owner.path && b.start_line === owner.start_line
          )
        )
          bindingCandidates.push(owner)
    }
  }
  const documentation = include_documentation ? symbolDocumentation(root) : null
  const coverage =
    explain_scope && graph
      ? scopeEvidence(graph, { direction, depth, includeTests, budget_tokens })
      : null
  const packet = {
    ...(coverage ? { coverage } : {}),
    ...(include_documentation ? { documentation: [] } : {}),
    root: brief(root),
    definition: null,
    bindings: [],
    graph: { nodes: [], edges: [], truncated: !!graph?.truncated },
    related_source: [],
    omitted: {
      ...(include_documentation
        ? {
            documentation_lines:
              (documentation
                ? documentation.end_line - documentation.start_line + 1
                : 0) +
              bindingCandidates.reduce(
                (n, b) => n + (b.documentation?.split('\n').length || 0),
                0
              ),
          }
        : {}),
      binding_declarations: bindingCandidates.length,
      definition_lines: include.includes('definition')
        ? root.end_line - root.line + 1
        : 0,
      graph_edges: include.includes('graph') ? graph.edges.length : 0,
      related_symbols: include.includes('related_source')
        ? graph.nodes.length - 1
        : 0,
    },
    budget,
  }
  const fits = () =>
    Buffer.byteLength(
      JSON.stringify(format === 'compact' ? packContext(packet) : packet)
    ) <= maxBytes
  function addSource(symbol, assign, omittedKey) {
    const lines = fs
      .readFileSync(path.join(sourceRoot, symbol.path), 'utf8')
      .split('\n')
    const excerpt = {
      path: symbol.path,
      start_line: symbol.line,
      end_line: symbol.line - 1,
      source: '',
      omitted_lines: symbol.end_line - symbol.line + 1,
    }
    assign(excerpt)
    if (!fits()) {
      assign(null)
      return false
    }
    for (
      let line = symbol.line;
      line <= Math.min(symbol.end_line, lines.length);
      line++
    ) {
      const previous = excerpt.source
      excerpt.source += (previous ? '\n' : '') + `${line}:${lines[line - 1]}`
      excerpt.end_line = line
      if (!fits()) {
        excerpt.source = previous
        excerpt.end_line = line - 1
        break
      }
      excerpt.omitted_lines--
      if (omittedKey) packet.omitted[omittedKey]--
    }
    if (excerpt.end_line < excerpt.start_line) {
      assign(null)
      return false
    }
    return true
  }
  // Keep room for graph evidence rather than filling the entire packet with source.
  if (include.includes('definition')) {
    const sourceCap = Math.floor(maxBytes * 0.55)
    // The definition is capped independently; graph and related excerpts share the remainder.
    const lines = fs
      .readFileSync(path.join(sourceRoot, root.path), 'utf8')
      .split('\n')
    const excerpt = {
      path: root.path,
      start_line: root.line,
      end_line: root.line - 1,
      source: '',
    }
    packet.definition = excerpt
    for (
      let line = root.line;
      line <= Math.min(root.end_line, lines.length);
      line++
    ) {
      const previous = excerpt.source
      excerpt.source += (previous ? '\n' : '') + `${line}:${lines[line - 1]}`
      excerpt.end_line = line
      if (Buffer.byteLength(excerpt.source) > sourceCap || !fits()) {
        excerpt.source = previous
        excerpt.end_line = line - 1
        break
      }
      packet.omitted.definition_lines--
    }
    if (excerpt.end_line < excerpt.start_line) packet.definition = null
  }
  if (include.includes('bindings')) {
    const bindingCap = Math.floor(maxBytes * 0.2)
    let bindingBytes = 0
    for (const binding of bindingCandidates) {
      const core = { ...binding }
      delete core.documentation
      const size = Buffer.byteLength(JSON.stringify(core))
      if (
        binding.end_line - binding.start_line >= 12 ||
        bindingBytes + size > bindingCap
      )
        continue
      packet.bindings.push(core)
      if (!fits()) {
        packet.bindings.pop()
        continue
      }
      bindingBytes += size
      packet.omitted.binding_declarations--
    }
  }
  if (include.includes('graph')) {
    const nodes = new Map([[root.id, brief(root)]]),
      allNodes = new Map(graph.nodes.map(n => [n.id, n]))
    packet.graph.nodes = [...nodes.values()]
    if (!fits()) packet.graph.nodes = []
    for (const edge of graph.edges) {
      const previous = packet.graph.nodes
      const present = new Set(previous.map(n => n.id))
      const added = [edge.source, edge.target].filter(id => !present.has(id))
      packet.graph.nodes = [
        ...previous,
        ...[...new Set(added)].map(id => allNodes.get(id)),
      ]
      packet.graph.edges.push(edge)
      if (!fits()) {
        packet.graph.edges.pop()
        packet.graph.nodes = previous
        break
      }
      for (const id of added) nodes.set(id, allNodes.get(id))
      packet.omitted.graph_edges--
    }
    packet.graph.truncated ||= packet.omitted.graph_edges > 0
  }
  if (include.includes('related_source'))
    for (const node of graph.nodes) {
      if (node.id === root.id) continue
      const symbol = info.get(node.id)
      let excerpt = null
      const kept = addSource({ ...symbol, path: node.path }, value => {
        if (excerpt) packet.related_source.pop()
        excerpt = value
        if (value) packet.related_source.push({ symbol: node, excerpt: value })
      })
      if (kept) packet.omitted.related_symbols--
    }
  if (include_documentation) {
    if (documentation) {
      packet.documentation.push(documentation)
      if (!fits()) packet.documentation.pop()
      else
        packet.omitted.documentation_lines -=
          documentation.end_line - documentation.start_line + 1
    }
    for (const binding of packet.bindings) {
      const original = bindingCandidates.find(
        b => b.path === binding.path && b.start_line === binding.start_line
      )
      if (original?.documentation) {
        binding.documentation = original.documentation
        if (!fits()) delete binding.documentation
        else
          packet.omitted.documentation_lines -=
            original.documentation.split('\n').length
      }
    }
  }
  const response = format === 'compact' ? packContext(packet) : packet
  updateBudget(response)
  return response
}
function packContext(packet) {
  const packed = compactGraph({
    root: packet.root,
    nodes: [
      packet.root,
      ...packet.graph.nodes.filter(n => n.id !== packet.root.id),
    ],
    edges: packet.graph.edges,
    truncated: packet.graph.truncated,
  })
  const fileIndex = p => {
    let index = packed.files.indexOf(p)
    if (index < 0) {
      index = packed.files.length
      packed.files.push(p)
    }
    return index
  }
  const source = excerpt => {
    if (!excerpt) return null
    const { path, ...rest } = excerpt
    return { file: fileIndex(path), ...rest }
  }
  packed.definition = source(packet.definition)
  packed.bindings = packet.bindings.map(source)
  packed.related_source = packet.related_source.map(({ symbol, excerpt }) => ({
    symbol: symbol.id,
    ...source(excerpt),
  }))
  packed.omitted = packet.omitted
  packed.budget = packet.budget
  if (packet.coverage) packed.coverage = packet.coverage
  if (packet.documentation)
    packed.documentation = packet.documentation.map(source)
  return packed
}
function updateBudget(packet) {
  for (let i = 0; i < 8; i++) {
    const bytes = Buffer.byteLength(JSON.stringify(packet)),
      tokens = Math.ceil(bytes / 4)
    if (
      packet.budget.used_utf8_bytes === bytes &&
      packet.budget.estimated_tokens === tokens
    )
      break
    packet.budget.used_utf8_bytes = bytes
    packet.budget.estimated_tokens = tokens
  }
  if (Buffer.byteLength(JSON.stringify(packet)) > packet.budget.max_utf8_bytes)
    throw Error('Context metadata exceeds budget; increase budget_tokens')
}
function compactGraph(graph) {
  const files = []
  const fileIndex = p => {
    let i = files.indexOf(p)
    if (i < 0) {
      i = files.length
      files.push(p)
    }
    return i
  }
  const symbols = graph.nodes.map(n => [
    n.id,
    n.name,
    fileIndex(n.path),
    n.line,
  ])
  const edges = graph.edges.map(e => [
    e.source,
    e.target,
    fileIndex(e.path),
    e.line,
    e.col,
    e.hop,
  ])
  return {
    root: graph.root.id,
    files,
    symbol_columns: ['id', 'name', 'file', 'definition_line'],
    symbols,
    edge_columns: ['caller', 'callee', 'file', 'line', 'col', 'hop'],
    edges,
    truncated: graph.truncated,
  }
}
const syntaxCache = new Map()
function sourceSyntax(p) {
  const ts = require('typescript')
  const file = path.join(sourceRoot, p),
    text = fs.readFileSync(file, 'utf8')
  let cached = syntaxCache.get(file)
  if (!cached || cached.text !== text) {
    const ast = ts.createSourceFile(p, text, ts.ScriptTarget.Latest, true),
      bindings = new Map()
    for (const statement of ast.statements) {
      if (ts.isVariableStatement(statement))
        for (const decl of statement.declarationList.declarations) {
          if (
            ts.isIdentifier(decl.name) &&
            decl.initializer &&
            !ts.isArrowFunction(decl.initializer) &&
            !ts.isFunctionExpression(decl.initializer)
          )
            bindings.set(decl.name.text, statement)
        }
      if (
        ts.isImportDeclaration(statement) &&
        statement.importClause &&
        !statement.importClause.isTypeOnly
      ) {
        const clause = statement.importClause
        if (clause.name) bindings.set(clause.name.text, statement)
        const imports = clause.namedBindings
        if (imports && ts.isNamespaceImport(imports))
          bindings.set(imports.name.text, statement)
        if (imports && ts.isNamedImports(imports))
          for (const item of imports.elements)
            if (!item.isTypeOnly) bindings.set(item.name.text, statement)
      }
    }
    cached = { text, ast, bindings }
    syntaxCache.set(file, cached)
    if (syntaxCache.size > 32)
      syntaxCache.delete(syntaxCache.keys().next().value)
  }
  return cached
}
function moduleBindings(symbols, includeDocumentation = false) {
  const ts = require('typescript'),
    result = new Map()
  for (const symbol of symbols) {
    const cached = sourceSyntax(symbol.path)
    const { text } = cached
    const { ast, bindings } = cached,
      needed = new Set(),
      visited = new Set()
    function references(node, collect) {
      if (ts.isTypeNode(node)) return
      if (
        ts.isIdentifier(node) &&
        !(
          ts.isPropertyAccessExpression(node.parent) &&
          node.parent.name === node
        )
      )
        collect(node.text)
      ts.forEachChild(node, child => references(child, collect))
    }
    function add(name) {
      if (visited.has(name)) return
      visited.add(name)
      const statement = bindings.get(name)
      if (!statement) return
      needed.add(statement)
      references(statement, add)
    }
    function visit(node) {
      if (node.end < symbol.start || node.getFullStart() > symbol.end) return
      if (node.getStart(ast) >= symbol.start && node.end <= symbol.end) {
        references(node, add)
        return
      }
      ts.forEachChild(node, visit)
    }
    visit(ast)
    for (const statement of [...needed].sort((a, b) => a.pos - b.pos)) {
      const start_line =
          ast.getLineAndCharacterOfPosition(statement.getStart(ast)).line + 1,
        end_line = ast.getLineAndCharacterOfPosition(statement.end).line + 1
      const lines = text.split('\n')
      const doc = includeDocumentation
        ? leadingDocumentation(ast, text, statement, symbol.path)
        : null
      result.set(`${symbol.path}:${statement.pos}`, {
        path: symbol.path,
        start_line,
        end_line,
        ...(doc ? { documentation: doc.source } : {}),
        ...(includeDocumentation &&
        ts.isImportDeclaration(statement) &&
        !statement.moduleSpecifier.text.startsWith('.')
          ? {
              dependency: dependencyAvailability(
                statement.moduleSpecifier.text,
                symbol.path
              ),
            }
          : {}),
        source: lines
          .slice(start_line - 1, end_line)
          .map((line, i) => `${start_line + i}:${line}`)
          .join('\n'),
      })
    }
  }
  return [...result.values()]
}
function dependencyAvailability(specifier, from) {
  if (require('node:module').isBuiltin(specifier))
    return { module: specifier, node_resolution: 'builtin' }
  const packageName = specifier
    .split('/')
    .slice(0, specifier.startsWith('@') ? 2 : 1)
    .join('/')
  let dir = path.posix.dirname(from),
    declared
  for (;;) {
    const manifest = path.join(sourceRoot, dir, 'package.json')
    if (fs.existsSync(manifest)) {
      const data = JSON.parse(fs.readFileSync(manifest, 'utf8'))
      declared =
        data.dependencies?.[packageName] ??
        data.devDependencies?.[packageName] ??
        data.optionalDependencies?.[packageName]
      if (declared) break
    }
    if (dir === '.') break
    dir = path.posix.dirname(dir)
  }
  const base = { module: specifier, ...(declared ? { declared } : {}) }
  try {
    const resolved = require.resolve(specifier, {
      paths: [path.dirname(path.join(sourceRoot, from))],
    })
    if (!fs.existsSync(resolved))
      return { ...base, node_resolution: 'not_found' }
    const relative = path.relative(
      fs.realpathSync(sourceRoot),
      fs.realpathSync(resolved)
    )
    if (relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
      return { ...base, node_resolution: 'outside_snapshot' }
    return {
      ...base,
      node_resolution: 'snapshot',
      path: relative.split(path.sep).join('/'),
    }
  } catch (e) {
    if (
      e.code !== 'MODULE_NOT_FOUND' &&
      e.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED'
    )
      throw e
    return {
      ...base,
      node_resolution:
        e.code === 'MODULE_NOT_FOUND' ? 'not_found' : 'not_exported',
    }
  }
}

function declarationOwners(symbol) {
  const ts = require('typescript'),
    { ast, text } = sourceSyntax(symbol.path),
    result = []
  let target
  function walk(node) {
    if (node.end < symbol.start || node.getFullStart() > symbol.end) return
    if (
      ts.isFunctionLike(node) &&
      node.body &&
      node.getStart(ast) === symbol.start
    ) {
      target = node
      return
    }
    ts.forEachChild(node, walk)
  }
  walk(ast)
  for (
    let node = target?.parent;
    node && !ts.isSourceFile(node);
    node = node.parent
  ) {
    if (
      node.name &&
      (ts.isVariableDeclaration(node) ||
        ts.isClassDeclaration(node) ||
        ts.isFunctionDeclaration(node) ||
        ts.isPropertyAssignment(node))
    ) {
      const start_line =
        ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1
      result.push({
        path: symbol.path,
        start_line,
        end_line: start_line,
        source: `${start_line}:${text.split('\n')[start_line - 1]}`,
      })
    }
  }
  return result
}
function sourceValidation(paths) {
  const crypto = require('node:crypto'),
    mismatches = []
  let checked = 0
  for (const p of new Set(paths)) {
    const expected = db
      .prepare('SELECT sha256 FROM files WHERE path=?')
      .get(p)?.sha256
    try {
      const actual = crypto
        .createHash('sha256')
        .update(fs.readFileSync(path.join(sourceRoot, p)))
        .digest('hex')
      checked++
      if (!expected || actual !== expected) mismatches.push(p)
    } catch (e) {
      if (e.code !== 'ENOENT') throw e
      checked++
      mismatches.push(p)
    }
  }
  return {
    source_files_checked: checked,
    source_matches_index: checked ? mismatches.length === 0 : null,
    ...(mismatches.length ? { source_mismatches: mismatches.sort() } : {}),
  }
}
function scopeEvidence(
  graph,
  {
    direction = 'out',
    depth = 2,
    includeTests = false,
    budget_tokens = 3000,
    scope = '',
  }
) {
  if (budget_tokens < 512) return { omitted: true }
  const levels = new Map([[graph.root.id, 0]]),
    files = new Set(graph.nodes.map(n => n.path)),
    excluded = { tests: 0, anonymous_or_module: 0, other_targets: 0 },
    examples = []
  for (const edge of graph.edges) {
    const id = direction === 'in' ? edge.source : edge.target
    if (!levels.has(id)) levels.set(id, edge.hop)
  }
  let eligible = 0,
    total = 0,
    exampleCount = 0
  const field = direction === 'in' ? 'target' : 'source',
    other = direction === 'in' ? 'source' : 'target'
  const query = db.prepare(
    `SELECT c.line,c.col,cf.path,s.id,s.kind,s.test,s.line owner_line,s.file FROM calls c JOIN files cf ON cf.id=c.file LEFT JOIN symbols s ON s.id=c.${other} WHERE c.${field}=? ORDER BY cf.path,c.line,c.col`
  )
  for (const [id, hop] of levels) {
    if (hop >= depth) continue
    for (const row of query.all(id)) {
      if (scope && !row.path.startsWith(scope)) continue
      total++
      if (row.kind === 'function' && row.file && (!row.test || includeTests)) {
        eligible++
        continue
      }
      if (row.test && !includeTests) {
        excluded.tests++
        continue
      }
      if (row.kind === 'callback' || row.kind === 'module') {
        excluded.anonymous_or_module++
        exampleCount++
        const ownerSource = snippet({
          path: row.path,
          start_line: row.owner_line,
          end_line: row.owner_line,
        }).source
        const example = [
          row.path,
          row.line,
          row.kind,
          row.owner_line,
          ownerSource,
        ]
        if (
          examples.length < 6 &&
          Buffer.byteLength(JSON.stringify([...examples, example])) <=
            Math.min(1400, budget_tokens * 4 * 0.2)
        ) {
          examples.push(example)
          files.add(row.path)
        }
      } else excluded.other_targets++
    }
  }
  return {
    scope:
      'Indexed direct static calls between named project functions; nearest function owns nested calls. Runtime dispatch and callback data-flow are not inferred.',
    indexed_sites_considered: total,
    eligible_sites: eligible,
    excluded,
    excluded_owner_columns: [
      'path',
      'call_line',
      'owner_kind',
      'owner_definition_line',
      'owner_source',
    ],
    excluded_owners: examples,
    omitted_excluded_owners: exampleCount - examples.length,
    index_traversal_limited: graph.truncated,
    ...sourceValidation(files),
  }
}
function rankEvidence(args) {
  const root = resolve(args.name, args.path, args.symbol_id, args.line),
    limit = args.limit ?? 5,
    budget = args.budget_tokens ?? 3000
  const all = rank({ ...args, limit: 2147483647 }),
    rows = all.slice(0, limit).map(row => {
      const target = info.get(row.id),
        sites = db
          .prepare(
            'SELECT c.line,c.col,f.path FROM calls c JOIN files f ON f.id=c.file WHERE c.source=? AND c.target=? ORDER BY f.path,c.line,c.col'
          )
          .all(row.id, root.id)
      return {
        ...row,
        signature: snippet({
          path: row.path,
          start_line: row.line,
          end_line: row.line,
        }).source,
        sites: sites.map(s => ({
          path: s.path,
          line: s.line,
          col: s.col,
          source: snippet({
            path: s.path,
            start_line: Math.max(1, s.line - 1),
            end_line: s.line + 1,
          }).source,
        })),
        owners: declarationOwners({ ...target, path: row.path }),
      }
    })
  const coverage = scopeEvidence(
    {
      root: brief(root),
      nodes: [
        brief(root),
        ...rows.map(row => brief({ ...info.get(row.id), path: row.path })),
      ],
      edges: [],
      truncated: false,
    },
    {
      direction: 'in',
      depth: 1,
      scope: args.scope ?? 'src/',
      budget_tokens: budget,
    }
  )
  const result = {
    coverage,
    target: {
      ...brief(root),
      owners: declarationOwners(root),
      signature: snippet({
        path: root.path,
        start_line: root.line,
        end_line: root.line,
      }).source,
    },
    caller_scope: 'named production functions',
    scope: args.scope ?? 'src/',
    ranking_order: [
      'call-site count descending',
      'file path ascending (binary)',
      'definition line ascending',
    ],
    total_matching_callers: all.length,
    has_more_ranked_callers: all.length > limit,
    rows,
    omitted_evidence: 0,
    budget: budgetMetadata(budget),
  }
  const fits = () => Buffer.byteLength(JSON.stringify(result)) <= budget * 4
  for (let i = rows.length - 1; i >= 0 && !fits(); i--)
    for (const site of rows[i].sites) {
      delete site.source
      result.omitted_evidence++
    }
  for (let i = rows.length - 1; i >= 0 && !fits(); i--) {
    result.omitted_evidence += rows[i].owners.length
    rows[i].owners = []
  }
  while (!fits() && rows.length) {
    rows.pop()
    result.has_more_ranked_callers = true
    result.omitted_evidence++
  }
  updateBudget(result)
  return result
}
function leadingDocumentation(ast, text, node, p) {
  const ts = require('typescript'),
    ranges = ts.getLeadingCommentRanges(text, node.getFullStart()) || []
  if (!ranges.length) return null
  const start_line = ast.getLineAndCharacterOfPosition(ranges[0].pos).line + 1,
    end_line = ast.getLineAndCharacterOfPosition(ranges.at(-1).end).line + 1
  return {
    path: p,
    start_line,
    end_line,
    source: text
      .split('\n')
      .slice(start_line - 1, end_line)
      .map((s, i) => `${start_line + i}:${s}`)
      .join('\n'),
  }
}
function symbolDocumentation(symbol) {
  const ts = require('typescript'),
    { ast, text } = sourceSyntax(symbol.path)
  let target
  function walk(node) {
    if (node.end < symbol.start || node.getFullStart() > symbol.end) return
    if (
      ts.isFunctionLike(node) &&
      node.body &&
      node.getStart(ast) === symbol.start
    ) {
      target = node
      return
    }
    ts.forEachChild(node, walk)
  }
  walk(ast)
  if (!target) return null
  while (
    target.parent &&
    (ts.isVariableDeclaration(target.parent) ||
      ts.isVariableDeclarationList(target.parent) ||
      ts.isVariableStatement(target.parent))
  )
    target = target.parent
  return leadingDocumentation(ast, text, target, symbol.path)
}

// Consolidated navigation and architecture queries inspired by pedr0v/crux.
// Reuse our selectors, source cache and byte budgets; call edges retain their
// existing AST call-site semantics rather than treating references as calls.
function budgetMetadata(tokens) {
  if (!Number.isInteger(tokens) || tokens < 256 || tokens > 32000)
    throw Error('budget_tokens must be an integer from 256 to 32000')
  return {
    requested_tokens: tokens,
    max_utf8_bytes: tokens * 4,
    used_utf8_bytes: tokens * 4,
    estimated_tokens: tokens,
    method: 'UTF-8 bytes / 4; approximate tokens, enforced byte ceiling',
  }
}
function batch({
  selectors,
  operation = 'context',
  budget_tokens = 6000,
  ...args
}) {
  if (!Array.isArray(selectors) || !selectors.length || selectors.length > 8)
    throw Error('Provide one to eight selectors')
  if (!['context', 'calls', 'callers'].includes(operation))
    throw Error('batch operation must be context, calls or callers')
  const packet = {
    operation,
    results: [],
    omitted: [],
    budget: budgetMetadata(budget_tokens),
  }
  const perItem = Math.max(
    256,
    Math.floor((budget_tokens - 128) / selectors.length)
  )
  for (const [index, selector] of selectors.entries()) {
    let item
    try {
      const options = { ...args, ...selector, budget_tokens: perItem }
      item = {
        index,
        result:
          operation === 'callers'
            ? rankEvidence(options)
            : context({
                ...options,
                format: 'compact',
                explain_scope: true,
                include_documentation: operation === 'context',
              }),
      }
    } catch (e) {
      if (/metadata exceeds budget/.test(e.message)) {
        packet.omitted.push(index)
        continue
      }
      item = { index, error: e.message }
    }
    packet.results.push(item)
    // Leave space for omission indexes and the final budget counters.
    if (Buffer.byteLength(JSON.stringify(packet)) + 80 > budget_tokens * 4) {
      packet.results.pop()
      packet.omitted.push(index)
    }
  }
  updateBudget(packet)
  return packet
}
function outline({ path: p, limit = 100, offset = 0, budget_tokens = 3000 }) {
  if (!db.prepare('SELECT id FROM files WHERE path=?').get(p))
    throw Error('File not in index')
  if (
    !Number.isInteger(offset) ||
    offset < 0 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 500
  )
    throw Error('Invalid outline limit or offset')
  const ts = require('typescript'),
    { ast, text } = sourceSyntax(p),
    rows = []
  const indexed = db
    .prepare(
      "SELECT * FROM symbols WHERE file=(SELECT id FROM files WHERE path=?) AND kind NOT IN ('module','callback')"
    )
    .all(p)
  function visit(node, depth) {
    const declaration =
      node.name &&
      (ts.isFunctionDeclaration(node) ||
        ts.isClassDeclaration(node) ||
        ts.isInterfaceDeclaration(node) ||
        ts.isTypeAliasDeclaration(node) ||
        ts.isEnumDeclaration(node) ||
        ts.isEnumMember(node) ||
        ts.isModuleDeclaration(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isMethodSignature(node) ||
        ts.isPropertyDeclaration(node) ||
        ts.isPropertySignature(node) ||
        ts.isPropertyAssignment(node) ||
        ts.isGetAccessor(node) ||
        ts.isSetAccessor(node) ||
        ts.isVariableDeclaration(node))
    if (declaration) {
      const position = node.name.getStart(ast),
        loc = ast.getLineAndCharacterOfPosition(position)
      const identity = indexed.find(
        s => s.line === loc.line + 1 && s.col === loc.character + 1
      )
      const end =
        node.body?.getStart(ast) ?? node.initializer?.getStart(ast) ?? node.end
      const signature = text.slice(node.getStart(ast), end).trim()
      rows.push({
        name: node.name.getText(ast),
        kind: ts.SyntaxKind[node.kind],
        line: loc.line + 1,
        end_line: ast.getLineAndCharacterOfPosition(node.end).line + 1,
        depth,
        signature,
        ...(identity
          ? { symbol_id: identity.id, scip_symbol: identity.key }
          : {}),
      })
      depth++
    }
    ts.forEachChild(node, child => visit(child, depth))
  }
  visit(ast, 0)
  const file = db.prepare('SELECT sha256 FROM files WHERE path=?').get(p)
  const packet = {
    path: p,
    source_matches_index:
      require('node:crypto').createHash('sha256').update(text).digest('hex') ===
      file.sha256,
    total: rows.length,
    offset,
    rows: rows.slice(offset, offset + limit),
    omitted: 0,
    next_offset: null,
    budget: budgetMetadata(budget_tokens),
  }
  while (
    Buffer.byteLength(JSON.stringify(packet)) + 80 > budget_tokens * 4 &&
    packet.rows.length
  )
    packet.rows.pop()
  packet.omitted = Math.max(0, rows.length - offset - packet.rows.length)
  packet.next_offset =
    packet.omitted && packet.rows.length ? offset + packet.rows.length : null
  updateBudget(packet)
  return packet
}
function inScope(p, scope) {
  return !scope || p === scope || p.startsWith(scope.replace(/\/$/, '') + '/')
}
let architectureProjection
function architecture({
  scope,
  path: p,
  relation = 'both',
  includeTests = false,
  limit = 50,
  offset = 0,
  budget_tokens = 3000,
}) {
  const normalize = value =>
    path.posix
      .normalize(value || '.')
      .replace(/^\.\/?$/, '')
      .replace(/\/$/, '')
  if (
    scope !== undefined &&
    p !== undefined &&
    normalize(scope) !== normalize(p)
  )
    throw Error('Architecture path conflicts with scope')
  scope = normalize(scope ?? p)
  if (!['in', 'out', 'both'].includes(relation))
    throw Error('Invalid architecture relation')
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 500 ||
    !Number.isInteger(offset) ||
    offset < 0
  )
    throw Error('Invalid architecture limit or offset')
  if (!architectureProjection) {
    const edges = db
      .prepare(
        `SELECT f.path source,t.path target, count(*) references_count,
      MAX(COALESCE(s.test,0)) target_test FROM refs r JOIN files f ON f.id=r.file
      JOIN symbols s ON s.id=r.symbol JOIN files t ON t.id=s.file
      WHERE (r.role & 1)=0 AND r.file != s.file GROUP BY r.file,s.file
      ORDER BY references_count DESC,f.path,t.path`
      )
      .all()
    const diagnostics = db
      .prepare(
        `SELECT count(*) indexed_references,
      sum(CASE WHEN s.file IS NULL THEN 1 ELSE 0 END) unresolved_or_external_references
      FROM refs r LEFT JOIN symbols s ON s.id=r.symbol WHERE (r.role & 1)=0`
      )
      .get()
    architectureProjection = { edges, diagnostics }
  }
  const testPath = p =>
    /(?:\.test\.[cm]?tsx?$|(?:^|\/)(?:test|tests|testHelpers|__fixtures__)\/)/.test(
      p
    )
  const all = architectureProjection.edges.filter(
    e =>
      includeTests ||
      (!testPath(e.source) && !e.target_test && !testPath(e.target))
  )
  const selected = all.filter(e =>
    relation === 'out'
      ? inScope(e.source, scope)
      : relation === 'in'
        ? inScope(e.target, scope)
        : inScope(e.source, scope) || inScope(e.target, scope)
  )
  const packages = new Map()
  function owner(p) {
    if (packages.has(p)) return packages.get(p)
    let dir = path.posix.dirname(p),
      result = { root: '.', name: '<root>' }
    for (;;) {
      const manifest = path.join(sourceRoot, dir, 'package.json')
      if (fs.existsSync(manifest)) {
        const data = JSON.parse(fs.readFileSync(manifest, 'utf8'))
        result = { root: dir, name: data.name || dir }
        break
      }
      if (dir === '.') break
      dir = path.posix.dirname(dir)
    }
    packages.set(p, result)
    return result
  }
  const boundaries = new Map()
  for (const e of selected) {
    const source = owner(e.source),
      target = owner(e.target)
    if (source.root === target.root) continue
    const key = JSON.stringify([source.root, target.root])
    const row = boundaries.get(key) || {
      source,
      target,
      file_edges: 0,
      references: 0,
    }
    row.file_edges++
    row.references += e.references_count
    boundaries.set(key, row)
  }
  const cycles = stronglyConnected(all).filter(c =>
    c.some(p => inScope(p, scope))
  )
  const shown = selected
    .slice(offset, offset + limit)
    .map(({ source, target, references_count }) => {
      const sites = db
        .prepare(
          `SELECT DISTINCT r.line,r.col,s.name,s.line definition_line FROM refs r JOIN files f ON f.id=r.file
      JOIN symbols s ON s.id=r.symbol JOIN files t ON t.id=s.file
      WHERE f.path=? AND t.path=? AND (r.role & 1)=0 ORDER BY r.line,r.col LIMIT 2`
        )
        .all(source, target)
      return {
        source,
        target,
        references: references_count,
        witnesses: sites.map(s => ({
          line: s.line,
          col: s.col,
          symbol: s.name,
          definition_line: s.definition_line,
          source: snippet({
            path: source,
            start_line: s.line,
            end_line: s.line,
          }).source,
          definition: snippet({
            path: target,
            start_line: s.definition_line,
            end_line: s.definition_line,
          }).source,
        })),
      }
    })
  const scopeFiles = db
    .prepare('SELECT path FROM files')
    .all()
    .filter(f => inScope(f.path, scope))
    .map(f => f.path)
  const validation = sourceValidation([
    ...scopeFiles,
    ...selected.flatMap(e => [e.source, e.target]),
  ])
  const packet = {
    scope,
    relation,
    semantics:
      'Cross-file indexed symbol references, including type/import references; these are dependencies, not necessarily calls. Runtime dependencies absent from the index are not inferred.',
    source_validation: validation,
    witness_scope:
      'At most two indexed reference examples per returned edge; counts include all indexed references. Freshness covers indexed files in scope and all selected edge endpoints, not unindexed files or runtime dependencies.',
    diagnostics: architectureProjection.diagnostics,
    totals: {
      edges: selected.length,
      cycles: cycles.length,
      package_boundaries: boundaries.size,
    },
    edges: shown,
    cycles: cycles.slice(0, limit),
    package_boundaries: [...boundaries.values()].slice(0, limit),
    offset,
    omitted: {
      edges: 0,
      cycles: Math.max(0, cycles.length - limit),
      package_boundaries: Math.max(0, boundaries.size - limit),
      reference_witnesses: 0,
    },
    next_offset: null,
    budget: budgetMetadata(budget_tokens),
  }
  while (Buffer.byteLength(JSON.stringify(packet)) + 80 > budget_tokens * 4) {
    const witnessEdge = [...packet.edges]
      .reverse()
      .find(e => e.witnesses.length)
    if (packet.cycles.length) {
      packet.cycles.pop()
      packet.omitted.cycles++
    } else if (witnessEdge) {
      witnessEdge.witnesses.pop()
      packet.omitted.reference_witnesses++
    } else if (packet.package_boundaries.length) {
      packet.package_boundaries.pop()
      packet.omitted.package_boundaries++
    } else if (packet.edges.length) packet.edges.pop()
    else break
  }
  packet.omitted.edges = Math.max(
    0,
    selected.length - offset - packet.edges.length
  )
  packet.next_offset =
    packet.omitted.edges && packet.edges.length
      ? offset + packet.edges.length
      : null
  updateBudget(packet)
  return packet
}
function stronglyConnected(edges) {
  // Iterative Kosaraju avoids overflowing the JS stack on large repositories.
  const forward = new Map(),
    reverse = new Map()
  for (const { source, target } of edges) {
    if (!forward.has(source)) forward.set(source, [])
    if (!forward.has(target)) forward.set(target, [])
    if (!reverse.has(source)) reverse.set(source, [])
    if (!reverse.has(target)) reverse.set(target, [])
    forward.get(source).push(target)
    reverse.get(target).push(source)
  }
  const seen = new Set(),
    order = []
  for (const start of forward.keys()) {
    if (seen.has(start)) continue
    const stack = [[start, false]]
    while (stack.length) {
      const [node, done] = stack.pop()
      if (done) {
        order.push(node)
        continue
      }
      if (seen.has(node)) continue
      seen.add(node)
      stack.push([node, true])
      for (const next of forward.get(node))
        if (!seen.has(next)) stack.push([next, false])
    }
  }
  seen.clear()
  const cycles = []
  for (const start of order.reverse()) {
    if (seen.has(start)) continue
    const component = [],
      stack = [start]
    seen.add(start)
    while (stack.length) {
      const node = stack.pop()
      component.push(node)
      for (const next of reverse.get(node))
        if (!seen.has(next)) {
          seen.add(next)
          stack.push(next)
        }
    }
    if (component.length > 1) cycles.push(component.sort())
  }
  return cycles.sort((a, b) => a[0].localeCompare(b[0]))
}
function provenance({ verify_source = false } = {}) {
  const { checkGraph } = require('./prepare.cjs')
  return checkGraph({ db, sourceRoot, verifySource: verify_source })
}

// Wire compaction changes representation only. Retrieval, scope, source and
// omission accounting stay owned by the existing query implementations.
function wirePacket(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  const packet = { ...value }
  if (packet.results)
    packet.results = packet.results.map(row => ({
      ...row,
      ...(row.result ? { result: wirePacket(row.result) } : {}),
    }))
  if (packet.coverage && !packet.coverage.omitted)
    packet.coverage = {
      ...packet.coverage,
      scope:
        'Indexed named calls; nearest owner; no runtime/callback data-flow inference.',
    }
  if (packet.coverage?.excluded_owners?.length === 0) {
    delete packet.coverage.excluded_owners
    delete packet.coverage.excluded_owner_columns
    if (!packet.coverage.omitted_excluded_owners)
      delete packet.coverage.omitted_excluded_owners
  }
  if (packet.omitted && !Array.isArray(packet.omitted)) {
    const nonzero = Object.fromEntries(
      Object.entries(packet.omitted).filter(([, n]) => n !== 0)
    )
    packet.omitted = Object.keys(nonzero).length ? nonzero : 0
  }
  function sourceLines(excerpt) {
    if (!excerpt || typeof excerpt.source !== 'string') return excerpt
    const compact = { ...excerpt }
    delete compact.start_line
    delete compact.end_line
    if (compact.omitted_lines === 0) delete compact.omitted_lines
    return compact
  }
  if (packet.definition) packet.definition = sourceLines(packet.definition)
  for (const key of ['bindings', 'related_source', 'documentation'])
    if (packet[key]) packet[key] = packet[key].map(sourceLines)
  if (packet.target?.owners)
    packet.target = {
      ...packet.target,
      owners: packet.target.owners.map(sourceLines),
    }
  if (packet.rows)
    packet.rows = packet.rows.map(row =>
      row.owners ? { ...row, owners: row.owners.map(sourceLines) } : row
    )
  if (packet.edges?.length === 0) delete packet.edge_columns
  if (packet.target?.owners?.length === 0) delete packet.target.owners
  if (packet.rows)
    packet.rows = packet.rows.map(row => {
      if (row.owners?.length !== 0) return row
      const compact = { ...row }
      delete compact.owners
      return compact
    })
  if (packet.ranking_order)
    packet.ranking_order =
      'call-site count desc, path asc (binary), definition line asc'
  if (packet.budget) {
    packet.budget = {
      max: packet.budget.max_utf8_bytes ?? packet.budget.max,
      used: 0,
    }
    for (let i = 0; i < 8; i++) {
      const bytes = Buffer.byteLength(JSON.stringify(packet))
      if (packet.budget.used === bytes) break
      packet.budget.used = bytes
    }
    if (packet.budget.used > packet.budget.max)
      throw Error('Packet exceeds byte budget')
  }
  return packet
}

module.exports = {
  db,
  search,
  resolve,
  trace,
  rank,
  hubs,
  snippet,
  context,
  rankEvidence,
  batch,
  outline,
  architecture,
  provenance,
  wirePacket,
}
