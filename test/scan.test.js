// scan.js 的纯函数测试：判定规则、路径收敛、大小格式化。
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { humanSize, looksGenerated, relativeOf, removeFile, resolveInside, rootOf, scanArtifacts } from '../lib/scan.js'

const makeWorkspace = () => {
  const root = mkdtempSync(join(tmpdir(), 'artifacts-'))
  mkdirSync(join(root, 'tmp'), { recursive: true })
  writeFileSync(join(root, 'tmp', 'shot.png'), Buffer.alloc(2048))
  writeFileSync(join(root, 'keep.txt'), 'source code')
  writeFileSync(join(root, 'session.log'), 'log line')
  return rootOf(root)
}

test('looksGenerated 按扩展名、文件名前缀和目录片段判定', () => {
  assert.equal(looksGenerated('tmp/shot.png', 'shot.png', 10), true)
  assert.equal(looksGenerated('a/session.log', 'session.log', 10), true)
  assert.equal(looksGenerated('out/vision-crop.webp', 'vision-crop.webp', 10), true)
  assert.equal(looksGenerated('cache/x.bin', 'x.bin', 10), true)
  assert.equal(looksGenerated('src/index.js', 'index.js', 10), false)
  assert.equal(looksGenerated('README.md', 'README.md', 10), false)
})

test('scanArtifacts 只收候选文件，并统计总数与占用', () => {
  const root = makeWorkspace()
  try {
    const scan = scanArtifacts(root)
    const names = scan.items.map((item) => item.name).sort()
    assert.deepEqual(names, ['session.log', 'shot.png'])
    assert.equal(scan.total, 2)
    assert.equal(scan.bytes, 2048 + 'log line'.length)
    assert.equal(scan.truncated, false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('scanArtifacts 不跟随符号链接，也不进 node_modules', () => {
  const root = makeWorkspace()
  try {
    symlinkSync(join(root, 'tmp', 'shot.png'), join(root, 'linked.png'))
    mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(root, 'node_modules', 'pkg', 'a.png'), 'x')
    const scan = scanArtifacts(root)
    assert.equal(scan.items.some((item) => item.name === 'linked.png'), false)
    assert.equal(scan.items.some((item) => item.rel.startsWith('node_modules/')), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('resolveInside 拒绝越界路径与绝对路径', () => {
  const root = makeWorkspace()
  try {
    assert.equal(resolveInside(root, 'tmp/shot.png'), join(root, 'tmp', 'shot.png'))
    assert.equal(resolveInside(root, '../etc/passwd'), undefined)
    assert.equal(resolveInside(root, '/etc/passwd'), undefined)
    assert.equal(resolveInside(root, 'a\0b'), undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('removeFile 只删工作区内的普通文件', () => {
  const root = makeWorkspace()
  try {
    const outside = join(root, '..', 'outside.txt')
    writeFileSync(outside, 'x')
    assert.deepEqual(removeFile(root, '../outside.txt'), { error: 'denied' })
    assert.equal(existsSync(outside), true)
    rmSync(outside, { force: true })

    const symlink = join(root, 'link.png')
    symlinkSync(join(root, 'tmp', 'shot.png'), symlink)
    assert.deepEqual(removeFile(root, 'link.png'), { error: 'link' })

    const result = removeFile(root, 'tmp/shot.png')
    assert.equal(result.name, 'shot.png')
    assert.equal(result.bytes, 2048)
    assert.equal(existsSync(join(root, 'tmp', 'shot.png')), false)

    assert.deepEqual(removeFile(root, 'tmp/shot.png'), { error: 'missing' })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('relativeOf 与 humanSize', () => {
  assert.equal(relativeOf('/w', '/w/a/b.png'), 'a/b.png')
  assert.equal(relativeOf('/w', '/w'), '')
  assert.equal(humanSize(512), '512 B')
  assert.equal(humanSize(2048), '2.0 KB')
  assert.equal(humanSize(5 * 1024 * 1024), '5.0 MB')
})
