import * as vscode from 'vscode';
import type { ExportResult, ImportOutcome } from './core/transfer';
import type { CleanResult, DeletionOutcome, LeftoverGroup, RelocateOutcome, SessionInfo } from './core/types';
import { VIEW_ID, inView, registerCommands } from './ui/commands';
import { Controller, uid } from './ui/controller';
import { PREVIEW_SCHEME, PreviewProvider, previewUri } from './ui/preview';
import { type DeleteMode, affectsSettings } from './ui/settings';
import { type Node, SessionTree } from './ui/tree';

/** Returned from `activate` for automated tests. Not a public API. */
export interface SweeperApi {
  refresh(): Promise<void>;
  sessions(): SessionInfo[];
  leftovers(): LeftoverGroup[];
  search(query: string): Promise<number>;
  clearSearch(): void;
  /** Deletes without asking. `ids` are `provider:key` strings. */
  deleteSessions(ids: string[], mode: DeleteMode): Promise<DeletionOutcome[]>;
  cleanLeftovers(mode: DeleteMode): Promise<CleanResult>;
  visibleTitles(): string[];
  /** The text of the preview document of a conversation. */
  preview(id: string): Promise<string>;
  /** Packs Claude Code conversations into a package file without asking. `ids` are `provider:key` strings. */
  exportSessions(ids: string[], file: string): Promise<ExportResult>;
  /** Imports everything in a package into one working folder without asking, replacing copies that are already there. */
  importPackage(file: string, cwd: string, mode: DeleteMode): Promise<ImportOutcome[]>;
  /** Moves Claude Code conversations to another working folder on this machine without asking. */
  relocateSessions(ids: string[], cwd: string): Promise<RelocateOutcome[]>;
  /** Toggles filtering to conversations belonging to open workspace folders. */
  setWorkspaceOnly(enabled: boolean): void;
}

/** How long a loaded list is considered fresh when the view is shown again. */
const STALE_AFTER_MS = 15_000;
const RECENT_UNLOCK_MS = 30_500;

