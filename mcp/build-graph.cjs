const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { DatabaseSync } = require('node:sqlite')
const { scip } = require('tsx/cjs/api').require('../src/scip.ts', __filename)
const ts = require('typescript')
function buildGraph({ sourceRoot: root, indexPath, outputPath, provenance }) {
  const db = new DatabaseSync(outputPath)
  try {
    db.exec(`PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA temp_store=MEMORY;
CREATE TABLE files(id INTEGER PRIMARY KEY,path TEXT UNIQUE,sha256 TEXT,lines INTEGER);
CREATE TABLE symbols(id INTEGER PRIMARY KEY,key TEXT UNIQUE,name TEXT DEFAULT '',file INTEGER,line INTEGER,col INTEGER,end_line INTEGER,start INTEGER,end INTEGER,kind TEXT DEFAULT 'unknown',test INTEGER DEFAULT 0);
CREATE TABLE refs(symbol INTEGER,file INTEGER,line INTEGER,col INTEGER,role INTEGER);
CREATE TABLE calls(source INTEGER,target INTEGER,file INTEGER,line INTEGER,col INTEGER);
CREATE TABLE imports(source INTEGER,target TEXT);
CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT); BEGIN;`)
    const insFile = db.prepare('INSERT INTO files VALUES(?,?,?,?)')
    const insSym = db.prepare('INSERT INTO symbols(id,key) VALUES(?,?)')
    const def = db.prepare(
      'UPDATE symbols SET name=?,file=?,line=?,col=?,end_line=?,start=?,end=?,kind=?,test=? WHERE id=?'
    )
    const insRef = db.prepare('INSERT INTO refs VALUES(?,?,?,?,?)')
    const insCall = db.prepare('INSERT INTO calls VALUES(?,?,?,?,?)')
    const insImport = db.prepare('INSERT INTO imports VALUES(?,?)')
    const symbols = new Map()
    let sid = 0,
      fid = 0,
      occurrences = 0,
      calls = 0,
      unresolved = 0,
      invalidRanges = 0
    const intern = key => {
      let id = symbols.get(key)
      if (id === undefined) {
        id = ++sid
        symbols.set(key, id)
        insSym.run(id, key)
      }
      return id
    }
    const testPath = p =>
      /(?:\.test\.[cm]?tsx?$|(?:^|\/)(?:test|tests|testHelpers|__fixtures__)\/)/.test(
        p
      )
    const range = r => (r.length === 3 ? [r[0], r[1], r[0], r[2]] : r)

    const buffer = fs.readFileSync(indexPath)
    let at = 0
    function v() {
      let x = 0,
        s = 0,
        c
      do {
        if (at >= buffer.length || s > 49) throw Error('Invalid SCIP varint')
        c = buffer[at++]
        x += (c & 127) * 2 ** s
        s += 7
      } while (c & 128)
      return x
    }
    const started = Date.now()
    while (at < buffer.length) {
      const tag = v(),
        wire = tag & 7
      if (!tag) throw Error('Invalid SCIP field tag')
      if (wire === 0) {
        v()
        continue
      }
      if (wire === 1) {
        at += 8
        if (at > buffer.length) throw Error('Truncated index')
        continue
      }
      if (wire === 5) {
        at += 4
        if (at > buffer.length) throw Error('Truncated index')
        continue
      }
      if (wire !== 2) throw Error('Invalid SCIP wire type')
      const len = v(),
        start = at
      at += len
      if (at > buffer.length) throw Error('Truncated index')
      if (tag !== 18) continue
      const doc = scip.Document.deserializeBinary(buffer.subarray(start, at))
      const p = doc.relative_path
      if (
        p.split(/[\\/]/).includes('..') ||
        path.isAbsolute(p) ||
        p.includes('\\')
      )
        throw Error('Unsafe SCIP document path')
      if (!fs.existsSync(path.join(root, p)))
        throw Error('Indexed source file missing: ' + p)
      if (
        fs.realpathSync(path.join(root, p)) !==
        path.join(fs.realpathSync(root), p)
      )
        throw Error('Symlinked index source is not supported: ' + p)
      const text = fs.readFileSync(path.join(root, p), 'utf8')

      const source = ts.createSourceFile(p, text, ts.ScriptTarget.Latest, true)
      const lineStarts = source.getLineStarts()
      const file = ++fid,
        isTest = Number(testPath(p))
      insFile.run(
        file,
        p,
        crypto.createHash('sha256').update(text).digest('hex'),
        lineStarts.length
      )
      const local = s => (s.startsWith('local ') ? p + '::' + s : s)
      const byStart = new Map(),
        definitions = []
      const offset = (line, col) =>
        line < lineStarts.length ? lineStarts[line] + col : -1
      for (const o of doc.occurrences) {
        const r = range(o.range),
          pos = offset(r[0], r[1])
        if (pos < 0 || r[2] >= lineStarts.length) {
          invalidRanges++
          continue
        }
        const id = intern(local(o.symbol))
        occurrences++
        const value = { id, o, r, pos }
        if (!byStart.has(pos)) byStart.set(pos, [])
        byStart.get(pos).push(value)
        insRef.run(id, file, r[0] + 1, r[1] + 1, o.symbol_roles)
        if (o.symbol_roles & 1) definitions.push(value)
      }
      for (const d of definitions) {
        const er = d.o.enclosing_range.length ? range(d.o.enclosing_range) : d.r
        const name = text.slice(d.pos, offset(d.r[2], d.r[3]))
        const validName = /^(?:[\p{L}_$][\p{L}\p{N}_$]*|['"].*['"])$/u.test(
          name
        )
        if (!validName) {
          invalidRanges++
          continue
        }
        def.run(
          name,
          file,
          d.r[0] + 1,
          d.r[1] + 1,
          er[2] + 1,
          offset(er[0], er[1]),
          offset(er[2], er[3]),
          'definition',
          isTest,
          d.id
        )
      }
      const top = intern('file:' + p)
      def.run(
        '<module>',
        file,
        1,
        1,
        lineStarts.length,
        0,
        text.length,
        'module',
        isTest,
        top
      )
      function nameNode(node) {
        if (
          node.name &&
          (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))
        )
          return node.name
        if (
          (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
          ts.isVariableDeclaration(node.parent) &&
          ts.isIdentifier(node.parent.name)
        )
          return node.parent.name
        if (
          (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
          ts.isPropertyAssignment(node.parent)
        )
          return node.parent.name
        return null
      }
      function walk(node, owner) {
        if (ts.isFunctionLike(node) && node.body) {
          const n = nameNode(node),
            pos = n?.getStart(source)
          const candidates = pos === undefined ? [] : byStart.get(pos) || []
          const found = candidates.find(x => x.o.symbol_roles & 1)
          const id =
            found?.id || intern(`anonymous:${p}:${node.getStart(source)}`)
          const loc = source.getLineAndCharacterOfPosition(
            n ? n.getStart(source) : node.getStart(source)
          )
          def.run(
            n ? n.getText(source) : `<callback@${loc.line + 1}>`,
            file,
            loc.line + 1,
            loc.character + 1,
            source.getLineAndCharacterOfPosition(node.end).line + 1,
            node.getStart(source),
            node.end,
            n ? 'function' : 'callback',
            isTest,
            id
          )
          owner = id
        }
        if (
          ts.isImportDeclaration(node) &&
          ts.isStringLiteral(node.moduleSpecifier)
        )
          insImport.run(file, node.moduleSpecifier.text)
        if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
          let callee = node.expression
          while (
            ts.isParenthesizedExpression(callee) ||
            ts.isNonNullExpression(callee)
          )
            callee = callee.expression
          if (ts.isPropertyAccessExpression(callee)) callee = callee.name
          if (ts.isIdentifier(callee)) {
            const found = byStart.get(callee.getStart(source)) || []
            const targets = [
              ...new Set(
                found.filter(x => !(x.o.symbol_roles & 1)).map(x => x.id)
              ),
            ]
            const loc = source.getLineAndCharacterOfPosition(
              callee.getStart(source)
            )
            for (const target of targets) {
              insCall.run(owner, target, file, loc.line + 1, loc.character + 1)
              calls++
            }
            if (!targets.length) unresolved++
          } else unresolved++
        }
        ts.forEachChild(node, child => walk(child, owner))
      }
      walk(source, top)
    }
    db.exec(`COMMIT; CREATE INDEX symbols_name ON symbols(name); CREATE INDEX symbols_file ON symbols(file);
CREATE INDEX refs_file ON refs(file); CREATE INDEX refs_symbol ON refs(symbol); CREATE INDEX calls_target ON calls(target); CREATE INDEX calls_source ON calls(source); CREATE INDEX calls_file ON calls(file); ANALYZE;`)
    const meta = {
      files: fid,
      symbols: sid,
      occurrences,
      calls,
      unresolvedCalls: unresolved,
      missingFiles: 0,
      invalidRanges,
      elapsedMs: Date.now() - started,
      root,
      indexPath,
      compiler: ts.version,
      limitations: [
        'Static calls resolved with SCIP identity and TypeScript syntax; no runtime dispatch or callback data-flow inference.',
      ],
    }
    db.prepare('INSERT INTO meta VALUES(?,?)').run(
      'build',
      JSON.stringify(meta)
    )
    if (!fid || !sid)
      throw Error('SCIP index has no source documents or symbols')
    if (provenance)
      db.prepare('INSERT INTO meta VALUES(?,?)').run(
        'provenance',
        JSON.stringify(provenance)
      )
    return meta
  } finally {
    db.close()
  }
}
module.exports = { buildGraph }
