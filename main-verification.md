# Annotate fix verification

## Automated tests

Ran `bun test` with Bun 1.4.4: 30 passed. The tests cover history order, file checks, full-reply search across pages, stale selections, transfer failures, feedback limits, and send retries.

The plain `bun run typecheck` command reached a Node shim with no configured Node version. `bun --bun run typecheck` ran the same TypeScript check with Bun and passed. `git diff --check` passed.

## macOS terminal tests

| Tool | Version |
| --- | --- |
| macOS | 27.3, build 26C62 |
| OpenCode | 2.6.6 |
| Plannotator TUI | 0.24.0 |
| curl | 8.14.1 |
| Bun | 1.4.4 |

A Python pseudo-terminal drove a separate `opencode --standalone` instance. The test used a disposable Git project and fresh home, config, data, state, cache, temporary, and Plannotator data directories. It loaded the local plugin once through the test server config. A sandbox let the instance reach the loopback model fixture and rejected the external connection check before the first model turn.

| Check | Observed result |
| --- | --- |
| All four commands | The latest reply opened. The reply picker found text inside a reply. The file picker listed the two referenced fixtures. Direct Markdown, direct source, and Git reviews opened. |
| Preview, Edit, Send, and Discard | `E` created one preview for the original session. After Edit saved a change, Send delivered the edited text to the local model fixture. Discard removed a separate preview. |
| Wrapped source | A whole-block note kept its quote and used source line numbers within the actual file. |
| Queue and session isolation | Queue appeared while a simulated turn was running. The next turn received the queued source feedback after the running turn ended. The second session kept its own preview, and the first session kept its unsent prompt across the switch. |
| Session move | A queued move took effect while the file picker was open. The picker closed with a message to reopen it. A fresh command opened the fixture at the new directory. |
| Markdown path change | Replacing a validated Markdown file with a symlink to a harmless file outside the project caused the new launch check to reject it. Plannotator still opens Markdown by path. A later replacement can affect its native open or reload. |
| Native Markdown notes | Plannotator detected a file change. `r` loaded the new text and kept the note. Reopening the file showed the saved note. |
| Resize and terminal focus | Before the fix, resizing from wide to narrow and back left navigation and `q` unresponsive. After the fix, navigation and `q` worked. In a separate review, `E` delivered after the same resize. |
| Interrupted Git capture | The old cleanup left a temporary Git index directory after a slow capture. With the fix, the slow child, index directory, and socket disappeared. Canceling did not create a preview. |
| Plugin unload and reload | Removing the plugin from the isolated config closed an open piped review and removed the socket. It created no preview. Adding the plugin back restored the commands. |
| Interrupted reply review | Closing a piped reply review removed the socket and created no preview. The automated test also interrupted the transfer before Plannotator opened. |

The checks stopped the test processes and found no remaining review sockets or Git indexes. The disposable directories also contained normal OpenCode runtime files. The teardown removed those directories.

## Verification limits

Linux verification is deferred. The later-page search, session switch during history loading, lost-response retries, and double-click guard use controlled tests. The real terminal checks used short sessions and did not inject a lost OpenCode response.

## Follow-up verification

`bun test` passed 36 tests. `bun --bun run typecheck` and `git diff --check` passed. Plain `bun run typecheck` still stops at the unconfigured Node shim.

| Automated check | Observed result |
| --- | --- |
| Split terminal input | OpenTUI received the original chunks for a cursor command, an OSC command, and a UTF-8 character. A palette change waited for a complete command or character. |
| CRLF draft retry | OpenTUI presented the draft with LF line endings. Saving unchanged text preserved the original CRLF bytes and ID for both Send and Queue. Changing the text assigned a new ID. |
| Reactive cancellation | Switching away aborted history before its promise resolved. Switching back could not revive it. A directory move closed the picker before the selection resolved and closed an open review panel. |
| Delayed startup | Cancellation blocked a Markdown launch after validation and blocked a late successful curl transfer. It also stopped an active curl process and removed its socket. |
| Source line count | Whole-block feedback used the correct source range for files with zero, one, and three trailing newlines. It preserved each deletion quote. |

The isolated macOS PTY checks used the versions above and a loopback-only model fixture. The network check rejected the external test address before any model turn.

| macOS PTY check | Observed result |
| --- | --- |
| Scrolling and resize | Four bottom-to-top cycles and mouse-wheel scrolling through Unicode Markdown showed no replacement glyphs or exposed cursor sequences in the checked frames. Navigation and `q` worked after a wide-to-narrow-to-wide resize. |
| Move during startup | A same-session directory move during a deliberately slow curl closed the panel, stopped curl, and removed the socket. Plannotator did not start, and no preview appeared. The next command opened the fixture in the new directory. |

The split-byte, delayed Markdown validation, and lost-response tests are automated. The standalone terminal checks did not inject a lost response or delay the Markdown filesystem. Linux was not tested.
