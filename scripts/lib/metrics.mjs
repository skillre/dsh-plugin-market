/**
 * Collect popularity metrics for market entries.
 *
 * Metrics are gathered at build time and published separately in stats.json so
 * the DSH index (format 1) keeps its validated shape. The two headline numbers
 * are also exposed as legal market sort keys, which lets the native market sort
 * by them without a client change.
 *
 * Nothing here throws for an individual package: a failed lookup reuses the
 * last successful snapshot (marked stale) or records null. A missing metric is
 * never turned into zero.
 */

export const METRIC_SORT_KEYS = {
  'npm-weekly-downloads': { title: { en: 'Weekly downloads', zh: '周下载量' }, order: 'desc' },
  'github-stars': { title: { en: 'GitHub stars', zh: 'GitHub Stars' }, order: 'desc' },
}

/**
 * Dynamic labels carry the numbers on the native market card. Label ids that
 * start with this prefix are generated from stats and are not part of the
 * hand-curated taxonomy, so consumers such as the static page hide them.
 */
export const METRIC_LABEL_PREFIX = 'metric:'

const NUMBER_FORMAT = new Intl.NumberFormat('en-US')
const NPM_DOWNLOADS = 'https://api.npmjs.org/downloads/point'
const GITHUB_API = 'https://api.github.com'
const REQUEST_TIMEOUT_MS = 20_000

