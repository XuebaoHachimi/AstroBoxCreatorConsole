import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { resolveMedia } from '../../cli/media.mjs'

const url = content => `https://cdn.example/${createHash('sha256').update(content).digest('hex')}.png`
const game = {
  game_id: 'test.game', title: '游戏', version_name: '1.0', icon_url: url('icon'),
  screenshots_by_family: { narrow: [url('n')], wide: [url('b'), url('a')] },
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'abcc-media-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const options = { assetsDir: join(root, 'assets'), releaseDir: join(root, 'release') }
  const put = async (name, content) => {
    const path = join(root, name)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, content)
    return path
  }
  return { root, options, put }
}

test('按线上顺序跨目录匹配并检查普通图标、封面及声明', async t => {
  const { options, put } = await fixture(t)
  await put('release/游戏-1.0-发布资料/商店截图/wide-336x480/01-shop.png', 'a')
  await put('release/screenshots/test.game/wide-336x480/02-home.png', 'b')
  await put('release/screenshots/test.game/narrow-212x520/01-home.png', 'n')
  await put('release/screenshots/test.game/icon.png', 'old')
  await assert.rejects(resolveMedia(game, options), /缺少封面/)
  await put('assets/test.game/cover.png', 'cover')
  await assert.rejects(resolveMedia(game, options), /缺少版权声明/)
  await put('assets/shared/disclaimer.png', 'notice')
  await assert.rejects(resolveMedia(game, options), /图标.*SHA-256/)
  await put('release/screenshots/test.game/icon.png', 'icon')
  const result = await resolveMedia(game, options)
  assert.deepEqual(result.previews.map(file => file.name), [
    '01-pro-home.png', '02-pro-shop.png', '03-narrow-home.png', '04-disclaimer.png',
  ])
  assert.deepEqual(result.warnings, [])
})

test('专用媒体目录保留顺序和命名，明确报告图标差异，支持逐项覆盖', async t => {
  const { root, options, put } = await fixture(t)
  const dir = 'assets/test.game/media'
  const names = ['01-pro-home.png', '02-pro-shop.png', '03-narrow-home.png', '04-disclaimer.png']
  for (const [i, name] of names.entries()) await put(`${dir}/preview/${name}`, ['b', 'a', 'n', 'notice'][i])
  await put(`${dir}/cover.png`, 'cover')
  await put(`${dir}/icon.png`, 'custom')
  const result = await resolveMedia(game, options)
  assert.deepEqual(result.previews.map(file => file.name), names)
  assert.match(result.warnings[0], /专用图标/)
  const overrides = {
    mediaDir: join(root, dir), icon: await put('i.png', 'icon'),
    cover: await put('c.png', 'c'), disclaimer: await put('d.png', 'd'),
  }
  const custom = await resolveMedia(game, { ...options, overrides })
  assert.deepEqual(custom.warnings, [])
  assert.equal(custom.cover.path, overrides.cover)
  assert.equal(custom.previews.at(-1).path, overrides.disclaimer)
  await put(`${dir}/preview/${names[0]}`, 'stale')
  await put('assets/other.game/media/preview/home.png', 'b')
  await assert.rejects(resolveMedia(game, options), /wide 第 1 张.*SHA-256/)
})

test('拒绝缺少分组、无哈希、路径穿越和符号链接', async t => {
  const { root, options } = await fixture(t)
  const check = changes => resolveMedia({ ...game, ...changes }, options)
  await assert.rejects(check({ game_id: '../other' }), /素材路径/)
  await assert.rejects(check({ screenshots_by_family: { wide: [url('a')] } }), /narrow/)
  await assert.rejects(check({ screenshots_by_family: { wide: ['https://cdn.example/a.png'] } }), /SHA-256/)
  await mkdir(options.assetsDir)
  await symlink(root, join(options.assetsDir, game.game_id))
  await assert.rejects(check({}), /符号链接/)
})

test('匹配当前重选、历史首发和商店素材，单款声明优先于共享声明', async t => {
  const { options, put } = await fixture(t)
  const old = 'release/游戏-0.9-首发/游戏-0.9-发布资料/商店素材/AtlasHub'
  const current = 'release/六款新游-截图重选-1229/上传原图/03-游戏'
  const b = await put(`${current}/wide/01-首页.png`, 'b')
  const a = await put(`${old}/wide-336x480/02-shop.png`, 'a')
  const n = await put('release/游戏-1.0-发布资料/screenshots/narrow-192x490/01.png', 'n')
  const icon = await put(`${old}/icon.png`, 'icon')
  await put('release/screenshots/test.game/icon.png', 'stale')
  await put('assets/test.game/cover.png', 'cover')
  await put('assets/shared/disclaimer.png', 'shared')
  const notice = await put('assets/test.game/disclaimer.png', 'local')
  const result = await resolveMedia(game, options)
  assert.deepEqual(result.previews.map(file => file.path), [b, a, n, notice])
  assert.equal(result.icon.path, icon)
})

test('一次列出所有缺件，不读相似标题、未来版本和非素材目录', async t => {
  const { options, put } = await fixture(t)
  await put('release/游戏2-1.0-发布资料/商店截图/wide-336x480/a.png', 'a')
  await put('release/游戏-2.0-发布资料/商店截图/wide-336x480/b.png', 'b')
  await put('release/游戏-1.0-发布资料/其他/narrow/n.png', 'n')
  await put('assets/other.game/disclaimer.png', 'notice')
  await assert.rejects(resolveMedia(game, options), /wide 全部 2 张.*narrow 全部 1 张.*缺少封面.*缺少版权声明.*图标缺失/)
})

test('拒绝超过 12 MiB 的截图', async t => {
  const { options, put } = await fixture(t)
  const path = await put('assets/test.game/media/preview/01.png', 'b')
  await truncate(path, 12 * 1024 * 1024 + 1)
  await assert.rejects(resolveMedia(game, options), /超过 12 MiB/)
})
