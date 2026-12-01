import { createBackupPayload } from '@/domain/backup'
import { ensureCalculatedState } from '@/domain/calculations'
import type { AppState } from '@/domain/model'
import type { HomeCoinWebDatabase } from '@/persistence/web/db'
import { normalizeSyncEntityType, type RemoteEntity, type SyncConflict, type SyncEntityType, type SyncOperation, type SyncProvider } from './contracts'
import { applyRemoteEntity, buildRemoteHouseholdState, diffSyncEntities, remoteEntityType, stateEntities } from './entities'
import { IndexedDbSyncQueue } from './queue'
import { publishSyncStatus } from './status'

const LINK_KEY = 'sync-link'
// Older clients advanced their cursor without reading savings goals.
const CURSOR_KEY = 'sync-cursor-v3'
const DEVICE_KEY = 'sync-device-id'

type StateAccess = {
  load(): Promise<AppState | null>
  save(state: AppState): Promise<AppState>
  changed?(state: AppState): void
}

type SyncLink = { householdId: string; ready: boolean; linkedAt: string }

export interface LocalMigrationSummary {
  counts: { accounts: number; categories: number; transactions: number; recurringRules: number }
  duplicateEntityKeys: string[]
  existingEntityKeys: string[]
  backupChecksum: string
  migrationId: string
}

const entityKey = (entityType: SyncEntityType, entityId: string) => `${entityType}:${entityId}`
const normalizedText = (value: unknown) => typeof value === 'string' ? value.trim().toLocaleLowerCase() : ''
const timestampFromPayload = (payload: unknown, fallback: string) => {
  if (!payload || typeof payload !== 'object') return fallback
  const updatedAt = (payload as { updatedAt?: unknown }).updatedAt
  return typeof updatedAt === 'string' && !Number.isNaN(Date.parse(updatedAt)) ? updatedAt : fallback
}
const duplicateFingerprint = (entityType: SyncEntityType, payload: unknown) => {
  const value = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {}
  if (entityType === 'transactions') return `${entityType}:${normalizedText(value.title)}:${value.amountCents ?? ''}:${value.transactionDate ?? ''}`
  if (entityType === 'recurring_rules') return `${entityType}:${normalizedText(value.name)}:${value.amountCents ?? ''}:${value.nextDueDate ?? ''}`
  if (entityType === 'financial_accounts' || entityType === 'categories') return `${entityType}:${normalizedText(value.name)}`
  return `${entityType}:${String(value.id ?? '')}`
}

export class SyncCoordinator {
  readonly queue: IndexedDbSyncQueue
  private queuePromise: Promise<void> | null = null
  private syncPromise: Promise<void> | null = null
  private syncRequested = false
  private stateUpdates: Promise<void> = Promise.resolve()
  private unsubscribeRealtime: (() => void) | null = null
  private retryTimer: ReturnType<typeof setTimeout> | null = null
  private readonly db: HomeCoinWebDatabase
  private readonly provider: SyncProvider
  private readonly state: StateAccess
  private readonly householdId: string
  readonly deviceId: string
  private checkedLegacyGoals = false
  private readonly maximumAttempts: number

  constructor(
    db: HomeCoinWebDatabase,
    provider: SyncProvider,
    state: StateAccess,
    householdId: string,
    deviceId: string,
    maximumAttempts = Number.MAX_SAFE_INTEGER,
  ) {
    this.db = db
    this.provider = provider
    this.state = state
    this.householdId = householdId
    this.deviceId = deviceId
    this.maximumAttempts = maximumAttempts
    this.queue = new IndexedDbSyncQueue(db)
  }

  static async deviceId(db: HomeCoinWebDatabase) {
    const stored = await db.metadata.get(DEVICE_KEY)
    if (typeof stored?.value === 'string') return stored.value
    const value = crypto.randomUUID()
    const updatedAt = new Date().toISOString()
    await db.metadata.put({ key: DEVICE_KEY, value, updatedAt })
    return value
  }

