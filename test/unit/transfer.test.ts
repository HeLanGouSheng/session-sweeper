import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';
import { describe, expect, it } from 'vitest';
import { ArchiveError, ArchiveWriter, readArchive, usableFileName } from '../../src/core/archive';
import { ClaudeStore, projectFolderName } from '../../src/core/claude';
import { PackageError, exportConversations, importConversations, readPackage, verifyPackage } from '../../src/core/transfer';
import { CancelledError, type SessionInfo } from '../../src/core/types';
import { ClaudeFixture, DAY, age, mkdir, scratch, tree, uuid, write } from './helpers';

function open(fixture: ClaudeFixture, platform: NodeJS.Platform = 'win32'): ClaudeStore {
  return new ClaudeStore({ home: fixture.home, tempRoots: [fixture.temp], platform, isAlive: () => false, processes: async () => new Map() });
}

const CWD = 'D:\\work\\alpha';
const SLUG = projectFolderName(CWD);
const ELSEWHERE = 'E:\\elsewhere\\beta';
const A = uuid(1);
const B = uuid(2);

async function row(store: ClaudeStore, id: string): Promise<SessionInfo> {
  const found = (await store.list()).find((session) => session.id === id);
  if (!found) {
    throw new Error(`no row for ${id}`);
  }
  return found;
}

/** A place for a package file. */
function packagePath(): string {
  return path.join(scratch('sweeper-package-'), 'out.tgz');
}

/** A machine with one conversation and everything Claude Code keeps for it, plus things that must stay behind. */
function sourceMachine(): { fixture: ClaudeFixture; transcript: string } {
  const fixture = new ClaudeFixture();
  const transcript = fixture.session({ slug: SLUG, id: A, cwd: CWD, aiTitle: 'Moving day' });
  fixture.extras(SLUG, A);
  fixture.tempDir('D--work-alpha', A);
  fixture.memory(SLUG);
  write(path.join(fixture.home, 'projects', SLUG, 'agent-old.jsonl'), `${JSON.stringify({ sessionId: A, text: 'sub-agent, stored the old way' })}\n`);
  write(path.join(fixture.home, 'projects', SLUG, 'agent-other.jsonl'), `${JSON.stringify({ sessionId: B })}\n`);
  // File systems keep times more precisely than a millisecond.
  const when = Math.floor(Date.now() / 1000) - 2 * 86_400 + 0.123456;
  fs.utimesSync(transcript, when, when);
  return { fixture, transcript };
}

async function exported(fixture: ClaudeFixture, ids: string[] = [A]): Promise<string> {
  const store = open(fixture);
  const file = packagePath();
  await exportConversations(store, await Promise.all(ids.map((id) => row(store, id))), file, { app: 'test' });
  return file;
}

const seconds = (file: string): number => Math.floor(fs.statSync(file).mtimeMs / 1000);

/** Rewrites the tar inside a package, e.g. to make it say things the writer never would. */
function tamper(file: string, change: (tar: Buffer) => Buffer | void): void {
  const tar = zlib.gunzipSync(fs.readFileSync(file));
  fs.writeFileSync(file, zlib.gzipSync(change(tar) ?? tar));
}

/** What an import left in a data folder, apart from the top-level folders Claude Code has anyway. */
function strays(home: string): string[] {
  return tree(home).filter((entry) => entry !== 'projects/' && entry !== 'file-history/');
}

function fixChecksum(tar: Buffer, header: number): void {
  let sum = 0;
  for (let index = 0; index < 512; index++) {
    sum += index >= 148 && index < 156 ? 0x20 : (tar[header + index] as number);
  }
  tar.write(`${sum.toString(8).padStart(6, '0')}\0 `, header + 148, 'latin1');
}

async function names(file: string): Promise<string[]> {
  const found: string[] = [];
  for await (const entry of readArchive(file)) {
    found.push(entry.name);
  }
  return found;
}

