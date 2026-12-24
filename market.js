'use strict'

const FORM_LABELS = new Set(['host', 'client', 'composition'])
const METRIC_LABEL_PREFIX = 'metric:'
const SORT_IDS = new Set(['default', 'published', 'weekly-downloads', 'monthly-downloads', 'github-stars'])
const COUNT_FORMAT = new Intl.NumberFormat('zh-CN')
const DATE_FORMAT = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' })
const DATE_TIME_FORMAT = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
})

const state = {
  text: '',
  category: null,
  labels: new Set(),
  sort: 'default',
}

const model = {
  index: null,
  stats: null,
  entries: [],
  categories: [],
  labels: [],
}

const dom = {}
let toastTimer

function $(id) {
  return document.getElementById(id)
}

function localize(value) {
  if (typeof value === 'string') return value
  if (!value || typeof value !== 'object') return ''
  return value.zh || value.en || Object.values(value).find((item) => typeof item === 'string') || ''
}

function allVariants(value) {
  if (typeof value === 'string') return [value]
  if (!value || typeof value !== 'object') return []
  return Object.values(value).filter((item) => typeof item === 'string')
}

function normalize(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase()
}

function isMetricLabel(id) {
  return typeof id === 'string' && id.startsWith(METRIC_LABEL_PREFIX)
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[char])
}

function formatCount(value) {
  return typeof value === 'number' && Number.isFinite(value) ? COUNT_FORMAT.format(value) : '—'
}

function formatDate(timestamp) {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return ''
  return DATE_FORMAT.format(new Date(timestamp * 1000))
}

function formatDateTime(value) {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? '' : DATE_TIME_FORMAT.format(date)
}

function safeUrl(value, protocols = ['https:', 'http:']) {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value)
    return protocols.includes(url.protocol) ? url.href : null
  } catch {
    return null
  }
}

async function fetchJson(url) {
  const response = await fetch(url, { headers: { accept: 'application/json' } })
  if (!response.ok) throw new Error(`${url} → HTTP ${response.status}`)
  return response.json()
}

function setModel(index, stats) {
  if (!index || typeof index !== 'object' || !Array.isArray(index.plugins)) {
    throw new Error('index.json 不是有效的市场索引')
  }
  model.index = index
  model.stats = stats && typeof stats === 'object' ? stats : null

  const meta = index.metadata && typeof index.metadata === 'object' ? index.metadata : {}
  model.categories = Object.entries(meta.categories ?? {}).map(([id, declaration]) => ({
    id,
    title: localize(declaration?.title) || id,
  }))

  const usedLabels = new Set()
  for (const plugin of index.plugins) {
    for (const label of plugin.metadata?.labels ?? []) {
      if (!isMetricLabel(label)) usedLabels.add(label)
    }
  }
  model.labels = Object.entries(meta.labels ?? {})
    .filter(([id]) => !isMetricLabel(id) && usedLabels.has(id))
    .map(([id, declaration]) => ({
      id,
      title: localize(declaration?.title) || id,
    }))

  model.entries = index.plugins.map((plugin, order) => {
    const metadata = plugin.metadata ?? {}
    const versions = Array.isArray(plugin.versions) ? plugin.versions : []
    const latestVersion = versions[0]
    const lastPublishedAt = versions.reduce((newest, version) => {
      return typeof version.publishTimestamp === 'number' && version.publishTimestamp > newest
        ? version.publishTimestamp
        : newest
    }, 0)
    const metrics = stats?.packages?.[plugin.name] ?? {}
    const category = meta.categories?.[metadata.category]
    const categoryTitle = localize(category?.title) || metadata.category || ''
    const semanticLabels = (metadata.labels ?? []).filter((id) => !isMetricLabel(id))
    const labelTitles = semanticLabels.map((id) => localize(meta.labels?.[id]?.title) || id)
    const searchParts = [
      plugin.name,
      ...allVariants(plugin.title),
      ...allVariants(plugin.description),
      ...(Array.isArray(metadata.keywords) ? metadata.keywords : []),
      ...allVariants(category?.title),
      ...semanticLabels.flatMap((id) => allVariants(meta.labels?.[id]?.title)),
    ]
    return {
      plugin,
      order,
      latestVersion,
      lastPublishedAt,
      metrics,
      categoryTitle,
      labelTitles,
      haystack: normalize(searchParts.join(' ')),
    }
  })

  dom.marketDescription.textContent = localize(index.description) || dom.marketDescription.textContent
  updateSummary()
}

