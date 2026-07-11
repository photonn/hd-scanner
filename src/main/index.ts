// fs.promises.readdir/stat run on libuv's thread pool, which defaults to 4
// threads — far below what the Workers cap (up to 64) is meant to allow on
// fast NVMe drives. Only set a default if the environment hasn't already
// configured one, so explicit user/platform tuning still wins. Must happen
// before the first async fs call (the pool is created lazily on first use),
// so this needs to be at module load.
if (!process.env.UV_THREADPOOL_SIZE) {
  process.env.UV_THREADPOOL_SIZE = '64'
}

import { app, BrowserWindow, ipcMain, dialog, shell } from 'electron'
import { join, relative, resolve, sep, isAbsolute, basename } from 'path'
import { pathToFileURL } from 'url'
import { promises as fs } from 'fs'
import { statSync, readdirSync, type Dirent } from 'fs'
import type { FolderNode } from '../shared/types'

const MAX_PATH_LENGTH = 32_768
const MAX_EXCLUDE_PATTERNS = 100
const MAX_EXCLUDE_PATTERN_LENGTH = 256
const MAX_EXCLUDE_TOTAL_LENGTH = 8_192
const MAX_SCAN_DEPTH = 1_024
const MAX_EXPORT_NODES = 1_000_000
const SCAN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

let mainWindow: BrowserWindow | null = null
const authorizedRootsBySender = new Map<number, Set<string>>()

function assertTrustedSender(event: Electron.IpcMainInvokeEvent): number {
  if (!mainWindow || mainWindow.isDestroyed() || event.sender !== mainWindow.webContents) {
    throw new Error('Unauthorized IPC sender')
  }
  return event.sender.id
}

function requireString(value: unknown, name: string, maxLength = MAX_PATH_LENGTH): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw new Error(`Invalid ${name}`)
  }
  return value
}

function requireScanId(value: unknown): string {
  const scanId = requireString(value, 'scan id', 64)
  if (!SCAN_ID_PATTERN.test(scanId)) throw new Error('Invalid scan id')
  return scanId
}

function requireBoolean(value: unknown, name: string): boolean {
  if (typeof value !== 'boolean') throw new Error(`Invalid ${name}`)
  return value
}

function requireConcurrency(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || !Number.isFinite(value)) {
    throw new Error('Invalid concurrency')
  }
  if (value < MIN_CONCURRENT || value > MAX_CONCURRENT) {
    throw new Error('Concurrency is out of range')
  }
  return value
}

function requireExcludes(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_EXCLUDE_PATTERNS) {
    throw new Error('Invalid exclude patterns')
  }

  let totalLength = 0
  for (const pattern of value) {
    if (typeof pattern !== 'string' || pattern.length > MAX_EXCLUDE_PATTERN_LENGTH) {
      throw new Error('Invalid exclude pattern')
    }
    totalLength += pattern.length
    if (totalLength > MAX_EXCLUDE_TOTAL_LENGTH) throw new Error('Exclude patterns are too large')
  }
  return value
}

function normalizePathForComparison(pathValue: string): string {
  const normalized = resolve(pathValue)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function isPathWithin(rootPath: string, candidatePath: string): boolean {
  const relativePath = relative(
    normalizePathForComparison(rootPath),
    normalizePathForComparison(candidatePath)
  )
  return (
    relativePath === '' ||
    (relativePath !== '..' &&
      !relativePath.startsWith(`..${sep}`) &&
      !isAbsolute(relativePath))
  )
}

async function canonicalizeDirectoryRoot(pathValue: string): Promise<string> {
  try {
    const rootStat = await fs.lstat(pathValue)
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
      throw new Error('invalid directory')
    }
    const canonicalPath = await fs.realpath(pathValue)
    const canonicalStat = await fs.lstat(canonicalPath)
    if (!canonicalStat.isDirectory() || canonicalStat.isSymbolicLink()) {
      throw new Error('invalid directory')
    }
    return canonicalPath
  } catch {
    throw new Error('Directory is not available')
  }
}

