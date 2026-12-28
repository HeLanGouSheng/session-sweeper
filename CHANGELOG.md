# Changelog

## 0.3.0

- Folder groups now show total disk size and follow the active sort order.
- Added **Oldest First** sorting and **Current Workspace Only** filtering.
- Added folder context menu actions (**Delete Folder Conversations…**, **Export Folder Conversations…**).
- Added **Sweep by Rule…** wizard (older than 30/90 days, deleted project folders, archived Codex conversations, small conversations < 4 KB).
- Added **Move to Another Folder…** to relocate local Claude Code conversations cleanly.
- Added **Copy Resume Command**, **Export as Markdown…**, and selective import for multi-conversation packages.
- Search preview now highlights matching messages from the middle of long conversations.
- Notifications after importing or relocating now include a **Reload Window** button, and recently active sessions automatically unlock once idle.
- Performance and correctness fixes: parallelized Codex listing, exact JSON matching when cleaning Codex `history.jsonl` and verifying `session_index.jsonl`, and complete cache invalidation on deletion/relocation.

## 0.2.0

- Claude Code conversations can be moved to another machine: **Export Conversation…** packs one or several into a file, **Import Conversations…** unpacks it, into the folder the conversation had or into another one. A conversation that is already there can be replaced.
- A conversation that was moved to another folder, by importing or with Claude Code's own `/cd`, is listed under its new folder.
- Conversations kept under a path of more than 200 characters are listed with their folder.
- Fixed: in recent VS Code versions a search without matches left the panel empty instead of saying that nothing matched.

## 0.1.0

First release.

- One list of local Claude Code and Codex conversations, grouped by folder, with real disk usage.
- Search by what you or the assistant said.
- Plain-text preview of a conversation.
- Complete deletion of a Claude Code conversation: transcript, data folder, file snapshots, environment data, telemetry files, temp folders, input-history lines. Moved to the Recycle Bin / Trash by default.
- Complete deletion of a Codex conversation through `codex delete`, including the review threads that command leaves behind.
- Conversations in use are detected and skipped.
- Clean-up of leftovers from conversations deleted earlier.
- English and Simplified Chinese.
