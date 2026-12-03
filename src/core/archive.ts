import { once } from 'events';
import { createReadStream, createWriteStream } from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { pipeline } from 'stream/promises';
import * as zlib from 'zlib';
import { CancelledError } from './types';

// A gzip-compressed tar archive, written and read as a stream. It is a plain `.tgz`, so a package
// can be looked into with ordinary tools. Only regular files are stored; anything else found
// while reading (links, devices) is refused.

const BLOCK = 512;
/** The largest size a classic tar header can express: 11 octal digits. */
const MAX_ENTRY_BYTES = 8 * 1024 ** 3 - 1;
const MAX_PAX_BYTES = 1024 * 1024;
const READ_CHUNK = 256 * 1024;

/** The file is not an archive written by this module, or it is cut off or damaged. */
export class ArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArchiveError';
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new CancelledError();
  }
}

/**
 * The path segments of an entry name. Names use forward slashes and are relative;
 * anything that could lead out of the folder an archive is unpacked into is refused.
 */
export function entrySegments(name: string): string[] {
  const segments = name.split('/');
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..' || /[\\\0]/.test(segment))) {
    throw new ArchiveError(`File name not allowed in a package: ${JSON.stringify(name)}`);
  }
  return segments;
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;

/** Whether a file can be given this name on the given system. Windows is the picky one. */
export function usableFileName(segment: string, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'win32') {
    return true;
  }
  return !/[<>:"|?*\x00-\x1f]/.test(segment) && !/[. ]$/.test(segment) && !WINDOWS_RESERVED.test(segment);
}

function padding(size: number): number {
  return (BLOCK - (size % BLOCK)) % BLOCK;
}

function octal(value: number, digits: number): string {
  return value.toString(8).padStart(digits, '0');
}

function checksum(block: Buffer): number {
  let sum = 0;
  for (let index = 0; index < BLOCK; index++) {
    // The checksum field itself counts as eight spaces.
    sum += index >= 148 && index < 156 ? 0x20 : (block[index] as number);
  }
  return sum;
}

function header(name: string, size: number, mtimeMs: number, type: '0' | 'x'): Buffer {
  const block = Buffer.alloc(BLOCK);
  block.write(name, 0, 100, 'latin1');
  block.write('0000644\0', 100, 'latin1'); // mode
  block.write('0000000\0', 108, 'latin1'); // owner
  block.write('0000000\0', 116, 'latin1'); // group
  block.write(`${octal(size, 11)}\0`, 124, 'latin1');
  block.write(`${octal(Math.max(0, Math.floor(mtimeMs / 1000)), 11)}\0`, 136, 'latin1');
  block.write(type, 156, 'latin1');
  block.write('ustar\x0000', 257, 'latin1');
  block.write(`${octal(checksum(block), 6)}\0 `, 148, 'latin1');
  return block;
}

/** One `<length> <key>=<value>\n` record of an extended header; the length counts itself. */
function paxRecord(key: string, value: string): Buffer {
  const body = Buffer.from(` ${key}=${value}\n`, 'utf8');
  let total = body.length + String(body.length).length;
  while (body.length + String(total).length !== total) {
    total = body.length + String(total).length;
  }
  return Buffer.concat([Buffer.from(String(total), 'latin1'), body]);
}

export class ArchiveWriter {
  private failure: unknown;

  private constructor(
    private readonly gzip: zlib.Gzip,
    private readonly flushed: Promise<void>,
  ) {
    flushed.catch((error: unknown) => {
      this.failure = error;
    });
  }

  /** Starts a new archive. `file` must not exist yet. */
  static create(file: string): ArchiveWriter {
    const gzip = zlib.createGzip();
    return new ArchiveWriter(gzip, pipeline(gzip, createWriteStream(file, { flags: 'wx' })));
  }

  private async write(data: Buffer): Promise<void> {
    if (this.failure !== undefined) {
      throw this.failure;
    }
    if (!this.gzip.write(data)) {
      await once(this.gzip, 'drain');
    }
  }

