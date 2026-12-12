import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const rollbackWorkflowUrl = new URL(
  '../.github/workflows/cms-rollback.yml',
  import.meta.url,
)
const vectorizeWorkflowUrl = new URL(
  '../.github/workflows/sync-vectorize.yml',
  import.meta.url,
)
const vitestConfigUrl = new URL(
  '../poc/astro-sveltia/vitest.config.ts',
  import.meta.url,
)
const wranglerConfigUrl = new URL(
  '../poc/astro-sveltia/wrangler.jsonc',
  import.meta.url,
)

function getStepBlock(workflow, name) {
  const lines = workflow.split(/\r?\n/u)
  const start = lines.findIndex((line) => line === `      - name: ${name}`)

  assert.notEqual(start, -1, `Workflow step not found: ${name}`)

  let end = lines.length
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index].startsWith('      - name: ')) {
      end = index
      break
    }
  }

  return lines.slice(start, end).join('\n')
}

test('CMS rollback always checks out main before pushing to main', async () => {
  const workflow = await readFile(rollbackWorkflowUrl, 'utf8')
  const checkoutStep = getStepBlock(workflow, 'Checkout main with history')
  const buildStep = getStepBlock(workflow, 'Build and validate rollback')
  const pushStep = getStepBlock(workflow, 'Push validated rollback')

  assert.match(checkoutStep, /^ {10}ref: main$/mu)
  assert.match(checkoutStep, /^ {10}fetch-depth: 0$/mu)
  assert.match(buildStep, /^\s+run: npm run build$/mu)
  assert.match(pushStep, /^\s+git push origin HEAD:main$/mu)
  assert.ok(
    workflow.indexOf('      - name: Build and validate rollback') <
      workflow.indexOf('      - name: Push validated rollback'),
  )
  assert.doesNotMatch(workflow, /git push[^\n]*--force/u)
})

test('Vectorize credential is used only by the protected-main production sync', async () => {
  const workflow = await readFile(vectorizeWorkflowUrl, 'utf8')
  const protectedCheckout = getStepBlock(
    workflow,
    'Check out protected main tooling',
  )
  const productionResolve = getStepBlock(
    workflow,
    'Resolve deployed site commit',
  )
  const productionProbe = getStepBlock(
    workflow,
    'Check if the published corpus already matches the active indexes',
  )
  const productionSync = getStepBlock(
    workflow,
    'Sync production Vectorize index',
  )

  assert.doesNotMatch(workflow, /pull_request(?:_target)?:/u)
  assert.match(protectedCheckout, /^ {10}ref: refs\/heads\/main$/mu)
  assert.match(protectedCheckout, /^ {10}persist-credentials: false$/mu)
  assert.equal(workflow.match(/^ {10}ref: refs\/heads\/main$/gmu)?.length, 1)
  assert.equal(workflow.match(/^ {10}fetch-depth: 0$/gmu)?.length, 1)
  assert.equal(
    workflow.match(/^ {10}persist-credentials: false$/gmu)?.length,
    3,
  )
  assert.doesNotMatch(workflow, /persist-credentials: true/u)
  assert.match(
    productionResolve,
    /protected_main_commit="\$\(git -C tooling rev-parse HEAD\)"/u,
  )
  assert.match(productionResolve, /"\$site_commit" "\$protected_main_commit"/u)
  assert.doesNotMatch(workflow, /git -C tooling fetch/u)
  assert.doesNotMatch(workflow, /refs\/remotes\/origin\/main/u)
  assert.match(
    productionSync,
    /secrets\.CLOUDFLARE_WIKI_SEARCH_PRODUCTION_API_TOKEN/u,
  )
  assert.match(productionProbe, /if: github\.event_name == 'schedule'/u)
  assert.match(
    productionProbe,
    /secrets\.CLOUDFLARE_WIKI_SEARCH_PRODUCTION_API_TOKEN[\s\S]*--check-version "\$CORPUS_VERSION"/u,
  )
  assert.doesNotMatch(workflow, /CLOUDFLARE_WIKI_SEARCH_PREVIEW_API_TOKEN/u)
  assert.equal(
    workflow.match(/CLOUDFLARE_WIKI_SEARCH_PRODUCTION_API_TOKEN/gmu)?.length,
    4,
  )
  assert.doesNotMatch(workflow, /secrets\.OPENAI_API_KEY/u)
  assert.doesNotMatch(workflow, /aceserver-wiki-search-bge-m3-1024-preview/u)
  assert.match(
    productionSync,
    /VECTORIZE_INDEX_NAME: aceserver-wiki-search-bge-m3-1024-production-v1/u,
  )
  assert.match(
    productionSync,
    /--confirm-production aceserver-wiki-search-bge-m3-1024-production-v1/u,
  )
  assert.doesNotMatch(workflow, /--allow-large-delete/u)
  assert.match(
    workflow,
    /https:\/\/asv-wiki\.acecore\.net\/\.well-known\/aceserver-wiki-build\.json/u,
  )
  assert.ok(
    workflow.indexOf('      - name: Confirm the built commit is still public') <
      workflow.indexOf('      - name: Sync production Vectorize index'),
  )
  assert.doesNotMatch(workflow, /git push/u)
})

