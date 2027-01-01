import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readdir } from 'node:fs/promises'
import { basename, extname, isAbsolute, join } from 'node:path'
import { normalizeAngle, previewCopies } from './preview-copies.mjs'

const families = { wide: 'wide-336x480', narrow: 'narrow-212x520' }
const image = /\.(png|jpe?g|webp)$/i

function catalogHash(url, label) {
  const hash = URL.parse(url)?.pathname.match(/\/([a-f0-9]{64})\.(?:png|jpe?g|webp)$/i)?.[1]
  if (!hash) throw new Error(`${label} 的线上 URL 缺少 SHA-256 文件名`)
  return hash.toLowerCase()
}

// Only user-selected roots are trusted. Reject symlinks in derived directories and files.
async function locate([root, ...parts]) {
  let path = root
  for (const part of parts) {
    path = join(path, part)
    const info = await lstat(path).catch(error => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!info) return
    if (info.isSymbolicLink()) throw new Error(`素材路径包含符号链接 ${path}`)
  }
  return path
}

async function asset(path, stem) {
  const info = await lstat(path)
  if (!image.test(path) || !info.isFile() || !info.size) throw new Error(`无效图片文件 ${path}`)
  const limit = 12 * 1024 * 1024
  if (info.size > limit) throw new Error(`图片超过 12 MiB 限制 ${path}`)
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path, { end: info.size - 1 })) hash.update(chunk)
  const sha256 = hash.digest('hex')
  return { path, name: stem + extname(path).toLowerCase(), sha256 }
}

async function firstFile(label, stem, override, candidates, expectedHash) {
  if (override) return asset(override, stem)
  for (const candidate of candidates) {
    const path = await locate(candidate)
    if (!path) continue
    const file = await asset(path, stem)
    if (!expectedHash || file.sha256 === expectedHash) return file
  }
  if (label) throw new Error(`缺少${label} ${stem}.png`)
}

// Enumerate names only at the release root. Open only known artwork paths for this title.
async function releaseSources(root, id, title, version) {
  const names = await readdir(root).catch(error => {
    if (error.code !== 'ENOENT') throw error
    return []
  })
  const current = `${title}-${version}-发布资料`
  const publicNames = new Set(names.map(name => name.replace(/-首发$/, '-发布资料')))
  const previous = [...publicNames].filter(name => {
    if (!name.startsWith(title + '-') || !name.endsWith('-发布资料')) return false
    const v = name.slice(title.length + 1, -'-发布资料'.length)
    return /^\d+(?:\.\d+)+$/.test(v) && v.localeCompare(version, 'en', { numeric: true }) < 0
  }).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
  const dirs = [
    [root, 'screenshots', id],
    [root, current + '（内部使用）', '商店素材', 'AtlasHub'],
  ]
  const selected = [root, '六款新游-截图重选-1229', '上传原图']
  const path = await locate(selected)
  if (path) {
    for (const entry of await readdir(path)) {
      if (/^\d{2}-/.test(entry) && entry.slice(3) === title) dirs.push([...selected, entry])
    }
  }
  const releases = [current, ...previous].flatMap(name => [
    [root, name], [root, name.replace(/-发布资料$/, '-首发'), name],
  ])
  releases.push([root, '六款手环游戏-1.0.0-首发准备', title])
  for (const release of releases) {
    if (!await locate(release)) continue
    dirs.push(release)
    for (const prefix of [release, [...release, '商店素材']]) {
      if (prefix !== release) {
        if (!await locate(prefix)) continue
        dirs.push(prefix)
      }
      for (const sub of ['AtlasHub', '商店截图', '上架截图', 'screenshots', '图标']) {
        const dir = [...prefix, sub]
        if (await locate(dir)) dirs.push(dir)
      }
    }
  }
  return dirs
}

async function indexImages(dir, index) {
  const path = await locate(dir)
  if (!path) return []
  const disclaimers = []
  for (const name of (await readdir(path)).sort()) {
    if (!image.test(name)) continue
    if (/^(?:\d+-)?disclaimer\./i.test(name)) {
      disclaimers.push([...dir, name])
      continue
    }
    const file = await asset(join(path, name), '')
    if (!index.has(file.sha256)) index.set(file.sha256, file)
  }
  return disclaimers
}

