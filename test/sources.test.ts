import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterAll, expect, test } from "bun:test"
import type { OpenCodeClient, SessionMessageInfo } from "@opencode/client"
import { chatFiles, feedback, fileReview, history, replies, type Review } from "../src/sources.ts"

const temporary = mkdtempSync("/tmp/opencode-annotate-sources-")
const root = join(temporary, "project")
afterAll(() => rmSync(temporary, { recursive: true, force: true }))
mkdirSync(join(root, "docs"), { recursive: true })
mkdirSync(join(root, "src"), { recursive: true })
writeFileSync(join(root, "docs/plan.md"), "# Plan\nSynthetic review fixture.\n")
writeFileSync(join(root, "src/auth.ts"), "const value = 1\nconst next = 2\n")
writeFileSync(join(root, "notes.txt"), "plain notes\n")
writeFileSync(join(root, "readme.txt"), "read only\n")
for (const path of [".env", ".envrc", "production.env"]) writeFileSync(join(root, path), "synthetic\n")
writeFileSync(join(temporary, "outside.txt"), "outside fixture\n")
symlinkSync(join(temporary, "outside.txt"), join(root, "outside.txt"))
symlinkSync(join(root, ".envrc"), join(root, "alias.txt"))

type Assistant = Extract<SessionMessageInfo, { type: "assistant" }>

function tool(name: string, input: object, metadata?: object): Assistant {
  return {
    id: crypto.randomUUID(), type: "assistant", agent: "build", model: { providerID: "test", id: "test" },
    time: { created: 1, completed: 2 }, finish: "stop", content: [{
      type: "tool", id: "tool", name, time: { created: 1, completed: 2 },
      state: { status: "completed", input, content: [{ type: "text", text: "done" }], metadata },
    }],
  } as Assistant
}

function user(text: string): SessionMessageInfo {
  return { id: "u", type: "user", time: { created: 1 }, text, files: [] }
}

async function* stream(...messages: SessionMessageInfo[]) { yield* messages }
const edit = tool("edit", { path: "src/auth.ts" })
const remove = tool("patch", {}, { files: [{ file: "src/auth.ts", status: "deleted" }] })
const changed = { title: "src/auth.ts", value: "src/auth.ts", category: "Changed" }

test("a newer deletion hides an older edit and mention across pages", async () => {
  const requests: Parameters<OpenCodeClient["message"]["list"]>[0][] = []
  const client = { message: { list: async (request: typeof requests[number]) => {
    requests.push(request)
    return request.cursor
      ? { data: [edit, user("See @src/auth.ts")], cursor: {} }
      : { data: [remove], cursor: { next: "older" } }
  } } } as unknown as OpenCodeClient
  expect(await chatFiles(root, history(client, "session"))).toEqual([])
  expect(requests).toEqual([
    { sessionID: "session", limit: 100, order: "desc" },
    { sessionID: "session", limit: 100, cursor: "older" },
  ])
})

test("a newer recreation wins; changed files precede unique existing references", async () => {
  expect(await chatFiles(root, stream(
    edit, remove, tool("read", { path: "readme.txt" }),
    user("See [plan](docs/plan.md), `src/auth.ts`, @docs/plan.md and `missing.txt`."),
  ))).toEqual([changed, { title: "docs/plan.md", value: "docs/plan.md", category: "Referenced" }])
})

test("the last explicit operation in a message wins over its snapshot", async () => {
  const change = (content: Assistant["content"]): Assistant => ({
    ...edit, content, snapshot: { files: ["src/auth.ts", "notes.txt"] },
  })
  const notes = { title: "notes.txt", value: "notes.txt", category: "Changed" }
  expect(await chatFiles(root, stream(change([...edit.content, ...remove.content])))).toEqual([notes])
  expect(await chatFiles(root, stream(change([...remove.content, ...edit.content])))).toEqual([changed, notes])
})

test("rejects sensitive files, links to blocked targets, and paths outside the project", async () => {
  expect(await chatFiles(root, stream(user("See @.env @.envrc @production.env @alias.txt @outside.txt @docs")))).toEqual([])
  for (const path of [".env", ".envrc", "production.env"]) {
    await expect(fileReview(root, path)).rejects.toThrow("non-sensitive")
  }
  await expect(fileReview(root, "outside.txt")).rejects.toThrow("outside")
  await expect(fileReview(root, "alias.txt")).rejects.toThrow("sensitive")
})

test("rechecks the picker selection and rejects a pipe without a writer", async () => {
  writeFileSync(join(root, "vanished.txt"), "synthetic\n")
  const [option] = await chatFiles(root, stream(user("See @vanished.txt")))
  unlinkSync(join(root, option.value))
  await expect(fileReview(root, option.value)).rejects.toThrow("missing")
  expect(Bun.spawnSync(["mkfifo", join(root, "pipe.txt")]).exitCode).toBe(0)
  expect(await chatFiles(root, stream(user("See @pipe.txt")))).toEqual([])
  await expect(fileReview(root, "pipe.txt")).rejects.toThrow("regular")
}, 1000)