/** A hand-made package: a manifest for one conversation and the given files. */
async function handMade(files: Record<string, string>, claimed?: { files: number; bytes: number }): Promise<string> {
  const file = packagePath();
  const actual = { files: Object.keys(files).length, bytes: Object.values(files).reduce((sum, text) => sum + Buffer.byteLength(text), 0) };
  const manifest = {
    format: 'session-sweeper-package',
    version: 1,
    conversations: [{ provider: 'claude', id: A, title: 'Hand-made', cwd: CWD, modifiedAt: 1, ...(claimed ?? actual) }],
  };
  const writer = ArchiveWriter.create(file);
  const add = (name: string, text: string): Promise<void> => writer.add(name, Buffer.from(text), Buffer.byteLength(text), Date.now());
  await add('manifest.json', JSON.stringify(manifest));
  for (const [name, text] of Object.entries(files)) {
    await add(`claude/${A}/${name}`, text);
  }
  await writer.finish();
  return file;
}

describe('archives', () => {
  it('stores files of any name and size and gives them back unchanged', async () => {
    const dir = scratch();
    const big = write(path.join(dir, 'big.bin'), '');
    fs.writeFileSync(big, Buffer.from(Array.from({ length: 700_001 }, (_, index) => (index * 31) % 251)));
    const long = `deep/${'x'.repeat(150)}/file.txt`;
    const file = path.join(dir, 'a.tgz');
    const writer = ArchiveWriter.create(file);
    const when = Date.parse('2026-03-04T05:06:07Z');
    await writer.add('plain.txt', Buffer.from('hello'), 5, when);
    await writer.add('对话/文件 名.txt', Buffer.from('你好'), 6, when);
    await writer.add(long, Buffer.from('long name'), 9, when);
    await writer.add('empty', Buffer.alloc(0), 0, when);
    await writer.add('big.bin', big, 700_001, when);
    await writer.add('part.bin', big, 1000, when); // only the first bytes of a file
    await writer.finish();

    const out = path.join(dir, 'out');
    const seen: Record<string, number> = {};
    for await (const entry of readArchive(file)) {
      seen[entry.name] = entry.size;
      expect(entry.mtimeMs).toBe(when);
      if (entry.name === 'plain.txt') {
        expect((await entry.bytes(100)).toString()).toBe('hello');
      } else if (entry.name !== 'empty') {
        await entry.saveTo(path.join(out, ...entry.name.split('/')));
      } // what is not taken is skipped
    }
    expect(seen).toEqual({ 'plain.txt': 5, '对话/文件 名.txt': 6, [long]: 9, empty: 0, 'big.bin': 700_001, 'part.bin': 1000 });
    expect(fs.readFileSync(path.join(out, '对话', '文件 名.txt'), 'utf8')).toBe('你好');
    expect(fs.readFileSync(path.join(out, ...long.split('/')), 'utf8')).toBe('long name');
    expect(fs.readFileSync(path.join(out, 'big.bin')).equals(fs.readFileSync(big))).toBe(true);
    expect(fs.readFileSync(path.join(out, 'part.bin')).equals(fs.readFileSync(big).subarray(0, 1000))).toBe(true);
    expect(fs.statSync(path.join(out, 'big.bin')).mtimeMs).toBe(when);
  });

  it('refuses names that lead out of the folder, when writing and when reading', async () => {
    const file = path.join(scratch(), 'a.tgz');
    const writer = ArchiveWriter.create(file);
    for (const name of ['../evil', '/etc/passwd', 'a//b', 'a/./b', 'a\\b', '']) {
      await expect(writer.add(name, Buffer.from('x'), 1, 0)).rejects.toBeInstanceOf(ArchiveError);
    }
    await writer.add('aa/evil', Buffer.from('x'), 1, 0);
    await writer.finish();
    expect(await names(file)).toEqual(['aa/evil']);
    tamper(file, (tar) => {
      tar.write('../evil', 0, 'latin1');
      fixChecksum(tar, 0);
    });
    await expect(names(file)).rejects.toThrow(/not allowed/);
  });

  it('refuses links and anything else that is not a file', async () => {
    const file = path.join(scratch(), 'a.tgz');
    const writer = ArchiveWriter.create(file);
    await writer.add('link', Buffer.alloc(0), 0, 0);
    await writer.finish();
    tamper(file, (tar) => {
      tar.write('2', 156, 'latin1'); // a symbolic link
      fixChecksum(tar, 0);
    });
    await expect(names(file)).rejects.toThrow(/not a file/);
  });

  it('notices a file that is cut off, altered, or something else entirely', async () => {
    const dir = scratch();
    const make = async (): Promise<string> => {
      const file = path.join(dir, `${fs.readdirSync(dir).length}.tgz`);
      const writer = ArchiveWriter.create(file);
      await writer.add('a.txt', Buffer.from('x'.repeat(3000)), 3000, 0);
      await writer.finish();
      return file;
    };
    const cut = await make();
    fs.truncateSync(cut, fs.statSync(cut).size - 12);
    await expect(names(cut)).rejects.toBeInstanceOf(ArchiveError);
    const short = await make();
    tamper(short, (tar) => tar.subarray(0, 512 + 3072)); // the end-of-archive mark is gone
    await expect(names(short)).rejects.toBeInstanceOf(ArchiveError);
    const altered = await make();
    tamper(altered, (tar) => void tar.write('b', 0, 'latin1')); // the checksum no longer fits
    await expect(names(altered)).rejects.toBeInstanceOf(ArchiveError);
    await expect(names(write(path.join(dir, 'text.tgz'), 'just some text'))).rejects.toBeInstanceOf(ArchiveError);
    await expect(names(write(path.join(dir, 'empty.tgz'), ''))).rejects.toBeInstanceOf(ArchiveError);
  });

  it('knows which file names Windows does not allow', () => {
    for (const name of ['a:b', 'what?', 'NUL', 'com1.txt', 'ends-with-dot.', 'ends-with-space ', 'tab\there']) {
      expect(usableFileName(name, 'win32')).toBe(false);
      expect(usableFileName(name, 'linux')).toBe(true);
    }
    expect(usableFileName('deadbeef@v1', 'win32')).toBe(true);
  });
});