  /**
   * Adds a file under `name`. `source` is its content, or the path of a file of which
   * the first `size` bytes are stored.
   */
  async add(name: string, source: Buffer | string, size: number, mtimeMs: number, signal?: AbortSignal): Promise<void> {
    entrySegments(name);
    if (size > MAX_ENTRY_BYTES) {
      throw new Error(`Too large to pack: ${name}`);
    }
    const plain = /^[\x20-\x7e]*$/.test(name) && name.length <= 100;
    const short = plain ? name : name.replace(/[^\x20-\x7e]/g, '_').slice(-90);
    if (!plain) {
      // Long names and names outside ASCII do not fit the classic header; an extended header carries them.
      const record = paxRecord('path', name);
      await this.write(header(`PaxHeader/${short}`, record.length, mtimeMs, 'x'));
      await this.write(Buffer.concat([record, Buffer.alloc(padding(record.length))]));
    }
    await this.write(header(short, size, mtimeMs, '0'));
    if (typeof source !== 'string') {
      await this.write(source.subarray(0, size));
    } else if (size > 0) {
      let copied = 0;
      for await (const chunk of createReadStream(source, { start: 0, end: size - 1, highWaterMark: READ_CHUNK }) as AsyncIterable<Buffer>) {
        throwIfAborted(signal);
        await this.write(chunk);
        copied += chunk.length;
      }
      if (copied !== size) {
        throw new Error(`${path.basename(source)} changed while it was being packed`);
      }
    }
    await this.write(Buffer.alloc(padding(size)));
  }

  /** Completes the archive. */
  async finish(): Promise<void> {
    await this.write(Buffer.alloc(2 * BLOCK));
    this.gzip.end();
    await this.flushed;
  }

  /** Gives up on the archive. The half-written file is left for the caller to remove. */
  async abort(): Promise<void> {
    this.gzip.destroy();
    await this.flushed.catch(() => undefined);
  }
}

export interface ArchiveEntry {
  readonly name: string;
  readonly size: number;
  readonly mtimeMs: number;
  /** The whole content. Refuses entries larger than `limit` bytes. */
  bytes(limit: number): Promise<Buffer>;
  /** Writes the content to `file`, creating folders as needed, and gives it the entry's modification time. */
  saveTo(file: string): Promise<void>;
}

/** Hands out the bytes of a stream in pieces of a wanted size. */
class ByteSource {
  private chunk: Buffer = Buffer.alloc(0);
  private offset = 0;
  private ended = false;

  constructor(private readonly chunks: AsyncIterator<Buffer>) {}

  /** The next piece, at most `max` bytes long; undefined at the end of the stream. */
  async next(max: number): Promise<Buffer | undefined> {
    while (this.offset >= this.chunk.length) {
      if (this.ended) {
        return undefined;
      }
      const result = await this.chunks.next();
      if (result.done) {
        this.ended = true;
        return undefined;
      }
      this.chunk = result.value;
      this.offset = 0;
    }
    const piece = this.chunk.subarray(this.offset, Math.min(this.chunk.length, this.offset + max));
    this.offset += piece.length;
    return piece;
  }

  /** Exactly `length` bytes; undefined when the stream ends right here. */
  async exactly(length: number): Promise<Buffer | undefined> {
    const pieces: Buffer[] = [];
    let missing = length;
    while (missing > 0) {
      const piece = await this.next(missing);
      if (!piece) {
        if (pieces.length === 0) {
          return undefined;
        }
        throw new ArchiveError('The package is cut off');
      }
      pieces.push(piece);
      missing -= piece.length;
    }
    return pieces.length === 1 ? (pieces[0] as Buffer) : Buffer.concat(pieces);
  }
}

interface Header {
  name: string;
  size: number;
  mtimeMs: number;
  type: string;
}

function field(block: Buffer, start: number, length: number): string {
  const raw = block.subarray(start, start + length);
  const end = raw.indexOf(0);
  return raw.toString('utf8', 0, end < 0 ? raw.length : end);
}

function octalField(block: Buffer, start: number, length: number): number {
  const text = field(block, start, length).trim();
  const value = text === '' ? 0 : /^[0-7]+$/.test(text) ? parseInt(text, 8) : NaN;
  if (Number.isNaN(value)) {
    throw new ArchiveError('The package is damaged');
  }
  return value;
}

/** Null for the all-zero block that ends an archive. */
function parseHeader(block: Buffer): Header | null {
  if (block.every((byte) => byte === 0)) {
    return null;
  }
  if (field(block, 257, 5) !== 'ustar' || octalField(block, 148, 8) !== checksum(block)) {
    throw new ArchiveError('This is not a package, or it is damaged');
  }
  const prefix = field(block, 345, 155);
  const name = field(block, 0, 100);
  return {
    name: prefix ? `${prefix}/${name}` : name,
    size: octalField(block, 124, 12),
    mtimeMs: octalField(block, 136, 12) * 1000,
    type: block[156] === 0 ? '0' : String.fromCharCode(block[156] as number),
  };
}

