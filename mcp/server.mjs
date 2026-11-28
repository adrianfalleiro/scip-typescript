import fs from 'node:fs'
import { URL } from 'node:url'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import q from './query.cjs'
const { version } = JSON.parse(
  fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')
)
const server = new McpServer(
  { name: 'scip-graph', version },
  {
    instructions:
      'Optional tools. Relevant complete hash-matching sections suffice for indexed facts; reread only needed missing/stale/truncated evidence. Edges already apply owner/test/callback filters; enclosing source can contain excluded calls. context supplies constants/imports/docs and Node dependency resolution; do not repeat the same failed lookup. Known selectors need no search.',
  }
)
const path = z.string().optional()
const limit = z.number().int().min(1).max(500).optional()
const direction = z.enum(['in', 'out']).optional()
const depth = z.number().int().min(1).max(5).optional()
const scope = z.string().optional()
const selector = {
  name: z.string().optional(),
  path,
  line: z.number().int().positive().optional(),
  symbol_id: z
    .union([z.number().int().positive(), z.string().min(1)])
    .optional(),
}
const navigationSchema = {
  selectors: z.array(z.object(selector)).min(1).max(8).optional(),
  operation: z.enum(['calls', 'callers', 'context']).optional(),
  relation: z.enum(['in', 'out', 'both']).optional(),
  offset: z.number().int().min(0).optional(),
  verify_source: z.boolean().optional(),
}
function register(tool, description, inputSchema, fn) {
  server.registerTool(
    tool,
    {
      description,
      inputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async args => {
      const started = performance.now()
      let result,
        isError = false
      try {
        result = fn(args)
      } catch (e) {
        result = { error: e.message }
        isError = true
      }
      const text = JSON.stringify(q.wirePacket(result))
      if (process.env.SCIP_LOG)
        fs.appendFileSync(
          process.env.SCIP_LOG,
          JSON.stringify({
            tool,
            args,
            isError,
            elapsedMs: performance.now() - started,
            resultBytes: Buffer.byteLength(text),
          }) + '\n'
        )
      return { content: [{ type: 'text', text }], isError }
    }
  )
}
register(
  'inspect_symbol',
  'calls=multi-hop caller/callee paths (direction=in/out); callers=direct ranking (limit=top-k); context=source/helpers/bindings/docs; batch<=8 selectors, shared budget; architecture=reference dependencies/packages/cycles; outline=declarations; status=provenance; hubs=distinct-caller ranking. Select name/path, path/line or symbol_id. scope: caller prefix, hub target prefix, architecture file/directory (path alias). Defaults: direction=out, depth=2; architecture uses relation. budget.used/max are UTF-8 bytes (~4 bytes/token).',
  {
    action: z.enum([
      'calls',
      'callers',
      'context',
      'find',
      'read',
      'hubs',
      'batch',
      'outline',
      'architecture',
      'status',
    ]),
    ...selector,
    ...navigationSchema,
    direction,
    depth,
    limit,
    scope,
    includeTests: z.boolean().optional(),
    budget_tokens: z.number().int().min(256).max(32000).optional(),
    start_line: z.number().int().positive().optional(),
    end_line: z.number().int().positive().optional(),
  },
  args => {
    switch (args.action) {
      case 'calls':
        return q.context({ ...args, format: 'compact', explain_scope: true })
      case 'callers':
        return q.rankEvidence(args)
      case 'context':
        return q.context({
          ...args,
          format: 'compact',
          explain_scope: true,
          include_documentation: true,
        })
      case 'find':
        return q.search(args)
      case 'read':
        if (!args.path) throw Error('read requires path')
        return q.snippet(args)
      case 'hubs':
        return q.hubs(args)
      case 'batch':
        return q.batch(args)
      case 'outline':
        if (!args.path) throw Error('outline requires path')
        return q.outline(args)
      case 'architecture':
        return q.architecture(args)
      case 'status':
        return q.provenance(args)
    }
  }
)
await server.connect(new StdioServerTransport())
