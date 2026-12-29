// Single synchronous store per Runtime. Transaction failures reach the Runtime's
// IpcResult boundary only after SQLite has rolled back the whole operation.
export {
  createNativeSessionRepository as createSessionStore,
  folderResource,
} from '@teskra/runtime/db/repositories/native-session-repository'