export function activate(context: vscode.ExtensionContext): SweeperApi {
  const log = vscode.window.createOutputChannel('Session Sweeper', { log: true });
  const controller = new Controller(log, String((context.extension.packageJSON as { version?: unknown }).version ?? ''));
  const tree = new SessionTree(controller);
  const view = vscode.window.createTreeView<Node>(VIEW_ID, { treeDataProvider: tree, canSelectMany: true, showCollapseAll: true });
  let loadedAt = 0;
  let unlockTimer: NodeJS.Timeout | undefined;

  const clearUnlockTimer = (): void => {
    if (unlockTimer !== undefined) {
      clearTimeout(unlockTimer);
      unlockTimer = undefined;
    }
  };

  const reload = (): Thenable<void> =>
    inView(async () => {
      await controller.refresh();
      loadedAt = Date.now();
    });

  const scheduleRecentUnlock = (): void => {
    clearUnlockTimer();
    if (!view.visible) {
      return;
    }
    const recent = [...controller.state.claude.sessions, ...controller.state.codex.sessions].filter((session) => session.busy === 'recent');
    if (recent.length === 0) {
      return;
    }
    const earliest = Math.min(...recent.map((session) => session.modifiedAt));
    const delay = Math.max(500, earliest + RECENT_UNLOCK_MS - Date.now());
    unlockTimer = setTimeout(() => {
      unlockTimer = undefined;
      if (view.visible) {
        void reload();
      }
    }, delay);
  };

  const syncContext = (): void => {
    const state = controller.state;
    const shown = controller.visible('claude').length + controller.visible('codex').length;
    let name = 'loading';
    if (state.loaded) {
      if (!state.claude.available && !state.codex.available) {
        name = 'none';
      } else if (state.filter && shown === 0) {
        name = 'noMatch';
      } else if (state.workspaceOnly && shown === 0) {
        name = 'noWorkspaceMatch';
      } else {
        name = 'ok';
      }
    }
    void vscode.commands.executeCommand('setContext', 'sessionSweeper.state', name);
    void vscode.commands.executeCommand('setContext', 'sessionSweeper.filterActive', state.filter !== undefined);
    void vscode.commands.executeCommand('setContext', 'sessionSweeper.workspaceOnly', state.workspaceOnly);
    // Not when nothing matched: the view says so itself then, and newer VS Code versions hide that while a message is set.
    if (shown > 0) {
      if (state.filter && state.workspaceOnly) {
        view.message = vscode.l10n.t('Current workspace · containing "{0}"', state.filter.query);
      } else if (state.filter) {
        view.message = vscode.l10n.t('Conversations containing "{0}"', state.filter.query);
      } else if (state.workspaceOnly) {
        view.message = vscode.l10n.t('Current workspace only');
      } else {
        view.message = undefined;
      }
    } else {
      view.message = undefined;
    }
    scheduleRecentUnlock();
  };
  /** The menus mark the active grouping and sorting; they read it from these context keys. */
  const syncOptions = (): void => {
    void vscode.commands.executeCommand('setContext', 'sessionSweeper.groupBy', controller.settings.groupBy);
    void vscode.commands.executeCommand('setContext', 'sessionSweeper.sortBy', controller.settings.sortBy);
  };
  syncContext();
  syncOptions();

  context.subscriptions.push(
    log,
    controller,
    tree,
    view,
    controller.onDidChange(syncContext),
    vscode.workspace.registerTextDocumentContentProvider(PREVIEW_SCHEME, new PreviewProvider(controller)),
    view.onDidChangeVisibility((event) => {
      if (event.visible) {
        if (Date.now() - loadedAt > STALE_AFTER_MS) {
          void reload();
        } else {
          scheduleRecentUnlock();
        }
      } else {
        clearUnlockTimer();
      }
    }),
    new vscode.Disposable(clearUnlockTimer),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      if (controller.state.workspaceOnly) {
        syncContext();
        tree.redraw();
      }
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (!affectsSettings(event)) {
        return;
      }
      if (event.affectsConfiguration('sessionSweeper.groupBy') || event.affectsConfiguration('sessionSweeper.sortBy')) {
        syncOptions();
        tree.redraw();
      } else if (controller.state.loaded) {
        void reload();
      }
    }),
    ...registerCommands({ controller, view, log, extensionId: context.extension.id }),
  );

  if (view.visible) {
    void reload();
  }

  return {
    refresh: () => controller.refresh(),
    sessions: () => [...controller.state.claude.sessions, ...controller.state.codex.sessions],
    leftovers: () => controller.state.leftovers,
    search: (query) => controller.search(query),
    clearSearch: () => controller.clearFilter(),
    deleteSessions: (ids, mode) => {
      const wanted = new Set(ids);
      const sessions = [...controller.state.claude.sessions, ...controller.state.codex.sessions].filter((session) => wanted.has(uid(session)));
      return controller.deleteSessions(sessions, mode);
    },
    cleanLeftovers: (mode) =>
      controller.cleanLeftovers(
        controller.state.leftovers.map((group) => group.kind),
        mode,
      ),
    visibleTitles: () => [...controller.visible('claude'), ...controller.visible('codex')].map((session) => session.title),
    preview: async (id) => {
      const session = [...controller.state.claude.sessions, ...controller.state.codex.sessions].find((candidate) => uid(candidate) === id);
      if (!session) {
        throw new Error(`No conversation ${id}`);
      }
      return (await vscode.workspace.openTextDocument(previewUri(session))).getText();
    },
    exportSessions: (ids, file) => {
      const wanted = new Set(ids);
      return controller.exportSessions(
        controller.state.claude.sessions.filter((session) => wanted.has(uid(session))),
        file,
      );
    },
    importPackage: async (file, cwd, mode) => {
      const { conversations } = await controller.readPackage(file);
      await controller.refresh();
      const items = conversations.map((conversation) => ({
        conversation,
        cwd,
        replace: controller.state.claude.sessions.filter((session) => session.id.toLowerCase() === conversation.id.toLowerCase()),
      }));
      return controller.importPackage(file, items, mode);
    },
    relocateSessions: (ids, cwd) => {
      const wanted = new Set(ids);
      return controller.relocateSessions(
        controller.state.claude.sessions.filter((session) => wanted.has(uid(session))),
        cwd,
      );
    },
    setWorkspaceOnly: (enabled) => controller.setWorkspaceOnly(enabled),
  };
}

export function deactivate(): void {
  // Everything is disposed through the extension context.
}