  async link(ready = false) {
    const linkedAt = new Date().toISOString()
    const value: SyncLink = { householdId: this.householdId, ready, linkedAt }
    await this.db.metadata.put({ key: `${LINK_KEY}:${this.householdId}`, value, updatedAt: linkedAt })
  }

  async isReady() {
    const link = await this.db.metadata.get(`${LINK_KEY}:${this.householdId}`)
    const value = link?.value as Partial<SyncLink> | undefined
    return value?.householdId === this.householdId && value.ready === true
  }

  async enqueueStateChanges(previous: AppState, next: AppState) {
    if (!(await this.isReady()) || previous.household.id !== this.householdId) return []
    const createdAt = new Date().toISOString()
    const queued: SyncOperation[] = []
    for (const change of diffSyncEntities(previous, next)) {
      if (change.record.entityType === 'household_members') continue
      const metadata = await this.db.entitySyncMetadata.get(entityKey(change.record.entityType, change.record.entityId))
      if (change.record.entityType === 'savings_goals' && !metadata && change.operation === 'update') change.operation = 'create'
      const operation = await this.queue.enqueueCoalesced({
        id: crypto.randomUUID(), householdId: this.householdId, entityType: change.record.entityType,
        entityId: change.record.entityId, operation: change.operation, payload: change.record.payload,
        baseVersion: metadata?.version ?? 0, createdAt,
      })
      if (operation) queued.push(operation)
    }
    if (queued.length) publishSyncStatus({ status: navigator.onLine ? 'changes-waiting' : 'offline', message: navigator.onLine ? 'Changes waiting' : 'Offline', pending: queued.length })
    return queued
  }

  async prepareLocalMigration(local: AppState): Promise<LocalMigrationSummary> {
    const [backup, remote] = await Promise.all([createBackupPayload(local), this.provider.pull()])
    for (const change of remote.changes) await this.storeRemoteMetadata(change)
    const remoteIds = new Set(remote.changes.map((change) => entityKey(remoteEntityType(change), change.id)))
    const remoteFingerprints = new Set(remote.changes.map((change) => duplicateFingerprint(remoteEntityType(change), change.payload)))
    const localEntities = stateEntities(local).filter((record) => record.entityType !== 'household_members')
    const existingEntityKeys = localEntities.filter((record) => remoteIds.has(entityKey(record.entityType, record.entityId))).map((record) => entityKey(record.entityType, record.entityId))
    const duplicateEntityKeys = localEntities.filter((record) => {
      const key = entityKey(record.entityType, record.entityId)
      return !remoteIds.has(key) && remoteFingerprints.has(duplicateFingerprint(record.entityType, record.payload))
    }).map((record) => entityKey(record.entityType, record.entityId))
    const migrationId = crypto.randomUUID()
    const counts = {
      accounts: local.accounts.length,
      categories: local.categories.length,
      transactions: local.transactions.length,
      recurringRules: local.recurringRules.length,
    }
    await this.db.syncMigrations.put({
      id: migrationId, householdId: this.householdId, createdAt: new Date().toISOString(), counts,
      backupChecksum: backup.checksum, status: 'prepared',
    })
    return { counts, duplicateEntityKeys, existingEntityKeys, backupChecksum: backup.checksum, migrationId }
  }

  async uploadLocalState(local: AppState, summary: LocalMigrationSummary) {
    const duplicateSet = new Set(summary.duplicateEntityKeys)
    const existingSet = new Set(summary.existingEntityKeys)
    const createdAt = new Date().toISOString()
    for (const record of stateEntities(local)) {
      if (record.entityType === 'household_members') continue
      const key = entityKey(record.entityType, record.entityId)
      if (duplicateSet.has(key)) continue
      const metadata = await this.db.entitySyncMetadata.get(entityKey(record.entityType, record.entityId))
      await this.queue.enqueue({
        id: crypto.randomUUID(), householdId: this.householdId, entityType: record.entityType, entityId: record.entityId,
        operation: existingSet.has(key) ? 'update' : 'create', payload: record.payload,
        baseVersion: metadata?.version ?? (existingSet.has(key) ? 1 : 0), createdAt,
      })
    }
    await this.link(true)
    await this.db.syncMigrations.update(summary.migrationId, { status: 'queued' })
    await this.processQueue()
    const [pending, failed, conflicts] = await Promise.all([
      this.queue.list('pending', this.householdId),
      this.queue.list('failed', this.householdId),
      this.db.syncConflicts.where('householdId').equals(this.householdId).filter((item) => item.status === 'unresolved').count(),
    ])
    if (!pending.length && !failed.length && !conflicts) {
      await this.db.syncMigrations.update(summary.migrationId, { status: 'completed', completedAt: new Date().toISOString() })
    }
  }