export async function resolveMedia(game, { releaseDir, assetsDir, overrides = {}, inherited = {}, cache, galleryOnly = false, partial = false, out, persistCopies = false }) {
  const { game_id: id, title, version_name: version, screenshots_by_family: groups } = game
  for (const part of [id, title, version]) {
    if (typeof part !== 'string' || !part.trim() || /[/\\\x00-\x1f]/.test(part) || /^\.{1,2}$/.test(part)) {
      throw new Error('游戏 ID、标题或版本无法安全用于素材路径')
    }
  }
  const { mediaDir, icon: iconPath, cover: coverPath, disclaimer } = overrides
  for (const path of [releaseDir, assetsDir, mediaDir, iconPath, coverPath, disclaimer === false ? undefined : disclaimer]) {
    if (path !== undefined && !isAbsolute(path)) throw new Error(`素材路径须为绝对路径 ${path}`)
  }

  const hashes = {}
  for (const family of Object.keys(families)) {
    const urls = groups?.[family]
    if (!Array.isArray(urls) || !urls.length) throw new Error(`缺少线上 ${family} 截图分组`)
    hashes[family] = urls.map((url, i) => catalogHash(url, `${family} 第 ${i + 1} 张`))
  }

  const warnings = []
  const rotations = {}
  for (const family of Object.keys(families)) {
    rotations[family] = normalizeAngle(game.screenshot_rotations_by_family?.[family] ?? 0)
  }
  const allHashes = Object.values(hashes).flat()
  if (new Set(allHashes).size !== allHashes.length) warnings.push('目录存在内容重复的预览图，已保留原顺序，请核对。')
  const local = [assetsDir, id]
  const approved = [releaseDir, `${title}-${version}-AstroBox-Pro版`, 'AtlasHub原图投稿', 'media']
  const media = mediaDir ? [mediaDir] : [...local, 'media']
  const index = new Map()
  let notices = await indexImages([...media, 'preview'], index)
  const sources = [media, local]
  // A title/version directory lacks a game ID. Only reuse its dedicated art for a full match.
  if (!mediaDir) {
    const archive = new Map()
    const archivedNotices = await indexImages([...approved, 'preview'], archive)
    if (Object.values(hashes).flat().every(hash => archive.has(hash))) {
      sources.push(approved)
      if (!notices.length) notices = archivedNotices
      for (const [hash, file] of archive) if (!index.has(hash)) index.set(hash, file)
    }
  }

  const errors = []
  const collect = error => { errors.push(error.message) }
  const dedicated = inherited.icon ?? await firstFile(null, 'icon', iconPath, sources.map(dir => [...dir, 'icon.png'])).catch(collect)
  const complete = Object.values(hashes).flat().every(hash => index.has(hash))
  const dirs = dedicated && (mediaDir || complete) ? [] : await releaseSources(releaseDir, id, title, version)
  const previews = []
  const number = () => String(previews.length + 1).padStart(2, '0')
  for (const [family, folder] of Object.entries(families)) {
    const files = new Map(index)
    if (!mediaDir) {
      for (const dir of dirs) {
        if (hashes[family].every(hash => files.has(hash))) break
        for (const sub of [folder, family, ...(family === 'narrow' ? ['narrow-192x490'] : [])]) {
          await indexImages([...dir, sub], files)
          if (hashes[family].every(hash => files.has(hash))) break
        }
      }
    }
    const missing = []
    for (const [i, hash] of hashes[family].entries()) {
      const file = files.get(hash) ?? (!mediaDir && await cache?.lookup(game, family, groups[family][i], hash, ''))
      if (!file) {
        missing.push(i + 1)
        continue
      }
      const slug = basename(file.path, extname(file.path)).replace(/^\d+[-_]/, '').replace(/^(?:pro|wide|narrow)-/, '')
      const suffix = slug !== hash && /^[a-z0-9_-]+$/i.test(slug) ? slug : String(i + 1)
      previews.push({ ...file, name: `${number()}-${family === 'wide' ? 'pro' : 'narrow'}-${suffix}${file.name}` })
    }
    if (missing.length) {
      const positions = missing.length === hashes[family].length ? `全部 ${missing.length}` : `第 ${missing.join('、')}`
      errors.push(`${family} ${positions} 张缺失或与线上 SHA-256 不符`)
    }
  }

  let cover
  const missingArtwork = []
  if (!galleryOnly) {
    cover = inherited.cover ?? await firstFile(null, 'cover', coverPath, sources.map(dir => [...dir, 'cover.png'])).catch(collect)
    if (!cover) missingArtwork.push("缺少封面 cover.png")
    if (inherited.notice) previews.push(inherited.notice)
    else if (inherited.notice !== false && disclaimer !== false) {
      if (!disclaimer && notices.length > 1) errors.push('存在多张版权声明，请指定 disclaimer')
      const notice = await firstFile(null, 'disclaimer', disclaimer, [
        ...notices, [...local, 'disclaimer.png'], [assetsDir, 'shared', 'disclaimer.png'],
      ]).catch(collect)
      if (notice) previews.push({ ...notice, name: `${number()}-${notice.name}` })
      else missingArtwork.push("缺少版权声明 disclaimer.png")
    }
  }

  const iconHash = catalogHash(game.icon_url, '图标')
  const icons = dirs.flatMap(dir => ['icon.png', 'icon.webp', '图标.png', '图标.webp'].map(name => [...dir, name]))
  const icon = dedicated ?? await firstFile(null, 'icon', null, icons, iconHash).catch(collect)
    ?? await cache?.lookup(game, 'icon', game.icon_url, iconHash, 'icon')
  if (!partial || errors.length || !icon) errors.push(...missingArtwork)
  if (!icon) errors.push('图标缺失或与线上 SHA-256 不符 (' + iconHash.slice(0, 12) + '…)')
  if (errors.length) throw new Error(errors.join('；'))
  if (!inherited.icon && icon.sha256 !== iconHash) {
    warnings.push(`使用 AstroBox 专用图标 ${icon.path}，SHA-256 ${icon.sha256} 与线上 ${iconHash} 不同`)
  }
  const derived = galleryOnly ? [] : await previewCopies(previews, hashes, rotations, { out, persist: persistCopies })
  return { icon, cover, previews, warnings, missingArtwork, rotations, derived }
}