async function authorizeDirectoryRoot(senderId: number, pathValue: string): Promise<string> {
  const canonicalPath = await canonicalizeDirectoryRoot(pathValue)
  let roots = authorizedRootsBySender.get(senderId)
  if (!roots) {
    roots = new Set<string>()
    authorizedRootsBySender.set(senderId, roots)
  }
  roots.add(canonicalPath)
  while (roots.size > 16) {
    const oldest = roots.values().next().value
    if (oldest === undefined) break
    roots.delete(oldest)
  }
  return canonicalPath
}

async function requireAuthorizedScanRoot(senderId: number, pathValue: string): Promise<string> {
  const canonicalPath = await canonicalizeDirectoryRoot(pathValue)
  const roots = authorizedRootsBySender.get(senderId)
  if (!roots || ![...roots].some((root) => normalizePathForComparison(root) === normalizePathForComparison(canonicalPath))) {
    throw new Error('Directory was not selected in this window')
  }
  return canonicalPath
}

function getConfiguredRendererUrl(): URL | null {
  const rawUrl = process.env['ELECTRON_RENDERER_URL']
  if (!rawUrl || app.isPackaged) return null

  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    throw new Error('Invalid renderer URL')
  }

  const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]', '::1'])
  if (!['http:', 'https:'].includes(url.protocol) || !loopbackHosts.has(url.hostname)) {
    throw new Error('Renderer URL must use a loopback host')
  }
  return url
}

function isAllowedRendererNavigation(urlValue: string, developmentUrl: URL | null): boolean {
  try {
    const url = new URL(urlValue)
    if (developmentUrl) return url.origin === developmentUrl.origin
    return url.href === pathToFileURL(join(__dirname, '../renderer/index.html')).href
  } catch {
    return false
  }
}