  async openRemoteHousehold(deviceState?: AppState) {
    publishSyncStatus({ status: 'connecting', message: 'Connecting', pending: 0 })
    try {
      const result = await this.provider.pull()
      const hasSharedData = result.changes.some((remote) => !remote.deletedAt && !['households', 'household_members'].includes(remoteEntityType(remote)))
      if (!hasSharedData) {
        publishSyncStatus({ status: 'local-only', message: 'Local only', pending: 0 })
        return null
      }
      const snapshot = ensureCalculatedState(buildRemoteHouseholdState(this.householdId, result.changes, deviceState))
      const saved = await this.state.save(snapshot)
      for (const remote of result.changes) await this.storeRemoteMetadata(remote)
      this.state.changed?.(saved)
      if (result.cursor) {
        const updatedAt = new Date().toISOString()
        await this.db.metadata.put({ key: `${CURSOR_KEY}:${this.householdId}`, value: result.cursor, updatedAt })
      }
      await this.link(true)
      publishSyncStatus({ status: 'synced', message: 'Synced', pending: 0 })
      return saved
    } catch (error) {
      publishSyncStatus({ status: 'error', message: 'Sync error', pending: 0 })
      throw error
    }
  }

  processQueue() {
    if (this.queuePromise) return this.queuePromise
    const promise = this.processQueueNow()
    this.queuePromise = promise.finally(() => {
      this.queuePromise = null
    })
    return this.queuePromise
  }

  private async processQueueNow() {
    if (!navigator.onLine) {
      const pending = (await this.queue.list('pending', this.householdId)).length
      publishSyncStatus({ status: 'offline', message: 'Offline', pending })
      return
    }
    try {
      let operations = await this.queue.ready(new Date(), this.householdId)
      while (operations.length) {
        publishSyncStatus({ status: 'syncing', message: 'Syncing', pending: operations.length })
        for (const operation of operations) await this.db.syncQueue.update(operation.id, { status: 'syncing' })
        const result = await this.provider.push(operations)
        for (const accepted of result.accepted) {
          const remote = accepted.remote
          const entityType = remoteEntityType(remote)
          await this.db.transaction('rw', this.db.syncQueue, this.db.entitySyncMetadata, async () => {
            await this.db.syncQueue.delete(accepted.operationId)
            const later = await this.db.syncQueue.where('entityId').equals(remote.id).filter((operation) => operation.householdId === this.householdId).toArray()
            for (const operation of later) {
              if (normalizeSyncEntityType(operation.entityType) === entityType && operation.status === 'pending') {
                await this.db.syncQueue.update(operation.id, { baseVersion: remote.version })
              }
            }
            await this.db.entitySyncMetadata.put({
              key: entityKey(entityType, remote.id), householdId: remote.householdId, entityType, entityId: remote.id,
              version: remote.version, status: 'synced', remoteUpdatedAt: remote.updatedAt,
              confirmedDeviceId: remote.deviceId, updatedAt: new Date().toISOString(),
            })
          })
        }
        for (const conflict of result.conflicts) {
          const operation = operations.find((item) => item.id === conflict.operationId)
          if (!operation) continue
          await this.recordConflict(operation, conflict.remote)
        }
        for (const failed of result.failed) await this.queue.retry(failed.operationId, failed.error, this.maximumAttempts)
        operations = await this.queue.ready(new Date(), this.householdId)
      }
      const failedCount = (await this.queue.list('failed', this.householdId)).length
      const conflictCount = await this.db.syncConflicts.where('householdId').equals(this.householdId).filter((item) => item.status === 'unresolved').count()
      const pending = (await this.queue.list('pending', this.householdId)).length
      publishSyncStatus({
        status: conflictCount ? 'conflict' : failedCount ? 'failed' : pending ? 'changes-waiting' : 'synced',
        message: conflictCount ? 'Conflict' : failedCount ? 'Failed' : pending ? 'Changes waiting' : 'Synced', pending: pending + failedCount + conflictCount,
      })
    } finally {
      const pending = await this.queue.list('pending', this.householdId)
      const nextAttemptAt = pending.map((item) => item.nextAttemptAt).filter((value): value is string => Boolean(value)).sort()[0]
      if (nextAttemptAt) {
        if (this.retryTimer) clearTimeout(this.retryTimer)
        const delay = Math.max(0, new Date(nextAttemptAt).getTime() - Date.now())
        this.retryTimer = setTimeout(() => { void this.processQueue() }, delay)
      }
    }
  }

