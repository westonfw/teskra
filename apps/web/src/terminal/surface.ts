export interface Disposable {
  dispose(): void
}

export interface TerminalSurface {
  write(data: string): void
  onData(handler: (data: string) => void): Disposable
  onResize(handler: (size: { cols: number; rows: number }) => void): Disposable
}
