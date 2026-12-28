import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { projectFolderName } from '../core/claude';
import { CODEX_DELETE_UNSUPPORTED, CODEX_NOT_FOUND } from '../core/codex';
import { formatBytes, relativeTime } from '../core/format';
import { errorMessage, isDirectory, mapLimit, norm } from '../core/fsx';
import { readPreview } from '../core/preview';
import { type ExportResult, type ImportOutcome, type Manifest, PACKAGE_EXTENSION, PackageError, type PackedConversation } from '../core/transfer';
import { CancelledError, type DeletionOutcome, type DeletionPlan, type LeftoverGroup, type ProviderId, type SessionInfo } from '../core/types';
import { type Controller, type ImportItem, uid } from './controller';
import { previewUri, renderPreview } from './preview';
import { type DeleteMode, updateSetting } from './settings';
import { type Node, PROVIDER_NAMES, busyText, conversationCount, folderName, leftoverDescription, leftoverLabel } from './tree';

export const VIEW_ID = 'sessionSweeper.sessions';
const DAY_MS = 86_400_000;
const SMALL_BYTES = 4096;

export interface CommandContext {
  controller: Controller;
  view: vscode.TreeView<Node>;
  log: vscode.LogOutputChannel;
  extensionId: string;
}

/** What the operating system calls the place deleted files go to. */
function binName(): string {
  return process.platform === 'win32' ? vscode.l10n.t('Recycle Bin') : vscode.l10n.t('Trash');
}

function titleOf(session: SessionInfo): string {
  return session.title || vscode.l10n.t('(untitled)');
}

/** Runs a task with the progress bar of the view itself. */
export function inView<T>(task: () => Promise<T>): Thenable<T> {
  return vscode.window.withProgress({ location: { viewId: VIEW_ID } }, task);
}

async function ensureLoaded(controller: Controller): Promise<void> {
  if (!controller.state.loaded) {
    await inView(() => controller.refresh());
  }
}

/** The rows a command applies to: the clicked one, or the whole selection when the clicked row is part of it. */
function targetNodes(view: vscode.TreeView<Node>, node?: Node, nodes?: readonly Node[]): readonly Node[] {
  if (node) {
    return nodes && nodes.length > 1 && nodes.includes(node) ? nodes : [node];
  }
  return view.selection;
}

/** Session rows among the targets (expanding folder groups), looked up again so that stale rows never reach a delete. */
function sessionsIn(controller: Controller, nodes: readonly Node[]): SessionInfo[] {
  const found = new Map<string, SessionInfo>();
  const add = (provider: ProviderId, key: string): void => {
    const fresh = controller.find(provider, key);
    if (fresh) {
      found.set(uid(fresh), fresh);
    }
  };
  for (const node of nodes) {
    if (node.kind === 'session') {
      add(node.session.provider, node.session.key);
    } else if (node.kind === 'group') {
      for (const session of node.sessions) {
        add(session.provider, session.key);
      }
    }
  }
  return [...found.values()];
}

interface PickTexts {
  title: string;
  placeHolder: string;
  /** Said when there is nothing to pick from. */
  none: string;
}

async function pickSessions(controller: Controller, texts: PickTexts, providers: readonly ProviderId[] = ['claude', 'codex']): Promise<SessionInfo[]> {
  await ensureLoaded(controller);
  const all = providers.flatMap((provider) => controller.visible(provider)).sort((a, b) => b.modifiedAt - a.modifiedAt);
  if (all.length === 0) {
    void vscode.window.showInformationMessage(texts.none);
    return [];
  }
  const items = all.map((session) => ({
    label: `${session.busy ? '$(lock) ' : ''}${titleOf(session)}`,
    description: [PROVIDER_NAMES[session.provider], session.cwd ? folderName(session.cwd) : ''].filter(Boolean).join(' · '),
    detail: `${relativeTime(session.modifiedAt, Date.now(), vscode.env.language)} · ${formatBytes(session.sizeBytes)}`,
    session,
  }));
  const picked = await vscode.window.showQuickPick(items, {
    canPickMany: true,
    matchOnDescription: true,
    title: texts.title,
    placeHolder: texts.placeHolder,
  });
  return picked?.map((item) => item.session) ?? [];
}

// ------------------------------------------------------------------ deleting

interface Totals {
  items: number;
  bytes: number;
  helpers: number;
}

function totals(plans: DeletionPlan[]): Totals {
  return {
    items: plans.reduce((sum, plan) => sum + plan.items.length, 0),
    bytes: plans.reduce((sum, plan) => sum + plan.totalBytes, 0),
    helpers: plans.reduce((sum, plan) => sum + Math.max(0, (plan.threadIds?.length ?? 1) - 1), 0),
  };
}

