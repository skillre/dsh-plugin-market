import assert from 'node:assert/strict'
import test from 'node:test'
import {
  METRIC_LABEL_PREFIX,
  METRIC_SORT_KEYS,
  collectMetrics,
  metricTagLabel,
  metricSortValues,
  parseGitHubRepository,
  withMetricLabels,
  withMetrics,
} from './metrics.mjs'

const plugin = {
  name: '@skillre/dsh-plugin-demo',
  repository: { url: 'git+https://github.com/skillre/dsh-plugin-demo.git' },
}
const previous = {
  generatedAt: '2026-12-23T00:00:00.000Z',
  packages: {
    [plugin.name]: {
      npm: { weeklyDownloads: 5, monthlyDownloads: 9, measuredAt: '2026-12-23T00:00:00.000Z', stale: false },
      github: {
        repository: 'skillre/dsh-plugin-demo',
        stars: 2,
        measuredAt: '2026-12-23T00:00:00.000Z',
        stale: false,
      },
    },
  },
}
const logs = []

function ok(payload) {
  return { ok: true, json: async () => payload }
}

function failing() {
  return { ok: false, status: 503, json: async () => ({}) }
}

test('parseGitHubRepository accepts the URL forms npm metadata produces', () => {
  assert.equal(parseGitHubRepository('git+https://github.com/skillre/dsh-plugin-demo.git'), 'skillre/dsh-plugin-demo')
  assert.equal(parseGitHubRepository('https://github.com/skillre/dsh-plugin-demo'), 'skillre/dsh-plugin-demo')
  assert.equal(parseGitHubRepository('git@github.com:skillre/dsh-plugin-demo.git'), 'skillre/dsh-plugin-demo')
  assert.equal(parseGitHubRepository('https://github.com/skillre/dsh-plugin-demo/tree/main'), 'skillre/dsh-plugin-demo')
  assert.equal(parseGitHubRepository('https://gitlab.com/skillre/dsh-plugin-demo'), null)
  assert.equal(parseGitHubRepository('not a url'), null)
  assert.equal(parseGitHubRepository(undefined), null)
})

test('collectMetrics reads both npm periods and GitHub stars', async () => {
  const seen = []
  const fetchImpl = async (url, options) => {
    seen.push({ url: String(url), authorization: options.headers.authorization })
    if (String(url).includes('/last-week/')) return ok({ downloads: 11 })
    if (String(url).includes('/last-month/')) return ok({ downloads: 27 })
    if (String(url).includes('api.github.com/repos/skillre/dsh-plugin-demo')) {
      return ok({ stargazers_count: 4 })
    }
    return failing()
  }
  const stats = await collectMetrics({
    plugins: [plugin],
    previous,
    token: 'test-token',
    fetchImpl,
    now: '2026-12-24T12:00:00.000Z',
    log: (...args) => logs.push(args),
  })
  assert.equal(stats.schemaVersion, 1)
  assert.equal(stats.generatedAt, '2026-12-24T12:00:00.000Z')
  assert.deepEqual(stats.packages[plugin.name].npm, {
    weeklyDownloads: 11,
    monthlyDownloads: 27,
    measuredAt: '2026-12-24T12:00:00.000Z',
    stale: false,
  })
  assert.deepEqual(stats.packages[plugin.name].github, {
    repository: 'skillre/dsh-plugin-demo',
    stars: 4,
    measuredAt: '2026-12-24T12:00:00.000Z',
    stale: false,
  })
  assert.equal(seen.length, 3)
  assert.equal(seen[2].authorization, 'Bearer test-token')
})

test('collectMetrics retries GitHub anonymously when the token cannot see the repository', async () => {
  const fetchImpl = async (url, options) => {
    if (String(url).includes('api.github.com')) {
      return options.headers.authorization ? { ok: false, status: 404, json: async () => ({}) } : ok({ stargazers_count: 3 })
    }
    return String(url).includes('/last-week/') ? ok({ downloads: 1 }) : ok({ downloads: 2 })
  }
  const stats = await collectMetrics({
    plugins: [plugin],
    fetchImpl,
    token: 'repo-scoped-token',
    now: '2026-12-24T12:00:00.000Z',
    log: (...args) => logs.push(args),
  })
  assert.equal(stats.packages[plugin.name].github.stars, 3)
})

