import crypto from 'crypto';
import { and, desc, eq, inArray, asc } from 'drizzle-orm';
import { db } from './index.ts';
import {
  appReleases,
  browserBookmarks,
  browserHistory,
  conversations,
  memories,
  messages,
  pcActions,
  pcDevices,
  themes,
  updateEvents,
  users,
} from './schema.ts';
import type { RinThemeConfig } from '../shared/theme.ts';
import type {
  MemoryCategory,
  MemoryCitation,
  PcActionStatus,
  PcActionSummary,
  PcActionType,
  PcRiskLevel,
  PcSpecs,
  WebSource,
} from '../shared/types.ts';
import type {
  ReleaseChannel,
  ReleaseFileEntry,
  ReleaseStatus,
  UpdateEventType,
} from '../shared/ota.ts';

function sanitizeDbError(context: string, error: unknown): Error {
  console.error(`[DB] ${context}:`, error);
  return new Error('Database operation failed. Please try again.', { cause: error });
}

// Short-lived in-memory caches to avoid redundant DB round trips on hot chat/voice/vision paths.
const USER_CACHE_TTL_MS = 60_000;
const MEMORY_CACHE_TTL_MS = 60_000;
const DEVICE_CACHE_TTL_MS = 15_000;

const userCache = new Map<string, { value: typeof users.$inferSelect; expiresAt: number }>();
const memoryCache = new Map<
  number,
  { value: Array<typeof memories.$inferSelect>; expiresAt: number }
>();
const onlineDeviceCache = new Map<number, { value: boolean; expiresAt: number }>();

function invalidateUserCacheById(userId: number) {
  for (const [uid, entry] of userCache.entries()) {
    if (entry.value.id === userId) {
      userCache.delete(uid);
    }
  }
}

export function invalidateMemoryCache(userId: number) {
  memoryCache.delete(userId);
}

export function invalidateDeviceCache(userId: number) {
  onlineDeviceCache.delete(userId);
}

export async function getOrCreateUser(
  uid: string,
  email: string,
  displayName?: string | null,
  photoUrl?: string | null
) {
  const cached = userCache.get(uid);
  if (cached && cached.expiresAt > Date.now() && cached.value.email === email) {
    return cached.value;
  }
  try {
    const existing = await db
      .insert(users)
      .values({
        uid,
        email,
        displayName: displayName ?? null,
        photoUrl: photoUrl ?? null,
      })
      .onConflictDoUpdate({
        target: users.uid,
        set: {
          email,
          updatedAt: new Date(),
        },
      })
      .returning();
    const row = existing[0];
    if (row) {
      userCache.set(uid, { value: row, expiresAt: Date.now() + USER_CACHE_TTL_MS });
    }
    return row;
  } catch (error) {
    throw sanitizeDbError('getOrCreateUser', error);
  }
}

export async function updateUserProfile(
  userId: number,
  patch: Partial<{
    displayName: string | null;
    preferredLanguage: string;
    communicationStyle: string;
    voiceName: string;
    speakingSpeed: number;
    autoSpeak: boolean;
    memoryEnabled: boolean;
    activeProject: string | null;
    customInstructions: string | null;
    frequentlyUsedApps: string[];
    captionsEnabled: boolean;
    conversationMode: string;
    activeTheme: RinThemeConfig | null;
    previousTheme: RinThemeConfig | null;
    personalityPreset: string;
    proactiveEnabled: boolean;
    quietMode: boolean;
    dndEnabled: boolean;
    proactiveIntervalSec: number;
    quietHoursStart: string | null;
    quietHoursEnd: string | null;
    voiceMuted: boolean;
    installedVersion: string;
    autoUpdateCheck: boolean;
    remindLaterVersion: string | null;
    remindLaterUntil: Date | null;
    lastUpdateCheckAt: Date | null;
  }>
) {
  try {
    const rows = await db
      .update(users)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(users.id, userId))
      .returning();
    const row = rows[0] ?? null;
    if (row) {
      userCache.set(row.uid, { value: row, expiresAt: Date.now() + USER_CACHE_TTL_MS });
    } else {
      invalidateUserCacheById(userId);
    }
    return row;
  } catch (error) {
    throw sanitizeDbError('updateUserProfile', error);
  }
}