/** Asks before anything is deleted. Returns how to delete, or undefined when the user backed out. */
async function confirmDeletion(plans: DeletionPlan[], mode: DeleteMode, skipped: number): Promise<DeleteMode | undefined> {
  const claude = plans.filter((plan) => plan.session.provider === 'claude');
  const codex = plans.filter((plan) => plan.session.provider === 'codex');
  const single = plans.length === 1;
  const first = plans[0] as DeletionPlan;
  const message = single ? vscode.l10n.t('Delete "{0}"?', titleOf(first.session)) : vscode.l10n.t('Delete {0}?', conversationCount(plans.length));
  const lines: string[] = [];
  if (claude.length) {
    const sum = totals(claude);
    lines.push(
      single
        ? vscode.l10n.t(
            '{0} items ({1}): the transcript, sub-agent logs, file snapshots and temp folders of this conversation.',
            sum.items,
            formatBytes(sum.bytes),
          )
        : vscode.l10n.t('Claude Code: {0}, {1} items ({2}).', conversationCount(claude.length), sum.items, formatBytes(sum.bytes)),
    );
    if (claude.some((plan) => plan.session.otherCopies)) {
      lines.push(
        vscode.l10n.t('Copies of a conversation in other project folders are not touched. Data shared between copies is removed together with the last copy.'),
      );
    }
    lines.push(mode === 'trash' ? vscode.l10n.t('They are moved to the {0}.', binName()) : vscode.l10n.t('They are deleted permanently.'));
  }
  if (codex.length) {
    const sum = totals(codex);
    lines.push(
      single
        ? vscode.l10n.t('The conversation and {0} helper threads Codex created for it ({1}).', sum.helpers, formatBytes(sum.bytes))
        : vscode.l10n.t('Codex: {0} and {1} helper threads ({2}).', conversationCount(codex.length), sum.helpers, formatBytes(sum.bytes)),
    );
    lines.push(vscode.l10n.t('Codex deletes them itself, permanently. This cannot be undone.'));
  }
  if (skipped > 0) {
    lines.push(vscode.l10n.t('{0} selected conversation(s) are in use and will be skipped.', skipped));
  }

  const permanently = vscode.l10n.t('Delete Permanently');
  let buttons: string[];
  if (claude.length && mode === 'trash') {
    buttons = [codex.length ? vscode.l10n.t('Delete') : vscode.l10n.t('Move to {0}', binName()), permanently];
  } else {
    buttons = [permanently];
  }
  const choice = await vscode.window.showWarningMessage(message, { modal: true, detail: lines.join('\n\n') }, ...buttons);
  if (!choice) {
    return undefined;
  }
  return choice === permanently ? 'permanent' : 'trash';
}

function explainTrouble(outcome: DeletionOutcome): string {
  const title = titleOf(outcome.session);
  if (outcome.session.provider === 'codex') {
    const reason = outcome.failures[0]?.message ?? '';
    if (reason === CODEX_NOT_FOUND) {
      return vscode.l10n.t('The Codex command-line program was not found. Set "Session Sweeper › Codex: Executable Path" to its location.');
    }
    if (reason === CODEX_DELETE_UNSUPPORTED) {
      return vscode.l10n.t('This version of Codex has no "codex delete" command. Update Codex and try again.');
    }
    if (outcome.status === 'failed') {
      return vscode.l10n.t(
        'Codex refused to delete "{0}" ({1}). If it is open in Codex, close every editor window that runs Codex and try again.',
        title,
        reason || vscode.l10n.t('no details given'),
      );
    }
  }
  return vscode.l10n.t('"{0}" could not be deleted completely; {1} item(s) are still there.', title, Math.max(outcome.leftovers.length, outcome.failures.length));
}

async function reportOutcomes(context: CommandContext, outcomes: DeletionOutcome[], mode: DeleteMode): Promise<void> {
  const deleted = outcomes.filter((outcome) => outcome.status === 'deleted');
  const busy = outcomes.filter((outcome) => outcome.status === 'busy');
  const trouble = outcomes.filter((outcome) => outcome.status === 'partial' || outcome.status === 'failed');
  if (busy.length === 0 && trouble.length === 0) {
    if (deleted.length === 1) {
      void vscode.window.showInformationMessage(vscode.l10n.t('Deleted "{0}". Nothing was left behind.', titleOf((deleted[0] as DeletionOutcome).session)));
    } else if (deleted.length > 1) {
      void vscode.window.showInformationMessage(vscode.l10n.t('Deleted {0}. Nothing was left behind.', conversationCount(deleted.length)));
    }
    return;
  }
  const parts: string[] = [];
  if (deleted.length) {
    parts.push(vscode.l10n.t('Deleted {0}.', conversationCount(deleted.length)));
  }
  if (busy.length === 1) {
    const only = busy[0] as DeletionOutcome;
    parts.push(vscode.l10n.t('"{0}" was skipped: {1}', titleOf(only.session), busyText(only.session.provider, only.busy ?? 'process')));
  } else if (busy.length > 1) {
    parts.push(vscode.l10n.t('{0} were skipped because they are in use.', conversationCount(busy.length)));
  }
  if (trouble.length === 1) {
    parts.push(explainTrouble(trouble[0] as DeletionOutcome));
  } else if (trouble.length > 1) {
    parts.push(vscode.l10n.t('{0} could not be deleted completely.', conversationCount(trouble.length)));
  }
  const showLog = vscode.l10n.t('Show Log');
  const permanently = vscode.l10n.t('Delete Permanently');
  const retryable = mode === 'trash' ? trouble.filter((outcome) => outcome.session.provider === 'claude') : [];
  const actions = trouble.length ? (retryable.length ? [permanently, showLog] : [showLog]) : [];
  const choice = await vscode.window.showWarningMessage(parts.join(' '), ...actions);
  if (choice === showLog) {
    context.log.show();
  } else if (choice === permanently) {
    // Moving to the bin can fail where a permanent delete works, e.g. on remote machines without one.
    const again = retryable
      .map((outcome) => context.controller.find(outcome.session.provider, outcome.session.key))
      .filter((session): session is SessionInfo => session !== undefined);
    if (again.length) {
      await runDeletion(context, again, 'permanent');
    }
  }
}

async function runDeletion(context: CommandContext, sessions: SessionInfo[], mode: DeleteMode): Promise<void> {
  const outcomes = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Deleting conversations…'), cancellable: sessions.length > 1 },
    (progress, token) => context.controller.deleteSessions(sessions, mode, (message) => progress.report({ message }), token),
  );
  await reportOutcomes(context, outcomes, mode);
}

