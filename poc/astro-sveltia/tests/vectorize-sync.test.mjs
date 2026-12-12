import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'

import {
  extractEmbeddingData,
  probeVoyageDocument,
  syncVectorize,
  validateCorpus,
  validateDeletePlan,
} from '../scripts/sync-vectorize.mjs'

const PRODUCTION_INDEX = 'aceserver-wiki-search-bge-m3-1024-production-v1'
const embedding = Array.from({ length: 1024 }, () => 0.01)
const temporaryRoots = []

after(async () => {
  await Promise.all(
    temporaryRoots.map((directory) =>
      rm(directory, { force: true, recursive: true }),
    ),
  )
})

test('Workers AI embeddingの件数、shape、1024次元を検証する', () => {
  assert.deepEqual(
    extractEmbeddingData(
      { data: [embedding], shape: [1, 1024], pooling: 'cls' },
      1,
    ),
    [embedding],
  )
  assert.throws(() => extractEmbeddingData({ data: [[0.1]] }, 1), /1024/u)
})

test('15記事のcorpusを検証し、dry-runはcredentialを要求しない', async () => {
  const corpus = createCorpus()
  validateCorpus(corpus)
  const corpusFile = await writeCorpus(corpus)

  const result = await syncVectorize({
    corpusFile,
    dryRun: true,
    indexName: PRODUCTION_INDEX,
    fetchImpl() {
      throw new Error('network must not be called')
    },
    logger: silentLogger,
  })

  assert.equal(result.dryRun, true)
  assert.equal(result.sources, 15)
  assert.equal(result.vectors, 15)
})

test('定期照合は一致と同件数の差を区別し、索引欠落でも読み取りだけ行う', async () => {
  const ids = createCorpus().chunks.map(({ id }) => id)
  const version = createHash('sha256').update([...ids].sort().join('\n')).digest('hex').slice(0, 20)
  const options = {
    accountId: 'account',
    apiToken: 'token',
    indexName: PRODUCTION_INDEX,
    confirmProduction: PRODUCTION_INDEX,
    checkVersion: version,
  }
  for (const [remoteIds, current] of [
    [ids, true],
    [[...ids.slice(1), 'v1-' + 'f'.repeat(48)], false],
  ]) {
    const calls = []
    const fetchImpl = async (input, init = {}) => {
      assert.equal(init.method ?? 'GET', 'GET')
      const url = new URL(input)
      calls.push(url)
      if (url.pathname.endsWith(PRODUCTION_INDEX)) {
        return cloudflareResponse({ config: { dimensions: 1024, metric: 'cosine' } })
      }
      assert.match(url.pathname, /\/list$/u)
      const second = url.searchParams.get('cursor') === 'next'
      const page = second ? remoteIds.slice(8) : remoteIds.slice(0, 8)
      return cloudflareResponse({
        vectors: page.map((id) => ({ id })),
        count: page.length,
        totalCount: remoteIds.length,
        isTruncated: !second,
        ...(!second ? { nextCursor: 'next' } : {}),
      })
    }
    assert.deepEqual(await syncVectorize({ ...options, fetchImpl }), { current })
    assert.equal(calls.length, 3)
  }
  const missing = await syncVectorize({
    ...options,
    fetchImpl: async (_input, init = {}) => {
      assert.equal(init.method ?? 'GET', 'GET')
      return new Response('{}', { status: 404 })
    },
  })
  assert.deepEqual(missing, { current: false })
})

test('定期照合のスキップ条件は手動復旧に適用せず、公開状態を再確認する', async () => {
  const workflow = await readFile(new URL('../../../.github/workflows/sync-vectorize.yml', import.meta.url), 'utf8')
  assert.match(workflow, /id: probe\s+if: github\.event_name == 'schedule'/u)
  assert.match(workflow, /--confirm-production "\$index" --check-version "\$CORPUS_VERSION"/u)
  assert.match(workflow, /--print-current-with-version[\s\S]*"\$BUILT_COMMIT \$CORPUS_VERSION"/u)
  assert.match(workflow, /name: Build deployed site corpus\s+if: steps\.probe\.outputs\.needs_build != 'false'/u)
})

