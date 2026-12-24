#!/usr/bin/env node
/**
 * Rebuild the market index by scanning the npm registry.
 *
 * This is the automation that used to be a manual step in the fleet repo. It
 * needs no cross-repository token and no knowledge of the fleet: everything the
 * index needs is published on npm. A plugin that has been released simply
 * appears on the next scan.
 *
 * Facts come from these places, all public:
 *   - the registry packument   → versions, publish times, engines
 *   - the published tarball    → package.json icon, keywords, repository
 *   - the published locale/*   → card title and description (en + zh)
 *   - the npm downloads API    → weekly and monthly download counts
 *   - the GitHub REST API      → stargazers for the source repository
 *
 * Popularity metrics are written to stats.json; the two headline numbers are
 * also attached as market sort keys so the native market can sort by them.
 *
 * Anything a package does not ship falls back to its npm metadata, so a plugin
 * that has never been released is simply absent rather than broken.
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { METRIC_SORT_KEYS, collectMetrics, withMetricLabels, withMetrics } from './lib/metrics.mjs'

const REGISTRY = process.env.NPM_REGISTRY ?? 'https://registry.npmjs.org'
const SCOPE = process.env.PLUGIN_SCOPE ?? '@skillre'
const PREFIX = process.env.PACKAGE_PREFIX ?? '@skillre/dsh-plugin-'
const INDEX_URL = process.env.INDEX_URL ?? 'https://skillre.github.io/dsh-plugin-market/index.json'
const OUTPUT = process.env.OUTPUT_DIR ?? '.'

/** Marketplace presentation, keyed by package name. Unknown packages get defaults. */
const PRESENTATION = {
  '@skillre/dsh-plugin-travel-planner': { category: 'productivity', labels: ['host', 'client'] },
  '@skillre/dsh-plugin-exam': { category: 'productivity', labels: ['host', 'client'] },
  '@skillre/dsh-plugin-tavily-firecrawl': { category: 'integration', labels: ['host', 'search'] },
  '@skillre/dsh-plugin-skills-manager': { category: 'productivity', labels: ['host', 'client', 'dev'] },
  '@skillre/dsh-plugin-pomodoro': { category: 'productivity', labels: ['host', 'client'] },
  '@skillre/dsh-plugin-image-studio': { category: 'ui', labels: ['host', 'client'] },
  '@skillre/dsh-plugin-sticky-wall': { category: 'productivity', labels: ['host', 'client', 'knowledge'] },
  '@skillre/dsh-plugin-work-dashboard': { category: 'data', labels: ['host', 'client', 'ops'] },
  '@skillre/dsh-plugin-agnes-studio': { category: 'ui', labels: ['host', 'client', 'media'] },
  '@skillre/dsh-plugin-keynote-mcp': { category: 'productivity', labels: ['host'] },
  '@skillre/dsh-plugin-team-ops-workbench': { category: 'productivity', labels: ['host', 'client'] },
  '@skillre/dsh-plugin-media-collection-board': { category: 'data', labels: ['host', 'client', 'media', 'knowledge'] },
  '@skillre/dsh-plugin-mind-map': { category: 'ui', labels: ['host', 'client', 'knowledge'] },
  '@skillre/dsh-plugin-pen-mcp': { category: 'integration', labels: ['composition', 'dev'] },
}

const CATEGORIES = {
  productivity: { title: { en: 'Productivity', zh: '效率' } },
  data: { title: { en: 'Data & Documents', zh: '数据与文档' } },
  integration: { title: { en: 'Integrations', zh: '集成' } },
  ui: { title: { en: 'UI & Visualization', zh: '界面与可视化' } },
}

const LABELS = {
  host: { title: { en: 'Host', zh: 'Host' } },
  client: { title: { en: 'Client', zh: 'Client' } },
  composition: { title: { en: 'Composition', zh: '组合' } },
  media: { title: { en: 'Media', zh: '媒体与素材' } },
  knowledge: { title: { en: 'Knowledge', zh: '知识管理' } },
  dev: { title: { en: 'Developer & design', zh: '开发与设计' } },
  search: { title: { en: 'Search & web', zh: '联网检索' } },
  ops: { title: { en: 'Operations', zh: '运营看板' } },
}

async function fetchJson(url) {
  const response = await fetch(url, { headers: { accept: 'application/json' } })
  if (!response.ok) throw new Error(`${url} → ${response.status}`)
  return response.json()
}