  syncNow() {
    if (this.syncPromise) {
      this.syncRequested = true
      return this.syncPromise
    }
    const promise = (async () => {
      do {
        this.syncRequested = false
        await this.syncNowInternal()
      } while (this.syncRequested)
    })()
    this.syncPromise = promise.finally(() => {
      this.syncPromise = null
    })
    return this.syncPromise
  }

  private async syncNowInternal() {
    if (!(await this.isReady())) return
    try {
      await this.requeueFailedOperations()
      await this.processQueue()
      await this.pull()
      const resolved = await this.resolveConflictsLastWriteWins()
      if (resolved > 0) {
        await this.processQueue()
        await this.pull()
        console.info(`Resolved ${resolved} conflicts, forced sync push.`)
      }
      await this.startRealtime()
      const conflicts = await this.db.syncConflicts.where('householdId').equals(this.householdId).filter((item) => item.status === 'unresolved').count()
      const failed = (await this.queue.list('failed', this.householdId)).length
      const pending = (await this.queue.list('pending', this.householdId)).length
      publishSyncStatus({
        status: conflicts ? 'conflict' : failed ? 'failed' : pending ? 'changes-waiting' : 'synced',
        message: conflicts ? 'Conflict' : failed ? 'Failed' : pending ? 'Changes waiting' : 'Synced',
        pending: conflicts + failed + pending,
      })
    } catch (error) {
      publishSyncStatus({ status: 'error', message: 'Sync error', pending: 0 })
      throw error
    }
  }

  async resolveConflictsLastWriteWins() {
    const conflicts = await this.db.syncConflicts.where('householdId').equals(this.householdId)
      .filter((item) => item.status === 'unresolved').toArray()
    let resolved = 0
    for (const conflict of conflicts) {
      const operation = await this.db.syncQueue.get(conflict.operationId)
      if (!operation) {
        await this.db.syncConflicts.update(conflict.id, { status: 'cancelled' })
        resolved += 1
        continue
      }
      const localUpdatedAt = operation.operation === 'delete'
        ? operation.createdAt
        : timestampFromPayload(conflict.localPayload, operation.createdAt)
      const remoteFallback = conflict.remote?.clientUpdatedAt ?? conflict.remote?.updatedAt ?? ''
      const remoteUpdatedAt = conflict.remote?.deletedAt
        ?? timestampFromPayload(conflict.remote?.payload, remoteFallback)
      const keepLocal = !conflict.remote || localUpdatedAt > remoteUpdatedAt

      if (keepLocal) {
        await this.db.transaction('rw', this.db.syncQueue, this.db.syncConflicts, async () => {
          await this.db.syncQueue.delete(operation.id)
          if (conflict.remote || operation.operation !== 'delete') {
            await this.queue.enqueue({
              id: crypto.randomUUID(), householdId: conflict.householdId, entityType: conflict.entityType,
              entityId: conflict.entityId,
              operation: conflict.remote ? (operation.operation === 'delete' ? 'delete' : 'update') : 'create',
              payload: conflict.localPayload, baseVersion: conflict.remote?.version ?? 0,
              createdAt: localUpdatedAt,
            })
          }
          await this.db.syncConflicts.update(conflict.id, { status: 'keep-mine' })
        })
      } else {
        const local = await this.state.load()
        if (local && conflict.remote) {
          const saved = await this.state.save(ensureCalculatedState(applyRemoteEntity(local, conflict.remote)))
          await this.storeRemoteMetadata(conflict.remote)
          this.state.changed?.(saved)
        }
        await this.db.transaction('rw', this.db.syncQueue, this.db.syncConflicts, async () => {
          await this.db.syncQueue.delete(operation.id)
          await this.db.syncConflicts.update(conflict.id, { status: 'use-remote' })
        })
      }
      resolved += 1
    }
    return resolved
  }