async function deleteCommand(context: CommandContext, forcePermanent: boolean, node?: Node, nodes?: readonly Node[]): Promise<void> {
  const { controller, view } = context;
  const chosen = targetNodes(view, node, nodes);
  const sessions = chosen.length
    ? sessionsIn(controller, chosen)
    : await pickSessions(controller, {
        title: vscode.l10n.t('Delete conversations'),
        placeHolder: vscode.l10n.t('Select the conversations to delete'),
        none: vscode.l10n.t('There are no conversations to delete.'),
      });
  if (sessions.length === 0) {
    return;
  }
  const idle = sessions.filter((session) => !session.busy);
  const busy = sessions.filter((session) => session.busy);
  if (idle.length === 0) {
    const only = busy[0] as SessionInfo;
    void vscode.window.showInformationMessage(
      busy.length === 1
        ? busyText(only.provider, only.busy ?? 'process')
        : vscode.l10n.t('All selected conversations are in use. Close them first, then refresh.'),
    );
    return;
  }
  let plans: DeletionPlan[];
  try {
    plans = await inView(() => controller.plan(idle));
  } catch (error) {
    void vscode.window.showErrorMessage(vscode.l10n.t('Could not work out what to delete: {0}', errorMessage(error)));
    await controller.refresh();
    return;
  }
  const mode = await confirmDeletion(plans, forcePermanent ? 'permanent' : controller.settings.deleteMode, busy.length);
  if (mode) {
    await runDeletion(context, idle, mode);
  }
}

// ------------------------------------------------------------------ leftovers

async function cleanLeftoversCommand(context: CommandContext, node?: Node): Promise<void> {
  const { controller } = context;
  await ensureLoaded(controller);
  const groups: LeftoverGroup[] = node?.kind === 'leftover' ? [node.group] : controller.state.leftovers;
  if (groups.length === 0) {
    void vscode.window.showInformationMessage(vscode.l10n.t('There is nothing to clean up.'));
    return;
  }
  const mode = controller.settings.deleteMode;
  const lines = groups.map((group) => `${leftoverLabel(group.kind)}: ${leftoverDescription(group)}`);
  lines.push(vscode.l10n.t('All of this belongs to conversations that no longer exist. Anything changed within the last day is left alone.'));
  if (groups.some((group) => group.kind === 'claude.orphanTemp' || group.kind === 'claude.orphanData')) {
    lines.push(mode === 'trash' ? vscode.l10n.t('Files are moved to the {0}; empty folders are simply removed.', binName()) : vscode.l10n.t('Files are deleted permanently.'));
  }
  if (groups.some((group) => group.kind === 'codex.orphanThreads')) {
    lines.push(vscode.l10n.t('Codex deletes its threads itself, permanently.'));
  }
  const cleanUp = vscode.l10n.t('Clean Up');
  const choice = await vscode.window.showWarningMessage(vscode.l10n.t('Clean up leftovers?'), { modal: true, detail: lines.join('\n\n') }, cleanUp);
  if (choice !== cleanUp) {
    return;
  }
  const result = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Cleaning up leftovers…') },
    (progress) =>
      controller.cleanLeftovers(
        groups.map((group) => group.kind),
        mode,
        (message) => progress.report({ message }),
      ),
  );
  if (result.failures.length === 0) {
    void vscode.window.showInformationMessage(vscode.l10n.t('Removed {0} leftover item(s).', result.removed));
    return;
  }
  const showLog = vscode.l10n.t('Show Log');
  const picked = await vscode.window.showWarningMessage(
    vscode.l10n.t('Removed {0} leftover item(s); {1} could not be removed.', result.removed, result.failures.length),
    showLog,
  );
  if (picked === showLog) {
    context.log.show();
  }
}

// ---------------------------------------------------- moving between machines

function packageFilters(): Record<string, string[]> {
  return { [vscode.l10n.t('Session Sweeper package')]: [PACKAGE_EXTENSION] };
}

/** A file name for a package, made from what goes into it. */
function packageName(sessions: SessionInfo[]): string {
  const only = sessions.length === 1 ? sessions[0] : undefined;
  if (!only) {
    const today = new Date();
    const date = [today.getFullYear(), today.getMonth() + 1, today.getDate()].map((part) => String(part).padStart(2, '0')).join('-');
    return `claude-conversations-${date}.${PACKAGE_EXTENSION}`;
  }
  const title = only.title
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 40)
    .replace(/[. ]+$/, '');
  return `${title || 'conversation'}-${only.id.slice(0, 8)}.${PACKAGE_EXTENSION}`;
}

