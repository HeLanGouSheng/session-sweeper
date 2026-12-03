# Changelog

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