function createWindow(): void {
  const developmentUrl = getConfiguredRendererUrl()
  const createdWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    show: false,
    autoHideMenuBar: true,
    title: 'HD Scanner',
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true
    }
  })
  mainWindow = createdWindow

  createdWindow.on('ready-to-show', () => {
    createdWindow.show()
  })

  createdWindow.webContents.setWindowOpenHandler((details) => {
    try {
      const { protocol } = new URL(details.url)
      if (protocol === 'https:') {
        void shell.openExternal(details.url).catch(console.error)
      }
    } catch {
      // malformed URL — ignore
    }
    return { action: 'deny' }
  })

  createdWindow.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedRendererNavigation(url, developmentUrl)) event.preventDefault()
  })

  const senderId = createdWindow.webContents.id
  createdWindow.on('closed', () => {
    const active = activeScanBySender.get(senderId)
    active?.controller.abort()
    activeScanBySender.delete(senderId)
    completedScans.delete(senderId)
    authorizedRootsBySender.delete(senderId)
    if (mainWindow === createdWindow) mainWindow = null
  })

  if (developmentUrl) {
    createdWindow.loadURL(developmentUrl.toString())
  } else {
    createdWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

app.whenReady().then(() => {
  createWindow()

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

// ── IPC: open folder/disk picker dialog ──────────────────────────────────────
ipcMain.handle('dialog:openFolder', async (event) => {
  const senderId = assertTrustedSender(event)
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory'],
    title: 'Select a folder or disk to scan'
  })
  if (result.canceled || result.filePaths.length === 0) return null
  try {
    return await authorizeDirectoryRoot(senderId, result.filePaths[0])
  } catch {
    return null
  }
})

// ── IPC: list drives (Windows) or mount points (Linux/Mac) ───────────────────
ipcMain.handle('fs:listDrives', async (event) => {
  const senderId = assertTrustedSender(event)
  let candidates: string[]
  if (process.platform === 'win32') {
    candidates = []
    for (let i = 65; i <= 90; i++) {
      const drive = `${String.fromCharCode(i)}:\\`
      try {
        statSync(drive)
        candidates.push(drive)
      } catch {
        // drive not present
      }
    }
  } else if (process.platform === 'darwin') {
    try {
      const entries = readdirSync('/Volumes')
      candidates = entries.map((e) => join('/Volumes', e))
    } catch {
      candidates = ['/']
    }
  } else {
    // Linux: return common mount points that exist
    candidates = ['/', '/home', '/media', '/mnt', '/tmp']
    candidates = candidates.filter((p) => {
      try {
        statSync(p)
        return true
      } catch {
        return false
      }
    })
  }

  const drives: string[] = []
  for (const candidate of candidates) {
    try {
      drives.push(await authorizeDirectoryRoot(senderId, candidate))
    } catch {
      // Ignore mount points that disappear or cannot be read.
    }
  }
  return drives
})

// ── Types shared with renderer ───────────────────────────────────────────────
// ── Exclude pattern matching ─────────────────────────────────────────────────
// Supports plain names ("node_modules") and simple "*" wildcards ("*.cache").
// Patterns are compiled once per scan (see compileExcludes) rather than per entry,
// since isExcluded() runs once per filesystem entry visited.
interface CompiledExcludes {
  exact: Set<string>
  regexes: RegExp[]
}

function compileExcludes(excludes: string[]): CompiledExcludes {
  const exact = new Set<string>()
  const regexes: RegExp[] = []
  for (const pattern of excludes) {
    const p = pattern.trim().toLowerCase()
    if (!p) continue
    if (!p.includes('*')) {
      exact.add(p)
    } else {
      const escaped = p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')
      regexes.push(new RegExp(`^${escaped}$`))
    }
  }
  return { exact, regexes }
}

function isExcluded(name: string, compiled: CompiledExcludes): boolean {
  if (compiled.exact.size === 0 && compiled.regexes.length === 0) return false
  const lower = name.toLowerCase()
  if (compiled.exact.has(lower)) return true
  return compiled.regexes.some((re) => re.test(lower))
}

// ── Active scan tracking (for cancellation + live concurrency changes) ──────
interface ActiveScan {
  controller: AbortController
  semaphore: Semaphore
  senderId: number
  scanId: string
  rootPath: string
  finished: Promise<void>
  finish: () => void
}
interface CompletedScan {
  scanId: string
  rootPath: string
  rootNode: FolderNode
  nodePaths: Set<string>
}
interface AuthorizedItem {
  path: string
  dev: number
  ino: number
}
const activeScans = new Map<string, ActiveScan>()
const activeScanBySender = new Map<number, ActiveScan>()
const completedScans = new Map<number, CompletedScan>()

function requireCompletedScan(senderId: number, scanIdValue: unknown): CompletedScan {
  const scanId = requireScanId(scanIdValue)
  const scan = completedScans.get(senderId)
  if (!scan || scan.scanId !== scanId) throw new Error('Scan is not available')
  return scan
}

function collectNodePaths(rootNode: FolderNode): Set<string> {
  const paths = new Set<string>()
  const pending = [rootNode]
  while (pending.length > 0) {
    const node = pending.pop()
    if (!node) continue
    paths.add(normalizePathForComparison(node.path))
    if (paths.size > MAX_EXPORT_NODES) throw new Error('Scan result is too large')
    for (const child of node.children) pending.push(child)
  }
  return paths
}

async function authorizeItemPath(scan: CompletedScan, pathValue: unknown): Promise<AuthorizedItem> {
  const requestedPath = resolve(requireString(pathValue, 'item path'))
  if (!isPathWithin(scan.rootPath, requestedPath)) throw new Error('Item is outside the scan root')

  const requestedStat = await fs.lstat(requestedPath)
  if (requestedStat.isSymbolicLink()) throw new Error('Symbolic links are not supported')
  const canonicalPath = await fs.realpath(requestedPath)
  if (!isPathWithin(scan.rootPath, canonicalPath)) throw new Error('Item is outside the scan root')
  const canonicalStat = await fs.lstat(canonicalPath)
  if (canonicalStat.isSymbolicLink()) throw new Error('Symbolic links are not supported')
  if (
    requestedStat.dev !== canonicalStat.dev ||
    requestedStat.ino !== canonicalStat.ino
  ) {
    throw new Error('The item changed')
  }
  if (!scan.nodePaths.has(normalizePathForComparison(canonicalPath))) {
    throw new Error('Item is not part of the scan')
  }
  return { path: canonicalPath, dev: canonicalStat.dev, ino: canonicalStat.ino }
}

// ── Debug mode ────────────────────────────────────────────────────────────────
// Toggled from the renderer so the user can watch what a scan is doing in the
// terminal/devtools console in real time — useful for telling apart "still
// scanning something big" from "actually frozen".
let debugEnabled = false

interface ScanStats {
  dirsEntered: number
  filesStated: number
  activeOps: number
  lastPath: string
  lastActivityAt: number
}

function debugLog(scanId: string, ...args: unknown[]): void {
  if (debugEnabled) console.log(`[scan:${scanId.slice(0, 8)}]`, ...args)
}

class ScanCancelledError extends Error {
  constructor() {
    super('Scan cancelled')
    this.name = 'ScanCancelledError'
  }
}

// fs.promises readdir/stat don't support an AbortSignal option, so a hung
// syscall (e.g. an unresponsive network mount) would otherwise keep the scan
// "stuck" forever even after the user cancels. Racing every fs call against
// the signal lets cancellation unblock the promise chain immediately — the
// underlying I/O may keep running in the background, but we stop waiting on it.
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new ScanCancelledError())
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new ScanCancelledError())
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      (err) => {
        signal.removeEventListener('abort', onAbort)
        reject(err)
      }
    )
  })
}