export async function listConversations(userId: number) {
  try {
    return await db
      .select({
        id: conversations.id,
        title: conversations.title,
        language: conversations.language,
        summary: conversations.summary,
        createdAt: conversations.createdAt,
        updatedAt: conversations.updatedAt,
      })
      .from(conversations)
      .where(eq(conversations.userId, userId))
      .orderBy(desc(conversations.updatedAt));
  } catch (error) {
    throw sanitizeDbError('listConversations', error);
  }
}

export async function getConversationForUser(userId: number, conversationId: number) {
  try {
    const rows = await db
      .select()
      .from(conversations)
      .where(and(eq(conversations.id, conversationId), eq(conversations.userId, userId)))
      .limit(1);
    return rows[0] ?? null;
  } catch (error) {
    throw sanitizeDbError('getConversationForUser', error);
  }
}

export async function createConversation(
  userId: number,
  title: string,
  language = 'auto'
) {
  try {
    const rows = await db
      .insert(conversations)
      .values({ userId, title: title.slice(0, 120) || 'New conversation', language })
      .returning();
    return rows[0];
  } catch (error) {
    throw sanitizeDbError('createConversation', error);
  }
}

export async function renameConversation(
  userId: number,
  conversationId: number,
  title: string
) {
  try {
    const rows = await db
      .update(conversations)
      .set({ title: title.slice(0, 120), updatedAt: new Date() })
      .where(and(eq(conversations.id, conversationId), eq(conversations.userId, userId)))
      .returning();
    return rows[0] ?? null;
  } catch (error) {
    throw sanitizeDbError('renameConversation', error);
  }
}

export async function touchConversation(
  userId: number,
  conversationId: number,
  patch: Partial<{ title: string; language: string; summary: string }>
) {
  try {
    await db
      .update(conversations)
      .set({ ...patch, updatedAt: new Date() })
      .where(and(eq(conversations.id, conversationId), eq(conversations.userId, userId)));
  } catch (error) {
    throw sanitizeDbError('touchConversation', error);
  }
}

export async function deleteConversation(userId: number, conversationId: number) {
  try {
    const rows = await db
      .delete(conversations)
      .where(and(eq(conversations.id, conversationId), eq(conversations.userId, userId)))
      .returning({ id: conversations.id });
    return rows.length > 0;
  } catch (error) {
    throw sanitizeDbError('deleteConversation', error);
  }
}

export async function clearAllConversations(userId: number) {
  try {
    await db.delete(conversations).where(eq(conversations.userId, userId));
  } catch (error) {
    throw sanitizeDbError('clearAllConversations', error);
  }
}

export async function listMessages(userId: number, conversationId: number) {
  try {
    return await db
      .select({
        id: messages.id,
        conversationId: messages.conversationId,
        role: messages.role,
        content: messages.content,
        language: messages.language,
        sources: messages.sources,
        memoriesUsed: messages.memoriesUsed,
        pcActions: messages.pcActions,
        mode: messages.mode,
        createdAt: messages.createdAt,
      })
      .from(messages)
      .where(
        and(eq(messages.conversationId, conversationId), eq(messages.userId, userId))
      )
      .orderBy(asc(messages.createdAt), asc(messages.id));
  } catch (error) {
    throw sanitizeDbError('listMessages', error);
  }
}

export async function listRecentMessages(
  userId: number,
  conversationId: number,
  limit = 10
) {
  try {
    const rows = await db
      .select({
        id: messages.id,
        conversationId: messages.conversationId,
        role: messages.role,
        content: messages.content,
        language: messages.language,
        mode: messages.mode,
        createdAt: messages.createdAt,
      })
      .from(messages)
      .where(
        and(eq(messages.conversationId, conversationId), eq(messages.userId, userId))
      )
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(limit);
    return rows.reverse();
  } catch (error) {
    throw sanitizeDbError('listRecentMessages', error);
  }
}

