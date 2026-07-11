import { contextBridge, ipcRenderer } from 'electron'
import type { FolderNode, ScanHeartbeat } from '../shared/types'

const api = {
  openFolder: (): Promise<string | null> => ipcRenderer.invoke('dialog:openFolder'),

  listDrives: (): Promise<string[]> => ipcRenderer.invoke('fs:listDrives'),

  scanDirectory: (
    dirPath: string,
    scanId: string,
    excludes: string[],
    maxConcurrency: number,
    rawScan: boolean
  ): Promise<FolderNode> =>
    ipcRenderer.invoke('fs:scanDirectory', dirPath, scanId, excludes, maxConcurrency, rawScan),

  cancelScan: (scanId: string): Promise<void> => ipcRenderer.invoke('fs:cancelScan', scanId),

  setScanConcurrency: (scanId: string, maxConcurrency: number): Promise<void> =>
    ipcRenderer.invoke('fs:setScanConcurrency', scanId, maxConcurrency),

  setDebugMode: (enabled: boolean): Promise<void> =>
    ipcRenderer.invoke('fs:setDebugMode', enabled),

  revealInFolder: (scanId: string, itemPath: string): Promise<void> =>
    ipcRenderer.invoke('fs:revealInFolder', scanId, itemPath),

  trashItem: (scanId: string, itemPath: string): Promise<{ deleted: boolean }> =>
    ipcRenderer.invoke('fs:trashItem', scanId, itemPath),

  exportReport: (
    scanId: string,
    format: 'json' | 'csv'
  ): Promise<{ saved: boolean; filePath?: string }> =>
    ipcRenderer.invoke('fs:exportReport', scanId, format),

  onScanProgress: (callback: (scanId: string, path: string) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, scanId: string, path: string): void =>
      callback(scanId, path)
    ipcRenderer.on('fs:scanProgress', handler)
    return () => ipcRenderer.removeListener('fs:scanProgress', handler)
  },

  onScanSnapshot: (callback: (scanId: string, node: FolderNode) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, scanId: string, node: FolderNode): void =>
      callback(scanId, node)
    ipcRenderer.on('fs:scanSnapshot', handler)
    return () => ipcRenderer.removeListener('fs:scanSnapshot', handler)
  },

  onScanHeartbeat: (callback: (scanId: string, heartbeat: ScanHeartbeat) => void): (() => void) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      scanId: string,
      heartbeat: ScanHeartbeat
    ): void => callback(scanId, heartbeat)
    ipcRenderer.on('fs:scanHeartbeat', handler)
    return () => ipcRenderer.removeListener('fs:scanHeartbeat', handler)
  }
}

contextBridge.exposeInMainWorld('api', api)