// ── Global concurrency limiter for filesystem syscalls ───────────────────────
// One Semaphore instance is created per scan (see `fs:scanDirectory` below)
// and threaded through every recursive scanDirectory call, gating only the
// actual readdir/stat syscalls. This caps the number of in-flight fs
// operations across the *entire* tree at once. Creating a fresh limiter
// inside each recursive call (the previous approach) only bounds fan-out
// within one directory's immediate children — nesting still multiplies
// concurrency by the branching factor at every level, so any tree with real
// depth/width still floods the OS with thousands of concurrent operations.

// Hard ceiling on the concurrency cap, independent of whatever the renderer
// sends over IPC. The renderer's slider already clamps to this same value,
// but the IPC argument is renderer-controlled input — clamp again here so a
// stray/compromised value can't remove the global fs-op cap entirely.
const MAX_CONCURRENT = 64
const MIN_CONCURRENT = 5

class Semaphore {
  private capacity: number
  private inUse = 0
  private readonly queue: Array<() => void> = []

  constructor(capacity: number) {
    this.capacity = Semaphore.sanitize(capacity)
  }

  // Current cap, exposed so callers can size a companion per-directory
  // dispatch limit (see `runLimited` below) without duplicating the knob.
  get limit(): number {
    return this.capacity
  }

  // Lets the renderer raise/lower the cap on an already-running scan. Raising
  // it immediately wakes queued waiters up to the new capacity; lowering it
  // can't preempt syscalls already in flight, but throttles new ones until
  // `inUse` drops back under the new capacity.
  setCapacity(capacity: number): void {
    this.capacity = Semaphore.sanitize(capacity)
    this.drain()
  }

  acquire(): Promise<void> {
    if (this.inUse < this.capacity) {
      this.inUse += 1
      return Promise.resolve()
    }
    return new Promise<void>((resolve) => this.queue.push(resolve))
  }

  release(): void {
    this.inUse -= 1
    this.drain()
  }

  // `inUse` is incremented here, synchronously, for every waiter woken —
  // not inside the waiter's resumed `await acquire()` continuation. That
  // continuation only runs as a later microtask, so if this loop kept
  // checking a stale `inUse` it could wake far more waiters than there are
  // free slots before any of them got a chance to claim one.
  private drain(): void {
    while (this.inUse < this.capacity && this.queue.length > 0) {
      this.inUse += 1
      const next = this.queue.shift()
      if (next) next()
    }
  }

  private static sanitize(capacity: number): number {
    if (!Number.isFinite(capacity)) return MIN_CONCURRENT
    return Math.min(MAX_CONCURRENT, Math.max(MIN_CONCURRENT, Math.floor(capacity)))
  }
}

// Re-checks `signal` after acquiring the permit (not just before) — a task
// queued on the semaphore can sit there for a while, and the scan may have
// been cancelled during that wait. Without this check, a cancelled scan
// would still kick off a real readdir/stat syscall the moment a slot frees
// up, even though the result is immediately discarded.
async function withPermit<T>(
  semaphore: Semaphore,
  signal: AbortSignal,
  fn: () => Promise<T>
): Promise<T> {
  await semaphore.acquire()
  try {
    if (signal.aborted) throw new ScanCancelledError()
    return await fn()
  } finally {
    semaphore.release()
  }
}