describe('exporting', () => {
  it('packs the conversation with everything that travels, and nothing that does not', async () => {
    const { fixture } = sourceMachine();
    const file = await exported(fixture);
    expect(await names(file)).toEqual([
      'manifest.json',
      `claude/${A}/project/${A}/subagents/agent-abc.jsonl`,
      `claude/${A}/project/${A}/tool-results/out.txt`,
      `claude/${A}/project/${A}.jsonl`,
      `claude/${A}/project/agent-old.jsonl`,
      `claude/${A}/file-history/deadbeef@v1`,
    ]);
    const manifest = await readPackage(file);
    expect(manifest).toMatchObject({ format: 'session-sweeper-package', version: 1, app: 'test' });
    const transcript = fs.statSync(fixture.transcriptPath(SLUG, A));
    const oldAgent = fs.statSync(path.join(fixture.home, 'projects', SLUG, 'agent-old.jsonl'));
    expect(manifest.conversations).toEqual([
      {
        provider: 'claude',
        id: A,
        title: 'Moving day',
        cwd: CWD,
        createdAt: Date.parse('2026-01-02T03:04:05.000Z'),
        modifiedAt: Math.round(transcript.mtimeMs),
        files: 5,
        bytes: transcript.size + 8 + 6 + oldAgent.size + 16,
      },
    ]);
    expect(await verifyPackage(file)).toEqual(new Set([A]));
  });

  it('changes nothing on the machine it exports from', async () => {
    const { fixture } = sourceMachine();
    const before = tree(fixture.home);
    const when = seconds(fixture.transcriptPath(SLUG, A));
    await exported(fixture);
    expect(tree(fixture.home)).toEqual(before);
    expect(seconds(fixture.transcriptPath(SLUG, A))).toBe(when);
  });

  it('leaves out a line that is still being written', async () => {
    const fixture = new ClaudeFixture();
    const transcript = fixture.session({ slug: SLUG, id: A, cwd: CWD });
    const complete = fs.readFileSync(transcript);
    fs.appendFileSync(transcript, '{"type":"assistant","message":{"role":"assis');
    age(transcript, 2000); // written to a moment ago: in use
    const file = await exported(fixture);
    expect((await readPackage(file)).conversations).toMatchObject([{ id: A, inUse: true, bytes: complete.length }]);
    const target = new ClaudeFixture();
    expect(await importConversations(open(target), file, new Map([[A, CWD]]))).toMatchObject([{ status: 'imported' }]);
    expect(fs.readFileSync(target.transcriptPath(SLUG, A)).equals(complete)).toBe(true);
  });

  it('packs a conversation stored in two project folders once, in its most recent state', async () => {
    const fixture = new ClaudeFixture();
    fixture.session({ slug: SLUG, id: A, cwd: CWD, reply: 'older copy', ageMs: 5 * DAY });
    fixture.session({ slug: 'other-folder', id: A, cwd: CWD, reply: 'newer copy' });
    const store = open(fixture);
    const file = packagePath();
    const result = await exportConversations(store, await store.list(), file, { app: 'test' });
    expect(result.conversations).toHaveLength(1);
    const target = new ClaudeFixture();
    await importConversations(open(target), file, new Map([[A, CWD]]));
    expect(fs.readFileSync(target.transcriptPath(SLUG, A), 'utf8')).toContain('newer copy');
  });

  it('replaces an older package of the same name, and leaves none behind when it is stopped', async () => {
    const { fixture } = sourceMachine();
    const store = open(fixture);
    const file = packagePath();
    fs.writeFileSync(file, 'an older package');
    await exportConversations(store, [await row(store, A)], file, { app: 'test' });
    expect((await readPackage(file)).conversations).toHaveLength(1);

    const stopped = packagePath();
    const abort = new AbortController();
    const half = exportConversations(store, [await row(store, A)], stopped, { app: 'test', signal: abort.signal, onProgress: () => abort.abort() });
    await expect(half).rejects.toBeInstanceOf(CancelledError);
    expect(fs.readdirSync(path.dirname(stopped))).toEqual([]);
  });
});