async function exportCommand(context: CommandContext, node?: Node, nodes?: readonly Node[]): Promise<void> {
  const { controller, view } = context;
  const chosen = targetNodes(view, node, nodes);
  const sessions = chosen.length
    ? sessionsIn(controller, chosen)
    : await pickSessions(
        controller,
        {
          title: vscode.l10n.t('Export conversations'),
          placeHolder: vscode.l10n.t('Select the conversations to export'),
          none: vscode.l10n.t('There are no Claude Code conversations to export.'),
        },
        ['claude'],
      );
  if (sessions.length === 0) {
    return;
  }
  const claude = sessions.filter((session) => session.provider === 'claude');
  const leftOut = sessions.length - claude.length;
  if (claude.length === 0) {
    void vscode.window.showInformationMessage(
      vscode.l10n.t('Only Claude Code conversations can be exported. Codex keeps part of every conversation in its own databases, which only Codex should write to.'),
    );
    return;
  }
  const downloads = path.join(os.homedir(), 'Downloads');
  const target = await vscode.window.showSaveDialog({
    title: vscode.l10n.t('Export conversations'),
    saveLabel: vscode.l10n.t('Export'),
    filters: packageFilters(),
    defaultUri: vscode.Uri.file(path.join((await isDirectory(downloads)) ? downloads : os.homedir(), packageName(claude))),
  });
  if (!target) {
    return;
  }
  let result: ExportResult;
  try {
    result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Exporting conversations…'), cancellable: true },
      (progress, token) => controller.exportSessions(claude, target.fsPath, (message) => progress.report({ message }), token),
    );
  } catch (error) {
    if (!(error instanceof CancelledError)) {
      context.log.error(`Export to ${target.fsPath} failed: ${errorMessage(error)}`);
      void vscode.window.showErrorMessage(vscode.l10n.t('The export failed: {0}', errorMessage(error)));
    }
    return;
  }
  const packed = result.conversations;
  const size = formatBytes(result.packageBytes);
  const inUse = packed.filter((conversation) => conversation.inUse).length;
  const parts = [
    packed.length === 1
      ? vscode.l10n.t('Exported "{0}" ({1}).', (packed[0] as PackedConversation).title || vscode.l10n.t('(untitled)'), size)
      : vscode.l10n.t('Exported {0} ({1}).', conversationCount(packed.length), size),
  ];
  if (inUse > 0) {
    parts.push(
      packed.length === 1
        ? vscode.l10n.t('It is in use: what is said from now on is not in the package.')
        : vscode.l10n.t('{0} of them are in use: what is said in those from now on is not in the package.', inUse),
    );
  }
  if (leftOut > 0) {
    parts.push(vscode.l10n.t('{0} Codex conversation(s) were left out: only Claude Code conversations can be exported.', leftOut));
  }
  parts.push(vscode.l10n.t('The package is not encrypted. Keep it as private as the conversations themselves.'));
  const show = vscode.l10n.t('Show Package');
  if ((await vscode.window.showInformationMessage(parts.join(' '), show)) === show) {
    await vscode.commands.executeCommand('revealFileInOS', target);
  }
}

function packageTrouble(error: unknown): string {
  if (error instanceof PackageError) {
    return error.reason === 'version'
      ? vscode.l10n.t('This package was made by a newer version of Session Sweeper. Update the extension, then import it again.')
      : vscode.l10n.t('This file is not a Session Sweeper package, or it is damaged.');
  }
  return vscode.l10n.t('The package could not be read: {0}', errorMessage(error));
}

/** Whether a folder recorded on another machine is written the way this system writes paths. */
function isNativePath(folder: string): boolean {
  return process.platform === 'win32' ? /^[a-zA-Z]:[\\/]/.test(folder) || folder.startsWith('\\\\') : folder.startsWith('/');
}

/** Claude Code keeps the conversations of two paths together when they give the same storage folder name. */
function sameFolder(a: string, b: string): boolean {
  return projectFolderName(a).toLowerCase() === projectFolderName(b).toLowerCase();
}

interface AskFolderOptions {
  title?: string;
  placeHolder?: string;
  openLabel?: string;
}

/** Lets the user say which folder on this machine conversations belong to. */
async function askFolder(group: { title: string }[], source: string | undefined, opts: AskFolderOptions = {}): Promise<string | undefined> {
  const items: (vscode.QuickPickItem & { folder?: string })[] = [];
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    if (await isDirectory(folder.uri.fsPath)) {
      items.push({ label: `$(folder) ${folder.name}`, description: folder.uri.fsPath, folder: folder.uri.fsPath });
    }
  }
  items.push({ label: `$(folder-opened) ${vscode.l10n.t('Choose a Folder…')}` });
  const picked = await vscode.window.showQuickPick(items, {
    title:
      opts.title ??
      (group.length === 1
        ? vscode.l10n.t('Import "{0}"', group[0]?.title || vscode.l10n.t('(untitled)'))
        : vscode.l10n.t('Import {0}', conversationCount(group.length))),
    placeHolder:
      opts.placeHolder ??
      (source
        ? vscode.l10n.t('Which folder on this machine does it belong to? On the other machine it was {0}', source)
        : vscode.l10n.t('Which folder on this machine does it belong to?')),
    ignoreFocusOut: true,
  });
  if (!picked) {
    return undefined;
  }
  if (picked.folder !== undefined) {
    return picked.folder;
  }
  const chosen = await vscode.window.showOpenDialog({
    title: opts.title ?? vscode.l10n.t('Folder to import into'),
    openLabel: opts.openLabel ?? vscode.l10n.t('Import Here'),
    canSelectFiles: false,
    canSelectFolders: true,
    canSelectMany: false,
  });
  return chosen?.[0]?.fsPath;
}

/**
 * Decides which working folder each conversation gets on this machine: the one a copy of it is in already,
 * else the folder it had on the other machine when that exists here too, else the one the user picks.
 * Undefined when the user backs out.
 */
async function chooseFolders(conversations: PackedConversation[], copies: (id: string) => SessionInfo[]): Promise<Map<string, string> | undefined> {
  const folders = new Map<string, string>();
  const toAsk = new Map<string, PackedConversation[]>();
  for (const conversation of conversations) {
    const here = copies(conversation.id).find((row) => row.cwd !== undefined)?.cwd;
    if (here !== undefined) {
      folders.set(conversation.id, here);
    } else if (conversation.cwd !== undefined && isNativePath(conversation.cwd) && (await isDirectory(conversation.cwd))) {
      folders.set(conversation.id, conversation.cwd);
    } else {
      const source = conversation.cwd ?? '';
      toAsk.set(source, [...(toAsk.get(source) ?? []), conversation]);
    }
  }
  for (const [source, group] of toAsk) {
    const folder = await askFolder(group, source || undefined);
    if (folder === undefined) {
      return undefined;
    }
    for (const conversation of group) {
      folders.set(conversation.id, folder);
    }
  }
  return folders;
}

