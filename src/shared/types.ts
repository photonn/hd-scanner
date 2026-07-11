export interface FolderNode {
  name: string
  path: string
  size: number
  children: FolderNode[]
  errorCount: number
}

export interface ScanHeartbeat {
  elapsedMs: number
  idleMs: number
  dirsEntered: number
  filesStated: number
  activeOps: number
  lastPath: string
}
