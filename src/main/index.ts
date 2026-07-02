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
import { join } from 'path'
import { promises as fs } from 'fs'
import { statSync, readdirSync, type Dirent } from 'fs'

function createWindow(): void {
  const mainWindow = new BrowserWindow({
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
      contextIsolation: true
    }
  })

  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    try {
      const { protocol } = new URL(details.url)
      if (protocol === 'https:' || protocol === 'http:') {
        void shell.openExternal(details.url).catch(console.error)
      }
    } catch {
      // malformed URL — ignore
    }
    return { action: 'deny' }
  })

  if (process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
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
ipcMain.handle('dialog:openFolder', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory'],
    title: 'Select a folder or disk to scan'
  })
  if (result.canceled || result.filePaths.length === 0) return null
  return result.filePaths[0]
})

// ── IPC: list drives (Windows) or mount points (Linux/Mac) ───────────────────
ipcMain.handle('fs:listDrives', async () => {
  if (process.platform === 'win32') {
    const drives: string[] = []
    for (let i = 65; i <= 90; i++) {
      const drive = `${String.fromCharCode(i)}:\\`
      try {
        statSync(drive)
        drives.push(drive)
      } catch {
        // drive not present
      }
    }
    return drives
  } else if (process.platform === 'darwin') {
    try {
      const entries = readdirSync('/Volumes')
      return entries.map((e) => `/Volumes/${e}`)
    } catch {
      return ['/']
    }
  } else {
    // Linux: return common mount points that exist
    const candidates = ['/', '/home', '/media', '/mnt', '/tmp']
    return candidates.filter((p) => {
      try {
        statSync(p)
        return true
      } catch {
        return false
      }
    })
  }
})

// ── Types shared with renderer ───────────────────────────────────────────────
export interface FolderNode {
  name: string
  path: string
  size: number
  children: FolderNode[]
  errorCount: number
}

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
}
const activeScans = new Map<string, ActiveScan>()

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
  presetNode?: FolderNode
): Promise<FolderNode> {
  if (signal.aborted) throw new ScanCancelledError()

  const name = dirPath.split(/[\\/]/).pop() || dirPath
  const node: FolderNode = presetNode ?? { name, path: dirPath, size: 0, children: [], errorCount: 0 }
  if (onRootCreated) onRootCreated(node)

  stats.dirsEntered += 1
  stats.activeOps += 1
  stats.lastPath = dirPath
  stats.lastActivityAt = Date.now()

  // macOS exposes the same underlying data at more than one path — e.g.
  // /Users is a firmlink to /System/Volumes/Data/Users. Both paths resolve to
  // the same (dev, ino), so the first one scanned "claims" it and any later
  // path pointing at the same directory is skipped instead of double-counted.
  // `visited` is null in "raw scan" mode, where the user wants the old,
  // undeduplicated behavior back.
  if (visited) {
    try {
      const dirStat = await withPermit(semaphore, signal, () => abortable(fs.stat(dirPath), signal))
      const key = `${dirStat.dev}:${dirStat.ino}`
      if (visited.has(key)) {
        stats.activeOps -= 1
        return node
      }
      visited.add(key)
    } catch {
      // stat failed — fall through and let the readdir below report the error
    }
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
      if (entry.isSymbolicLink()) return
      if (entry.isDirectory()) {
        if (onProgress) onProgress(fullPath)
        const childNode: FolderNode = {
          name: entry.name,
          path: fullPath,
          size: 0,
          children: [],
          errorCount: 0
        }
        node.children.push(childNode)
        await scanDirectory(
          fullPath,
          signal,
          excludes,
          stats,
          semaphore,
          visited,
          onProgress,
          undefined,
          [...ancestors, node],
          childNode
        )
      } else if (entry.isFile()) {
        const stat = await withPermit(semaphore, signal, () => abortable(fs.stat(fullPath), signal))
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
        stats.filesStated += 1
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
    dirPath: string,
    scanId: string,
    excludes: string[] = [],
    maxConcurrency: number = DEFAULT_MAX_CONCURRENT,
    rawScan: boolean = false
  ) => {
    const controller = new AbortController()
    const semaphore = new Semaphore(maxConcurrency)
    activeScans.set(scanId, { controller, semaphore })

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
      activeScans.delete(scanId)
    }
  }
)

ipcMain.handle('fs:setScanConcurrency', (_event, scanId: string, maxConcurrency: number) => {
  activeScans.get(scanId)?.semaphore.setCapacity(maxConcurrency)
})

ipcMain.handle('fs:cancelScan', (_event, scanId: string) => {
  debugLog(scanId, 'cancel requested')
  activeScans.get(scanId)?.controller.abort()
})

ipcMain.handle('fs:setDebugMode', (_event, enabled: boolean) => {
  debugEnabled = enabled
  console.log(`[scan] debug mode ${enabled ? 'enabled' : 'disabled'}`)
})

// ── IPC: reveal a file/folder in the OS file manager ─────────────────────────
ipcMain.handle('fs:revealInFolder', (_event, itemPath: string) => {
  shell.showItemInFolder(itemPath)
})

// ── IPC: move a file/folder to the OS trash, with confirmation ───────────────
ipcMain.handle('fs:trashItem', async (event, itemPath: string, itemName: string) => {
  const window = BrowserWindow.fromWebContents(event.sender)
  const options: Electron.MessageBoxOptions = {
    type: 'warning',
    buttons: ['Cancel', 'Move to Trash'],
    defaultId: 0,
    cancelId: 0,
    title: 'Confirm Delete',
    message: `Move "${itemName}" to the trash?`,
    detail: itemPath
  }
  const result = window
    ? await dialog.showMessageBox(window, options)
    : await dialog.showMessageBox(options)
  if (result.response !== 1) return { deleted: false }
  await shell.trashItem(itemPath)
  return { deleted: true }
})

// ── IPC: export scan report as JSON or CSV ───────────────────────────────────
function flattenToCsv(node: FolderNode, rows: string[]): void {
  const escape = (s: string): string => `"${s.replace(/"/g, '""')}"`
  rows.push([escape(node.path), escape(node.name), String(node.size)].join(','))
  for (const child of node.children) flattenToCsv(child, rows)
}

ipcMain.handle(
  'fs:exportReport',
  async (event, root: FolderNode, format: unknown) => {
    if (format !== 'json' && format !== 'csv') {
      throw new Error(`Invalid export format: ${String(format)}`)
    }

    const window = BrowserWindow.fromWebContents(event.sender)
    const options: Electron.SaveDialogOptions = {
      title: 'Export Scan Report',
      defaultPath: `hd-scanner-report.${format}`,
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
      await fs.writeFile(result.filePath, JSON.stringify(root, null, 2), 'utf-8')
    } else {
      const rows = ['path,name,size']
      flattenToCsv(root, rows)
      await fs.writeFile(result.filePath, rows.join('\n'), 'utf-8')
    }
    return { saved: true, filePath: result.filePath }
  }
)
