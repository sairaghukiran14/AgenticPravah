// Knowledge-base tools for agents. They search only the signed-in account's collections, and only
// the ones the agent node allows (permissions.knowledge: collection names or ids, comma-separated;
// "*" = all; empty = none). Embedding and reranking usage is charged to the run.
import { formatSources } from './rag.js';
import { PermissionError } from './tools.js';

const allowedCollections = (perm) => String(perm || '').split(',').map((s) => s.trim()).filter(Boolean);

export function addRagTools(registry) {
  registry.set('knowledge_search', {
    name: 'knowledge_search',
    risk: 'read',
    description: 'Search the knowledge base (documents uploaded to Pravah) with hybrid semantic + keyword search and reranking. Returns numbered passages [S1]… to cite in your answer.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to look for, in natural language' },
        collection: { type: 'string', description: 'Optional: one collection name to search; default all collections this agent may use' },
        k: { type: 'integer', description: 'How many passages (1-10, default 5)' },
      },
      required: ['query'],
    },
    async run({ query, collection, k }, ctx) {
      const rag = ctx.services?.rag;
      if (!rag) throw new Error('The knowledge base is not available on this server');
      const allowed = allowedCollections(ctx.permissions?.knowledge);
      if (!allowed.length) throw new PermissionError('This agent may not search any collection (set "Collections it may search")');
      let wanted = allowed;
      if (collection) {
        if (!allowed.includes('*') && !allowed.includes(String(collection))) throw new PermissionError(`Not allowed to search collection "${collection}"`);
        wanted = [String(collection)];
      }
      const result = await rag.search(String(query || ''), { collections: wanted, k: Math.min(10, Number(k) || 5), charge: ctx.charge });
      ctx.emit?.('rag.retrieve', {
        query: String(query).slice(0, 300), via: 'tool', ms: result.ms,
        sources: result.sources.map(({ ref, title, heading, score, documentId }) => ({ ref, title, heading, score, documentId })),
      });
      return formatSources(result);
    },
  });

  registry.set('knowledge_collections', {
    name: 'knowledge_collections',
    risk: 'read',
    description: 'List the knowledge-base collections this agent may search, with document counts.',
    input_schema: { type: 'object', properties: {} },
    async run(_input, ctx) {
      const rag = ctx.services?.rag;
      if (!rag) throw new Error('The knowledge base is not available on this server');
      const allowed = allowedCollections(ctx.permissions?.knowledge);
      const all = await rag.collections();
      const visible = all.filter((c) => allowed.includes('*') || allowed.includes(c.name) || allowed.includes(c.id));
      return visible.length ? visible.map((c) => `${c.name} — ${c.documentCount} documents${c.description ? `: ${c.description}` : ''}`).join('\n') : '(no collections this agent may search)';
    },
  });
}