  async retryFailed() {
    await this.requeueFailedOperations()
    await this.processQueue()
  }

  private async requeueFailedOperations() {
    const failed = await this.queue.list('failed', this.householdId)
    for (const operation of failed) {
      await this.db.syncQueue.update(operation.id, { status: 'pending', attempts: 0, lastError: undefined, nextAttemptAt: undefined })
    }
  }

  private async recordConflict(operation: SyncOperation, remote: RemoteEntity | null) {
    const existing = await this.db.syncConflicts.where('operationId').equals(operation.id).filter((item) => item.status === 'unresolved').first()
    if (existing) return
    const conflict: SyncConflict = {
      id: crypto.randomUUID(), operationId: operation.id, householdId: operation.householdId,
      entityType: normalizeSyncEntityType(operation.entityType), entityId: operation.entityId, localPayload: operation.payload,
      remote, createdAt: new Date().toISOString(), status: 'unresolved',
    }
    await this.db.transaction('rw', this.db.syncQueue, this.db.syncConflicts, async () => {
      await this.db.syncQueue.update(operation.id, { status: 'conflict', lastError: 'Remote version differs' })
      await this.db.syncConflicts.put(conflict)
    })
  }

  private async storeRemoteMetadata(remote: RemoteEntity) {
    const entityType = remoteEntityType(remote)
    await this.db.entitySyncMetadata.put({
      key: entityKey(entityType, remote.id), householdId: remote.householdId, entityType, entityId: remote.id,
      version: remote.version, status: 'synced', remoteUpdatedAt: remote.updatedAt,
      confirmedDeviceId: remote.deviceId, updatedAt: new Date().toISOString(),
    })
  }

  private serializeStateUpdate(action: () => Promise<void>) {
    const update = this.stateUpdates.then(action)
    this.stateUpdates = update.catch(() => undefined)
    return update
  }

  pull() {
    return this.serializeStateUpdate(() => this.pullNow())
  }

  private async pullNow() {
    const cursorKey = `${CURSOR_KEY}:${this.householdId}`
    const cursorRecord = await this.db.metadata.get(cursorKey)
    const cursor = typeof cursorRecord?.value === 'string' ? cursorRecord.value : undefined
    const result = await this.provider.pull(cursor)
    let local = await this.state.load()
    if (!local) return
    const applied: RemoteEntity[] = []
    for (const remote of result.changes) {
      const entityType = remoteEntityType(remote)
      const pending = await this.queue.pendingForEntity(entityType, remote.id, this.householdId)
      if (pending.length) {
        const operation = pending[0]
        if (remote.version > operation.baseVersion) await this.recordConflict(operation, remote)
        continue
      }
      const metadata = await this.db.entitySyncMetadata.get(entityKey(entityType, remote.id))
      if (metadata && metadata.version > remote.version) continue
      const replayTransaction = !cursor && entityType === 'transactions'
      if (!replayTransaction && metadata?.version === remote.version) continue
      local = applyRemoteEntity(local, remote)
      applied.push(remote)
    }
    if (applied.length) {
      const saved = await this.state.save(ensureCalculatedState(local))
      for (const remote of applied) await this.storeRemoteMetadata(remote)
      this.state.changed?.(saved)
    }
    if (!this.checkedLegacyGoals && local.household.id === this.householdId) {
      // Prior releases stored goals only on this device. Import each unknown ID once.
      for (const record of stateEntities(local).filter(item => item.entityType === 'savings_goals')) {
        const known = await this.db.entitySyncMetadata.get(entityKey(record.entityType, record.entityId))
        if (known || (await this.queue.pendingForEntity(record.entityType, record.entityId, this.householdId)).length) continue
        await this.queue.enqueue({ id: crypto.randomUUID(), householdId: this.householdId, entityType: record.entityType,
          entityId: record.entityId, operation: 'create', payload: record.payload, baseVersion: 0,
          createdAt: new Date(0).toISOString() })
      }
      this.checkedLegacyGoals = true
      if (local.goals.length) await this.processQueue()
    }
    if (result.cursor) await this.db.metadata.put({ key: cursorKey, value: result.cursor, updatedAt: new Date().toISOString() })
  }