export async function getLatestConversationContext(userId: number, limit = 8) {
  try {
    const [latest] = await db
      .select({
        id: conversations.id,
        title: conversations.title,
        language: conversations.language,
        updatedAt: conversations.updatedAt,
      })
      .from(conversations)
      .where(eq(conversations.userId, userId))
      .orderBy(desc(conversations.updatedAt))
      .limit(1);

    if (!latest) return { conversation: null, messages: [] };

    const recent = await db
      .select({
        role: messages.role,
        content: messages.content,
        createdAt: messages.createdAt,
      })
      .from(messages)
      .where(and(eq(messages.userId, userId), eq(messages.conversationId, latest.id)))
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(limit);

    return {
      conversation: latest,
      messages: recent.reverse(),
    };
  } catch (error) {
    throw sanitizeDbError('getLatestConversationContext', error);
  }
}

export async function insertMessage(input: {
  userId: number;
  conversationId: number;
  role: 'user' | 'assistant' | 'system';
  content: string;
  language?: string | null;
  sources?: WebSource[];
  memoriesUsed?: MemoryCitation[];
  pcActions?: PcActionSummary[];
  mode?: string;
}) {
  try {
    const rows = await db
      .insert(messages)
      .values({
        userId: input.userId,
        conversationId: input.conversationId,
        role: input.role,
        content: input.content,
        language: input.language ?? null,
        sources: input.sources ?? [],
        memoriesUsed: input.memoriesUsed ?? [],
        pcActions: input.pcActions ?? [],
        mode: input.mode ?? 'text',
      })
      .returning();
    await db
      .update(conversations)
      .set({ updatedAt: new Date() })
      .where(eq(conversations.id, input.conversationId));
    return rows[0];
  } catch (error) {
    throw sanitizeDbError('insertMessage', error);
  }
}

export async function listMemories(userId: number, category?: string) {
  try {
    const condition =
      category && category !== 'all'
        ? and(eq(memories.userId, userId), eq(memories.category, category))
        : eq(memories.userId, userId);
    return await db
      .select({
        id: memories.id,
        content: memories.content,
        category: memories.category,
        importance: memories.importance,
        pinned: memories.pinned,
        sourceConversationId: memories.sourceConversationId,
        createdAt: memories.createdAt,
        updatedAt: memories.updatedAt,
      })
      .from(memories)
      .where(condition)
      .orderBy(desc(memories.pinned), desc(memories.importance), desc(memories.updatedAt));
  } catch (error) {
    throw sanitizeDbError('listMemories', error);
  }
}

export async function listMemoriesWithEmbeddings(userId: number) {
  const cached = memoryCache.get(userId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }
  try {
    const rows = await db
      .select()
      .from(memories)
      .where(eq(memories.userId, userId))
      .orderBy(desc(memories.pinned), desc(memories.importance), desc(memories.updatedAt));
    memoryCache.set(userId, { value: rows, expiresAt: Date.now() + MEMORY_CACHE_TTL_MS });
    return rows;
  } catch (error) {
    throw sanitizeDbError('listMemoriesWithEmbeddings', error);
  }
}

export async function createMemory(input: {
  userId: number;
  content: string;
  category: MemoryCategory;
  importance?: number;
  pinned?: boolean;
  sourceConversationId?: number | null;
  embedding?: number[] | null;
  embeddingModel?: string | null;
}) {
  try {
    const rows = await db
      .insert(memories)
      .values({
        userId: input.userId,
        content: input.content.trim(),
        category: input.category,
        importance: Math.min(5, Math.max(1, input.importance ?? 3)),
        pinned: input.pinned ?? false,
        sourceConversationId: input.sourceConversationId ?? null,
        embedding: input.embedding ?? null,
        embeddingModel: input.embeddingModel ?? null,
      })
      .returning({
        id: memories.id,
        content: memories.content,
        category: memories.category,
        importance: memories.importance,
        pinned: memories.pinned,
        sourceConversationId: memories.sourceConversationId,
        createdAt: memories.createdAt,
        updatedAt: memories.updatedAt,
      });
    invalidateMemoryCache(input.userId);
    return rows[0];
  } catch (error) {
    throw sanitizeDbError('createMemory', error);
  }
}