describe('importing', () => {
  it('rebuilds the conversation on another machine, byte for byte, with its dates', async () => {
    const { fixture, transcript } = sourceMachine();
    const file = await exported(fixture);
    const target = new ClaudeFixture();
    const store = open(target);
    expect(await importConversations(store, file, new Map([[A, CWD]]))).toMatchObject([{ status: 'imported', cwd: CWD, conversation: { id: A } }]);
    expect(tree(target.home)).toEqual(
      [
        'file-history/',
        `file-history/${A}/`,
        `file-history/${A}/deadbeef@v1`,
        'projects/',
        `projects/${SLUG}/`,
        `projects/${SLUG}/${A}/`,
        `projects/${SLUG}/${A}/subagents/`,
        `projects/${SLUG}/${A}/subagents/agent-abc.jsonl`,
        `projects/${SLUG}/${A}/tool-results/`,
        `projects/${SLUG}/${A}/tool-results/out.txt`,
        `projects/${SLUG}/${A}.jsonl`,
        `projects/${SLUG}/agent-old.jsonl`,
      ].sort(),
    );
    // Same folder as on the other machine: the transcript needs no note about a move.
    expect(fs.readFileSync(target.transcriptPath(SLUG, A)).equals(fs.readFileSync(transcript))).toBe(true);
    expect(seconds(target.transcriptPath(SLUG, A))).toBe(seconds(transcript));
    expect(await row(store, A)).toMatchObject({ title: 'Moving day', cwd: CWD, groupKey: SLUG });
    expect((await row(store, A)).busy).toBeUndefined();
    // It is a conversation like any other now.
    expect((await store.plan(await row(store, A))).items.map((item) => path.basename(item.path)).sort()).toEqual([A, A, `${A}.jsonl`, 'agent-old.jsonl'].sort());
  });

  it('tells Claude Code about the new folder when the conversation lands somewhere else', async () => {
    const { fixture, transcript } = sourceMachine();
    const target = new ClaudeFixture();
    const store = open(target);
    await importConversations(store, await exported(fixture), new Map([[A, ELSEWHERE]]));
    const landed = target.transcriptPath(projectFolderName(ELSEWHERE), A);
    const text = fs.readFileSync(landed, 'utf8');
    const original = fs.readFileSync(transcript, 'utf8');
    // The line Claude Code itself writes for a conversation that was moved, as the last one.
    expect(text).toBe(`${original}{"type":"relocated","sessionId":"${A}","relocatedCwd":"E:\\\\elsewhere\\\\beta"}\n`);
    expect(seconds(landed)).toBe(seconds(transcript));
    expect(await row(store, A)).toMatchObject({ title: 'Moving day', cwd: ELSEWHERE, groupKey: projectFolderName(ELSEWHERE) });

    // Moved once more, back to a machine where the first folder exists: the note is updated, not trusted blindly.
    const third = new ClaudeFixture();
    await importConversations(open(third), await exported(target), new Map([[A, CWD]]));
    const lines = fs.readFileSync(third.transcriptPath(SLUG, A), 'utf8').trimEnd().split('\n');
    expect(JSON.parse(lines.at(-1) as string)).toEqual({ type: 'relocated', sessionId: A, relocatedCwd: CWD });
    expect((await row(open(third), A)).cwd).toBe(CWD);
    // And once more into the folder it already names: nothing is added.
    const fourth = new ClaudeFixture();
    await importConversations(open(fourth), await exported(third), new Map([[A, CWD]]));
    expect(fs.readFileSync(fourth.transcriptPath(SLUG, A)).equals(fs.readFileSync(third.transcriptPath(SLUG, A)))).toBe(true);
  });

  it('uses the storage folder Claude Code already made, even when it spells the path differently', async () => {
    const { fixture } = sourceMachine();
    const target = new ClaudeFixture();
    mkdir(path.join(target.home, 'projects', 'd--work-alpha')); // made for d:\work\alpha
    await importConversations(open(target), await exported(fixture), new Map([[A, CWD]]));
    expect(fs.readdirSync(path.join(target.home, 'projects'))).toEqual(['d--work-alpha']);
    expect(fs.existsSync(target.transcriptPath('d--work-alpha', A))).toBe(true);
  });

  it('imports only what was asked for', async () => {
    const fixture = new ClaudeFixture();
    fixture.session({ slug: SLUG, id: A, cwd: CWD, aiTitle: 'First' });
    fixture.session({ slug: SLUG, id: B, cwd: CWD, aiTitle: 'Second' });
    fixture.extras(SLUG, A);
    fixture.extras(SLUG, B);
    const file = await exported(fixture, [A, B]);
    expect((await readPackage(file)).conversations.map((conversation) => conversation.title)).toEqual(['First', 'Second']);
    expect(await verifyPackage(file)).toEqual(new Set([A, B]));
    const target = new ClaudeFixture();
    const outcomes = await importConversations(open(target), file, new Map([[B, ELSEWHERE]]));
    expect(outcomes.map((outcome) => [outcome.conversation.id, outcome.status])).toEqual([[B, 'imported']]);
    expect(tree(target.home).filter((entry) => entry.includes(A))).toEqual([]);
    expect((await open(target).list()).map((session) => session.title)).toEqual(['Second']);
  });

  it('never overwrites a conversation that is already there', async () => {
    const { fixture } = sourceMachine();
    const file = await exported(fixture);
    const target = new ClaudeFixture();
    const existing = target.session({ slug: 'another-folder', id: A, reply: 'the local copy' });
    const before = tree(target.home);
    const outcomes = await importConversations(open(target), file, new Map([[A, CWD]]));
    expect(outcomes).toMatchObject([{ status: 'failed', message: expect.stringContaining('already exists') }]);
    expect(tree(target.home)).toEqual(before);
    expect(fs.readFileSync(existing, 'utf8')).toContain('the local copy');
  });

  it('lets nothing into a project folder that does not belong to the conversation', async () => {
    const target = new ClaudeFixture();
    target.memory(SLUG);
    const file = await handMade({
      [`project/${A}.jsonl`]: `${JSON.stringify({ type: 'user', cwd: CWD, sessionId: A, message: { role: 'user', content: 'hi' } })}\n`,
      'project/memory/MEMORY.md': '- planted note\n',
      [`project/${B}.jsonl`]: '{"planted":"conversation"}\n',
      'project/CLAUDE.md': 'planted instructions',
      'somewhere/else.txt': 'ignored',
      'file-history/abc@v1': 'snapshot',
    });
    expect(await importConversations(open(target), file, new Map([[A, CWD]]))).toMatchObject([{ status: 'imported' }]);
    expect(tree(target.home)).toEqual(
      ['file-history/', `file-history/${A}/`, `file-history/${A}/abc@v1`, 'projects/', `projects/${SLUG}/`, `projects/${SLUG}/${A}.jsonl`, `projects/${SLUG}/memory/`, `projects/${SLUG}/memory/MEMORY.md`].sort(),
    );
    expect(fs.readFileSync(path.join(target.home, 'projects', SLUG, 'memory', 'MEMORY.md'), 'utf8')).toBe('- note\n');
  });

  it('leaves nothing behind when the package turns out to be incomplete', async () => {
    const transcript = `${JSON.stringify({ type: 'user', cwd: CWD, sessionId: A })}\n`;
    const files = { [`project/${A}.jsonl`]: transcript, [`project/${A}/tool-results/out.txt`]: 'output', 'file-history/abc@v1': 'snapshot' };
    const target = new ClaudeFixture();
    const short = await handMade(files, { files: 4, bytes: 999 });
    expect(await verifyPackage(short)).toEqual(new Set());
    expect(await importConversations(open(target), short, new Map([[A, CWD]]))).toMatchObject([{ status: 'failed', message: expect.stringContaining('all files') }]);
    expect(strays(target.home)).toEqual([]);

    const noTranscript = await handMade({ [`project/${A}/tool-results/out.txt`]: 'output' });
    expect(await importConversations(open(target), noTranscript, new Map([[A, CWD]]))).toMatchObject([{ status: 'failed', message: expect.stringContaining('transcript') }]);
    expect(strays(target.home)).toEqual([]);

    const cut = await handMade(files);
    fs.truncateSync(cut, fs.statSync(cut).size - 12);
    await expect(importConversations(open(target), cut, new Map([[A, CWD]]))).rejects.toBeInstanceOf(PackageError);
    await expect(verifyPackage(cut)).rejects.toBeInstanceOf(PackageError);
    expect(strays(target.home)).toEqual([]);
  });

  it('leaves nothing behind when it is stopped', async () => {
    const { fixture } = sourceMachine();
    const file = await exported(fixture);
    const target = new ClaudeFixture();
    const abort = new AbortController();
    const outcome = importConversations(open(target), file, new Map([[A, CWD]]), { signal: abort.signal, onProgress: () => abort.abort() });
    await expect(outcome).rejects.toBeInstanceOf(CancelledError);
    expect(strays(target.home)).toEqual([]);
  });

  it('is not mistaken for leftovers while it is under way, and is cleaned up as leftovers once it was abandoned', async () => {
    const target = new ClaudeFixture();
    const arriving = await open(target).receive(A, CWD);
    for (const name of [`project/${A}.jsonl`, `project/${A}/tool-results/out.txt`, 'file-history/abc@v1']) {
      write(arriving.pathFor(name) as string, 'half-way');
    }
    age(target.home, 30 * DAY); // imported files keep the dates they had on the other machine
    expect(await open(target).list()).toEqual([]);
    expect(await open(target).leftovers()).toEqual([]);

    // Nobody finished it. Two days later it is what the leftover clean-up is for.
    const later = new ClaudeStore({ home: target.home, tempRoots: [target.temp], platform: 'win32', isAlive: () => false, now: () => Date.now() + 2 * DAY });
    expect((await later.leftovers()).map((group) => [group.kind, group.items.length])).toEqual([['claude.orphanData', 3]]);
    await later.cleanLeftovers('claude.orphanData', async (file) => fs.rmSync(file, { recursive: true, force: true }));
    expect(strays(target.home).filter((entry) => entry.includes(A))).toEqual([]);
  });

  it('fails for the one conversation whose files this system cannot hold, not for the others', async () => {
    const file = await handMade({
      [`project/${A}.jsonl`]: `${JSON.stringify({ type: 'user', cwd: CWD, sessionId: A })}\n`,
      [`project/${A}/tool-results/what?.txt`]: 'fine on Linux',
    });
    const windows = new ClaudeFixture();
    expect(await importConversations(open(windows, 'win32'), file, new Map([[A, CWD]]))).toMatchObject([{ status: 'failed', message: expect.stringContaining('what?.txt') }]);
    expect(strays(windows.home)).toEqual([]);
  });
});

describe('reading a package', () => {
  it('says what is wrong with a file that is not a usable package', async () => {
    const dir = scratch();
    await expect(readPackage(write(path.join(dir, 'notes.tgz'), 'not a package'))).rejects.toMatchObject({ name: 'PackageError', reason: 'format' });

    const foreign = path.join(dir, 'foreign.tgz');
    const writer = ArchiveWriter.create(foreign);
    await writer.add('README.md', Buffer.from('some other archive'), 18, 0);
    await writer.finish();
    await expect(readPackage(foreign)).rejects.toMatchObject({ reason: 'format' });

    const future = await handMade({});
    tamper(future, (tar) => {
      const at = tar.indexOf('"version":1');
      tar.write('"version":9', at, 'latin1');
    });
    await expect(readPackage(future)).rejects.toMatchObject({ reason: 'version' });
    await expect(importConversations(open(new ClaudeFixture()), future, new Map([[A, CWD]]))).rejects.toMatchObject({ reason: 'version' });
  });
});