test('検索本文を含むmetadataのUTF-8上限超過を拒否する', () => {
  const corpus = createCorpus()
  const [chunk] = corpus.chunks
  chunk.metadata.extra = '文'.repeat(3000)
  chunk.text = '本'.repeat(600)

  assert.throws(
    () => validateCorpus(corpus),
    /Vectorize metadata with content exceeds 10240 UTF-8 bytes/u,
  )
})

test('同期先indexをWiki productionだけに制限する', async () => {
  const corpusFile = await writeCorpus(createCorpus())

  await assert.rejects(
    syncVectorize({
      corpusFile,
      dryRun: true,
      indexName: 'untrusted-index',
      logger: silentLogger,
    }),
    /must be one of/u,
  )
})

test('live Production同期は明示confirmをnetwork前に要求する', async () => {
  const corpusFile = await writeCorpus(createCorpus())
  let networkCalls = 0

  await assert.rejects(
    syncVectorize({
      accountId: 'account',
      apiToken: 'token',
      indexName: PRODUCTION_INDEX,
      corpusFile,
      fetchImpl() {
        networkCalls += 1
        throw new Error('network must not be called')
      },
      logger: silentLogger,
    }),
    /--confirm-production aceserver-wiki-search-bge-m3-1024-production-v1/u,
  )
  assert.equal(networkCalls, 0)
})

test('20%を超える削除を明示overrideなしでは拒否する', () => {
  assert.throws(
    () =>
      validateDeletePlan({
        currentCount: 20,
        deleteCount: 5,
        allowLargeDelete: false,
      }),
    /--allow-large-delete/u,
  )
  assert.doesNotThrow(() =>
    validateDeletePlan({
      currentCount: 20,
      deleteCount: 5,
      allowLargeDelete: true,
    }),
  )
})

test('既存indexとの差分だけをembedding・upsert・deleteする', async () => {
  const corpus = createCorpus()
  const corpusFile = await writeCorpus(corpus)
  const newChunk = corpus.chunks.at(-1)
  const staleId = managedId(99)
  let existingIds = [...corpus.chunks.slice(0, -1).map(({ id }) => id), staleId]
  const calls = []

  const fetchImpl = async (input, init = {}) => {
    const url = String(input)
    calls.push({ url, method: init.method || 'GET' })

    if (url.endsWith(`/vectorize/v2/indexes/${PRODUCTION_INDEX}`)) {
      return cloudflareResponse({
        name: PRODUCTION_INDEX,
        config: { dimensions: 1024, metric: 'cosine' },
      })
    }
    if (url.includes('/list?')) {
      return cloudflareResponse({
        vectors: existingIds.map((id) => ({ id })),
        count: existingIds.length,
        totalCount: existingIds.length,
        isTruncated: false,
      })
    }
    if (url.endsWith('/ai/run/@cf/baai/bge-m3')) {
      assert.equal(
        new Headers(init.headers).get('Authorization'),
        'Bearer token',
      )
      assert.deepEqual(JSON.parse(init.body), {
        text: [newChunk.text],
        truncate_inputs: false,
      })
      return cloudflareResponse({
        data: [embedding],
        shape: [1, 1024],
        pooling: 'cls',
      })
    }
    if (url.endsWith('/upsert')) {
      const ndjson = await init.body.get('vectors').text()
      const vector = JSON.parse(ndjson.trim())
      assert.equal(vector.id, newChunk.id)
      assert.equal(vector.values.length, 1024)
      assert.deepEqual(vector.metadata, {
        ...newChunk.metadata,
        content: newChunk.text,
      })
      existingIds = [...existingIds, vector.id]
      return cloudflareResponse({ mutationId: 'mutation-upsert' })
    }
    if (url.endsWith('/delete_by_ids')) {
      assert.deepEqual(JSON.parse(init.body), { ids: [staleId] })
      existingIds = existingIds.filter((id) => id !== staleId)
      return cloudflareResponse({ mutationId: 'mutation-delete' })
    }
    if (url.endsWith('/info')) {
      return cloudflareResponse({
        processedUpToMutation: 'mutation-delete',
      })
    }
    if (url.endsWith('/query')) {
      return cloudflareResponse({
        matches: [{ id: newChunk.id, score: 1 }],
      })
    }

    throw new Error(`Unexpected request: ${url}`)
  }

  const result = await syncVectorize({
    accountId: 'account',
    apiToken: 'token',
    indexName: PRODUCTION_INDEX,
    confirmProduction: PRODUCTION_INDEX,
    corpusFile,
    fetchImpl,
    logger: silentLogger,
  })

  assert.equal(result.upserted, 1)
  assert.equal(result.deleted, 1)
  assert.equal(result.mutationId, 'mutation-delete')
  assert.equal(result.verified, true)
  assert.equal(result.queryVerified, true)
  assert.equal(
    calls.filter(({ url }) => url.endsWith('/ai/run/@cf/baai/bge-m3')).length,
    1,
  )
})

