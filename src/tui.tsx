import { Plugin, usePlugin } from "@opencode/plugin/tui"
import type { PanelInput } from "@opencode/plugin/tui/context"
import type { OpenCodeClient } from "@opencode/client"
import { EmbeddedTerminalRenderable, type TextareaRenderable } from "@opentui/core"
import { extend } from "@opentui/solid"
import { createEffect, createRoot, onCleanup, onMount, Show } from "solid-js"
import { palette, terminalOutput } from "./palette.ts"
import { launch } from "./reviewer.ts"
import { chatFiles, fileReview, history, replies, type Review } from "./sources.ts"

declare module "@opentui/solid" {
  interface OpenTUIComponents {
    embeddedTerminal: typeof EmbeddedTerminalRenderable
  }
}
extend({ embeddedTerminal: EmbeddedTerminalRenderable })

const panelName = "opencode-annotate.review"
const commands = {
  annotate: "Annotate latest reply or file path",
  "annotate-pick": "Annotate a previous reply",
  "annotate-file": "Annotate a file from this conversation",
  "annotate-review": "Review Git changes",
}
type Draft = { title: string; text: string; id?: string; sending?: boolean }
type Drafts = Record<string, Draft>
type UpdateDrafts = (update: (drafts: Drafts) => void) => void
type SessionReview = { sessionID: string; cwd: string; controller: AbortController }
type Target = SessionReview & { review: Review }
type Preparation = SessionReview & { picker: boolean }

const messageID = () => `msg_${crypto.randomUUID()}`

export function saveDraft(draft: Draft, text: string, initialText = draft.text) {
  if (text === initialText || text === draft.text) return
  draft.id = messageID()
  draft.text = text
}

export async function sendDraft(
  drafts: Drafts, update: UpdateDrafts, client: OpenCodeClient,
  sessionID: string, delivery: "steer" | "queue",
) {
  const draft = drafts[sessionID]
  if (!draft || draft.sending) return
  const { text } = draft
  const id = draft.id ?? messageID()
  update(state => { Object.assign(state[sessionID], { id, sending: true }) })
  try {
    await client.session.prompt({ id, sessionID, text, delivery })
    update(state => { if (state[sessionID]?.id === id) delete state[sessionID] })
  } catch (cause) {
    update(state => { if (state[sessionID]?.id === id) state[sessionID].sending = false })
    throw cause
  }
}

function Reviewer(props: {
  panel: PanelInput
  target: Target
  preview: (markdown: string) => void
  finish: (error?: string) => void
  error: (message: string) => void
}) {
  const ctx = usePlugin()
  let terminal: EmbeddedTerminalRenderable | undefined
  let child: ReturnType<typeof launch> | undefined
  const output = terminalOutput(bytes => terminal?.write(bytes))
  const colors = () => palette(ctx.theme, ctx.themeMode, props.panel.presentation === "fullscreen")
  onMount(() => {
    const { signal } = props.target.controller
    if (signal.aborted) return
    output.palette(colors())
    try {
      child = launch(props.target.cwd, props.target.review, props.panel.width, 24,
        output.write, props.preview, props.finish, props.error, signal)
    } catch (error) {
      queueMicrotask(() => props.finish(String(error)))
    }
  })
  createEffect(() => {
    const sequence = colors()
    if (terminal && !terminal.isDestroyed) output.palette(sequence)
  })
  createEffect(() => {
    const presentation = props.panel.presentation
    if (!props.panel.focused) return
    // OpenCode focuses the panel container when it changes presentation.
    queueMicrotask(() => {
      if (terminal && !terminal.isDestroyed && props.panel.focused && props.panel.presentation === presentation) terminal.focus()
    })
  })
  onCleanup(() => child?.dispose())
  return (
    <embeddedTerminal
      ref={terminal!}
      width="100%"
      height="100%"
      selectable={false}
      onData={data => child?.write(data)}
      onTerminalResize={(cols, rows) => child?.resize(cols, rows)}
    />
  )
}

