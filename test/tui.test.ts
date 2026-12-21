import { expect, mock, test } from "bun:test"
import { TextareaRenderable } from "@opentui/core"
import { createTestRenderer } from "@opentui/core/testing"
import type { OpenCodeClient, SessionPromptInput } from "@opencode/client"
import type { Context } from "@opencode/plugin/tui/context"
// Bun's default Solid export is the server build, which never runs effects.
const solidClient = "solid-js/dist/solid.js"
const solid: typeof import("solid-js") = await import(solidClient)
mock.module("solid-js", () => solid)
const { default: plugin, saveDraft, sendDraft } = await import("../src/tui.tsx")

for (const delivery of ["steer", "queue"] as const) {
  test(`retries ${delivery} with the original ID and blocks a second send while pending`, async () => {
    const first = Promise.withResolvers<never>()
    const requests: SessionPromptInput[] = []
    const inbox = new Map<string, SessionPromptInput>()
    const client = { session: { prompt: async (input: SessionPromptInput) => {
      requests.push(input)
      if (inbox.has(input.id!)) return inbox.get(input.id!)
      inbox.set(input.id!, input)
      return first.promise
    } } } as unknown as OpenCodeClient
    const text = " Unchanged 🍋\r\n\r\n"
    const drafts: Parameters<typeof sendDraft>[0] = { one: { title: "A", text } }
    const update: Parameters<typeof sendDraft>[1] = change => change(drafts)
    const sending = sendDraft(drafts, update, client, "one", delivery)
    await sendDraft(drafts, update, client, "one", delivery)
    expect(requests).toHaveLength(1)
    expect(requests[0].id).toMatch(/^msg_[0-9a-f-]+$/)
    expect(drafts.one.sending).toBe(true)

    // Open a separate preview while the original request is in flight.
    drafts.two = { title: "B", text: "Separate feedback" }
    first.reject(new Error("The response was lost"))
    await expect(sending).rejects.toThrow("response was lost")
    expect(drafts.one.sending).toBe(false)
    const { renderer, dispose } = await createTestRenderer({ width: 40, height: 8 })
    try {
      const editor = new TextareaRenderable(renderer, { initialValue: drafts.one.text })
      renderer.root.add(editor)
      const initialText = editor.plainText
      expect(initialText).toBe(" Unchanged 🍋\n\n")
      saveDraft(drafts.one, editor.plainText, initialText)
    } finally {
      await dispose()
    }
    expect(drafts.one.text).toBe(text)
    await sendDraft(drafts, update, client, "one", delivery === "queue" ? "steer" : "queue")
    expect(requests[1].id).toBe(requests[0].id)
    expect(inbox.size).toBe(1)
    expect(requests[1].text).toBe(text)
    expect(inbox.get(requests[0].id!)).toMatchObject({ delivery, text })
    expect(drafts).toEqual({ two: { title: "B", text: "Separate feedback" } })
  })
}

test("assigns a new ID after a failed send when the text changes", async () => {
  const requests: SessionPromptInput[] = []
  const client = { session: { prompt: async (input: SessionPromptInput) => {
    requests.push(input)
    if (requests.length === 1) throw new Error("Rejected")
  } } } as unknown as OpenCodeClient
  const drafts: Parameters<typeof sendDraft>[0] = { one: { title: "A", text: "Original\r\n" } }
  const update: Parameters<typeof sendDraft>[1] = change => change(drafts)
  await expect(sendDraft(drafts, update, client, "one", "steer")).rejects.toThrow("Rejected")
  const original = drafts.one.id
  saveDraft(drafts.one, "Edited", "Original\n")
  expect(drafts.one.id).not.toBe(original)
  await sendDraft(drafts, update, client, "one", "steer")
  expect(requests[1]).toMatchObject({ id: expect.stringMatching(/^msg_/), text: "Edited" })
  expect(drafts.one).toBeUndefined()
})

type ReplyOption = { value: { text: string } }