test('管理外IDが現存するindexをmutation前に拒否する', async () => {
  const corpusFile = await writeCorpus(createCorpus())
  let mutated = false

  const fetchImpl = async (input, init = {}) => {
    const url = String(input)
    if (url.endsWith(`/vectorize/v2/indexes/${PRODUCTION_INDEX}`)) {
      return cloudflareResponse({
        config: { dimensions: 1024, metric: 'cosine' },
      })
    }
    if (url.includes('/list?')) {
      return cloudflareResponse({
        vectors: [{ id: 'legacy-vector' }],
        count: 1,
        totalCount: 1,
        isTruncated: false,
      })
    }
    mutated = true
    throw new Error(`Unexpected request: ${url}`)
  }

  await assert.rejects(
    syncVectorize({
      accountId: 'account',
      apiToken: 'token',
      indexName: PRODUCTION_INDEX,
      confirmProduction: PRODUCTION_INDEX,
      corpusFile,
      fetchImpl,
      logger: silentLogger,
    }),
    /unmanaged vector IDs/u,
  )
  assert.equal(mutated, false)
})

test('Vectorize一覧をcursorで最後まで列挙して件数を照合する', async () => {
  const corpus = createCorpus()
  const corpusFile = await writeCorpus(corpus)
  let listCalls = 0

  const fetchImpl = async (input, init = {}) => {
    const url = String(input)
    if (url.endsWith(`/vectorize/v2/indexes/${PRODUCTION_INDEX}`)) {
      return cloudflareResponse({
        config: { dimensions: 1024, metric: 'cosine' },
      })
    }
    if (url.includes('/list?')) {
      listCalls += 1
      const cursor = new URL(url).searchParams.get('cursor')
      if (!cursor) {
        assert.equal(cursor, null)
        return cloudflareResponse({
          vectors: corpus.chunks.slice(0, 8).map(({ id }) => ({ id })),
          count: 8,
          totalCount: corpus.vectorCount,
          isTruncated: true,
          nextCursor: 'page-2',
        })
      }

      assert.equal(cursor, 'page-2')
      return cloudflareResponse({
        vectors: corpus.chunks.slice(8).map(({ id }) => ({ id })),
        count: corpus.vectorCount - 8,
        totalCount: corpus.vectorCount,
        isTruncated: false,
      })
    }
    if (url.endsWith('/ai/run/@cf/baai/bge-m3')) {
      assert.deepEqual(JSON.parse(init.body), {
        text: [corpus.chunks[0].text],
        truncate_inputs: false,
      })
      return cloudflareResponse({
        data: [embedding],
        shape: [1, 1024],
        pooling: 'cls',
      })
    }
    if (url.endsWith('/query')) {
      return cloudflareResponse({
        matches: [{ id: corpus.chunks[0].id, score: 1 }],
      })
    }
    throw new Error(`Unexpected request: ${url}`)
  }

  const result = await syncVectorize({
    accountId: 'account',
    apiToken: 'token',
    indexName: PRODUCTION_INDEX,
    confirmProduction: PRODUCTION_INDEX,
    corpusFile,
    fetchImpl,
    logger: silentLogger,
  })

  assert.equal(listCalls, 4)
  assert.equal(result.existing, corpus.vectorCount)
  assert.equal(result.upserted, 0)
  assert.equal(result.deleted, 0)
  assert.equal(result.verified, true)
  assert.equal(result.queryVerified, true)
})

