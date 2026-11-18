export interface KnowledgeDocument {
  id: string
  title?: string | null
  content: string
  projectAlias?: string | null
  archived?: boolean
}

export interface KnowledgeChunk {
  documentId: string
  index: number
  text: string
  embedding?: number[]
}

export interface SearchHit {
  documentId: string
  chunkIndex: number
  text: string
  score: number
  keywordScore: number
  vectorScore: number
  source: 'keyword' | 'vector' | 'hybrid'
}

export type EmbedFn = (texts: string[]) => Promise<number[][]>
