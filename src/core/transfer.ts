import * as fsp from 'fs/promises';
import { ArchiveError, type ArchiveEntry, ArchiveWriter, readArchive } from './archive';
import type { ClaudeStore, ExportItem, Incoming } from './claude';
import { errorMessage, isUuid, norm, statOrNull } from './fsx';
import { asObject, asString } from './text';
import { CancelledError, type SessionInfo } from './types';

// A package carries conversations from one machine to another. It is a `.tgz` with
//   manifest.json                what is inside, always the first file
//   claude/<id>/project/…        the transcript and what sits next to it in the project folder
//   claude/<id>/file-history/…   snapshots of the files the conversation edited

/** File name extension of a package. */
export const PACKAGE_EXTENSION = 'tgz';

const FORMAT = 'session-sweeper-package';
const VERSION = 1;
const MANIFEST = 'manifest.json';
const MANIFEST_LIMIT = 16 * 1024 * 1024;

export interface PackedConversation {
  provider: 'claude';
  id: string;
  title: string;
  /** The working folder it belonged to on the machine it comes from, when that is known. */
  cwd?: string;
  createdAt?: number;
  modifiedAt: number;
  files: number;
  bytes: number;
  /** It was in use while it was packed, so it may have gone on since. */
  inUse?: boolean;
}

export interface Manifest {
  format: typeof FORMAT;
  version: number;
  exportedAt: string;
  /** The program that wrote the package, e.g. `session-sweeper 0.2.0`. */
  app: string;
  platform: string;
  conversations: PackedConversation[];
}

/**
 * The file cannot be used as a package.
 * - `format`: it is not one, or it is damaged
 * - `version`: it was written by a newer version of this extension
 */
export class PackageError extends Error {
  constructor(
    readonly reason: 'format' | 'version',
    message: string,
  ) {
    super(message);
    this.name = 'PackageError';
  }
}

export type Progress = (doneBytes: number, totalBytes: number) => void;

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new CancelledError();
  }
}

// ------------------------------------------------------------------ exporting

export interface ExportOptions {
  app: string;
  signal?: AbortSignal;
  onProgress?: Progress;
  now?: () => number;
}

export interface ExportResult {
  conversations: PackedConversation[];
  /** Size of the package file. */
  packageBytes: number;
}

/**
 * Writes the given Claude Code conversations into one package at `file`, replacing a file that is already there.
 * The conversations themselves are only read.
 */