test('Vectorize一覧の欠損や不整合をmutation前に拒否する', async () => {
  const corpusFile = await writeCorpus(createCorpus())
  const invalidResults = [
    null,
    {
      vectors: [],
      count: 0,
      totalCount: 0,
    },
    {
      vectors: [{ id: managedId(0) }],
      count: 2,
      totalCount: 2,
      isTruncated: false,
    },
    {
      vectors: [{ id: managedId(0) }],
      count: 1,
      totalCount: 2,
      isTruncated: true,
    },
    {
      vectors: [{ id: managedId(0) }],
      count: 1,
      totalCount: 2,
      isTruncated: false,
    },
  ]

  for (const invalidResult of invalidResults) {
    let mutated = false
    const fetchImpl = async (input) => {
      const url = String(input)
      if (url.endsWith(`/vectorize/v2/indexes/${PRODUCTION_INDEX}`)) {
        return cloudflareResponse({
          config: { dimensions: 1024, metric: 'cosine' },
        })
      }
      if (url.includes('/list?')) {
        return cloudflareResponse(invalidResult)
      }
      mutated = true
      throw new Error(`Unexpected request: ${url}`)
    }

    await assert.rejects(
      syncVectorize({
        accountId: 'account',
        apiToken: 'token',
        indexName: PRODUCTION_INDEX,
        confirmProduction: PRODUCTION_INDEX,
        corpusFile,
        fetchImpl,
        logger: silentLogger,
      }),
      /invalid list response/u,
    )
    assert.equal(mutated, false)
  }
})

test('Voyage候補だけへ文書embeddingを同期し契約とキー欠落を検証する', async () => {
  const corpus = createCorpus()
  const corpusFile = await writeCorpus(corpus)
  const indexName = 'aceserver-wiki-search-voyage-4-lite-1024-production-v1'
  const existing = corpus.chunks.slice(0, -1).map(({ id }) => id)
  let calls = 0
  const fetchImpl = async (input, init = {}) => {
    const url = String(input)
    if (url.endsWith(`/vectorize/v2/indexes/${indexName}`)) return cloudflareResponse({ config: { dimensions: 1024, metric: 'cosine' } })
    if (url.includes('/list?')) return cloudflareResponse({ vectors: existing.map((id) => ({ id })), count: existing.length, totalCount: existing.length, isTruncated: false })
    if (url === 'https://ai.mongodb.com/v1/embeddings') {
      calls += 1
      assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer synthetic-key')
      assert.deepEqual(JSON.parse(init.body), { model: 'voyage-4-lite', input: [corpus.chunks.at(-1).text], input_type: 'document', output_dimension: 1024, output_dtype: 'float', truncation: false })
      return Response.json({ model: 'voyage-4-lite', data: [{ index: 0, embedding }] })
    }
    if (url.endsWith('/upsert')) {
      const vector = JSON.parse((await init.body.get('vectors').text()).trim())
      assert.equal(vector.id, corpus.chunks.at(-1).id)
      assert.equal(vector.namespace, 'ja')
      assert.deepEqual(vector.metadata, { ...corpus.chunks.at(-1).metadata, content: corpus.chunks.at(-1).text })
      return cloudflareResponse({ mutationId: 'test-mutation' })
    }
    throw new Error('unexpected request')
  }
  await assert.rejects(syncVectorize({ accountId: 'account', apiToken: 'token', indexName, confirmProduction: indexName, corpusFile, voyageApiKey: '', fetchImpl: () => { assert.fail('network must not run') }, logger: silentLogger }), /VOYAGE_API_KEY/u)
  const result = await syncVectorize({ accountId: 'account', apiToken: 'token', indexName, confirmProduction: indexName, corpusFile, voyageApiKey: 'synthetic-key', fetchImpl, waitForMutations: false, logger: silentLogger })
  assert.equal(result.upserted, 1)
  assert.equal(calls, 1)
})

