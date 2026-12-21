# opencode-annotate

Review an OpenCode reply, project file, or Git diff in Plannotator. Send the notes back to the same session.

## Requirements

- OpenCode 2.6.0 or later
- `plannotator-tui` 0.24.0 on `PATH`
- `curl` on `PATH`
- A local OpenCode server on macOS or Linux

Install Plannotator separately. This plugin does not download it.

## Install

```sh
opencode plugin add @antoncarrot/opencode-annotate@latest
```

OpenCode checks this tag on startup and every 24 hours. It installs a newer release. It reloads the plugin.

An exact version stays on that release:

```sh
opencode plugin add @antoncarrot/opencode-annotate@0.1.0
```

Replace a GitHub or local entry before you add this package. Two entries load the plugin twice.

To follow unreleased commits on `main`:

```sh
opencode plugin add github:antoncarrot/opencode-annotate#main
```

Run `/reload` if the commands do not appear. OpenCode does not need a restart.

## Commands

Run these commands in an open session:

- `/annotate` opens the latest completed assistant reply.
- `/annotate docs/plan.md` opens that project file.
- `/annotate-pick` searches the full text of completed replies across the whole session. Replies that reached the output limit show a **Truncated** label.
- `/annotate-file` lists files from this conversation.
- `/annotate-review` opens the Git diff.

The same commands appear in the command palette.

`/annotate-file` lists changed files first. The newest recorded change wins. A deletion hides older edits and references to that path. The picker then lists files that the conversation attaches or names. It checks only those paths and skips files the agent only read. If a session moves while you choose a file, open the picker again.

## Review

Plannotator opens in the right session panel. On a narrow terminal, OpenCode uses the full screen.

Select text and add notes with Plannotator's normal keys. Press `E` to create an editable preview above the original session's prompt. The panel closes. Only **Send to agent** or **Queue** submits the preview to OpenCode.

- **Edit** changes the message.
- **Send to agent** sends it to the session that owns the preview.
- **Queue** waits until the current turn ends. This action appears while the agent is running.
- **Discard** removes the preview.

The preview stays in memory until OpenCode accepts it, you discard it, or the terminal UI exits. A failed send keeps the preview. Retrying unchanged text reuses its message ID. If OpenCode already accepted that ID, the retry cannot add or reschedule the message. Editing the text gives it a new ID.

Curl transfers replies, wrapped source, and feedback through a private local Unix socket. The plugin keeps the transfer in memory and checks that the complete document arrived before opening Plannotator.

Press `q` in Plannotator to close the review without a preview.

## Limits

- The plugin does not open reviews automatically.
- The plugin does not change OpenCode questions or permission prompts.
- A file must be nonempty UTF-8 text and no larger than 2 MiB. The plugin checks the file again when you open it.
- Feedback can be up to 4 MiB, including headings, quotes, and notes. If it is too large, select less text or remove notes in Plannotator, then retry.
- The filename filter blocks common secret names, including `.envrc` and `*.env`, and symlinks to blocked names or outside the session directory. It cannot identify secrets in otherwise allowed files.
- A Git diff can still show sensitive text. Remove that text before you send it.
- Markdown opens by path so Plannotator can keep its native notes, reload, and detect changes. The plugin rechecks the path before starting Plannotator. A path can still change after that check or before a later reload.
- Plannotator keeps its own file notes and Git notes. This plugin disables only its extra feedback history.
- If you discard the OpenCode preview, Plannotator can still mark those notes as sent.
- Windows and remote OpenCode servers are not supported.

See the [verification results](https://github.com/antoncarrot/opencode-annotate/blob/main/main-verification.md) for the automated and macOS checks.