export default Plugin.define({
  id: "opencode-annotate.tui",
  setup(ctx) {
    const { ui } = ctx
    const [drafts, update] = ctx.storage.memory<Drafts>("previews", { initial: {} })
    let target: Target | undefined
    let pending: Preparation | undefined
    let unloaded = false
    const active = () => {
      const route = ui.router.current()
      return route.type === "session" ? route.sessionID : undefined
    }
    const error = (message: string) => ui.toast.show({ variant: "error", message })
    const directory = (id: string) => ctx.data.session.get(id)?.location.directory

    function cancel() {
      const request = pending
      pending = undefined
      request?.controller.abort()
      if (request?.picker) ui.dialog.clear()
    }

    function close(review: Target) {
      if (target !== review) return
      target = undefined
      review.controller.abort()
      if (ui.panel.current()?.sessionID === review.sessionID) ui.panel.close()
    }

    function check(sessionID: string | undefined, cwd: string | undefined) {
      const current = pending ?? target
      if (!current || (current.sessionID === sessionID && current.cwd === cwd)) return
      if (pending) cancel()
      else if (target) close(target)
      if (current.sessionID === sessionID) {
        error("The session directory changed. Reopen the picker or run the command again.")
      }
    }

    const stopWatching = createRoot(dispose => {
      createEffect(() => {
        const id = active()
        check(id, id ? directory(id) : undefined)
      })
      return dispose
    })

    async function choose(name: string, input?: string) {
      const sessionID = active()
      if (!sessionID || unloaded) return
      cancel()
      ui.dialog.clear()
      if (drafts[sessionID]) {
        return ui.dialog.alert({ title: "Pending feedback", message: "Send or discard the current preview first." })
      }
      if (ui.panel.current()?.sessionID === sessionID) {
        ui.toast.show({ message: "Finish the open review first.", variant: "info" })
        return
      }
      const cwd = directory(sessionID)
      if (!cwd) return error("The session directory is unavailable.")
      const request = { sessionID, cwd, controller: new AbortController(), picker: false }
      pending = request
      const { signal } = request.controller
      const messages = history(ctx.client, sessionID, signal)
      function current() {
        if (pending === request) check(active(), directory(request.sessionID))
        return pending === request
      }
      let review: Review | undefined
      try {
        if (name === "annotate-review") {
          review = { kind: "git", title: "Git review" }
        } else if (name === "annotate-file") {
          const options = await chatFiles(cwd, messages, signal)
          if (!current()) return
          if (!options.length) return error("No files in this conversation. Use /annotate <path>.")
          request.picker = true
          const path = await ui.dialog.select({ title: "Annotate file from chat", options })
          request.picker = false
          if (!current()) return
          if (path) review = await fileReview(cwd, path)
        } else if (input?.trim()) {
          review = await fileReview(cwd, input.trim().replace(/^(['"])(.*)\1$/, "$2"))
        } else {
          const latest = name === "annotate"
          const options = await replies(messages, latest ? 1 : undefined)
          if (!current()) return
          if (!options.length) return error("No completed assistant replies in this session.")
          if (latest) review = options[0].value
          else {
            request.picker = true
            review = await ui.dialog.select({
              title: "Annotate assistant reply",
              options,
              search: (query, items) => items.filter(item => item.value.text.toLowerCase().includes(query.toLowerCase())),
            })
            request.picker = false
          }
        }
        if (!current() || !review || drafts[sessionID] || ui.panel.current()) return
        target = { sessionID, cwd, review, controller: request.controller }
        if (!ui.panel.open(panelName)) {
          target = undefined
          error("Open a session to start a review.")
        }
      } catch (cause) {
        if (current()) error(String(cause))
      } finally {
        if (pending === request) pending = undefined
      }
    }

    ctx.keymap.layer(() => ({
      mode: "global",
      commands: Object.entries(commands).map(([name, title]) => ({
        id: `annotate.${name}`,
        title,
        group: "Annotate",
        palette: true,
        slash: { name, arguments: name === "annotate" ? true : undefined },
        enabled: () => !!active(),
        run: input => choose(name, input),
      })),
    }))

    ui.slot({
      append: "session.panel",
      render(panel) {
        const current = target
        if (panel.name !== panelName || !current || current.sessionID !== panel.sessionID) return null
        const id = current.sessionID
        onCleanup(() => close(current))
        return <Reviewer
          panel={panel}
          target={current}
          preview={text => update(state => { state[id] = { title: current.review.title, text, id: messageID() } })}
          finish={message => {
            if (target !== current) return
            close(current)
            if (message) error(message)
          }}
          error={error}
        />
      },
    })

    function edit(id: string) {
      ui.dialog.show(() => {
        let input: TextareaRenderable | undefined
        let initialText = ""
        function save() {
          if (!drafts[id] || drafts[id].sending || active() !== id) return
          const text = input?.plainText ?? ""
          if (!text.trim()) return error("Enter feedback or discard the preview.")
          update(state => { saveDraft(state[id], text, initialText) })
          ui.dialog.clear()
        }
        ctx.keymap.layer(() => ({ mode: "modal", priority: 10, commands: [{ bind: "ctrl+s", run: save }] }))
        onMount(() => {
          if (!input) return
          initialText = input.plainText
          input.focus()
        })
        return (
          <box gap={1} paddingX={2}>
            <text fg={ctx.theme.text.base}>Edit review feedback</text>
            <textarea ref={input!} initialValue={drafts[id].text} wrapMode="word"
              height={Math.max(3, Math.min(24, ctx.renderer.height - 10))} />
            <box flexDirection="row" gap={3}>
              <text onMouseUp={save}>Save  Ctrl+S</text>
              <text onMouseUp={() => ui.dialog.clear()}>Cancel  Esc</text>
            </box>
          </box>
        )
      })
      ui.dialog.set({ size: "large", centered: true })
    }

    async function act(id: string, action: string) {
      const draft = drafts[id]
      if (!draft || draft.sending || active() !== id) return
      if (action === "Edit") return edit(id)
      if (action === "Discard") {
        update(state => { delete state[id] })
        return
      }
      try {
        if (action === "Queue" && ctx.data.session.status(id) !== "running") return
        await sendDraft(drafts, update, ctx.client, id, action === "Queue" ? "queue" : "steer")
      } catch (cause) {
        if (!unloaded) ui.toast.show({ variant: "error", sessionID: id, message: `Could not send feedback: ${cause}` })
      }
    }

    const actions = ["Edit", "Send to agent", "Queue", "Discard"]
    ui.slot({
      append: "session.composer.top",
      render({ sessionID }) {
        const draft = () => drafts[sessionID]
        const available = (action: string) => action !== "Queue" || ctx.data.session.status(sessionID) === "running"
        ctx.keymap.layer(() => ({
          enabled: () => !!draft() && !draft().sending && active() === sessionID,
          commands: actions.map(action => ({
            id: `annotate.feedback.${action.split(" ")[0].toLowerCase()}`,
            group: "Annotate",
            palette: true,
            title: `${action} · Review feedback`,
            enabled: () => available(action),
            run: () => { ui.dialog.clear(); return act(sessionID, action) },
          })),
        }))
        return (
          <Show when={draft()}>
            {item => (
              <box paddingX={1} flexShrink={0} backgroundColor={ctx.theme.background.raised.base}>
                <text fg={ctx.theme.text.base} height={1}>{`Review feedback · ${item().title}`}</text>
                <text fg={ctx.theme.text.muted} maxHeight={3}>{item().text.replace(/^# .*\n+/, "").slice(0, 400)}</text>
                <Show when={!item().sending} fallback={<text>Sending…</text>}>
                  <box flexDirection="row" flexWrap="wrap" gap={2}>
                    {actions.map(action => (
                      <Show when={available(action)}>
                        <text fg={ctx.theme.text.base} onMouseUp={() => void act(sessionID, action)}>{`[${action}]`}</text>
                      </Show>
                    ))}
                  </box>
                </Show>
              </box>
            )}
          </Show>
        )
      },
    })
    return () => {
      unloaded = true
      stopWatching()
      cancel()
      if (target) close(target)
    }
  },
})
