import { relations } from 'drizzle-orm';
import {
  boolean,
  doublePrecision,
  integer,
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';
import type {
  PcActionSummary,
  PcSpecs,
  WebSource,
  MemoryCitation,
} from '../shared/types.ts';
import type { RinThemeConfig } from '../shared/theme.ts';
import type {
  ReleaseChannel,
  ReleaseFileEntry,
  ReleaseStatus,
  UpdateEventType,
} from '../shared/ota.ts';

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  displayName: text('display_name'),
  photoUrl: text('photo_url'),
  preferredLanguage: text('preferred_language').notNull().default('auto'),
  communicationStyle: text('communication_style').notNull().default('balanced'),
  voiceName: text('voice_name').notNull().default('Kore'),
  speakingSpeed: doublePrecision('speaking_speed').notNull().default(1.0),
  autoSpeak: boolean('auto_speak').notNull().default(false),
  memoryEnabled: boolean('memory_enabled').notNull().default(true),
  captionsEnabled: boolean('captions_enabled').notNull().default(true),
  conversationMode: text('conversation_mode').notNull().default('combined'),
  activeTheme: jsonb('active_theme').$type<RinThemeConfig | null>(),
  previousTheme: jsonb('previous_theme').$type<RinThemeConfig | null>(),
  activeProject: text('active_project'),
  customInstructions: text('custom_instructions'),
  frequentlyUsedApps: jsonb('frequently_used_apps').$type<string[]>().notNull().default([]),
  personalityPreset: text('personality_preset').notNull().default('warm'),
  proactiveEnabled: boolean('proactive_enabled').notNull().default(true),
  quietMode: boolean('quiet_mode').notNull().default(false),
  dndEnabled: boolean('dnd_enabled').notNull().default(false),
  proactiveIntervalSec: integer('proactive_interval_sec').notNull().default(180),
  quietHoursStart: text('quiet_hours_start').default('23:00'),
  quietHoursEnd: text('quiet_hours_end').default('07:00'),
  voiceMuted: boolean('voice_muted').notNull().default(false),
  installedVersion: text('installed_version').notNull().default('1.0.0'),
  autoUpdateCheck: boolean('auto_update_check').notNull().default(true),
  remindLaterVersion: text('remind_later_version'),
  remindLaterUntil: timestamp('remind_later_until'),
  lastUpdateCheckAt: timestamp('last_update_check_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const themes = pgTable('themes', {
  id: serial('id').primaryKey(),
  userId: integer('user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull(),
  name: text('name').notNull(),
  isActive: boolean('is_active').notNull().default(false),
  isPreset: boolean('is_preset').notNull().default(false),
  config: jsonb('config').$type<RinThemeConfig>().notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const browserBookmarks = pgTable('browser_bookmarks', {
  id: serial('id').primaryKey(),
  userId: integer('user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull(),
  title: text('title').notNull(),
  url: text('url').notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const browserHistory = pgTable('browser_history', {
  id: serial('id').primaryKey(),
  userId: integer('user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull(),
  title: text('title').notNull(),
  url: text('url').notNull(),
  visitedAt: timestamp('visited_at').defaultNow().notNull(),
});

export const conversations = pgTable('conversations', {
  id: serial('id').primaryKey(),
  userId: integer('user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull(),
  title: text('title').notNull(),
  language: text('language').notNull().default('auto'),
  lastInteractionId: text('last_interaction_id'),
  summary: text('summary'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const messages = pgTable('messages', {
  id: serial('id').primaryKey(),
  conversationId: integer('conversation_id')
    .references(() => conversations.id, { onDelete: 'cascade' })
    .notNull(),
  userId: integer('user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull(),
  role: text('role').notNull(),
  content: text('content').notNull(),
  language: text('language'),
  sources: jsonb('sources').$type<WebSource[]>().notNull().default([]),
  memoriesUsed: jsonb('memories_used').$type<MemoryCitation[]>().notNull().default([]),
  pcActions: jsonb('pc_actions').$type<PcActionSummary[]>().notNull().default([]),
  mode: text('mode').notNull().default('text'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const memories = pgTable('memories', {
  id: serial('id').primaryKey(),
  userId: integer('user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull(),
  content: text('content').notNull(),
  category: text('category').notNull().default('general'),
  importance: integer('importance').notNull().default(3),
  pinned: boolean('pinned').notNull().default(false),
  sourceConversationId: integer('source_conversation_id').references(
    () => conversations.id,
    { onDelete: 'set null' }
  ),
  embedding: doublePrecision('embedding').array(),
  embeddingModel: text('embedding_model'),
  lastAccessedAt: timestamp('last_accessed_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
});

export const pcDevices = pgTable('pc_devices', {
  id: serial('id').primaryKey(),
  userId: integer('user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull(),
  deviceName: text('device_name').notNull(),
  platform: text('platform').notNull().default('desktop'),
  pairingCode: text('pairing_code').notNull().unique(),
  agentTokenHash: text('agent_token_hash').notNull(),
  status: text('status').notNull().default('paired'),
  lastSeenAt: timestamp('last_seen_at'),
  specs: jsonb('specs').$type<PcSpecs | null>(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const pcActions = pgTable('pc_actions', {
  id: serial('id').primaryKey(),
  userId: integer('user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull(),
  deviceId: integer('device_id').references(() => pcDevices.id, {
    onDelete: 'set null',
  }),
  conversationId: integer('conversation_id').references(() => conversations.id, {
    onDelete: 'set null',
  }),
  actionType: text('action_type').notNull(),
  target: text('target').notNull(),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
  riskLevel: text('risk_level').notNull().default('medium'),
  requiresConfirmation: boolean('requires_confirmation').notNull().default(true),
  status: text('status').notNull().default('pending_approval'),
  result: text('result'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  decidedAt: timestamp('decided_at'),
  executedAt: timestamp('executed_at'),
});

export const appReleases = pgTable('app_releases', {
  id: serial('id').primaryKey(),
  version: text('version').notNull().unique(),
  channel: text('channel').$type<ReleaseChannel>().notNull().default('stable'),
  summary: text('summary').notNull(),
  features: jsonb('features').$type<string[]>().notNull().default([]),
  fixes: jsonb('fixes').$type<string[]>().notNull().default([]),
  minSupportedVersion: text('min_supported_version').notNull().default('1.0.0'),
  isCritical: boolean('is_critical').notNull().default(false),
  isRollback: boolean('is_rollback').notNull().default(false),
  status: text('status').$type<ReleaseStatus>().notNull().default('stable'),
  isActive: boolean('is_active').notNull().default(false),
  bundlePath: text('bundle_path').notNull(),
  bundleSha256: text('bundle_sha256').notNull(),
  bundleSize: integer('bundle_size').notNull().default(0),
  files: jsonb('files').$type<ReleaseFileEntry[]>().notNull().default([]),
  signature: text('signature').notNull(),
  publicKeySpki: text('public_key_spki').notNull(),
  keyFingerprint: text('key_fingerprint').notNull(),
  publishedBy: text('published_by'),
  publishedAt: timestamp('published_at').defaultNow().notNull(),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const updateEvents = pgTable('update_events', {
  id: serial('id').primaryKey(),
  userId: integer('user_id')
    .references(() => users.id, { onDelete: 'cascade' })
    .notNull(),
  fromVersion: text('from_version').notNull(),
  toVersion: text('to_version').notNull(),
  eventType: text('event_type').$type<UpdateEventType>().notNull(),
  status: text('status').notNull().default('ok'),
  details: text('details'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
});

export const usersRelations = relations(users, ({ many }) => ({
  conversations: many(conversations),
  memories: many(memories),
  themes: many(themes),
  browserBookmarks: many(browserBookmarks),
  browserHistory: many(browserHistory),
  pcDevices: many(pcDevices),
  pcActions: many(pcActions),
  updateEvents: many(updateEvents),
}));

export const conversationsRelations = relations(conversations, ({ one, many }) => ({
  user: one(users, { fields: [conversations.userId], references: [users.id] }),
  messages: many(messages),
}));

export const messagesRelations = relations(messages, ({ one }) => ({
  conversation: one(conversations, {
    fields: [messages.conversationId],
    references: [conversations.id],
  }),
  user: one(users, { fields: [messages.userId], references: [users.id] }),
}));

export const updateEventsRelations = relations(updateEvents, ({ one }) => ({
  user: one(users, { fields: [updateEvents.userId], references: [users.id] }),
}));

