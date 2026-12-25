import { writeFile } from 'node:fs/promises'
import { setTimeout as wait } from 'node:timers/promises'

const user = 'odenness'
const headers = { Accept: 'application/vnd.github+json' }
if (process.env.GITHUB_TOKEN) headers.Authorization = 'Bearer ' + process.env.GITHUB_TOKEN

async function get(path) {
  // GitHub returns 202 while it builds contributor stats after a push.
  for (let attempt = 0; attempt < 9; attempt++) {
    const res = await fetch('https://api.github.com/' + path, {
      headers, signal: AbortSignal.timeout(30_000)
    })
    if (res.status === 200) return res.json()
    if (res.status !== 202 && res.status < 500) throw Error(path + ': HTTP ' + res.status)
    await wait(Math.min(2 ** attempt, 15) * 1000)
  }
  throw Error('Stats not ready for ' + path)
}

// Search indexes default branches. Split large date ranges before the 1,000-result cap.
async function findCommits(since, until, byRepo) {
  const day = ms => new Date(ms).toISOString().slice(0, 10)
  const range = day(since) + '..' + day(until)
  const query = encodeURIComponent('author:' + user + ' is:public author-date:' + range)
  for (let page = 1; ; page++) {
    const data = await get('search/commits?q=' + query + '&per_page=100&page=' + page)
    if (data.incomplete_results) throw Error('Incomplete GitHub search')
    if (data.total_count > 1000) {
      const mid = Math.floor((since + until) / 2 / 86400000) * 86400000
      if (mid >= until) throw Error('GitHub search limit reached on ' + range)
      await findCommits(since, mid, byRepo)
      await findCommits(mid + 86400000, until, byRepo)
      return
    }
    for (const { repository, sha, parents } of data.items) {
      if (repository.private) continue
      const name = repository.full_name
      if (!byRepo.has(name)) byRepo.set(name, new Map())
      byRepo.get(name).set(sha, parents.length)
    }
    if (page * 100 >= data.total_count) return
  }
}

async function collect() {
  const profile = await get('users/' + user)
  const repos = []
  for (let page = 1; ; page++) {
    const batch = await get('users/' + user + '/repos?type=owner&per_page=100&page=' + page)
    repos.push(...batch.filter(repo => !repo.private))
    if (batch.length < 100) break
  }
  if (repos.length !== profile.public_repos) throw Error('Incomplete public repository list')

  const byRepo = new Map()
  await findCommits(0, Math.floor(Date.now() / 86400000) * 86400000, byRepo)
  let added = 0, removed = 0, commits = 0
  for (const [repo, changes] of byRepo) {
    commits += changes.size
    const stats = await get('repos/' + repo + '/stats/contributors?per_page=100')
    const mine = stats.find(entry => entry.author?.id === profile.id)
    // Very large repositories can return zero totals. Fall back to individual diffs.
    if (mine?.weeks.some(w => w.a || w.d)) {
      for (const week of mine.weeks) {
        added += week.a
        removed += week.d
      }
    } else {
      for (const [sha, parents] of changes) {
        if (parents > 1) continue
        const { stats } = await get('repos/' + repo + '/commits/' + sha)
        added += stats.additions
        removed += stats.deletions
      }
    }
  }
  return {
    repos: repos.length, contributed: byRepo.size, commits, followers: profile.followers,
    stars: repos.reduce((n, repo) => n + repo.stargazers_count, 0),
    added, removed, net: added - removed
  }
}

function render(stats, compact) {
  const { repos, contributed, commits, stars, followers, added, removed, net } =
    Object.fromEntries(Object.entries(stats).map(([k, n]) => [k, n.toLocaleString('en-US')]))
  const [w, h, pad, size] = compact ? [360, 218, 16, 14] : [792, 148, 24, 18]
  const edge = w - pad
  const split = 472
  const heading = 'GitHub Stats (Public)'
  const glyph = size * 0.61
  const desc = `${repos} public repos, ${contributed} repos with my commits, ${stars} stars, ${commits} commits, ${followers} followers. ${net} net lines, ${added} added and ${removed} deleted, excluding merges.`
  const parts = [`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-labelledby="title desc">
  <title id="title">${heading}</title>
  <desc id="desc">${desc}</desc>
  <rect x=".5" y=".5" width="${w - 1}" height="${h - 1}" rx="12" fill="#0d1117" stroke="#30363d"/>
  <g font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace" font-size="${size}" font-weight="600" fill="#accdf4">
    <text x="${pad}" y="32" fill="#e6edf3" font-weight="700">${heading}</text>
    <path d="M${pad + Math.ceil((heading.length + 1) * glyph)} 26H${edge}" stroke="#586574" stroke-width="1.5"/>`]

  function row(y, x, end, label, value) {
    const start = Math.round(x + (label.length + 2) * glyph)
    const stop = Math.round(end - (value.length + 1) * glyph)
    parts.push(`    <text x="${x}" y="${y}" fill="#f0b589">${label}:</text>`)
    if (stop > start) parts.push(`    <path d="M${start} ${y - 2}H${stop}" stroke="#465465" stroke-width="2.4" stroke-dasharray=".1 9" stroke-linecap="round"/>`)
    parts.push(`    <text x="${end}" y="${y}" text-anchor="end">${value}</text>`)
  }

  const leftEnd = compact ? edge : split - 18
  const offset = compact ? pad : split + 18
  const delta = `<tspan fill="#63d889">${added}++</tspan>, <tspan fill="#ff8585">${removed}--</tspan>`
  const note = `    <text x="${leftEnd}" y="62" text-anchor="end" fill="#9daab9">(<tspan fill="#f0b589">Contributed:</tspan><tspan dx=".6em" fill="#accdf4">${contributed}</tspan>)</text>`
  row(62, pad, Math.round(leftEnd - (16 + contributed.length) * glyph), 'Repos', repos)
  parts.push(note)
  row(92, pad, leftEnd, 'Commits', commits)
  if (!compact) parts.push(`    <path d="M${split} 48V65M${split} 78V95" stroke="#798697" stroke-width="2"/>`)
  row(compact ? 122 : 62, offset, edge, 'Stars', stars)
  row(compact ? 152 : 92, offset, edge, 'Followers', followers)
  row(compact ? 182 : 122, pad, leftEnd, 'Lines of Code on GitHub', net)
  parts.push(`    <text x="${edge}" y="${compact ? 204 : 122}" fill="#9daab9" text-anchor="end">(${delta})</text>
  </g>
</svg>\n`)
  return parts.join('\n')
}

const stats = await collect()
console.log(stats)
await writeFile('assets/github-stats.svg', render(stats, false))
await writeFile('assets/github-stats-mobile.svg', render(stats, true))