// Bounds how many entries of *this* directory are dispatched at once. The
// semaphore above already caps real fs syscalls globally, but without this,
// `entries.map(...)` would still synchronously create one pending Promise
// (and, for subdirectories, a whole recursive call) per entry — on a
// directory with hundreds of thousands of entries that's a lot of live
// closures sitting around just waiting on the semaphore.
async function runLimited<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  let nextIndex = 0

  async function run(): Promise<void> {
    while (nextIndex < items.length) {
      const item = items[nextIndex++]
      await worker(item)
    }
  }

  const lanes = Math.min(Math.max(1, Math.floor(concurrency)), items.length)
  await Promise.all(Array.from({ length: lanes }, run))
}

// ── Recursive folder scanner ─────────────────────────────────────────────────
// The returned node (and every child node) is mutated in place as the scan
// progresses (size/children fill in incrementally), rather than only being
// populated once the whole subtree resolves. This lets the caller take live
// snapshots of an in-progress scan for real-time rendering.

// IPC arguments are untyped at runtime — a missing/non-finite maxConcurrency
// here falls back to this rather than Semaphore.sanitize()'s floor of 1,
// which would otherwise throttle a scan to a crawl with no clear cause.
const DEFAULT_MAX_CONCURRENT = 10

async function scanDirectory(
  dirPath: string,
  rootPath: string,
  signal: AbortSignal,
  excludes: CompiledExcludes,
  stats: ScanStats,
  semaphore: Semaphore,
  visited: Set<string> | null,
  onProgress?: (scanned: string) => void,
  onRootCreated?: (node: FolderNode) => void,
  // Every ancestor from the root down to (not including) this node. Sizes are
  // added to all of them as soon as a file is stat'd, rather than only to the
  // immediate parent once its whole subtree finishes — otherwise a snapshot
  // taken mid-scan sees size=0 on the root for as long as its first/largest
  // child subtree is still recursing, and the treemap has nothing to paint.
  ancestors: FolderNode[] = [],
  // When scanning a child directory, the parent already created this node and
  // pushed it into its own `children` array *before* recursing (see below) —
  // so this call mutates that same object in place instead of building a
  // disconnected one, which is what lets the parent's live tile grow/appear
  // while the child is still being walked, rather than only popping into
  // existence once the whole child subtree is done.
  presetNode?: FolderNode,
  depth = 0
): Promise<FolderNode> {
  if (signal.aborted) throw new ScanCancelledError()

  const name = basename(dirPath) || dirPath
  const node: FolderNode = presetNode ?? { name, path: dirPath, size: 0, children: [], errorCount: 0 }
  if (onRootCreated) onRootCreated(node)

  stats.dirsEntered += 1
  stats.activeOps += 1
  stats.lastPath = dirPath
  stats.lastActivityAt = Date.now()

  let dirStat: Awaited<ReturnType<typeof fs.lstat>>
  try {
    dirStat = await withPermit(semaphore, signal, () => abortable(fs.lstat(dirPath), signal))
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) throw new Error('not a directory')
    const canonicalPath = await withPermit(semaphore, signal, () =>
      abortable(fs.realpath(dirPath), signal)
    )
    if (!isPathWithin(rootPath, canonicalPath)) throw new Error('outside root')
  } catch {
    stats.activeOps -= 1
    if (signal.aborted) throw new ScanCancelledError()
    node.errorCount = 1
    for (const ancestor of ancestors) ancestor.errorCount += 1
    return node
  }

  // macOS exposes the same underlying data at more than one path — e.g.
  // /Users is a firmlink to /System/Volumes/Data/Users. Both paths resolve to
  // the same (dev, ino), so the first one scanned "claims" it and any later
  // path pointing at the same directory is skipped instead of double-counted.
  // `visited` is null in "raw scan" mode, where the user wants the old,
  // undeduplicated behavior back.
  if (visited) {
    const key = `${dirStat.dev}:${dirStat.ino}`
    if (visited.has(key)) {
      stats.activeOps -= 1
      return node
    }
    visited.add(key)
  }

  let entries: Dirent<string>[]
  try {
    entries = await withPermit(semaphore, signal, () =>
      abortable(fs.readdir(dirPath, { withFileTypes: true, encoding: 'utf8' }), signal)
    )
  } catch {
    stats.activeOps -= 1
    if (signal.aborted) throw new ScanCancelledError()
    node.errorCount = 1
    for (const ancestor of ancestors) ancestor.errorCount += 1
    return node
  }
  stats.activeOps -= 1
  stats.lastActivityAt = Date.now()

  await runLimited(entries, semaphore.limit, async (entry) => {
    if (signal.aborted) return
    if (isExcluded(entry.name, excludes)) return
    const fullPath = join(dirPath, entry.name)
    stats.activeOps += 1
    // Record the path being entered *before* awaiting the (possibly hanging)
    // fs call, not just in `finally` once it resolves — otherwise the
    // heartbeat keeps reporting the previous path while stuck on this one.
    stats.lastPath = fullPath
    stats.lastActivityAt = Date.now()
    try {
      const entryStat = await withPermit(semaphore, signal, () =>
        abortable(fs.lstat(fullPath), signal)
      )
      if (entryStat.isSymbolicLink()) return
      const canonicalEntryPath = await withPermit(semaphore, signal, () =>
        abortable(fs.realpath(fullPath), signal)
      )
      if (!isPathWithin(rootPath, canonicalEntryPath)) return

      if (entryStat.isDirectory()) {
        if (depth >= MAX_SCAN_DEPTH) {
          node.errorCount += 1
          for (const ancestor of ancestors) ancestor.errorCount += 1
          return
        }
        if (onProgress) onProgress(canonicalEntryPath)
        const childNode: FolderNode = {
          name: entry.name,
          path: canonicalEntryPath,
          size: 0,
          children: [],
          errorCount: 0
        }
        node.children.push(childNode)
        await scanDirectory(
          canonicalEntryPath,
          rootPath,
          signal,
          excludes,
          stats,
          semaphore,
          visited,
          onProgress,
          undefined,
          [...ancestors, node],
          childNode,
          depth + 1
        )
      } else if (entryStat.isFile()) {
        const stat = entryStat
        stats.filesStated += 1
        // Only hardlinked files (nlink > 1) need the visited-set check — the
        // vast majority of files have a single link, so skip the Set
        // lookup/growth for them entirely.
        if (visited && stat.nlink > 1) {
          const key = `${stat.dev}:${stat.ino}`
          if (visited.has(key)) return
          visited.add(key)
        }
        node.size += stat.size
        for (const ancestor of ancestors) ancestor.size += stat.size
      }
    } catch {
      if (!signal.aborted) {
        node.errorCount += 1
        for (const ancestor of ancestors) ancestor.errorCount += 1
      }
    } finally {
      stats.activeOps -= 1
      stats.lastActivityAt = Date.now()
    }
  })

  if (signal.aborted) throw new ScanCancelledError()

  node.children.sort((a, b) => b.size - a.size)

  return node
}