/** Asks before anything is imported. Returns what to import, or undefined when the user backed out. */
async function confirmImport(fresh: ImportItem[], known: ImportItem[], open: number, mode: DeleteMode): Promise<ImportItem[] | undefined> {
  const all = [...fresh, ...known];
  const single = all.length === 1 ? all[0] : undefined;
  const lines: string[] = [];
  if (single) {
    lines.push(vscode.l10n.t('It will be in the Claude Code history of {0}.', single.cwd));
  } else {
    const perFolder = new Map<string, number>();
    for (const item of all) {
      perFolder.set(item.cwd, (perFolder.get(item.cwd) ?? 0) + 1);
    }
    lines.push([vscode.l10n.t('They will be in the Claude Code history of:'), ...[...perFolder].map(([folder, count]) => `${folder} (${count})`)].join('\n'));
  }
  const moved = all.filter((item) => item.conversation.cwd !== undefined && !sameFolder(item.conversation.cwd, item.cwd));
  if (single && moved.length) {
    lines.push(
      vscode.l10n.t('On the other machine it was in {0}. File paths mentioned in the conversation still point there.', single.conversation.cwd ?? ''),
    );
  } else if (moved.length) {
    lines.push(
      vscode.l10n.t('{0} of them were in a different folder on the other machine. File paths mentioned in a conversation still point to where it was.', moved.length),
    );
  }
  const importNew = vscode.l10n.t('Import');
  if (known.length) {
    const when = (time: number): string => new Date(time).toLocaleString(vscode.env.language);
    if (single) {
      const local = Math.max(...single.replace.map((row) => row.modifiedAt));
      lines.push(
        vscode.l10n.t('It is already on this machine, last used {0}. The one in the package was last used {1}.', when(local), when(single.conversation.modifiedAt)),
      );
    } else if (fresh.length) {
      lines.push(vscode.l10n.t('{0} of them are already on this machine. "{1}" leaves those as they are.', known.length, importNew));
    } else {
      lines.push(vscode.l10n.t('All of them are already on this machine.'));
    }
    lines.push(
      mode === 'trash'
        ? vscode.l10n.t('Replacing moves what is on this machine to the {0} first.', binName())
        : vscode.l10n.t('Replacing permanently deletes what is on this machine first.'),
    );
  }
  if (open > 0) {
    lines.push(vscode.l10n.t('{0} conversation(s) in the package are open on this machine right now and will be skipped.', open));
  }
  const replaceAll = fresh.length ? vscode.l10n.t('Import and Replace') : vscode.l10n.t('Replace');
  const buttons = [...(fresh.length ? [importNew] : []), ...(known.length ? [replaceAll] : [])];
  const message = single
    ? vscode.l10n.t('Import "{0}"?', single.conversation.title || vscode.l10n.t('(untitled)'))
    : vscode.l10n.t('Import {0}?', conversationCount(all.length));
  const options = { modal: true, detail: lines.join('\n\n') };
  // Replacing removes something, so that question comes as a warning, like the one before deleting.
  const choice = known.length
    ? await vscode.window.showWarningMessage(message, options, ...buttons)
    : await vscode.window.showInformationMessage(message, options, ...buttons);
  if (!choice) {
    return undefined;
  }
  return choice === replaceAll ? all : fresh;
}

async function reportImport(context: CommandContext, outcomes: ImportOutcome[]): Promise<void> {
  const titled = (outcome: ImportOutcome): string => outcome.conversation.title || vscode.l10n.t('(untitled)');
  const imported = outcomes.filter((outcome) => outcome.status === 'imported');
  const failed = outcomes.filter((outcome) => outcome.status === 'failed');
  const parts: string[] = [];
  if (imported.length === 1) {
    parts.push(vscode.l10n.t('Imported "{0}".', titled(imported[0] as ImportOutcome)));
  } else if (imported.length > 1) {
    parts.push(vscode.l10n.t('Imported {0}.', conversationCount(imported.length)));
  }
  if (failed.length === 1) {
    const only = failed[0] as ImportOutcome;
    parts.push(vscode.l10n.t('"{0}" could not be imported: {1}', titled(only), only.message ?? vscode.l10n.t('no details given')));
  } else if (failed.length > 1) {
    parts.push(vscode.l10n.t('{0} could not be imported.', conversationCount(failed.length)));
  }
  if (imported.length) {
    parts.push(vscode.l10n.t('Claude Code reads its history when it starts. If the import does not show there yet, reload the window.'));
  }
  const reload = vscode.l10n.t('Reload Window');
  const showLog = vscode.l10n.t('Show Log');
  const actions: string[] = [];
  if (imported.length) {
    actions.push(reload);
  }
  if (failed.length) {
    actions.push(showLog);
  }
  const choice = failed.length
    ? await vscode.window.showWarningMessage(parts.join(' '), ...actions)
    : await vscode.window.showInformationMessage(parts.join(' '), ...actions);
  if (choice === reload) {
    await vscode.commands.executeCommand('workbench.action.reloadWindow');
  } else if (choice === showLog) {
    context.log.show();
  }
}

