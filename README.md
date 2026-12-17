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
opencode plugin add github:antoncarrot/opencode-annotate
```

Run `/reload` if the commands do not appear. OpenCode does not need a restart.

## Commands

Run these commands in an open session:

- `/annotate` opens the latest completed assistant reply.
- `/annotate docs/plan.md` opens that project file.
- `/annotate-pick` searches completed replies in this session.
- `/annotate-file` lists files from this conversation.
- `/annotate-review` opens the Git diff.

The same commands appear in the command palette.

`/annotate-file` lists changed files first. It then lists files that you attached or named in the conversation. It skips files that the agent only read. It does not scan the project.

## Review

Plannotator opens in the right session panel. On a narrow terminal, OpenCode uses the full screen.

Select text and add notes with Plannotator's normal keys. Press `E` to send the notes to OpenCode. The panel closes. The notes appear above the prompt.

- **Edit** changes the message.
- **Send to agent** sends it to the current session.
- **Queue** waits until the current turn ends. This action appears while the agent is running.
- **Discard** removes the preview.

The preview stays in memory until OpenCode accepts it, you discard it, or the terminal UI exits. A failed send keeps the preview.

Press `q` in Plannotator to close the review without a preview.

## Limits

- The plugin does not open reviews automatically.
- The plugin does not change OpenCode questions or permission prompts.
- A file must be UTF-8 text and no larger than 2 MiB.
- The plugin rejects likely secret files and links outside the session directory.
- A Git diff can still show sensitive text. Remove that text before you send it.
- Plannotator keeps its own file notes and Git notes. This plugin disables only its extra feedback history.
- If you discard the OpenCode preview, Plannotator can still mark those notes as sent.
- Windows and remote OpenCode servers are not supported.