function sumDefined(entries, read) {
  let total = 0
  let seen = 0
  for (const entry of entries) {
    const value = read(entry)
    if (typeof value === 'number' && Number.isFinite(value)) {
      total += value
      seen += 1
    }
  }
  return seen === 0 ? null : total
}

function updateSummary() {
  dom.statPlugins.textContent = String(model.entries.length)
  dom.statDownloads.textContent = formatCount(sumDefined(model.entries, (entry) => entry.metrics.npm?.weeklyDownloads))
  dom.statStars.textContent = formatCount(sumDefined(model.entries, (entry) => entry.metrics.github?.stars))

  if (!model.stats) {
    dom.dataFreshness.textContent = '指标快照暂不可用 · 当前仅显示索引信息'
    return
  }
  const anyStale = model.entries.some((entry) => entry.metrics.npm?.stale === true || entry.metrics.github?.stale === true)
  const generated = formatDateTime(model.stats.generatedAt)
  dom.dataFreshness.textContent = `${generated ? `数据更新于 ${generated}` : '指标已生成'}${anyStale ? ' · 部分指标暂用旧快照' : ''}`
}

function buildControls() {
  const categoryFragment = document.createDocumentFragment()
  for (const category of [{ id: null, title: '全部' }, ...model.categories]) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'pill'
    button.dataset.category = category.id ?? ''
    button.textContent = category.title
    categoryFragment.append(button)
  }
  dom.categoryPills.replaceChildren(categoryFragment)

  const labelFragment = document.createDocumentFragment()
  for (const label of model.labels) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'chip'
    button.dataset.label = label.id
    button.textContent = label.title
    labelFragment.append(button)
  }
  dom.labelChips.replaceChildren(labelFragment)
}

function readStateFromUrl() {
  const params = new URLSearchParams(window.location.search)
  state.text = params.get('q') ?? ''
  const category = params.get('category')
  state.category = model.categories.some((item) => item.id === category) ? category : null
  const validLabels = new Set(model.labels.map((label) => label.id))
  state.labels = new Set(params.getAll('label').filter((id) => validLabels.has(id)))
  const sort = params.get('sort')
  state.sort = SORT_IDS.has(sort) ? sort : 'default'
}

function writeStateToUrl() {
  const params = new URLSearchParams()
  const text = state.text.trim()
  if (text) params.set('q', text)
  if (state.category !== null) params.set('category', state.category)
  for (const label of [...state.labels].sort()) params.append('label', label)
  if (state.sort !== 'default') params.set('sort', state.sort)
  const query = params.toString()
  const url = `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`
  window.history.replaceState(null, '', url)
}

function syncControls() {
  if (dom.search.value !== state.text) dom.search.value = state.text
  if (dom.sort.value !== state.sort) dom.sort.value = state.sort

  for (const button of dom.categoryPills.querySelectorAll('button')) {
    const active = (button.dataset.category || null) === state.category
    button.setAttribute('aria-pressed', String(active))
  }
  for (const button of dom.labelChips.querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(state.labels.has(button.dataset.label)))
  }
  const activeFilters = state.text.trim() !== '' || state.category !== null || state.labels.size > 0
  dom.clearButton.hidden = !activeFilters
}

function commitState() {
  writeStateToUrl()
  syncControls()
  renderResults()
}

function clearFilters() {
  state.text = ''
  state.category = null
  state.labels = new Set()
  commitState()
  dom.search.focus()
}

function filterEntries() {
  const tokens = normalize(state.text).split(/\s+/u).filter(Boolean)
  const labels = [...state.labels]
  return model.entries.filter((entry) => {
    const metadata = entry.plugin.metadata ?? {}
    if (state.category !== null && metadata.category !== state.category) return false
    if (!labels.every((label) => (metadata.labels ?? []).includes(label))) return false
    return tokens.every((token) => entry.haystack.includes(token))
  })
}

function metricGetter(sort) {
  switch (sort) {
    case 'weekly-downloads':
      return (entry) => entry.metrics.npm?.weeklyDownloads
    case 'monthly-downloads':
      return (entry) => entry.metrics.npm?.monthlyDownloads
    case 'github-stars':
      return (entry) => entry.metrics.github?.stars
    default:
      return null
  }
}