async function importCommand(context: CommandContext): Promise<void> {
  const { controller } = context;
  const picked = await vscode.window.showOpenDialog({
    title: vscode.l10n.t('Import conversations'),
    openLabel: vscode.l10n.t('Import'),
    filters: packageFilters(),
    canSelectMany: false,
  });
  const file = picked?.[0]?.fsPath;
  if (file === undefined) {
    return;
  }
  let manifest: Manifest;
  try {
    manifest = await controller.readPackage(file);
  } catch (error) {
    context.log.error(`Reading ${file} failed: ${errorMessage(error)}`);
    void vscode.window.showErrorMessage(packageTrouble(error));
    return;
  }
  if (manifest.conversations.length === 0) {
    void vscode.window.showInformationMessage(vscode.l10n.t('This package contains no conversations.'));
    return;
  }
  // What is on this machine right now decides what is new and what would be replaced.
  await inView(() => controller.refresh());
  const copies = (id: string): SessionInfo[] => controller.state.claude.sessions.filter((session) => norm(session.id) === norm(id));
  const open = manifest.conversations.filter((conversation) => copies(conversation.id).some((row) => row.busy));
  const importable = manifest.conversations.filter((conversation) => !open.includes(conversation));
  if (importable.length === 0) {
    void vscode.window.showInformationMessage(
      vscode.l10n.t('Every conversation in this package is open on this machine right now. Close them here, refresh, then import again.'),
    );
    return;
  }
  let selected = importable;
  if (importable.length > 1) {
    const pickedItems = await vscode.window.showQuickPick(
      importable.map((conversation) => ({
        label: conversation.title || vscode.l10n.t('(untitled)'),
        description: [
          conversation.cwd ? folderName(conversation.cwd) : '',
          copies(conversation.id).length ? vscode.l10n.t('already on this machine') : '',
        ]
          .filter(Boolean)
          .join(' · '),
        detail: `${relativeTime(conversation.modifiedAt, Date.now(), vscode.env.language)} · ${formatBytes(conversation.bytes)}`,
        picked: true,
        conversation,
      })),
      {
        canPickMany: true,
        ignoreFocusOut: true,
        matchOnDescription: true,
        title: vscode.l10n.t('Select conversations to import'),
        placeHolder: vscode.l10n.t('Uncheck any conversation you want to leave out'),
      },
    );
    if (!pickedItems || pickedItems.length === 0) {
      return;
    }
    selected = pickedItems.map((item) => item.conversation);
  }
  const folders = await chooseFolders(selected, copies);
  if (!folders) {
    return;
  }
  const items = selected.map((conversation): ImportItem => ({ conversation, cwd: folders.get(conversation.id) as string, replace: copies(conversation.id) }));
  const mode = controller.settings.deleteMode;
  const chosen = await confirmImport(
    items.filter((item) => item.replace.length === 0),
    items.filter((item) => item.replace.length > 0),
    open.length,
    mode,
  );
  if (!chosen || chosen.length === 0) {
    return;
  }
  try {
    const outcomes = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Importing conversations…'), cancellable: true },
      (progress, token) => controller.importPackage(file, chosen, mode, (message) => progress.report({ message }), token),
    );
    await reportImport(context, outcomes);
  } catch (error) {
    if (!(error instanceof CancelledError)) {
      context.log.error(`Import from ${file} failed: ${errorMessage(error)}`);
      void vscode.window.showErrorMessage(error instanceof PackageError ? packageTrouble(error) : vscode.l10n.t('The import failed: {0}', errorMessage(error)));
    }
  }
}

// --------------------------------------------------------------------- search

async function searchCommand(context: CommandContext): Promise<void> {
  const { controller } = context;
  const input = await vscode.window.showInputBox({
    title: vscode.l10n.t('Search conversations'),
    prompt: vscode.l10n.t('Shows the conversations whose title, or what you and the assistant said, contains this text.'),
    placeHolder: vscode.l10n.t('A phrase you remember from the conversation'),
    value: controller.state.filter?.query ?? '',
    validateInput: (value) => (value.trim().length === 1 ? vscode.l10n.t('Type at least 2 characters.') : undefined),
  });
  if (input === undefined) {
    return;
  }
  const query = input.trim();
  if (query === '') {
    controller.clearFilter();
    return;
  }
  await ensureLoaded(controller);
  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Searching conversations…'), cancellable: true },
      (progress, token) => {
        let reported = 0;
        return controller.search(query, token, (done, total) => {
          progress.report({ message: `${done}/${total}`, increment: ((done - reported) / total) * 100 });
          reported = done;
        });
      },
    );
  } catch (error) {
    if (!(error instanceof CancelledError)) {
      void vscode.window.showErrorMessage(vscode.l10n.t('The search failed: {0}', errorMessage(error)));
    }
  }
}

// --------------------------------------------------------------- extra actions

async function relocateCommand(context: CommandContext, node?: Node, nodes?: readonly Node[]): Promise<void> {
  const { controller, view } = context;
  const chosen = targetNodes(view, node, nodes);
  const sessions = chosen.length
    ? sessionsIn(controller, chosen).filter((session) => session.provider === 'claude')
    : await pickSessions(
        controller,
        {
          title: vscode.l10n.t('Move conversations to another folder'),
          placeHolder: vscode.l10n.t('Select the Claude Code conversations to move'),
          none: vscode.l10n.t('There are no Claude Code conversations to move.'),
        },
        ['claude'],
      );
  if (sessions.length === 0) {
    return;
  }
  const idle = sessions.filter((session) => !session.busy);
  if (idle.length === 0) {
    const only = sessions[0] as SessionInfo;
    void vscode.window.showInformationMessage(
      sessions.length === 1
        ? busyText(only.provider, only.busy ?? 'process')
        : vscode.l10n.t('All selected conversations are in use. Close them first, then refresh.'),
    );
    return;
  }
  const target = await askFolder(
    idle.map((session) => ({ title: titleOf(session) })),
    idle.length === 1 ? idle[0]?.cwd : undefined,
    {
      title:
        idle.length === 1
          ? vscode.l10n.t('Move "{0}" to another folder', titleOf(idle[0] as SessionInfo))
          : vscode.l10n.t('Move {0} to another folder', conversationCount(idle.length)),
      placeHolder: vscode.l10n.t('Which folder on this machine should it move to?'),
      openLabel: vscode.l10n.t('Move Here'),
    },
  );
  if (!target) {
    return;
  }
  const outcomes = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Moving conversations…'), cancellable: idle.length > 1 },
    (progress, token) => controller.relocateSessions(idle, target, (message) => progress.report({ message }), token),
  );
  const moved = outcomes.filter((outcome) => outcome.status === 'relocated');
  const unchanged = outcomes.filter((outcome) => outcome.status === 'unchanged');
  const failed = outcomes.filter((outcome) => outcome.status === 'failed' || outcome.status === 'busy');
  const parts: string[] = [];
  if (moved.length === 1) {
    parts.push(vscode.l10n.t('Moved "{0}" to {1}.', titleOf((moved[0] as typeof moved[number]).session), target));
  } else if (moved.length > 1) {
    parts.push(vscode.l10n.t('Moved {0} to {1}.', conversationCount(moved.length), target));
  }
  if (unchanged.length > 0 && moved.length === 0 && failed.length === 0) {
    parts.push(vscode.l10n.t('Already in {0}.', target));
  }
  if (failed.length > 0) {
    parts.push(vscode.l10n.t('{0} could not be moved.', conversationCount(failed.length)));
  }
  if (moved.length > 0) {
    parts.push(vscode.l10n.t('Claude Code reads its history when it starts. If the conversation does not show there yet, reload the window.'));
  }
  const reload = vscode.l10n.t('Reload Window');
  const showLog = vscode.l10n.t('Show Log');
  const actions: string[] = [];
  if (moved.length > 0) {
    actions.push(reload);
  }
  if (failed.length > 0) {
    actions.push(showLog);
  }
  const choice = failed.length
    ? await vscode.window.showWarningMessage(parts.join(' '), ...actions)
    : await vscode.window.showInformationMessage(parts.join(' '), ...actions);
  if (choice === reload) {
    await vscode.commands.executeCommand('workbench.action.reloadWindow');
  } else if (choice === showLog) {
    context.log.show();
  }
}