  async startRealtime() {
    if (!this.provider.subscribe || this.unsubscribeRealtime) return
    this.unsubscribeRealtime = await this.provider.subscribe((event) => {
      const remote = event as RemoteEntity
      void this.applyRealtime(remote).catch((error) => {
        publishSyncStatus({ status: 'error', message: 'Sync error', pending: 0 })
        console.error('Realtime update failed; the next pull will retry.', error)
      })
    }, () => {
      // Catch changes committed while the channel was joining or reconnecting.
      void this.pull().catch(error => console.error('Realtime catch-up failed', error))
    })
  }

  private applyRealtime(remote: RemoteEntity) {
    return this.serializeStateUpdate(() => this.applyRealtimeNow(remote))
  }

  private async applyRealtimeNow(remote: RemoteEntity) {
    const entityType = remoteEntityType(remote)
    const metadata = await this.db.entitySyncMetadata.get(entityKey(entityType, remote.id))
    if (metadata && metadata.version >= remote.version) return
    const pending = await this.queue.pendingForEntity(entityType, remote.id, this.householdId)
    if (pending.length) {
      if (remote.version > pending[0].baseVersion) {
        await this.recordConflict(pending[0], remote)
        void this.syncNow()
      }
      return
    }
    const local = await this.state.load()
    if (!local) return
    const saved = await this.state.save(ensureCalculatedState(applyRemoteEntity(local, remote)))
    await this.storeRemoteMetadata(remote)
    this.state.changed?.(saved)
  }

  async resolveConflict(id: string, choice: 'keep-mine' | 'use-remote' | 'cancel') {
    const conflict = await this.db.syncConflicts.get(id)
    if (!conflict || conflict.status !== 'unresolved') return
    if (choice === 'cancel') {
      await this.db.syncConflicts.update(id, { status: 'cancelled' })
      return
    }
    if (choice === 'keep-mine') {
      if (!conflict.remote) throw new Error('The remote item no longer exists. Use remote or cancel.')
      await this.db.syncQueue.delete(conflict.operationId)
      await this.queue.enqueue({
        id: crypto.randomUUID(), householdId: conflict.householdId, entityType: conflict.entityType,
        entityId: conflict.entityId, operation: 'update', payload: conflict.localPayload,
        baseVersion: conflict.remote.version, createdAt: new Date().toISOString(),
      })
      await this.db.syncConflicts.update(id, { status: 'keep-mine' })
      await this.processQueue()
      return
    }
    if (conflict.remote) {
      const local = await this.state.load()
      if (local) {
        const saved = await this.state.save(ensureCalculatedState(applyRemoteEntity(local, conflict.remote)))
        await this.storeRemoteMetadata(conflict.remote)
        this.state.changed?.(saved)
      }
    }
    await this.db.transaction('rw', this.db.syncQueue, this.db.syncConflicts, async () => {
      await this.db.syncQueue.delete(conflict.operationId)
      await this.db.syncConflicts.update(id, { status: 'use-remote' })
    })
  }

  stop() {
    this.unsubscribeRealtime?.()
    this.unsubscribeRealtime = null
    if (this.retryTimer) clearTimeout(this.retryTimer)
    this.retryTimer = null
  }
}