export async function updateMemory(
  userId: number,
  memoryId: number,
  patch: Partial<{
    content: string;
    category: MemoryCategory;
    importance: number;
    pinned: boolean;
    embedding: number[] | null;
    embeddingModel: string | null;
  }>
) {
  try {
    const rows = await db
      .update(memories)
      .set({ ...patch, updatedAt: new Date() })
      .where(and(eq(memories.id, memoryId), eq(memories.userId, userId)))
      .returning({
        id: memories.id,
        content: memories.content,
        category: memories.category,
        importance: memories.importance,
        pinned: memories.pinned,
        sourceConversationId: memories.sourceConversationId,
        createdAt: memories.createdAt,
        updatedAt: memories.updatedAt,
      });
    invalidateMemoryCache(userId);
    return rows[0] ?? null;
  } catch (error) {
    throw sanitizeDbError('updateMemory', error);
  }
}

export async function deleteMemory(userId: number, memoryId: number) {
  try {
    const rows = await db
      .delete(memories)
      .where(and(eq(memories.id, memoryId), eq(memories.userId, userId)))
      .returning({ id: memories.id });
    invalidateMemoryCache(userId);
    return rows.length > 0;
  } catch (error) {
    throw sanitizeDbError('deleteMemory', error);
  }
}

export async function markMemoriesAccessed(userId: number, ids: number[]) {
  if (!ids.length) return;
  try {
    await db
      .update(memories)
      .set({ lastAccessedAt: new Date() })
      .where(and(eq(memories.userId, userId), inArray(memories.id, ids)));
  } catch (error) {
    console.error('[DB] markMemoriesAccessed:', error);
  }
}