async function exportMarkdownCommand(context: CommandContext, session: SessionInfo | undefined): Promise<void> {
  if (!session) {
    return;
  }
  const downloads = path.join(os.homedir(), 'Downloads');
  const safeName =
    session.title
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 60)
      .replace(/[. ]+$/, '') || session.id.slice(0, 8);
  const target = await vscode.window.showSaveDialog({
    title: vscode.l10n.t('Export conversation as Markdown'),
    saveLabel: vscode.l10n.t('Export'),
    filters: { [vscode.l10n.t('Markdown')]: ['md'] },
    defaultUri: vscode.Uri.file(path.join((await isDirectory(downloads)) ? downloads : os.homedir(), `${safeName}.md`)),
  });
  if (!target) {
    return;
  }
  try {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Exporting Markdown…'), cancellable: true },
      async (_progress, token) => {
        const abort = new AbortController();
        const subscription = token.onCancellationRequested(() => abort.abort());
        try {
          const preview = await readPreview(session, { keep: Infinity, maxCharsPerMessage: Infinity, signal: abort.signal });
          const markdown = renderPreview(session, preview);
          await fsp.writeFile(target.fsPath, markdown, 'utf8');
        } finally {
          subscription.dispose();
        }
      },
    );
    const openFile = vscode.l10n.t('Open File');
    if ((await vscode.window.showInformationMessage(vscode.l10n.t('Exported "{0}" to Markdown.', titleOf(session)), openFile)) === openFile) {
      const doc = await vscode.workspace.openTextDocument(target);
      await vscode.window.showTextDocument(doc);
    }
  } catch (error) {
    if (!(error instanceof CancelledError)) {
      context.log.error(`Exporting Markdown to ${target.fsPath} failed: ${errorMessage(error)}`);
      void vscode.window.showErrorMessage(vscode.l10n.t('The export failed: {0}', errorMessage(error)));
    }
  }
}

interface SweepPreset {
  label: string;
  description: string;
  sessions: SessionInfo[];
}

async function sweepCommand(context: CommandContext): Promise<void> {
  const { controller } = context;
  await ensureLoaded(controller);
  const idle = [...controller.state.claude.sessions, ...controller.state.codex.sessions].filter((session) => !session.busy);
  if (idle.length === 0) {
    void vscode.window.showInformationMessage(vscode.l10n.t('There are no conversations to delete.'));
    return;
  }
  const now = Date.now();
  const uniqueCwds = [...new Set(idle.map((session) => session.cwd).filter((cwd): cwd is string => cwd !== undefined && isNativePath(cwd)))];
  const missingDirs = new Set<string>();
  await mapLimit(uniqueCwds, 8, async (cwd) => {
    if (!(await isDirectory(cwd))) {
      missingDirs.add(cwd);
    }
  });
  const summarize = (list: SessionInfo[]): string =>
    `${conversationCount(list.length)} · ${formatBytes(list.reduce((sum, session) => sum + session.sizeBytes, 0))}`;
  const candidates: { label: string; sessions: SessionInfo[] }[] = [
    { label: vscode.l10n.t('Older than 30 days'), sessions: idle.filter((session) => now - session.modifiedAt > 30 * DAY_MS) },
    { label: vscode.l10n.t('Older than 90 days'), sessions: idle.filter((session) => now - session.modifiedAt > 90 * DAY_MS) },
    { label: vscode.l10n.t('Deleted project folders'), sessions: idle.filter((session) => session.cwd !== undefined && missingDirs.has(session.cwd)) },
    { label: vscode.l10n.t('Archived Codex conversations'), sessions: idle.filter((session) => session.provider === 'codex' && session.archived === true) },
    { label: vscode.l10n.t('Small conversations (< 4 KB)'), sessions: idle.filter((session) => !session.sizePending && session.sizeBytes < SMALL_BYTES) },
  ];
  const presets: SweepPreset[] = candidates
    .filter((candidate) => candidate.sessions.length > 0)
    .map((candidate) => ({
      label: candidate.label,
      description: summarize(candidate.sessions),
      sessions: candidate.sessions,
    }));
  if (presets.length === 0) {
    void vscode.window.showInformationMessage(vscode.l10n.t('No conversations match any sweep rule.'));
    return;
  }
  const preset = await vscode.window.showQuickPick(presets, {
    title: vscode.l10n.t('Sweep by Rule'),
    placeHolder: vscode.l10n.t('Choose a cleanup rule'),
  });
  if (!preset) {
    return;
  }
  const ordered = [...preset.sessions].sort((a, b) => a.modifiedAt - b.modifiedAt);
  const picked = await vscode.window.showQuickPick(
    ordered.map((session) => ({
      label: titleOf(session),
      description: [PROVIDER_NAMES[session.provider], session.cwd ? folderName(session.cwd) : ''].filter(Boolean).join(' · '),
      detail: `${relativeTime(session.modifiedAt, now, vscode.env.language)} · ${formatBytes(session.sizeBytes)}`,
      picked: true,
      session,
    })),
    {
      canPickMany: true,
      ignoreFocusOut: true,
      matchOnDescription: true,
      title: preset.label,
      placeHolder: vscode.l10n.t('Review and uncheck any conversation you want to keep'),
    },
  );
  const chosen = picked?.map((item) => item.session) ?? [];
  if (chosen.length === 0) {
    return;
  }
  let plans: DeletionPlan[];
  try {
    plans = await inView(() => controller.plan(chosen));
  } catch (error) {
    void vscode.window.showErrorMessage(vscode.l10n.t('Could not work out what to delete: {0}', errorMessage(error)));
    await controller.refresh();
    return;
  }
  const mode = await confirmDeletion(plans, controller.settings.deleteMode, 0);
  if (mode) {
    await runDeletion(context, chosen, mode);
  }
}