function component(nextPage?: unknown) {
  const commands = new Map<string, (text?: string) => unknown>()
  const errors: string[] = []
  const picker = Promise.withResolvers<unknown>()
  const shown = Promise.withResolvers<{
    title: string
    options: ReplyOption[]
    search: (query: string, items: ReplyOption[]) => ReplyOption[]
  }>()
  const loading = Promise.withResolvers<void>()
  const listing = Promise.withResolvers<unknown>()
  const opened: string[] = []
  const [session, setSession] = solid.createSignal("one")
  const [directory, setDirectory] = solid.createSignal("/tmp")
  let signal: AbortSignal | undefined
  let pickerOpen = false
  let panel: { name: string; sessionID: string } | undefined
  const ctx = {
    storage: { memory: () => [{}, () => {}] },
    keymap: { layer: (factory: () => { commands: { id: string; run: () => unknown }[] }) => {
      for (const command of factory().commands) commands.set(command.id, command.run)
    } },
    client: { message: { list: (input: { cursor?: string }, options: { signal: AbortSignal }) => {
      signal = options.signal
      if (input.cursor) return Promise.resolve(nextPage)
      loading.resolve()
      return listing.promise
    } } },
    data: { session: { get: () => ({ location: { directory: directory() } }) } },
    ui: {
      router: { current: () => ({ type: "session", sessionID: session() }) },
      toast: { show: ({ message }: { message: string }) => errors.push(message) },
      dialog: {
        clear: () => { pickerOpen = false },
        select: (options: Parameters<typeof shown.resolve>[0]) => {
          pickerOpen = true
          shown.resolve(options)
          return picker.promise
        },
      },
      panel: {
        current: () => panel,
        open: (name: string) => {
          panel = { name, sessionID: session() }
          opened.push(name)
          return true
        },
        close: () => { panel = undefined },
      },
      slot: () => {},
    },
  }
  const unload = plugin.setup(ctx as unknown as Context)
  const run = (command: string) => commands.get(`annotate.${command}`)!()
  const pick = () => run("annotate-pick")
  const page = { data: [{
    type: "assistant", finish: "stop", time: { created: 1, completed: 2 }, content: [{ type: "text", text: "Reply" }],
  }], cursor: {} }
  return {
    unload, run, pick, setSession, setDirectory, listing, loading, page, shown, picker, opened, errors,
    signal: () => signal, pickerOpen: () => pickerOpen, panel: () => panel,
  }
}

test("the reply picker searches full text beyond the first page", async () => {
  const text = `${"A long reply. ".repeat(10)}Phrase on the second page.`
  const assistant = { type: "assistant", finish: "stop", time: { created: 1, completed: 2 } }
  const app = component({ data: [{ ...assistant, content: [{ type: "text", text }] }], cursor: {} })
  try {
    const picking = app.pick()
    app.listing.resolve({
      data: Array.from({ length: 30 }, () => ({ ...assistant, content: [{ type: "text", text: "First page" }] })),
      cursor: { next: "older" },
    })
    const { search, options } = await app.shown.promise
    expect(options).toHaveLength(31)
    expect(search("phrase on the second page", options).map(option => option.value.text)).toEqual([text])
    app.picker.resolve(undefined)
    await picking
  } finally {
    if (typeof app.unload === "function") app.unload()
  }
})

test("switching away aborts pending history before it resolves, even after switching back", async () => {
  const app = component()
  try {
    const picking = app.pick()
    await app.loading.promise
    app.setSession("two")
    expect(app.signal()?.aborted).toBe(true)
    app.setSession("one")
    app.listing.resolve(app.page)
    await picking
    expect(app.signal()?.aborted).toBe(true)
    expect(app.opened).toEqual([])
    expect(app.errors).toEqual([])
  } finally {
    if (typeof app.unload === "function") app.unload()
  }
})

test("a directory move closes the picker before its old selection resolves", async () => {
  const app = component()
  try {
    const picking = app.pick()
    app.listing.resolve(app.page)
    const dialog = await app.shown.promise
    expect(app.pickerOpen()).toBe(true)
    app.setDirectory("/")
    expect(app.pickerOpen()).toBe(false)
    expect(app.signal()?.aborted).toBe(true)
    expect(app.errors[0]).toContain("Reopen the picker")
    app.picker.resolve(dialog.options[0].value)
    await picking
    expect(app.opened).toEqual([])
    expect(app.errors[0]).toContain("Reopen the picker")
  } finally {
    if (typeof app.unload === "function") app.unload()
  }
})

test("a directory move closes an already opened review panel", async () => {
  const app = component()
  try {
    await app.run("annotate-review")
    expect(app.panel()?.sessionID).toBe("one")
    app.setDirectory("/")
    expect(app.panel()).toBeUndefined()
    expect(app.errors[0]).toContain("Reopen the picker")
  } finally {
    if (typeof app.unload === "function") app.unload()
  }
})

test("unloading aborts active history and ignores a late result", async () => {
  const app = component()
  const picking = app.pick()
  await app.loading.promise
  if (typeof app.unload === "function") app.unload()
  expect(app.signal()?.aborted).toBe(true)
  app.listing.resolve(app.page)
  await picking
  expect(app.opened).toEqual([])
  expect(app.errors).toEqual([])
})
