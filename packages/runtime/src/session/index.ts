// OpenCode generation selection
export {selectOpenCodeGeneration} from './generation.js'
export type {UnparseableVersion} from './generation.js'

// Logical session continuity
export {buildLogicalKey, buildSessionTitle} from './logical-key.js'

export type {LogicalSessionKey} from './logical-key.js'

// Types
export type {Logger, SessionMatch, SessionSearchResult, SessionSummary} from './types.js'

// Version detection
export {
  compareVersions,
  DB_FAMILY_BASENAMES,
  DB_MAIN_BASENAME,
  DB_SHM_BASENAME,
  DB_TRANSPORTABLE_BASENAMES,
  DB_V2_FAMILY_BASENAMES,
  DB_V2_MAIN_BASENAME,
  DB_V2_SHM_BASENAME,
  DB_V2_TRANSPORTABLE_BASENAMES,
  DB_V2_WAL_BASENAME,
  DB_WAL_BASENAME,
  getOpenCodeDbPath,
  getSessionDbBasenames,
  isSqliteBackend,
  OPENCODE_SQLITE_VERSION,
} from './version.js'
export type {SessionDbBasenames, SessionGeneration} from './version.js'