// --------------------------------------------------------------- registration

export function registerCommands(context: CommandContext): vscode.Disposable[] {
  const { controller, view } = context;
  const sessionOf = (node?: Node): SessionInfo | undefined => sessionsIn(controller, node ? [node] : view.selection)[0];
  const register = (name: string, handler: (...args: never[]) => unknown): vscode.Disposable =>
    vscode.commands.registerCommand(`sessionSweeper.${name}`, handler as (...args: unknown[]) => unknown);

  return [
    register('refresh', () => inView(() => controller.refresh())),
    register('search', () => searchCommand(context)),
    register('clearSearch', () => controller.clearFilter()),
    register('filterWorkspaceOnly', () => controller.setWorkspaceOnly(true)),
    register('showAllWorkspaces', () => controller.setWorkspaceOnly(false)),
    register('delete', (node?: Node, nodes?: readonly Node[]) => deleteCommand(context, false, node, nodes)),
    register('deletePermanently', (node?: Node, nodes?: readonly Node[]) => deleteCommand(context, true, node, nodes)),
    register('deleteGroup', (node?: Node, nodes?: readonly Node[]) => deleteCommand(context, false, node, nodes)),
    register('exportGroup', (node?: Node, nodes?: readonly Node[]) => exportCommand(context, node, nodes)),
    register('preview', async (node?: Node) => {
      const session = sessionOf(node);
      if (session) {
        const document = await vscode.workspace.openTextDocument(previewUri(session, controller.state.filter?.query));
        await vscode.window.showTextDocument(document, { preview: true });
      }
    }),
    register('revealTranscript', async (node?: Node) => {
      const file = sessionOf(node)?.transcripts[0];
      if (file) {
        await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(file));
      }
    }),
    register('copyId', async (node?: Node) => {
      const session = sessionOf(node);
      if (session) {
        await vscode.env.clipboard.writeText(session.id);
      }
    }),
    register('copyResumeCommand', async (node?: Node) => {
      const session = sessionOf(node);
      if (session) {
        const command = session.provider === 'claude' ? `claude --resume ${session.id}` : `codex resume ${session.id}`;
        await vscode.env.clipboard.writeText(command);
        vscode.window.setStatusBarMessage(vscode.l10n.t('Copied: {0}', command), 3000);
      }
    }),
    register('relocate', (node?: Node, nodes?: readonly Node[]) => relocateCommand(context, node, nodes)),
    register('exportMarkdown', (node?: Node) => exportMarkdownCommand(context, sessionOf(node))),
    register('sweep', () => sweepCommand(context)),
    register('explainBusy', async (node?: Node) => {
      const session = sessionOf(node);
      if (!session) {
        return;
      }
      if (!session.busy) {
        void vscode.window.showInformationMessage(vscode.l10n.t('This conversation is no longer in use and can be deleted.'));
        return;
      }
      const refresh = vscode.l10n.t('Refresh');
      const choice = await vscode.window.showInformationMessage(busyText(session.provider, session.busy), refresh);
      if (choice === refresh) {
        await inView(() => controller.refresh());
      }
    }),
    register('cleanLeftovers', (node?: Node) => cleanLeftoversCommand(context, node)),
    register('export', (node?: Node, nodes?: readonly Node[]) => exportCommand(context, node, nodes)),
    register('import', () => importCommand(context)),
    register('groupByFolder', () => updateSetting('groupBy', 'folder')),
    register('groupByNone', () => updateSetting('groupBy', 'none')),
    register('sortByModified', () => updateSetting('sortBy', 'modified')),
    register('sortByOldest', () => updateSetting('sortBy', 'oldest')),
    register('sortBySize', () => updateSetting('sortBy', 'size')),
    register('sortByTitle', () => updateSetting('sortBy', 'title')),
    // The menu shows these, with a check mark in the title, in place of the option that is already active.
    ...['groupByFolder', 'groupByNone', 'sortByModified', 'sortByOldest', 'sortBySize', 'sortByTitle'].map((name) => register(`${name}.active`, () => undefined)),
    register('openSettings', () => vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${context.extensionId}`)),
    register('showLog', () => context.log.show()),
  ];
}