function sortEntries(entries) {
  const sorted = [...entries]
  if (state.sort === 'default') return sorted.sort((left, right) => left.order - right.order)
  if (state.sort === 'published') {
    return sorted.sort((left, right) => right.lastPublishedAt - left.lastPublishedAt || left.order - right.order)
  }
  const read = metricGetter(state.sort)
  return sorted.sort((left, right) => {
    const leftValue = read(left)
    const rightValue = read(right)
    const leftMissing = typeof leftValue !== 'number' || !Number.isFinite(leftValue)
    const rightMissing = typeof rightValue !== 'number' || !Number.isFinite(rightValue)
    if (leftMissing && rightMissing) return left.order - right.order
    if (leftMissing) return 1
    if (rightMissing) return -1
    return rightValue - leftValue || left.order - right.order
  })
}

function metricMarkup(value, label, iconId, fullLabel) {
  const hasValue = typeof value === 'number' && Number.isFinite(value)
  return `<div class="metric"${fullLabel ? ` title="${escapeHtml(fullLabel)}"` : ''}>
    <strong class="metric-value${hasValue ? '' : ' is-missing'}">${hasValue ? COUNT_FORMAT.format(value) : '—'}</strong>
    <span class="metric-label"><svg class="icon${iconId === 'i-star' ? ' icon-star' : ''}" aria-hidden="true"><use href="#${iconId}"></use></svg>${escapeHtml(label)}</span>
  </div>`
}

function renderCard(entry) {
  const { plugin, metrics, latestVersion, lastPublishedAt, categoryTitle, labelTitles } = entry
  const metadata = plugin.metadata ?? {}
  const title = localize(plugin.title) || plugin.name
  const description = localize(plugin.description)
  const iconUrl = safeUrl(plugin.icon, ['https:', 'http:', 'data:'])
  const repoUrl = safeUrl(plugin.repository?.url)
  const homepageUrl = safeUrl(plugin.homepage)
  const pageUrl = repoUrl || homepageUrl
  const stale = metrics.npm?.stale === true || metrics.github?.stale === true

  const iconMarkup = iconUrl
    ? `<img class="card-icon" src="${escapeHtml(iconUrl)}" alt="" width="55" height="55" decoding="async">`
    : `<span class="icon-fallback" aria-hidden="true">${escapeHtml(title.trim().charAt(0).toUpperCase() || '?')}</span>`

  const tags = (metadata.labels ?? []).filter((id) => !isMetricLabel(id)).map((id) => {
    const label = model.labels.find((item) => item.id === id)
    if (!label) return ''
    const kind = FORM_LABELS.has(id) ? 'tag--form' : 'tag--domain'
    return `<span class="tag ${kind}">${escapeHtml(label.title)}</span>`
  }).join('')

  const version = latestVersion?.version
  const versionMarkup = version ? `<strong>v${escapeHtml(version)}</strong>` : ''
  const published = formatDate(lastPublishedAt)

  return `<article class="card" data-plugin="${escapeHtml(plugin.name)}">
    <div class="card-head">
      ${iconMarkup}
      <div class="card-heading">
        <div class="title-row">
          <h2 class="card-title">${escapeHtml(title)}</h2>
          ${categoryTitle ? `<span class="category-badge">${escapeHtml(categoryTitle)}</span>` : ''}
        </div>
        <p class="package-name" title="${escapeHtml(plugin.name)}">${escapeHtml(plugin.name)}</p>
      </div>
    </div>
    ${description ? `<p class="card-desc">${escapeHtml(description)}</p>` : ''}
    ${tags ? `<div class="tags" aria-label="标签">${tags}</div>` : ''}
    <div class="metrics" role="group" aria-label="下载与 Star 指标">
      ${metricMarkup(metrics.npm?.weeklyDownloads, '周下载', 'i-download', 'npm 近 7 天下载量（滚动）')}
      ${metricMarkup(metrics.npm?.monthlyDownloads, '月下载', 'i-download', 'npm 近 30 天下载量（滚动）')}
      ${metricMarkup(metrics.github?.stars, 'Stars', 'i-star', 'GitHub 源码仓库 Star 数')}
    </div>
    <div class="card-footer">
      <div class="version-line">
        ${versionMarkup}
        ${published ? `<span>${escapeHtml(published)} 发布</span>` : ''}
        ${stale ? '<span class="stale" title="本次采集未成功，暂用上一次成功的快照">缓存</span>' : ''}
      </div>
      <div class="card-actions">
        <button class="btn-ghost" type="button" data-copy="${escapeHtml(plugin.name)}" aria-label="复制包名 ${escapeHtml(plugin.name)}">
          <svg class="icon" aria-hidden="true"><use href="#i-copy"></use></svg>复制包名
        </button>
        ${pageUrl ? `<a class="btn-ghost" href="${escapeHtml(pageUrl)}" target="_blank" rel="noopener noreferrer">仓库<svg class="icon" aria-hidden="true"><use href="#i-arrow"></use></svg></a>` : ''}
      </div>
    </div>
  </article>`
}