function parsePax(data: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  let position = 0;
  while (position < data.length) {
    const space = data.indexOf(0x20, position);
    const length = space < 0 ? NaN : Number(data.toString('latin1', position, space));
    if (!Number.isInteger(length) || length <= space - position + 1 || position + length > data.length) {
      throw new ArchiveError('The package is damaged');
    }
    const record = data.toString('utf8', space + 1, position + length - 1);
    const equals = record.indexOf('=');
    if (equals > 0) {
      records.set(record.slice(0, equals), record.slice(equals + 1));
    }
    position += length;
  }
  return records;
}

/**
 * The files in an archive, in the order they were added. An entry's content can only be
 * taken while it is the current one; what is not taken is skipped.
 */
export async function* readArchive(file: string, signal?: AbortSignal): AsyncGenerator<ArchiveEntry, void, void> {
  const input = createReadStream(file);
  const gunzip = zlib.createGunzip();
  // A failure of either stream ends the iteration below with that error.
  const piped = pipeline(input, gunzip).catch(() => undefined);
  const source = new ByteSource((gunzip as AsyncIterable<Buffer>)[Symbol.asyncIterator]());
  try {
    let extended: Map<string, string> | undefined;
    for (;;) {
      throwIfAborted(signal);
      const block = await source.exactly(BLOCK);
      const head = block ? parseHeader(block) : null;
      if (!head) {
        if (!block) {
          throw new ArchiveError('The package is cut off');
        }
        // The archive ends here, but the file is read to its end: that is where gzip keeps
        // the checksum, and reading it is what tells whether the content arrived intact.
        while (await source.next(READ_CHUNK)) {
          // nothing of interest follows
        }
        break;
      }
      if (head.type === 'x' || head.type === 'g') {
        const data = head.size <= MAX_PAX_BYTES ? await source.exactly(head.size + padding(head.size)) : undefined;
        if (!data) {
          throw new ArchiveError('The package is damaged');
        }
        if (head.type === 'x') {
          extended = parsePax(data.subarray(0, head.size));
        }
        continue;
      }
      const name = extended?.get('path') ?? head.name;
      const size = extended?.has('size') ? Number(extended.get('size')) : head.size;
      const mtimeMs = extended?.has('mtime') ? Number(extended.get('mtime')) * 1000 : head.mtimeMs;
      extended = undefined;
      if (!Number.isSafeInteger(size) || size < 0 || !Number.isFinite(mtimeMs)) {
        throw new ArchiveError('The package is damaged');
      }
      if (head.type === '5' && size === 0) {
        continue; // a folder; folders are created as their files arrive
      }
      if (head.type !== '0') {
        throw new ArchiveError(`The package contains something that is not a file: ${JSON.stringify(name)}`);
      }
      entrySegments(name);

      let remaining = size;
      const take = async (sink: (piece: Buffer) => Promise<void> | void): Promise<void> => {
        while (remaining > 0) {
          throwIfAborted(signal);
          const piece = await source.next(Math.min(remaining, READ_CHUNK));
          if (!piece) {
            throw new ArchiveError('The package is cut off');
          }
          remaining -= piece.length;
          await sink(piece);
        }
      };
      yield {
        name,
        size,
        mtimeMs,
        bytes: async (limit) => {
          if (size > limit) {
            throw new ArchiveError(`Unexpectedly large: ${JSON.stringify(name)}`);
          }
          const pieces: Buffer[] = [];
          await take((piece) => void pieces.push(piece));
          return Buffer.concat(pieces);
        },
        saveTo: async (target) => {
          await fsp.mkdir(path.dirname(target), { recursive: true });
          const handle = await fsp.open(target, 'w');
          try {
            await take(async (piece) => {
              for (let written = 0; written < piece.length; ) {
                written += (await handle.write(piece, written)).bytesWritten;
              }
            });
          } finally {
            await handle.close();
          }
          const when = new Date(mtimeMs);
          await fsp.utimes(target, when, when);
        },
      };
      await take(() => undefined);
      if (padding(size) > 0 && !(await source.exactly(padding(size)))) {
        throw new ArchiveError('The package is cut off');
      }
    }
  } catch (error) {
    // zlib reports a file that is not gzip, or a cut-off one, with codes of its own.
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (typeof code === 'string' && code.startsWith('Z_')) {
      throw new ArchiveError('This is not a package, or it is damaged');
    }
    throw error;
  } finally {
    input.destroy();
    gunzip.destroy();
    await piped;
  }
}