test("accepts exactly 2 MiB but rejects large, empty, binary, and invalid UTF-8 files", async () => {
  const size = 2 * 1024 * 1024
  writeFileSync(join(root, "fits.txt"), Buffer.alloc(size, 0x61))
  writeFileSync(join(root, "large.txt"), Buffer.alloc(size + 1, 0x61))
  writeFileSync(join(root, "empty.txt"), "")
  writeFileSync(join(root, "binary.txt"), Buffer.from([0x00, 0x41]))
  writeFileSync(join(root, "invalid.txt"), Buffer.from([0xff]))
  expect((await fileReview(root, "fits.txt")).kind).toBe("code")
  expect(await chatFiles(root, stream(user("See @large.txt")))).toEqual([])
  await expect(fileReview(root, "large.txt")).rejects.toThrow("2 MiB")
  for (const path of ["empty.txt", "binary.txt", "invalid.txt"]) {
    await expect(fileReview(root, path)).rejects.toThrow("UTF-8")
  }
})

test("opens Markdown directly and wraps source code", async () => {
  expect((await fileReview(root, "docs/plan.md")).kind).toBe("markdown")
  const code = await fileReview(root, "src/auth.ts")
  expect(code).toMatchObject({ kind: "code", title: "src/auth.ts" })
  if (code.kind !== "code") throw new Error("expected code")
  expect(code.text).toStartWith("```ts\nconst value = 1\n")
})

test("corrects annotation headings and leaves fenced source, comments, and Git feedback intact", () => {
  const quote = "Remove this:\n````\n```\n\n## Annotation 2 (line 10)\n# Annotations on literal source\n```\n````\n"
  const comment = '> Café 🍋\n\n## Annotation 2 (line 20)\nA literal heading in the note.\n\n'
  const markdown = `# Annotations on stdin · message\n\n## Annotation 1 (lines 2–3)\n${quote}${comment}## Annotation 2 (line 8)\nLooks good: "value"\n\n`
  expect(feedback({ kind: "code", title: "src/auth.ts", text: "", sourceLines: 10 }, markdown)).toBe(
    `# Annotations on src/auth.ts\n\n## Annotation 1 (lines 1–2)\n${quote}${comment}## Annotation 2 (line 7)\nLooks good: "value"\n\n`)
  expect(feedback({ kind: "git", title: "Git review" }, markdown)).toBe(markdown)
})

for (const [ending, sourceLines] of [["", 2], ["\n", 2], ["\n\n\n", 4]] as const) {
  test(`a whole-block annotation excludes both fences with ${ending.length} trailing newlines`, async () => {
    const path = `value-${ending.length}.ts`
    const text = `const value = 1\nconst next = 2${ending}`
    writeFileSync(join(root, path), text)
    const review = await fileReview(root, path)
    expect(review).toMatchObject({ kind: "code", sourceLines, text: `\`\`\`ts\n${text}\n\`\`\`` })
    const quote = `Remove this:\n\`\`\`\`\n\`\`\`ts\n${text}\n\`\`\`\n\`\`\`\`\n> test\n\n`
    const markdown = `# Annotations on stdin · message\n\n## Annotation 1 (lines 1–${4 + ending.length})\n${quote}`
    expect(feedback(review, markdown)).toBe(`# Annotations on ${path}\n\n## Annotation 1 (lines 1–${sourceLines})\n${quote}`)
  })
}

function reply(text: string, overrides: Partial<Assistant> = {}): Assistant {
  return { ...edit, content: [{ type: "text", text }], ...overrides }
}

test("searches through the 31st eligible reply; latest stops after the first page", async () => {
  let requests = 0
  const client = { message: { list: async ({ cursor }: { cursor?: string }) => {
    requests++
    return cursor
      ? { data: [reply("unique phrase on page two", { finish: "length" })], cursor: {} }
      : { data: [
        reply("unfinished", { time: { created: 1 } }),
        reply("intermediate", { finish: "tool-calls" }),
        reply("error", { error: {} as Assistant["error"] }),
        reply(" \n"),
        ...Array.from({ length: 30 }, (_, index) => reply(`Reply ${index + 1}`)),
      ], cursor: { next: "older" } }
  } } } as unknown as OpenCodeClient
  const latest = await replies(history(client, "session"), 1)
  expect(latest.map(option => option.value.text)).toEqual(["Reply 1"])
  expect(requests).toBe(1)
  const all = await replies(history(client, "session"))
  expect(all).toHaveLength(31)
  expect(all[30].footer).toContain("Truncated")
  expect(all[30].value.text).toBe("unique phrase on page two")
})

test("passes the abort signal and stops after an active request returns late", async () => {
  const controller = new AbortController()
  let requests = 0
  const client = { message: { list: async (_input: unknown, options: { signal: AbortSignal }) => {
    requests++
    expect(options.signal).toBe(controller.signal)
    controller.abort()
    return { data: [reply("late result")], cursor: { next: "older" } }
  } } } as unknown as OpenCodeClient
  await expect(replies(history(client, "session", controller.signal))).rejects.toThrow()
  expect(requests).toBe(1)
})