/** Discover every published package in the scope. */
/**
 * Every published package in the scope.
 *
 * This reads the owner's package list, NOT the search endpoint. Search is served
 * from a separate index that lags the registry by minutes to hours, so a package
 * published today can be missing from it — `@skillre/dsh-plugin-pen-mcp` was
 * invisible to `/-/v1/search` for over an hour while `/-/user/skillre/package`
 * already listed it. A discovery step that silently skips fresh releases is
 * worse than no discovery at all.
 */
async function discoverPackages() {
  const owner = PREFIX.replace(/^@/, '').split('/')[0]
  const body = await fetchJson(`${REGISTRY}/-/user/${encodeURIComponent(owner)}/package`)
  if (body === null || typeof body !== 'object') {
    throw new Error(`the registry returned no package list for ${owner}`)
  }
  return Object.keys(body)
    .filter((name) => name.startsWith(PREFIX))
    .sort()
}

/** Versions of one package that a consumer can actually install. */
async function publishedVersions(name) {
  const packument = await fetchJson(`${REGISTRY}/${encodeURIComponent(name).replace('%40', '@')}`)
  const versions = []
  for (const [version, metadata] of Object.entries(packument.versions ?? {})) {
    if (metadata.deprecated !== undefined) continue
    const timestamp = packument.time?.[version]
    if (timestamp === undefined) continue
    versions.push({
      version,
      publishTimestamp: Math.floor(new Date(timestamp).getTime() / 1000),
      source: { type: 'npm' },
      engines: typeof metadata.engines?.dsh === 'string' ? { dsh: metadata.engines.dsh } : {},
    })
  }
  versions.sort((left, right) => right.publishTimestamp - left.publishTimestamp)
  return { versions, latest: packument['dist-tags']?.latest }
}

/**
 * Read card facts from the published tarball. Falls back to npm metadata when a
 * package ships no locale files.
 */
async function readCardFacts(name, version, packument) {
  const metadata = packument.versions?.[version] ?? {}
  const facts = {
    title: { en: metadata.name ?? name },
    description: { en: metadata.description ?? '' },
    keywords: Array.isArray(metadata.keywords) ? metadata.keywords : [],
    repository: typeof metadata.repository?.url === 'string' ? metadata.repository.url.replace(/^git\+/, '').replace(/\.git$/, '') : undefined,
    homepage: typeof metadata.homepage === 'string' ? metadata.homepage : undefined,
    iconSvg: undefined,
  }

  const tarballUrl = metadata.dist?.tarball
  if (typeof tarballUrl === 'string') {
    try {
      const response = await fetch(tarballUrl)
      if (response.ok) {
        const { execFile } = await import('node:child_process')
        const { promisify } = await import('node:util')
        const { mkdtemp, rm, readdir } = await import('node:fs/promises')
        const { tmpdir } = await import('node:os')
        const run = promisify(execFile)
        const directory = await mkdtemp(join(tmpdir(), 'market-'))
        try {
          const archive = join(directory, 'package.tgz')
          await writeFile(archive, Buffer.from(await response.arrayBuffer()))
          await run('tar', ['-xzf', archive, '-C', directory])
          const root = join(directory, 'package')
          const readLocale = async (language) => {
            try {
              return JSON.parse(await readFile(join(root, 'locale', `${language}.json`), 'utf8'))
            } catch {
              return undefined
            }
          }
          const english = (await readLocale('en'))?.meta
          const chinese = (await readLocale('zh'))?.meta
          if (typeof english?.title === 'string') facts.title = { en: english.title }
          if (typeof chinese?.title === 'string') facts.title.zh = chinese.title
          if (typeof english?.description === 'string') facts.description = { en: english.description }
          if (typeof chinese?.description === 'string') facts.description.zh = chinese.description
          try {
            const icon = await readFile(join(root, metadata.icon ?? 'icon.svg'))
            // A published placeholder means the package never got its real mark.
            // Keep whatever icon the index already has instead of downgrading it.
            facts.iconSvg = icon.toString('utf8').includes('Fleet placeholder artwork') ? undefined : icon
          } catch {
            facts.iconSvg = undefined
          }
        } finally {
          await rm(directory, { recursive: true, force: true })
        }
      }
    } catch (error) {
      console.error(`  ${name}: could not read the tarball (${error.message}); using npm metadata only`)
    }
  }
  return facts
}