// ── IPC: scan a directory, streaming progress + live snapshots ──────────────
const SNAPSHOT_INTERVAL_MS = 400
const HEARTBEAT_INTERVAL_MS = 1000

ipcMain.handle(
  'fs:scanDirectory',
  async (
    event,
    dirPathValue: unknown,
    scanIdValue: unknown,
    excludesValue: unknown = [],
    maxConcurrencyValue: unknown = DEFAULT_MAX_CONCURRENT,
    rawScanValue: unknown = false
  ) => {
    const senderId = assertTrustedSender(event)
    const dirPath = await requireAuthorizedScanRoot(
      senderId,
      requireString(dirPathValue, 'directory path')
    )
    const scanId = requireScanId(scanIdValue)
    const excludes = requireExcludes(excludesValue)
    const maxConcurrency = requireConcurrency(maxConcurrencyValue)
    const rawScan = requireBoolean(rawScanValue, 'raw scan')
    if (activeScans.has(scanId)) throw new Error('Scan is already active')

    const previous = activeScanBySender.get(senderId)
    if (previous) {
      previous.controller.abort()
      await previous.finished
    }

    const controller = new AbortController()
    const semaphore = new Semaphore(maxConcurrency)
    let finishScan!: () => void
    const finished = new Promise<void>((resolve) => {
      finishScan = resolve
    })
    const session: ActiveScan = {
      controller,
      semaphore,
      senderId,
      scanId,
      rootPath: dirPath,
      finished,
      finish: finishScan
    }
    activeScans.set(scanId, session)
    activeScanBySender.set(senderId, session)
    completedScans.delete(senderId)

    const safeSend = (channel: string, ...args: unknown[]): void => {
      if (!event.sender.isDestroyed()) event.sender.send(channel, ...args)
    }

    const onProgress = (scanned: string): void => {
      safeSend('fs:scanProgress', scanId, scanned)
    }

    const stats: ScanStats = {
      dirsEntered: 0,
      filesStated: 0,
      activeOps: 0,
      lastPath: dirPath,
      lastActivityAt: Date.now()
    }
    const startedAt = Date.now()
    debugLog(scanId, 'scan started', dirPath, 'excludes:', excludes)

    let rootNode: FolderNode | null = null
    // Skip the (relatively expensive) deep clone + send when the tree hasn't
    // grown since the last tick — common for small/fast-finishing scans. Also
    // watch errorCount, not just size, so a run of unreadable-but-empty
    // directories (which add errors without adding any bytes) still updates
    // the "N skipped" badge mid-scan instead of only at the very end.
    let lastSnapshotKey = ''
    const snapshotTimer = setInterval(() => {
      if (!rootNode) return
      const key = `${rootNode.size}:${rootNode.errorCount}`
      if (key !== lastSnapshotKey) {
        lastSnapshotKey = key
        safeSend('fs:scanSnapshot', scanId, structuredClone(rootNode))
      }
    }, SNAPSHOT_INTERVAL_MS)

    const heartbeatTimer = setInterval(() => {
      const elapsedMs = Date.now() - startedAt
      const idleMs = Date.now() - stats.lastActivityAt
      const heartbeat = {
        elapsedMs,
        idleMs,
        dirsEntered: stats.dirsEntered,
        filesStated: stats.filesStated,
        activeOps: stats.activeOps,
        lastPath: stats.lastPath
      }
      safeSend('fs:scanHeartbeat', scanId, heartbeat)
      debugLog(
        scanId,
        `heartbeat: dirs=${stats.dirsEntered} files=${stats.filesStated} activeOps=${stats.activeOps} idleMs=${idleMs} lastPath=${stats.lastPath}`
      )
    }, HEARTBEAT_INTERVAL_MS)

    try {
      const result = await scanDirectory(
        dirPath,
        dirPath,
        controller.signal,
        compileExcludes(excludes),
        stats,
        semaphore,
        rawScan ? null : new Set<string>(),
        onProgress,
        (node) => {
          rootNode = node
        }
      )
      if (activeScanBySender.get(senderId) !== session) {
        throw new ScanCancelledError()
      }
      completedScans.set(senderId, {
        scanId,
        rootPath: dirPath,
        rootNode: result,
        nodePaths: collectNodePaths(result)
      })
      debugLog(
        scanId,
        `scan finished in ${Date.now() - startedAt}ms — dirs=${stats.dirsEntered} files=${stats.filesStated}`
      )
      return result
    } catch (err) {
      debugLog(scanId, 'scan ended:', err instanceof Error ? err.message : err)
      throw err
    } finally {
      clearInterval(snapshotTimer)
      clearInterval(heartbeatTimer)
      if (activeScans.get(scanId) === session) activeScans.delete(scanId)
      if (activeScanBySender.get(senderId) === session) activeScanBySender.delete(senderId)
      session.finish()
    }
  }
)