export async function exportConversations(store: ClaudeStore, sessions: readonly SessionInfo[], file: string, options: ExportOptions): Promise<ExportResult> {
  // A conversation stored in two project folders is packed once, in its most recent state.
  const chosen = new Map<string, SessionInfo>();
  for (const session of sessions) {
    const other = chosen.get(norm(session.id));
    if (!other || other.modifiedAt < session.modifiedAt) {
      chosen.set(norm(session.id), session);
    }
  }
  // Everything is listed before anything is written: the manifest goes first,
  // so that a package can say what it holds without being unpacked.
  const packed: { conversation: PackedConversation; items: ExportItem[] }[] = [];
  for (const session of chosen.values()) {
    throwIfAborted(options.signal);
    const items = await store.exportItems(session);
    const conversation: PackedConversation = {
      provider: 'claude',
      id: session.id,
      title: session.title,
      modifiedAt: Math.round(session.modifiedAt),
      files: items.length,
      bytes: items.reduce((sum, item) => sum + item.bytes, 0),
    };
    if (session.cwd !== undefined) {
      conversation.cwd = session.cwd;
    }
    if (session.createdAt !== undefined) {
      conversation.createdAt = Math.round(session.createdAt);
    }
    if (session.busy) {
      conversation.inUse = true;
    }
    packed.push({ conversation, items });
  }
  const now = (options.now ?? Date.now)();
  const manifest: Manifest = {
    format: FORMAT,
    version: VERSION,
    exportedAt: new Date(now).toISOString(),
    app: options.app,
    platform: process.platform,
    conversations: packed.map((entry) => entry.conversation),
  };

  const total = manifest.conversations.reduce((sum, conversation) => sum + conversation.bytes, 0);
  let done = 0;
  // Written under another name first, so that a failed export never leaves half a package under the real one.
  const temp = `${file}.sweeper-${process.pid}.tmp`;
  await fsp.rm(temp, { force: true });
  const writer = ArchiveWriter.create(temp);
  try {
    const text = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    await writer.add(MANIFEST, text, text.length, now);
    for (const { conversation, items } of packed) {
      for (const item of items) {
        throwIfAborted(options.signal);
        await writer.add(`claude/${conversation.id}/${item.name}`, item.source, item.bytes, item.mtimeMs, options.signal);
        done += item.bytes;
        options.onProgress?.(done, total);
      }
    }
    await writer.finish();
    await fsp.rename(temp, file);
  } catch (error) {
    await writer.abort();
    await fsp.rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
  return { conversations: manifest.conversations, packageBytes: (await statOrNull(file))?.size ?? 0 };
}

// -------------------------------------------------------------------- reading

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** A point in time, in milliseconds. File systems report fractions, which are of no use here. */
function time(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : undefined;
}

function parseConversation(value: unknown): PackedConversation {
  const raw = asObject(value);
  const id = asString(raw?.id);
  const modifiedAt = time(raw?.modifiedAt);
  const files = count(raw?.files);
  const bytes = count(raw?.bytes);
  if (!raw || raw.provider !== 'claude' || !id || !isUuid(id) || modifiedAt === undefined || files === undefined || bytes === undefined) {
    throw new PackageError('format', 'The list of conversations in the package cannot be read');
  }
  const conversation: PackedConversation = { provider: 'claude', id, title: asString(raw.title) ?? '', modifiedAt, files, bytes };
  const cwd = asString(raw.cwd);
  if (cwd) {
    conversation.cwd = cwd;
  }
  const createdAt = time(raw.createdAt);
  if (createdAt !== undefined) {
    conversation.createdAt = createdAt;
  }
  if (raw.inUse === true) {
    conversation.inUse = true;
  }
  return conversation;
}

async function parseManifest(entry: ArchiveEntry): Promise<Manifest> {
  if (entry.name !== MANIFEST) {
    throw new PackageError('format', 'This is not a Session Sweeper package');
  }
  let raw: Record<string, unknown> | undefined;
  try {
    raw = asObject(JSON.parse((await entry.bytes(MANIFEST_LIMIT)).toString('utf8')) as unknown);
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
  }
  if (!raw || raw.format !== FORMAT || typeof raw.version !== 'number' || !Array.isArray(raw.conversations)) {
    throw new PackageError('format', 'This is not a Session Sweeper package');
  }
  if (raw.version > VERSION) {
    throw new PackageError('version', 'The package was written by a newer version of Session Sweeper');
  }
  const conversations = raw.conversations.map(parseConversation);
  if (new Set(conversations.map((conversation) => norm(conversation.id))).size !== conversations.length) {
    throw new PackageError('format', 'The package lists a conversation twice');
  }
  return {
    format: FORMAT,
    version: raw.version,
    exportedAt: asString(raw.exportedAt) ?? '',
    app: asString(raw.app) ?? '',
    platform: asString(raw.platform) ?? '',
    conversations,
  };
}

function asPackageError(error: unknown): unknown {
  return error instanceof ArchiveError ? new PackageError('format', error.message) : error;
}

/** What a package holds. Only its first few kilobytes are read. */
export async function readPackage(file: string): Promise<Manifest> {
  try {
    for await (const entry of readArchive(file)) {
      return await parseManifest(entry);
    }
  } catch (error) {
    throw asPackageError(error);
  }
  throw new PackageError('format', 'The package is empty');
}

/**
 * Reads a package to its end, which also checks it for damage, and returns the ids of the
 * conversations it holds completely. Used before anything is removed to make room for an import.
 */
export async function verifyPackage(file: string, signal?: AbortSignal): Promise<Set<string>> {
  const seen = new Map<string, { files: number; bytes: number }>();
  let manifest: Manifest | undefined;
  try {
    for await (const entry of readArchive(file, signal)) {
      if (!manifest) {
        manifest = await parseManifest(entry);
        continue;
      }
      const id = /^claude\/([^/]+)\//.exec(entry.name)?.[1];
      if (id !== undefined) {
        const tally = seen.get(norm(id)) ?? { files: 0, bytes: 0 };
        tally.files += 1;
        tally.bytes += entry.size;
        seen.set(norm(id), tally);
      }
    }
  } catch (error) {
    throw asPackageError(error);
  }
  const intact = new Set<string>();
  for (const conversation of manifest?.conversations ?? []) {
    const tally = seen.get(norm(conversation.id));
    if (tally && tally.files === conversation.files && tally.bytes === conversation.bytes) {
      intact.add(norm(conversation.id));
    }
  }
  return intact;
}

// ------------------------------------------------------------------ importing

export interface ImportOptions {
  signal?: AbortSignal;
  onProgress?: Progress;
}

export interface ImportOutcome {
  conversation: PackedConversation;
  /** The working folder it was imported into. */
  cwd: string;
  status: 'imported' | 'failed';
  message?: string;
}

interface Job {
  conversation: PackedConversation;
  cwd: string;
  incoming?: Incoming;
  files: number;
  bytes: number;
  problem?: string;
}

/**
 * Brings conversations from a package onto this machine. `targets` says which ones, and for each
 * the working folder it will belong to here (conversation id → folder). A conversation that already
 * exists here is not overwritten; it fails with a message.
 *
 * Throws when the package itself cannot be read or the import is cancelled. Nothing is left behind then.
 */
export async function importConversations(
  store: ClaudeStore,
  file: string,
  targets: ReadonlyMap<string, string>,
  options: ImportOptions = {},
): Promise<ImportOutcome[]> {
  const wanted = new Map([...targets].map(([id, cwd]) => [norm(id), cwd]));
  const jobs = new Map<string, Job>();
  let listed = false;
  let total = 0;
  let done = 0;
  try {
    for await (const entry of readArchive(file, options.signal)) {
      if (!listed) {
        for (const conversation of (await parseManifest(entry)).conversations) {
          const cwd = wanted.get(norm(conversation.id));
          if (cwd !== undefined) {
            jobs.set(norm(conversation.id), { conversation, cwd, files: 0, bytes: 0 });
            total += conversation.bytes;
          }
        }
        listed = true;
        continue;
      }
      const match = /^claude\/([^/]+)\/(.+)$/.exec(entry.name);
      const job = match ? jobs.get(norm(match[1] as string)) : undefined;
      if (!match || !job) {
        continue; // belongs to a conversation that was not asked for
      }
      job.files += 1;
      job.bytes += entry.size;
      done += entry.size;
      if (job.problem !== undefined) {
        continue;
      }
      try {
        job.incoming ??= await store.receive(job.conversation.id, job.cwd);
        const target = job.incoming.pathFor(match[2] as string);
        if (target !== undefined) {
          await entry.saveTo(target);
        }
      } catch (error) {
        if (error instanceof CancelledError || error instanceof ArchiveError) {
          throw error;
        }
        // Only this conversation is affected; the others in the package go on.
        job.problem = errorMessage(error);
      }
      options.onProgress?.(done, total);
    }
  } catch (error) {
    for (const job of jobs.values()) {
      await job.incoming?.discard();
    }
    throw asPackageError(error);
  }

  const outcomes: ImportOutcome[] = [];
  for (const job of jobs.values()) {
    const { conversation, cwd } = job;
    if (job.problem === undefined && (job.files !== conversation.files || job.bytes !== conversation.bytes)) {
      job.problem = 'The package does not hold all files of this conversation';
    }
    if (job.problem === undefined) {
      try {
        if (!job.incoming) {
          throw new Error('The package does not contain the transcript of this conversation');
        }
        await job.incoming.commit();
      } catch (error) {
        job.problem = errorMessage(error);
      }
    }
    if (job.problem === undefined) {
      outcomes.push({ conversation, cwd, status: 'imported' });
    } else {
      await job.incoming?.discard();
      outcomes.push({ conversation, cwd, status: 'failed', message: job.problem });
    }
  }
  return outcomes;
}