/** Parse an npm repository URL (or shorthand) into a github.com `owner/repo`. */
export function parseGitHubRepository(value) {
  if (typeof value !== 'string') return null
  let text = value.trim()
  if (text.startsWith('git+')) text = text.slice(4)
  if (text.startsWith('git@github.com:')) text = `https://github.com/${text.slice('git@github.com:'.length)}`
  let url
  try {
    url = new URL(text)
  } catch {
    return null
  }
  if (!['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol)) return null
  if (url.hostname.toLowerCase() !== 'github.com') return null
  const segments = url.pathname.replace(/\.git$/i, '').split('/').filter(Boolean)
  if (segments.length < 2) return null
  return `${segments[0]}/${segments[1]}`
}

async function requestJson(url, { headers = {}, fetchImpl = globalThis.fetch, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
  const response = await fetchImpl(url, {
    headers: { accept: 'application/json', ...headers },
    signal: timeoutMs === 0 ? undefined : AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${new URL(url).host}`)
  return response.json()
}

function fetchNpmPeriod(name, period, fetchImpl) {
  return requestJson(`${NPM_DOWNLOADS}/${period}/${encodeURIComponent(name)}`, { fetchImpl })
}

async function collectNpm(name, fetchImpl) {
  const [week, month] = await Promise.all([
    fetchNpmPeriod(name, 'last-week', fetchImpl),
    fetchNpmPeriod(name, 'last-month', fetchImpl),
  ])
  for (const [period, payload] of [['week', week], ['month', month]]) {
    if (typeof payload?.downloads !== 'number' || !Number.isFinite(payload.downloads)) {
      throw new Error(`unexpected npm downloads payload for ${period}`)
    }
  }
  return { weeklyDownloads: week.downloads, monthlyDownloads: month.downloads }
}

async function collectGitHub(repository, { fetchImpl, token }) {
  const headers = {
    accept: 'application/vnd.github+json',
    'user-agent': 'skillre-dsh-plugin-market',
    'x-github-api-version': '2022-11-28',
  }
  const read = async (authenticated) => requestJson(`${GITHUB_API}/repos/${repository}`, {
    fetchImpl,
    headers: authenticated && token ? { ...headers, authorization: `Bearer ${token}` } : headers,
  })
  let payload
  try {
    payload = await read(true)
  } catch (error) {
    // A repository-scoped GITHUB_TOKEN may not see another public repository.
    // Fall back to the anonymous endpoint before giving up on this metric.
    if (!token) throw error
    payload = await read(false)
  }
  if (typeof payload?.stargazers_count !== 'number' || !Number.isFinite(payload.stargazers_count)) {
    throw new Error('unexpected GitHub repository payload')
  }
  return { stars: payload.stargazers_count }
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length)
  let next = 0
  const run = async () => {
    while (next < items.length) {
      const position = next++
      results[position] = await worker(items[position], position)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, run))
  return results
}

function unavailableNpm() {
  return { weeklyDownloads: null, monthlyDownloads: null, measuredAt: null, stale: false }
}

function unavailableGitHub(repository) {
  return { repository, stars: null, measuredAt: null, stale: false }
}

function reuseNpm(previous) {
  if (!previous || previous.weeklyDownloads === null || previous.weeklyDownloads === undefined) return unavailableNpm()
  return {
    weeklyDownloads: previous.weeklyDownloads ?? null,
    monthlyDownloads: previous.monthlyDownloads ?? null,
    measuredAt: previous.measuredAt ?? null,
    stale: true,
  }
}

function reuseGitHub(previous, repository) {
  if (!previous || previous.repository !== repository || previous.stars === null || previous.stars === undefined) {
    return unavailableGitHub(repository)
  }
  return { repository, stars: previous.stars, measuredAt: previous.measuredAt ?? null, stale: true }
}

/**
 * Collect one stats snapshot for every market plugin.
 *
 * @param {object} options
 * @param {{name: string, repository?: {url?: string}}[]} options.plugins
 * @param {{generatedAt?: string, packages?: Record<string, object>}} [options.previous]
 * @param {string} [options.token] GitHub token used when available.
 * @param {typeof fetch} [options.fetchImpl]
 * @param {Date|string|number} [options.now]
 * @param {(...args: unknown[]) => void} [options.log]
 * @returns {Promise<{schemaVersion: 1, generatedAt: string, packages: Record<string, object>}>}
 */
export async function collectMetrics({
  plugins,
  previous,
  token = '',
  fetchImpl = globalThis.fetch,
  now = new Date(),
  log = (...args) => console.warn(...args),
  concurrency = 4,
}) {
  const generatedAt = new Date(now).toISOString()
  const entries = await mapLimit(plugins, concurrency, async (plugin) => {
    const cached = previous?.packages?.[plugin.name]
    const repository = parseGitHubRepository(plugin.repository?.url)

    let npm
    try {
      npm = { ...(await collectNpm(plugin.name, fetchImpl)), measuredAt: generatedAt, stale: false }
    } catch (error) {
      log(`  ${plugin.name}: npm downloads unavailable (${error.message}); keeping the previous snapshot`)
      npm = reuseNpm(cached?.npm)
    }

    let github
    if (repository === null) {
      github = unavailableGitHub(null)
    } else {
      try {
        github = {
          repository,
          ...(await collectGitHub(repository, { fetchImpl, token })),
          measuredAt: generatedAt,
          stale: false,
        }
      } catch (error) {
        log(`  ${plugin.name}: GitHub stars unavailable (${error.message}); keeping the previous snapshot`)
        github = reuseGitHub(cached?.github, repository)
      }
    }

    return [plugin.name, { npm, github }]
  })

  return { schemaVersion: 1, generatedAt, packages: Object.fromEntries(entries) }
}

/** The index sort values a stats entry contributes; absent measurements are omitted. */
export function metricSortValues(entry) {
  const values = {}
  if (typeof entry?.npm?.weeklyDownloads === 'number') {
    values['npm-weekly-downloads'] = entry.npm.weeklyDownloads
  }
  if (typeof entry?.github?.stars === 'number') {
    values['github-stars'] = entry.github.stars
  }
  return values
}

/** Attach metric sort values to index plugins without discarding other sort keys. */
export function withMetrics(plugins, stats) {
  return plugins.map((plugin) => {
    const sortKeys = {
      ...plugin.metadata.sortKeys,
      ...metricSortValues(stats.packages?.[plugin.name]),
    }
    return { ...plugin, metadata: { ...plugin.metadata, sortKeys } }
  })
}

/**
 * Build the visible metric badge for one plugin. Returns null when neither
 * number has ever been measured, so an unknown metric never renders as zero.
 */
export function metricTagLabel(packageName, entry) {
  const parts = []
  const english = []
  const weekly = entry?.npm?.weeklyDownloads
  if (typeof weekly === 'number' && Number.isFinite(weekly)) {
    parts.push(`周下载 ${NUMBER_FORMAT.format(weekly)}`)
    english.push(`${NUMBER_FORMAT.format(weekly)} weekly downloads`)
  }
  const stars = entry?.github?.stars
  if (typeof stars === 'number' && Number.isFinite(stars)) {
    parts.push(`GitHub Stars ${NUMBER_FORMAT.format(stars)}`)
    english.push(`${NUMBER_FORMAT.format(stars)} GitHub stars`)
  }
  if (parts.length === 0) return null
  if (entry.npm?.stale === true || entry.github?.stale === true) {
    parts.push('缓存')
    english.push('cached')
  }
  return {
    id: `${METRIC_LABEL_PREFIX}${packageName}`,
    title: { zh: parts.join(' · '), en: english.join(' · ') },
  }
}

/**
 * Attach the visible metric badge to each plugin and return the matching
 * top-level label declarations. DSH only renders/accepts labels declared there.
 */
export function withMetricLabels(plugins, stats) {
  const labels = {}
  const labelled = plugins.map((plugin) => {
    const tag = metricTagLabel(plugin.name, stats?.packages?.[plugin.name])
    if (tag === null) return plugin
    labels[tag.id] = { title: tag.title }
    return {
      ...plugin,
      metadata: { ...plugin.metadata, labels: [...plugin.metadata.labels, tag.id] },
    }
  })
  return { plugins: labelled, labels }
}