function renderResults() {
  const filtered = filterEntries()
  const sorted = sortEntries(filtered)
  dom.grid.innerHTML = sorted.map(renderCard).join('')
  dom.grid.hidden = sorted.length === 0
  dom.empty.hidden = sorted.length !== 0
  dom.resultCount.textContent = `显示 ${sorted.length} / ${model.entries.length} 个插件`
  dom.grid.setAttribute('aria-busy', 'false')
  dom.loading.hidden = true
}

async function copyText(text) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return
    }
  } catch {
    // fall through to the selection-based fallback
  }
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.top = '-1000px'
  area.style.opacity = '0'
  document.body.append(area)
  area.select()
  let copied = false
  try {
    copied = document.execCommand('copy')
  } finally {
    area.remove()
  }
  if (!copied) throw new Error('copy failed')
}

function showToast(message) {
  window.clearTimeout(toastTimer)
  dom.toast.textContent = message
  dom.toast.classList.add('is-visible')
  toastTimer = window.setTimeout(() => dom.toast.classList.remove('is-visible'), 2200)
}

function bindEvents() {
  dom.search.addEventListener('input', (event) => {
    state.text = event.target.value
    commitState()
  })
  dom.search.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && state.text !== '') {
      event.preventDefault()
      state.text = ''
      commitState()
    }
  })
  dom.sort.addEventListener('change', (event) => {
    state.sort = event.target.value
    commitState()
  })
  dom.categoryPills.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-category]')
    if (!button) return
    const category = button.dataset.category || null
    state.category = state.category === category ? null : category
    commitState()
  })
  dom.labelChips.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-label]')
    if (!button) return
    const label = button.dataset.label
    if (state.labels.has(label)) state.labels.delete(label)
    else state.labels.add(label)
    commitState()
  })
  for (const button of document.querySelectorAll('[data-clear]')) {
    button.addEventListener('click', clearFilters)
  }
  dom.retryButton.addEventListener('click', () => window.location.reload())
  dom.grid.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-copy]')
    if (!button) return
    try {
      await copyText(button.dataset.copy)
      showToast(`已复制 ${button.dataset.copy}`)
    } catch {
      showToast('复制失败，请手动选择包名')
    }
  })
  document.addEventListener('keydown', (event) => {
    if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return
    const target = event.target
    const typing = target instanceof HTMLElement
      && (target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName))
    if (typing) return
    event.preventDefault()
    dom.search.focus()
  })
}

function cacheDom() {
  dom.marketDescription = $('market-description')
  dom.statPlugins = $('stat-plugins')
  dom.statDownloads = $('stat-downloads')
  dom.statStars = $('stat-stars')
  dom.search = $('search')
  dom.sort = $('sort')
  dom.clearButton = document.querySelector('.clear-button[data-clear]')
  dom.categoryPills = $('category-pills')
  dom.labelChips = $('label-chips')
  dom.resultCount = $('result-count')
  dom.dataFreshness = $('data-freshness')
  dom.loading = $('loading')
  dom.error = $('error')
  dom.empty = $('empty')
  dom.grid = $('grid')
  dom.toast = $('toast')
  dom.retryButton = $('retry-button')
}

async function init() {
  cacheDom()
  bindEvents()
  try {
    const [indexResult, statsResult] = await Promise.allSettled([
      fetchJson('./index.json'),
      fetchJson('./stats.json'),
    ])
    if (indexResult.status !== 'fulfilled') throw indexResult.reason
    if (statsResult.status === 'rejected') console.warn('stats.json unavailable:', statsResult.reason)
    setModel(indexResult.value, statsResult.status === 'fulfilled' ? statsResult.value : null)
    buildControls()
    readStateFromUrl()
    syncControls()
    renderResults()
  } catch (error) {
    console.error(error)
    dom.loading.hidden = true
    dom.error.hidden = false
    dom.resultCount.textContent = '读取失败'
    dom.grid.setAttribute('aria-busy', 'false')
  }
}

init()