test('Voyage応答が不正なら候補索引を変更しない', async () => {
  const corpus = createCorpus()
  const corpusFile = await writeCorpus(corpus)
  const indexName = 'aceserver-wiki-search-voyage-4-lite-1024-production-v1'
  const existing = corpus.chunks.slice(0, -1).map(({ id }) => id)
  for (const payload of [
    { model: 'other', data: [{ index: 0, embedding }] },
    { model: 'voyage-4-lite', data: [] },
    { model: 'voyage-4-lite', data: [{ index: 1, embedding }] },
    { model: 'voyage-4-lite', data: [{ index: 0, embedding: [1] }] },
    { model: 'voyage-4-lite', data: [{ index: 0, embedding: [...embedding.slice(1), null] }] },
  ]) {
    let mutated = false
    await assert.rejects(syncVectorize({ accountId: 'account', apiToken: 'token', indexName, confirmProduction: indexName, corpusFile, voyageApiKey: 'synthetic-key', waitForMutations: false, logger: silentLogger,
      fetchImpl: async (input) => {
        const url = String(input)
        if (url.endsWith(`/vectorize/v2/indexes/${indexName}`)) return cloudflareResponse({ config: { dimensions: 1024, metric: 'cosine' } })
        if (url.includes('/list?')) return cloudflareResponse({ vectors: existing.map((id) => ({ id })), count: existing.length, totalCount: existing.length, isTruncated: false })
        if (url === 'https://ai.mongodb.com/v1/embeddings') return Response.json(payload)
        mutated = true
        throw new Error('unexpected mutation')
      },
    }))
    assert.equal(mutated, false)
  }
})

function createCorpus() {
  const chunks = Array.from({ length: 15 }, (_, index) => ({
    id: managedId(index),
    namespace: 'ja',
    text: `記事${index}の検索本文`,
    metadata: {
      url: `/article/article-${index}/`,
      title: `記事${index}`,
      section: `見出し${index}`,
      excerpt: `記事${index}の概要`,
      category: 'テスト',
      locale: 'ja',
    },
  }))

  return {
    schemaVersion: 1,
    version: 'a'.repeat(20),
    embedding: {
      model: '@cf/baai/bge-m3',
      dimensions: 1024,
      metric: 'cosine',
    },
    chunking: {
      targetCharacters: 850,
      maximumCharacters: 1200,
      overlapCharacters: 120,
    },
    sourceCount: 15,
    vectorCount: chunks.length,
    localeCounts: { ja: chunks.length },
    chunks,
  }
}

function managedId(index) {
  return `v1-${index.toString(16).padStart(48, '0')}`
}

async function writeCorpus(corpus) {
  const root = await mkdtemp(join(tmpdir(), 'aceserver-vectorize-'))
  temporaryRoots.push(root)
  const corpusFile = join(root, 'corpus.json')
  await writeFile(corpusFile, JSON.stringify(corpus), 'utf8')
  return corpusFile
}

function cloudflareResponse(result, status = 200) {
  return Response.json(
    {
      success: status >= 200 && status < 300,
      result,
      errors: [],
      messages: [],
    },
    { status },
  )
}

const silentLogger = { log() {} }

test('合成文書probeはwriterと同じVoyage契約を使い不正応答を拒否する', async () => {
  let request
  const fetchImpl = async (url, init) => {
    request = { url, body: JSON.parse(init.body), redirect: init.redirect }
    return Response.json({ model: 'voyage-4-lite', data: [{ index: 0, embedding: Array(1024).fill(0.1) }] })
  }
  assert.deepEqual(await probeVoyageDocument({ voyageApiKey: 'synthetic', fetchImpl }), { model: 'voyage-4-lite', dimensions: 1024 })
  assert.equal(request.url, 'https://ai.mongodb.com/v1/embeddings')
  assert.equal(request.redirect, 'error')
  assert.deepEqual(request.body, { model: 'voyage-4-lite', input: ['これは検索用の合成文書です。'], input_type: 'document', output_dimension: 1024, output_dtype: 'float', truncation: false })
  await assert.rejects(probeVoyageDocument({ voyageApiKey: '', fetchImpl }), /VOYAGE_API_KEY/u)
  for (const response of [
    { model: 'wrong', data: [{ index: 0, embedding: Array(1024).fill(0.1) }] },
    { model: 'voyage-4-lite', data: [{ index: 1, embedding: Array(1024).fill(0.1) }] },
    { model: 'voyage-4-lite', data: [{ index: 0, embedding: [0.1] }] },
    { model: 'voyage-4-lite', data: [{ index: 0, embedding: Array(1024).fill(null) }] },
  ]) await assert.rejects(probeVoyageDocument({ voyageApiKey: 'synthetic', fetchImpl: async () => Response.json(response) }))
})
