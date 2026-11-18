#!/usr/bin/env node
import { performance } from 'node:perf_hooks'
import { retrieve } from '../packages/core-knowledge/src/retrieval.ts'

const documents = Array.from({ length: 200 }, (_, index) => ({
  id: `doc-${index}`,
  title: `文档 ${index}`,
  content: `磁盘 日志 服务 systemd 第 ${index} 篇\n${'填充内容 '.repeat(400)}`,
}))

const samples = []
for (let round = 0; round < 20; round += 1) {
  const started = performance.now()
  await retrieve({ documents, query: '磁盘 日志', topK: 5, maxDocuments: 50, maxChunks: 300 })
  samples.push(performance.now() - started)
}
samples.sort((a, b) => a - b)
const p95 = samples[Math.floor(samples.length * 0.95) - 1] ?? samples.at(-1)
console.log(
  JSON.stringify({
    documents: documents.length,
    rounds: samples.length,
    p50_ms: Number(samples[Math.floor(samples.length / 2)].toFixed(2)),
    p95_ms: Number(p95.toFixed(2)),
    max_ms: Number(samples.at(-1).toFixed(2)),
  }),
)