test('Vitest never opens remote AI or Vectorize binding sessions', async () => {
  const config = await readFile(vitestConfigUrl, 'utf8')

  assert.match(config, /cloudflareTest\(\{\s+remoteBindings: false,/u)
  assert.doesNotMatch(config, /remoteBindings:\s*true/u)
})

test('Preview has no Vectorize binding while converged production search remains enabled', async () => {
  const config = await readFile(wranglerConfigUrl, 'utf8')

  assert.match(
    config,
    /"index_name": "aceserver-wiki-search-voyage-4-lite-1024-production-v1"/u,
  )
  assert.doesNotMatch(config, /aceserver-wiki-search-bge-m3-1024-preview/u)
  assert.equal(config.match(/"SEARCH_ENABLED": "false"/gu)?.length, 1)
  assert.equal(config.match(/"SEARCH_ENABLED": "true"/gu)?.length, 1)
  assert.equal(config.match(/"ALPHA_CHAT_ENABLED": "false"/gu)?.length, 1)
  assert.equal(config.match(/"ALPHA_CHAT_ENABLED": "true"/gu)?.length, 1)
})


test('Voyage同期は明示的に有効化しBGE同期は別に停止できる', async () => {
  const workflow = await readFile(vectorizeWorkflowUrl, 'utf8')
  assert.match(workflow, /name: Sync production Vectorize index\s+if: vars\.WIKI_BGE_SYNC_ENABLED != 'false'/u)
  assert.match(workflow, /name: Sync Voyage candidate Vectorize index\s+if: vars\.WIKI_VOYAGE_SYNC_ENABLED == 'true'/u)
  assert.match(workflow, /VOYAGE_API_KEY: \$\{\{ secrets\.VOYAGE_API_KEY \}\}/u)
  assert.match(workflow, /--confirm-production aceserver-wiki-search-voyage-4-lite-1024-production-v1/u)
  assert.ok(workflow.indexOf('Confirm Voyage corpus is still public') < workflow.indexOf('Sync Voyage candidate Vectorize index'))
  assert.ok(workflow.indexOf('Sync Voyage candidate Vectorize index') < workflow.indexOf('Confirm synced Voyage corpus is still public'))
})

test('手動Voyage probeはmain限定で同期や索引変更を起動しない', async () => {
  const workflow = await readFile(new URL('../.github/workflows/sync-vectorize.yml', import.meta.url), 'utf8')
  const sync = workflow.slice(workflow.indexOf('  sync-production:'), workflow.indexOf('  probe-voyage-document:'))
  const probe = workflow.slice(workflow.indexOf('  probe-voyage-document:'))
  assert.match(workflow, /voyage_probe:[\s\S]*?type: boolean\s+default: false/u)
  assert.match(sync, /!\(github\.event_name == 'workflow_dispatch' && inputs\.voyage_probe == true\)/u)
  assert.match(probe, /github\.ref == 'refs\/heads\/main'[\s\S]*?github\.event_name == 'workflow_dispatch'[\s\S]*?inputs\.voyage_probe == true/u)
  assert.match(probe, /name: cloudflare-wiki-search-production/u)
  assert.match(probe, /vars\.WIKI_VOYAGE_SYNC_ENABLED/u)
  assert.match(probe, /secrets\.VOYAGE_API_KEY/u)
  assert.match(probe, /\$VOYAGE_ENABLED.*!=.*true/u)
  assert.match(probe, /\$\{VOYAGE_API_KEY:-\}/u)
  assert.doesNotMatch(probe, /CLOUDFLARE_API_TOKEN|sync-vectorize\.mjs|sync-portal-vectorize\.mjs/u)
})