test('collectMetrics keeps the previous snapshot and marks it stale on failure', async () => {
  const stats = await collectMetrics({
    plugins: [plugin],
    previous,
    fetchImpl: async () => failing(),
    now: '2026-12-24T12:00:00.000Z',
    log: (...args) => logs.push(args),
  })
  assert.deepEqual(stats.packages[plugin.name].npm, {
    weeklyDownloads: 5,
    monthlyDownloads: 9,
    measuredAt: '2026-12-23T00:00:00.000Z',
    stale: true,
  })
  assert.deepEqual(stats.packages[plugin.name].github, {
    repository: 'skillre/dsh-plugin-demo',
    stars: 2,
    measuredAt: '2026-12-23T00:00:00.000Z',
    stale: true,
  })
})

test('collectMetrics records null (not zero) when nothing was ever measured', async () => {
  const stats = await collectMetrics({
    plugins: [plugin],
    fetchImpl: async () => failing(),
    now: '2026-12-24T12:00:00.000Z',
    log: (...args) => logs.push(args),
  })
  assert.deepEqual(stats.packages[plugin.name].npm, {
    weeklyDownloads: null,
    monthlyDownloads: null,
    measuredAt: null,
    stale: false,
  })
  assert.deepEqual(stats.packages[plugin.name].github, {
    repository: 'skillre/dsh-plugin-demo',
    stars: null,
    measuredAt: null,
    stale: false,
  })
})

test('withMetrics adds declared sort values, keeps zero, and leaves missing metrics absent', () => {
  assert.deepEqual(Object.keys(METRIC_SORT_KEYS), ['npm-weekly-downloads', 'github-stars'])
  assert.deepEqual(metricSortValues({ npm: { weeklyDownloads: 0 }, github: { stars: 0 } }), {
    'npm-weekly-downloads': 0,
    'github-stars': 0,
  })
  assert.deepEqual(metricSortValues({ npm: { weeklyDownloads: null }, github: { stars: null } }), {})
  const indexed = withMetrics([
    { ...plugin, metadata: { category: 'ui', keywords: [], labels: [], sortKeys: { other: 7 } } },
    {
      name: '@skillre/dsh-plugin-unmeasured',
      metadata: { category: 'ui', keywords: [], labels: [], sortKeys: {} },
    },
  ], {
    packages: {
      [plugin.name]: { npm: { weeklyDownloads: 11 }, github: { stars: 0 } },
    },
  })
  assert.deepEqual(indexed[0].metadata.sortKeys, {
    other: 7,
    'npm-weekly-downloads': 11,
    'github-stars': 0,
  })
  assert.deepEqual(indexed[1].metadata.sortKeys, {})
})

test('metricTagLabel renders both counts, a cache marker, and omits missing metrics', () => {
  assert.deepEqual(metricTagLabel(plugin.name, {
    npm: { weeklyDownloads: 17825, stale: false },
    github: { stars: 0, stale: false },
  }), {
    id: `${METRIC_LABEL_PREFIX}${plugin.name}`,
    title: { zh: '周下载 17,825 · GitHub Stars 0', en: '17,825 weekly downloads · 0 GitHub stars' },
  })
  assert.deepEqual(metricTagLabel(plugin.name, {
    npm: { weeklyDownloads: 11, stale: true },
    github: { stars: 3, stale: false },
  }).title, {
    zh: '周下载 11 · GitHub Stars 3 · 缓存',
    en: '11 weekly downloads · 3 GitHub stars · cached',
  })
  assert.equal(metricTagLabel(plugin.name, { npm: { weeklyDownloads: null }, github: { stars: null } }), null)
})

test('withMetricLabels adds metric labels and declares them at the top level', () => {
  const plugins = [
    { ...plugin, metadata: { category: 'ui', keywords: [], labels: ['host', 'media'], sortKeys: {} } },
    {
      name: '@skillre/dsh-plugin-unmeasured',
      metadata: { category: 'ui', keywords: [], labels: ['host'], sortKeys: {} },
    },
  ]
  const selected = withMetricLabels(plugins, {
    packages: {
      [plugin.name]: { npm: { weeklyDownloads: 17825 }, github: { stars: 2 } },
      '@skillre/dsh-plugin-unmeasured': { npm: { weeklyDownloads: null }, github: { stars: null } },
    },
  })
  const id = `${METRIC_LABEL_PREFIX}${plugin.name}`
  assert.deepEqual(selected.plugins[0].metadata.labels, ['host', 'media', id])
  assert.deepEqual(selected.plugins[1].metadata.labels, ['host'])
  assert.deepEqual(selected.labels, {
    [id]: { title: { zh: '周下载 17,825 · GitHub Stars 2', en: '17,825 weekly downloads · 2 GitHub stars' } },
  })
  assert.deepEqual(plugins[0].metadata.labels, ['host', 'media'])
})
