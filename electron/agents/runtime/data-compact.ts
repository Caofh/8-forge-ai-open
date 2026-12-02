import { migrateLegacySessionData } from '../sql-DB/session-db'

export function compactAllSessionEvents(): number {
  return migrateLegacySessionData().events
}

export function compactAllSessionFiles(): number {
  return migrateLegacySessionData().sessions
}

/** 启动时一次性迁移历史 session / events */
export function compactAgentDataOnStartup(): void {
  const migrated = migrateLegacySessionData()
  if (migrated.sessions || migrated.events) {
    console.log(
      `[8-forge-ai] compacted agent data: ${migrated.sessions} session(s), ${migrated.events} event log(s)`,
    )
  }
}
