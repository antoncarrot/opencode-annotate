import { Plugin, usePlugin } from "@opencode/plugin/tui"
import type { PanelInput } from "@opencode/plugin/tui/context"
import { EmbeddedTerminalRenderable, type TextareaRenderable } from "@opentui/core"
import { extend } from "@opentui/solid"
import { createEffect, onCleanup, onMount, Show } from "solid-js"
import { palette } from "./palette.ts"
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
type Draft = { title: string; text: string; sending?: boolean }
type Target = { sessionID: string; cwd: string; review: Review }

function Reviewer(props: {
  panel: PanelInput
  target: Target
  preview: (markdown: string) => void
  finish: (error?: string) => void
}) {
  const ctx = usePlugin()
  let terminal: EmbeddedTerminalRenderable | undefined
  let child: ReturnType<typeof launch> | undefined
  const paint = () => {
    if (terminal && !terminal.isDestroyed) terminal.write(palette(ctx.theme, ctx.themeMode, props.panel.presentation === "fullscreen"))
  }
  createEffect(paint)
  onMount(() => {
    try {
      child = launch(props.target.cwd, props.target.review, props.panel.width, 24,
        data => { terminal?.write(data); paint() }, props.preview, props.finish)
    } catch (error) {
      queueMicrotask(() => props.finish(String(error)))
    }
  })
  createEffect(() => {
    if (props.panel.focused) queueMicrotask(() => {
      if (terminal && !terminal.isDestroyed && props.panel.focused) terminal.focus()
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
    const [drafts, update] = ctx.storage.memory<Record<string, Draft>>("previews", { initial: {} })
    let target: Target | undefined
    const active = () => {
      const route = ui.router.current()
      return route.type === "session" ? route.sessionID : undefined
    }
    const error = (message: string) => ui.toast.show({ variant: "error", message })

    async function choose(name: string, input?: string) {
      const sessionID = active()
      if (!sessionID) return
      ui.dialog.clear()
      if (drafts[sessionID]) {
        return ui.dialog.alert({ title: "Pending feedback", message: "Send or discard the current preview first." })
      }
      if (ui.panel.current()?.sessionID === sessionID) {
        ui.toast.show({ message: "Finish the open review first.", variant: "info" })
        return
      }
      const cwd = ctx.data.session.get(sessionID)?.location.directory
      if (!cwd) return error("The session directory is unavailable.")
      const messages = history(ctx.client, sessionID)
      let review: Review | undefined
      try {
        if (name === "annotate-review") {
          review = { kind: "git", title: "Git review" }
        } else if (name === "annotate-file") {
          const options = await chatFiles(cwd, messages)
          if (active() !== sessionID) return
          if (!options.length) return error("No files in this conversation. Use /annotate <path>.")
          const path = await ui.dialog.select({ title: "Annotate file from chat", options })
          if (path) review = await fileReview(cwd, path)
        } else if (input?.trim()) {
          review = await fileReview(cwd, input)
        } else {
          const latest = name === "annotate"
          const options = await replies(messages, latest ? 1 : 30)
          if (active() !== sessionID) return
          if (!options.length) return error("No completed assistant replies in this session.")
          review = latest ? options[0].value : await ui.dialog.select({
            title: "Annotate assistant reply",
            options,
            search: (query, items) => items.filter(item => item.value.text.toLowerCase().includes(query.toLowerCase())),
          })
        }
        if (!review || active() !== sessionID || drafts[sessionID] || ui.panel.current()) return
        target = { sessionID, cwd, review }
        if (!ui.panel.open(panelName)) {
          target = undefined
          error("Open a session to start a review.")
        }
      } catch (cause) {
        error(String(cause))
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
        onCleanup(() => {
          if (target === current) {
            target = undefined
            if (ui.panel.current()?.sessionID === id) ui.panel.close()
          }
        })
        return <Reviewer
          panel={panel}
          target={current}
          preview={text => update(state => { state[id] = { title: current.review.title, text } })}
          finish={message => {
            if (target === current) target = undefined
            if (ui.panel.current()?.sessionID === id) ui.panel.close()
            if (message) error(message)
          }}
        />
      },
    })

    function edit(id: string) {
      ui.dialog.show(() => {
        let input: TextareaRenderable | undefined
        function save() {
          const text = input?.plainText ?? ""
          if (!text.trim()) return error("Enter feedback or discard the preview.")
          update(state => { state[id].text = text })
          ui.dialog.clear()
        }
        ctx.keymap.layer(() => ({ mode: "modal", priority: 10, commands: [{ bind: "ctrl+s", run: save }] }))
        onMount(() => input?.focus())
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
      update(state => { state[id].sending = true })
      try {
        await ctx.client.session.prompt({ sessionID: id, text: draft.text, delivery: action === "Queue" ? "queue" : "steer" })
        update(state => { delete state[id] })
      } catch (cause) {
        update(state => { state[id].sending = false })
        error(`Could not send feedback: ${cause}`)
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
  },
})