ipcMain.handle(
  'fs:setScanConcurrency',
  (event, scanIdValue: unknown, maxConcurrencyValue: unknown) => {
    const senderId = assertTrustedSender(event)
    const scanId = requireScanId(scanIdValue)
    const maxConcurrency = requireConcurrency(maxConcurrencyValue)
    const scan = activeScans.get(scanId)
    if (!scan || scan.senderId !== senderId) throw new Error('Scan is not active')
    scan.semaphore.setCapacity(maxConcurrency)
  }
)

ipcMain.handle('fs:cancelScan', (event, scanIdValue: unknown) => {
  const senderId = assertTrustedSender(event)
  const scanId = requireScanId(scanIdValue)
  const scan = activeScans.get(scanId)
  if (!scan || scan.senderId !== senderId) return
  debugLog(scanId, 'cancel requested')
  scan.controller.abort()
})

ipcMain.handle('fs:setDebugMode', (event, enabledValue: unknown) => {
  assertTrustedSender(event)
  const enabled = requireBoolean(enabledValue, 'debug mode')
  debugEnabled = !app.isPackaged && enabled
  console.log(`[scan] debug mode ${enabled ? 'enabled' : 'disabled'}`)
})

// ── IPC: reveal a file/folder in the OS file manager ─────────────────────────
ipcMain.handle(
  'fs:revealInFolder',
  async (event, scanIdValue: unknown, itemPathValue: unknown) => {
    const senderId = assertTrustedSender(event)
    const scan = requireCompletedScan(senderId, scanIdValue)
    const item = await authorizeItemPath(scan, itemPathValue)
    shell.showItemInFolder(item.path)
  }
)