export function hashAgentToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export async function createPcDevice(
  userId: number,
  deviceName: string,
  platform: string
) {
  try {
    const pairingCode = `RIN-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const rawToken = `rin_agent_${crypto.randomBytes(24).toString('base64url')}`;
    const tokenHash = hashAgentToken(rawToken);
    const rows = await db
      .insert(pcDevices)
      .values({
        userId,
        deviceName: deviceName.trim().slice(0, 80) || 'My PC',
        platform: platform.trim().slice(0, 40) || 'desktop',
        pairingCode,
        agentTokenHash: tokenHash,
        status: 'paired',
      })
      .returning({
        id: pcDevices.id,
        deviceName: pcDevices.deviceName,
        platform: pcDevices.platform,
        pairingCode: pcDevices.pairingCode,
        status: pcDevices.status,
        lastSeenAt: pcDevices.lastSeenAt,
        specs: pcDevices.specs,
        createdAt: pcDevices.createdAt,
      });
    return { device: rows[0], agentToken: rawToken };
  } catch (error) {
    throw sanitizeDbError('createPcDevice', error);
  }
}

export async function listPcDevices(userId: number) {
  try {
    const rows = await db
      .select({
        id: pcDevices.id,
        deviceName: pcDevices.deviceName,
        platform: pcDevices.platform,
        pairingCode: pcDevices.pairingCode,
        status: pcDevices.status,
        lastSeenAt: pcDevices.lastSeenAt,
        specs: pcDevices.specs,
        createdAt: pcDevices.createdAt,
      })
      .from(pcDevices)
      .where(eq(pcDevices.userId, userId))
      .orderBy(desc(pcDevices.createdAt));

    const cutoff = Date.now() - 90_000;
    return rows.map((d) => ({
      ...d,
      status:
        d.lastSeenAt && new Date(d.lastSeenAt).getTime() > cutoff
          ? ('online' as const)
          : d.lastSeenAt
            ? ('offline' as const)
            : ('paired' as const),
    }));
  } catch (error) {
    throw sanitizeDbError('listPcDevices', error);
  }
}

export async function deletePcDevice(userId: number, deviceId: number) {
  try {
    const rows = await db
      .delete(pcDevices)
      .where(and(eq(pcDevices.id, deviceId), eq(pcDevices.userId, userId)))
      .returning({ id: pcDevices.id });
    invalidateDeviceCache(userId);
    return rows.length > 0;
  } catch (error) {
    throw sanitizeDbError('deletePcDevice', error);
  }
}

export async function hasOnlinePcDeviceCached(userId: number): Promise<boolean> {
  const cached = onlineDeviceCache.get(userId);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }
  const devices = await listPcDevices(userId);
  const online = devices.some((d) => d.status === 'online');
  onlineDeviceCache.set(userId, { value: online, expiresAt: Date.now() + DEVICE_CACHE_TTL_MS });
  return online;
}

export async function verifyDeviceToken(token: string) {
  try {
    const tokenHash = hashAgentToken(token);
    const rows = await db
      .select()
      .from(pcDevices)
      .where(eq(pcDevices.agentTokenHash, tokenHash))
      .limit(1);
    const device = rows[0];
    if (!device) return null;
    const expected = Buffer.from(device.agentTokenHash, 'hex');
    const actual = Buffer.from(tokenHash, 'hex');
    if (expected.length !== actual.length) return null;
    if (!crypto.timingSafeEqual(expected, actual)) return null;
    return device;
  } catch (error) {
    throw sanitizeDbError('verifyDeviceToken', error);
  }
}

export async function updateDeviceHeartbeat(
  deviceId: number,
  specs?: PcSpecs | null
) {
  try {
    await db
      .update(pcDevices)
      .set({
        status: 'online',
        lastSeenAt: new Date(),
        ...(specs ? { specs: { ...specs, updatedAt: new Date().toISOString() } } : {}),
      })
      .where(eq(pcDevices.id, deviceId));
  } catch (error) {
    throw sanitizeDbError('updateDeviceHeartbeat', error);
  }
}

export async function createPcAction(input: {
  userId: number;
  deviceId?: number | null;
  conversationId?: number | null;
  actionType: PcActionType;
  target: string;
  payload?: Record<string, unknown>;
  riskLevel: PcRiskLevel;
  requiresConfirmation: boolean;
  status: PcActionStatus;
}) {
  try {
    const rows = await db
      .insert(pcActions)
      .values({
        userId: input.userId,
        deviceId: input.deviceId ?? null,
        conversationId: input.conversationId ?? null,
        actionType: input.actionType,
        target: input.target.slice(0, 300),
        payload: input.payload ?? {},
        riskLevel: input.riskLevel,
        requiresConfirmation: input.requiresConfirmation,
        status: input.status,
      })
      .returning();
    return rows[0];
  } catch (error) {
    throw sanitizeDbError('createPcAction', error);
  }
}

export async function listPcActions(userId: number) {
  try {
    return await db
      .select()
      .from(pcActions)
      .where(eq(pcActions.userId, userId))
      .orderBy(desc(pcActions.createdAt))
      .limit(100);
  } catch (error) {
    throw sanitizeDbError('listPcActions', error);
  }
}

export async function decidePcAction(
  userId: number,
  actionId: number,
  decision: 'approve' | 'reject'
) {
  try {
    const nextStatus: PcActionStatus = decision === 'approve' ? 'queued' : 'rejected';
    const rows = await db
      .update(pcActions)
      .set({
        status: nextStatus,
        decidedAt: new Date(),
        ...(decision === 'reject' ? { result: 'Rejected by user.' } : {}),
      })
      .where(
        and(
          eq(pcActions.id, actionId),
          eq(pcActions.userId, userId),
          eq(pcActions.status, 'pending_approval')
        )
      )
      .returning();
    return rows[0] ?? null;
  } catch (error) {
    throw sanitizeDbError('decidePcAction', error);
  }
}

export async function pollQueuedPcActionsForDevice(userId: number, deviceId: number) {
  try {
    const rows = await db
      .select()
      .from(pcActions)
      .where(
        and(
          eq(pcActions.userId, userId),
          eq(pcActions.status, 'queued')
        )
      )
      .orderBy(asc(pcActions.createdAt))
      .limit(10);

    return rows.filter((r) => r.deviceId === null || r.deviceId === deviceId);
  } catch (error) {
    throw sanitizeDbError('pollQueuedPcActionsForDevice', error);
  }
}

export async function completePcActionByAgent(
  userId: number,
  deviceId: number,
  actionId: number,
  status: 'executed' | 'failed',
  result: string
) {
  try {
    const rows = await db
      .update(pcActions)
      .set({
        deviceId,
        status,
        result: result.slice(0, 4000),
        executedAt: new Date(),
      })
      .where(and(eq(pcActions.id, actionId), eq(pcActions.userId, userId)))
      .returning();
    return rows[0] ?? null;
  } catch (error) {
    throw sanitizeDbError('completePcActionByAgent', error);
  }
}

// ---- Theme Management ----
export async function listSavedThemes(userId: number) {
  try {
    return await db
      .select()
      .from(themes)
      .where(eq(themes.userId, userId))
      .orderBy(desc(themes.isActive), desc(themes.createdAt));
  } catch (error) {
    throw sanitizeDbError('listSavedThemes', error);
  }
}

export async function saveAndApplyTheme(
  userId: number,
  config: RinThemeConfig,
  saveCustom = true
) {
  try {
    const [currentUser] = await db
      .select({ activeTheme: users.activeTheme })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    const prev = currentUser?.activeTheme ?? null;

    await db
      .update(users)
      .set({
        previousTheme: prev,
        activeTheme: config,
        updatedAt: new Date(),
      })
      .where(eq(users.id, userId));
    invalidateUserCacheById(userId);

    if (saveCustom) {
      await db
        .update(themes)
        .set({ isActive: false })
        .where(eq(themes.userId, userId));
      const [inserted] = await db
        .insert(themes)
        .values({
          userId,
          name: config.name.slice(0, 80) || 'Custom Theme',
          isActive: true,
          isPreset: false,
          config,
        })
        .returning();
      return { activeTheme: config, previousTheme: prev, savedTheme: inserted };
    }
    return { activeTheme: config, previousTheme: prev, savedTheme: null };
  } catch (error) {
    throw sanitizeDbError('saveAndApplyTheme', error);
  }
}

export async function restorePreviousTheme(userId: number) {
  try {
    const [currentUser] = await db
      .select({ activeTheme: users.activeTheme, previousTheme: users.previousTheme })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!currentUser?.previousTheme) return null;
    await db
      .update(users)
      .set({
        activeTheme: currentUser.previousTheme,
        previousTheme: currentUser.activeTheme ?? null,
        updatedAt: new Date(),
      })
      .where(eq(users.id, userId));
    invalidateUserCacheById(userId);
    return currentUser.previousTheme;
  } catch (error) {
    throw sanitizeDbError('restorePreviousTheme', error);
  }
}

export async function deleteSavedTheme(userId: number, themeId: number) {
  try {
    const rows = await db
      .delete(themes)
      .where(and(eq(themes.id, themeId), eq(themes.userId, userId)))
      .returning({ id: themes.id });
    return rows.length > 0;
  } catch (error) {
    throw sanitizeDbError('deleteSavedTheme', error);
  }
}

// ---- Browser Bookmarks & History ----
export async function listBookmarks(userId: number) {
  try {
    return await db
      .select()
      .from(browserBookmarks)
      .where(eq(browserBookmarks.userId, userId))
      .orderBy(desc(browserBookmarks.createdAt));
  } catch (error) {
    throw sanitizeDbError('listBookmarks', error);
  }
}

export async function addBookmark(userId: number, title: string, url: string) {
  try {
    const existing = await db
      .select()
      .from(browserBookmarks)
      .where(and(eq(browserBookmarks.userId, userId), eq(browserBookmarks.url, url)))
      .limit(1);
    if (existing[0]) return existing[0];
    const [row] = await db
      .insert(browserBookmarks)
      .values({ userId, title: title.slice(0, 120) || url, url: url.slice(0, 1000) })
      .returning();
    return row;
  } catch (error) {
    throw sanitizeDbError('addBookmark', error);
  }
}

export async function deleteBookmark(userId: number, bookmarkId: number) {
  try {
    await db
      .delete(browserBookmarks)
      .where(and(eq(browserBookmarks.id, bookmarkId), eq(browserBookmarks.userId, userId)));
  } catch (error) {
    throw sanitizeDbError('deleteBookmark', error);
  }
}

export async function listBrowserHistory(userId: number) {
  try {
    return await db
      .select()
      .from(browserHistory)
      .where(eq(browserHistory.userId, userId))
      .orderBy(desc(browserHistory.visitedAt))
      .limit(60);
  } catch (error) {
    throw sanitizeDbError('listBrowserHistory', error);
  }
}

export async function recordBrowserVisit(userId: number, title: string, url: string) {
  try {
    await db.insert(browserHistory).values({
      userId,
      title: title.slice(0, 140) || url,
      url: url.slice(0, 1000),
    });
  } catch (error) {
    console.error('[DB] recordBrowserVisit:', error);
  }
}

export async function clearBrowserHistory(userId: number) {
  try {
    await db.delete(browserHistory).where(eq(browserHistory.userId, userId));
  } catch (error) {
    throw sanitizeDbError('clearBrowserHistory', error);
  }
}

// ---- Over-The-Air (OTA) Releases & Events ----
export async function getActiveAppRelease() {
  try {
    const active = await db
      .select()
      .from(appReleases)
      .where(eq(appReleases.isActive, true))
      .orderBy(desc(appReleases.publishedAt))
      .limit(1);
    if (active[0]) return active[0];
    const fallback = await db
      .select()
      .from(appReleases)
      .where(eq(appReleases.status, 'stable'))
      .orderBy(desc(appReleases.publishedAt))
      .limit(1);
    return fallback[0] ?? null;
  } catch (error) {
    throw sanitizeDbError('getActiveAppRelease', error);
  }
}

export async function getLatestBetaAppRelease() {
  try {
    const rows = await db
      .select()
      .from(appReleases)
      .where(and(eq(appReleases.channel, 'beta'), eq(appReleases.status, 'stable')))
      .orderBy(desc(appReleases.publishedAt))
      .limit(1);
    return rows[0] ?? null;
  } catch (error) {
    throw sanitizeDbError('getLatestBetaAppRelease', error);
  }
}

export async function getAppReleaseByVersion(version: string) {
  try {
    const rows = await db
      .select()
      .from(appReleases)
      .where(eq(appReleases.version, version))
      .limit(1);
    return rows[0] ?? null;
  } catch (error) {
    throw sanitizeDbError('getAppReleaseByVersion', error);
  }
}

export async function listAppReleases(limit = 25) {
  try {
    return await db
      .select()
      .from(appReleases)
      .orderBy(desc(appReleases.publishedAt))
      .limit(Math.max(1, Math.min(100, limit)));
  } catch (error) {
    throw sanitizeDbError('listAppReleases', error);
  }
}

export async function publishAppReleaseRecord(input: {
  version: string;
  channel: ReleaseChannel;
  summary: string;
  features: string[];
  fixes: string[];
  minSupportedVersion: string;
  isCritical: boolean;
  isRollback?: boolean;
  status?: ReleaseStatus;
  bundlePath: string;
  bundleSha256: string;
  bundleSize: number;
  files: ReleaseFileEntry[];
  signature: string;
  publicKeySpki: string;
  keyFingerprint: string;
  publishedBy: string;
  releasedAt?: string | Date;
  activate?: boolean;
}) {
  try {
    const activate = input.activate !== false;
    const publishedTimestamp = input.releasedAt ? new Date(input.releasedAt) : new Date();
    return await db.transaction(async (tx) => {
      if (activate) {
        await tx.update(appReleases).set({ isActive: false }).where(eq(appReleases.isActive, true));
      }
      const rows = await tx
        .insert(appReleases)
        .values({
          version: input.version,
          channel: input.channel,
          summary: input.summary,
          features: input.features,
          fixes: input.fixes,
          minSupportedVersion: input.minSupportedVersion,
          isCritical: input.isCritical,
          isRollback: Boolean(input.isRollback),
          status: input.status ?? 'stable',
          isActive: activate,
          bundlePath: input.bundlePath,
          bundleSha256: input.bundleSha256,
          bundleSize: input.bundleSize,
          files: input.files,
          signature: input.signature,
          publicKeySpki: input.publicKeySpki,
          keyFingerprint: input.keyFingerprint,
          publishedBy: input.publishedBy,
          publishedAt: publishedTimestamp,
        })
        .onConflictDoUpdate({
          target: appReleases.version,
          set: {
            channel: input.channel,
            summary: input.summary,
            features: input.features,
            fixes: input.fixes,
            minSupportedVersion: input.minSupportedVersion,
            isCritical: input.isCritical,
            isRollback: Boolean(input.isRollback),
            status: input.status ?? 'stable',
            isActive: activate,
            bundlePath: input.bundlePath,
            bundleSha256: input.bundleSha256,
            bundleSize: input.bundleSize,
            files: input.files,
            signature: input.signature,
            publicKeySpki: input.publicKeySpki,
            keyFingerprint: input.keyFingerprint,
            publishedBy: input.publishedBy,
            publishedAt: publishedTimestamp,
          },
        })
        .returning();
      return rows[0];
    });
  } catch (error) {
    throw sanitizeDbError('publishAppReleaseRecord', error);
  }
}

export async function activateRollbackReleaseRecord(params: {
  targetVersion: string;
  signature: string;
  publicKeySpki: string;
  keyFingerprint: string;
  publishedBy: string;
  releasedAt?: string | Date;
}) {
  try {
    const publishedTimestamp = params.releasedAt ? new Date(params.releasedAt) : new Date();
    return await db.transaction(async (tx) => {
      const targetRows = await tx
        .select()
        .from(appReleases)
        .where(eq(appReleases.version, params.targetVersion))
        .limit(1);
      const target = targetRows[0];
      if (!target) return null;

      await tx
        .update(appReleases)
        .set({ isActive: false, status: 'rolled_back' })
        .where(eq(appReleases.isActive, true));

      const updated = await tx
        .update(appReleases)
        .set({
          isActive: true,
          isRollback: true,
          status: 'stable',
          signature: params.signature,
          publicKeySpki: params.publicKeySpki,
          keyFingerprint: params.keyFingerprint,
          publishedBy: params.publishedBy,
          publishedAt: publishedTimestamp,
        })
        .where(eq(appReleases.version, params.targetVersion))
        .returning();
      return updated[0] ?? null;
    });
  } catch (error) {
    throw sanitizeDbError('activateRollbackReleaseRecord', error);
  }
}

export async function recordUpdateEvent(input: {
  userId: number;
  fromVersion: string;
  toVersion: string;
  eventType: UpdateEventType;
  status: 'ok' | 'error';
  details?: string | null;
}) {
  try {
    const rows = await db
      .insert(updateEvents)
      .values({
        userId: input.userId,
        fromVersion: input.fromVersion.slice(0, 40),
        toVersion: input.toVersion.slice(0, 40),
        eventType: input.eventType,
        status: input.status,
        details: input.details ? input.details.slice(0, 500) : null,
      })
      .returning();
    return rows[0];
  } catch (error) {
    throw sanitizeDbError('recordUpdateEvent', error);
  }
}

export async function listUpdateEventsForUser(userId: number, limit = 30) {
  try {
    return await db
      .select()
      .from(updateEvents)
      .where(eq(updateEvents.userId, userId))
      .orderBy(desc(updateEvents.createdAt))
      .limit(Math.max(1, Math.min(100, limit)));
  } catch (error) {
    throw sanitizeDbError('listUpdateEventsForUser', error);
  }
}