async function main() {
  console.log(`scanning ${PREFIX} on ${REGISTRY}`)
  const names = (await discoverPackages()).sort()
  console.log(`found ${names.length} package(s)`)

  const plugins = []
  const icons = new Map()

  for (const name of names) {
    const packument = await fetchJson(`${REGISTRY}/${name.replace('@', '%40')}`)
    const latest = packument['dist-tags']?.latest
    if (latest === undefined) {
      console.log(`  skip ${name}: no latest tag`)
      continue
    }
    const { versions } = await publishedVersions(name)
    if (versions.length === 0) {
      console.log(`  skip ${name}: no installable version`)
      continue
    }
    const facts = await readCardFacts(name, latest, packument)
    const presentation = PRESENTATION[name] ?? { category: 'productivity', labels: [] }
    const slug = name.replace(PREFIX, '')

    if (facts.iconSvg !== undefined) {
      const extension = facts.iconSvg.subarray(0, 4).toString('ascii').startsWith('<svg') ? '.svg' : '.png'
      icons.set(`${slug}${extension}`, facts.iconSvg)
      facts.iconPath = `${slug}${extension}`
    } else {
      // Reuse the icon already hosted, so a package that never replaced its
      // placeholder does not lose a good icon on the next scan.
      for (const extension of ['.svg', '.png', '.webp', '.jpg']) {
        try {
          await readFile(join(OUTPUT, 'icons', `${slug}${extension}`))
          facts.iconPath = `${slug}${extension}`
          break
        } catch {
          // try the next extension
        }
      }
    }

    plugins.push({
      name,
      title: facts.title,
      description: facts.description,
      ...(facts.iconPath === undefined ? {} : { icon: facts.iconPath }),
      author: 'skillre',
      ...(facts.homepage === undefined ? {} : { homepage: facts.homepage }),
      ...(facts.repository === undefined ? {} : { repository: { url: facts.repository } }),
      metadata: {
        category: presentation.category,
        keywords: facts.keywords,
        labels: presentation.labels,
        sortKeys: {},
      },
      versions,
    })
    console.log(`  ${name} ${latest} (${versions.length} version(s))`)
  }

  let previousStats
  try {
    previousStats = JSON.parse(await readFile(join(OUTPUT, 'stats.json'), 'utf8'))
  } catch (error) {
    // The first run has no snapshot to fall back to; any other failure is worth
    // reporting but still must not stop the index from being rebuilt.
    if (error.code !== 'ENOENT') console.warn(`could not read the previous stats.json (${error.message}); starting without a cache`)
  }

  console.log('collecting npm downloads and GitHub stars')
  const stats = await collectMetrics({
    plugins,
    previous: previousStats,
    token: process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN ?? '',
  })
  const indexPlugins = withMetrics(plugins, stats)
  const metricLabels = withMetricLabels(indexPlugins, stats)
  console.log(`attached ${Object.keys(metricLabels.labels).length} metric label(s)`)

  const index = {
    format: 1,
    title: { en: 'Skillre DSH Plugins', zh: 'Skillre DSH 插件' },
    description: {
      en: 'Independent DSH plugin bundles for host tools, client UI and data workflows, maintained by skillre.',
      zh: '由 skillre 独立维护的 DSH 插件包：Host 工具、Client 界面与数据工作流。',
    },
    metadata: {
      categories: CATEGORIES,
      labels: { ...LABELS, ...metricLabels.labels },
      sortKeys: METRIC_SORT_KEYS,
    },
    plugins: metricLabels.plugins.map(({ icon, ...entry }) =>
      icon === undefined ? entry : { ...entry, icon: new URL(`icons/${icon}`, INDEX_URL).href },
    ),
  }

  await mkdir(join(OUTPUT, 'icons'), { recursive: true })
  await writeFile(join(OUTPUT, 'index.json'), `${JSON.stringify(index, null, 2)}\n`)
  await writeFile(join(OUTPUT, 'stats.json'), `${JSON.stringify(stats, null, 2)}\n`)
  for (const [file, bytes] of icons) await writeFile(join(OUTPUT, 'icons', file), bytes)

  const digest = createHash('sha256').update(JSON.stringify(index)).digest('hex').slice(0, 12)
  const measured = Object.values(stats.packages)
  const downloads = measured.filter((entry) => typeof entry.npm.weeklyDownloads === 'number').length
  const stars = measured.filter((entry) => typeof entry.github.stars === 'number').length
  console.log(`wrote stats.json: ${downloads}/${plugins.length} download snapshot(s), ${stars}/${plugins.length} star snapshot(s)`)
  console.log(`wrote index.json: ${plugins.length} plugin(s), ${icons.size} icon(s), ${digest}`)
}

await main()