// ── IPC: move a file/folder to the OS trash, with confirmation ───────────────
ipcMain.handle(
  'fs:trashItem',
  async (event, scanIdValue: unknown, itemPathValue: unknown) => {
    const senderId = assertTrustedSender(event)
    const scan = requireCompletedScan(senderId, scanIdValue)
    const item = await authorizeItemPath(scan, itemPathValue)
    if (normalizePathForComparison(item.path) === normalizePathForComparison(scan.rootPath)) {
      throw new Error('The scan root cannot be moved to the trash')
    }

    const window = BrowserWindow.fromWebContents(event.sender)
    const options: Electron.MessageBoxOptions = {
      type: 'warning',
      buttons: ['Cancel', 'Move to Trash'],
      defaultId: 0,
      cancelId: 0,
      title: 'Confirm Delete',
      message: `Move "${basename(item.path)}" to the trash?`,
      detail: item.path
    }
    const result = window
      ? await dialog.showMessageBox(window, options)
      : await dialog.showMessageBox(options)
    if (result.response !== 1) return { deleted: false }

    const current = await authorizeItemPath(scan, item.path)
    if (
      normalizePathForComparison(current.path) !== normalizePathForComparison(item.path) ||
      current.dev !== item.dev ||
      current.ino !== item.ino
    ) {
      throw new Error('The item changed before deletion')
    }
    await shell.trashItem(current.path)
    return { deleted: true }
  }
)

// ── IPC: export scan report as JSON or CSV ───────────────────────────────────
function flattenToCsv(node: FolderNode, rows: string[]): void {
  const escape = (value: string): string => {
    const safeValue = /^[\t\r\n =+\-@]/.test(value) ? `'${value}` : value
    return `"${safeValue.replace(/"/g, '""')}"`
  }
  const pending = [node]
  let count = 0
  while (pending.length > 0) {
    const current = pending.pop()
    if (!current) continue
    count += 1
    if (count > MAX_EXPORT_NODES) throw new Error('Scan result is too large')
    rows.push([escape(current.path), escape(current.name), String(current.size)].join(','))
    for (let i = current.children.length - 1; i >= 0; i -= 1) {
      pending.push(current.children[i])
    }
  }
}

ipcMain.handle(
  'fs:exportReport',
  async (event, scanIdValue: unknown, formatValue: unknown) => {
    const senderId = assertTrustedSender(event)
    const scan = requireCompletedScan(senderId, scanIdValue)
    const format = requireString(formatValue, 'export format', 4)
    if (format !== 'json' && format !== 'csv') {
      throw new Error('Invalid export format')
    }

    const window = BrowserWindow.fromWebContents(event.sender)
    const options: Electron.SaveDialogOptions = {
      title: 'Export Scan Report',
      defaultPath: `hd-scanner-report.${format}`,
      properties: ['showOverwriteConfirmation'],
      filters:
        format === 'json'
          ? [{ name: 'JSON', extensions: ['json'] }]
          : [{ name: 'CSV', extensions: ['csv'] }]
    }
    const result = window
      ? await dialog.showSaveDialog(window, options)
      : await dialog.showSaveDialog(options)
    if (result.canceled || !result.filePath) return { saved: false }

    if (format === 'json') {
      await fs.writeFile(result.filePath, JSON.stringify(scan.rootNode, null, 2), 'utf-8')
    } else {
      const rows = ['path,name,size']
      flattenToCsv(scan.rootNode, rows)
      await fs.writeFile(result.filePath, rows.join('\n'), 'utf-8')
    }
    return { saved: true, filePath: result.filePath }
  }
)
