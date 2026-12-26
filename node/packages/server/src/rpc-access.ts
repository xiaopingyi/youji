import manifest from '../../../../contracts/rpc-manifest.json'

const READ_ONLY_POST_METHODS = new Set([
  'knowledge.search.create',
  'settings.model-candidates.fetch',
  'settings.mcp-servers.discover',
])

const methodByRpc = new Map(manifest.methods.map((entry) => [entry.rpc, entry]))

/** RPC is writable unless its contract explicitly maps to a read-only HTTP operation. */
export function rpcRequiresWrite(method: string): boolean {
  const entry = methodByRpc.get(method)
  if (!entry) return true
  if (entry.http.method === 'GET' || entry.http.method === 'HEAD' || entry.http.method === 'OPTIONS') {
    return false
  }
  return !READ_ONLY_POST_METHODS.has(method)
}
