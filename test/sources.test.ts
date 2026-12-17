import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "bun:test"
import type { SessionMessageInfo } from "@opencode/client"
import { chatFiles, feedback, fileReview } from "../src/sources.ts"

const root = "/tmp/opencode-annotate-sources"
rmSync(root, { recursive: true, force: true })
mkdirSync(join(root, "docs"), { recursive: true })
mkdirSync(join(root, "src"), { recursive: true })
writeFileSync(join(root, "docs/plan.md"), "# Plan\nUse PostgreSQL.\n")
writeFileSync(join(root, "src/auth.ts"), "const value = 1\nconst next = 2\n")
writeFileSync(join(root, "notes.txt"), "plain notes\n")
writeFileSync(join(root, ".env"), "TOKEN=secret\n")
symlinkSync("/etc/hosts", join(root, "outside.txt"))
symlinkSync(join(root, ".env"), join(root, "alias.env"))

function tool(name: string, input: object, metadata?: object): SessionMessageInfo {
  return {
    id: crypto.randomUUID(), type: "assistant", agent: "build", model: { providerID: "test", id: "test" },
    time: { created: 1, completed: 2 }, finish: "stop", content: [{
      type: "tool", id: "tool", name, time: { created: 1, completed: 2 },
      state: { status: "completed", input, content: [{ type: "text", text: "done" }], metadata },
    }],
  } as SessionMessageInfo
}

test("lists changed files before references and skips reads", async () => {
  const messages: SessionMessageInfo[] = [
    { id: "u", type: "user", time: { created: 1 }, text: "See [plan](docs/plan.md) and `notes.txt`.", files: [] } as SessionMessageInfo,
    tool("read", { path: "README.md" }),
    tool("edit", { path: "src/auth.ts" }, { files: [{ file: "src/auth.ts", status: "modified" }] }),
    tool("patch", {}, { files: [{ file: "src/auth.ts", status: "deleted" }] }),
  ]
  expect(await chatFiles(root, (async function* () { yield* messages })())).toEqual([
    { title: "docs/plan.md", value: "docs/plan.md", category: "Referenced" },
    { title: "notes.txt", value: "notes.txt", category: "Referenced" },
  ])
})

test("rejects sensitive files and symlinks", async () => {
  await expect(fileReview(root, ".env")).rejects.toThrow("non-sensitive")
  await expect(fileReview(root, "outside.txt")).rejects.toThrow("outside")
  await expect(fileReview(root, "alias.env")).rejects.toThrow("sensitive")
})

test("opens Markdown directly and wraps source code", async () => {
  expect((await fileReview(root, "docs/plan.md")).kind).toBe("markdown")
  const code = await fileReview(root, "src/auth.ts")
  expect(code).toMatchObject({ kind: "code", title: "src/auth.ts" })
  if (code.kind !== "code") throw new Error("expected code")
  expect(code.text).toStartWith("```ts\nconst value = 1\n")
})

test("names feedback and corrects wrapped source lines", () => {
  const markdown = "# Annotations on stdin · message\n\n## Annotation 1 (lines 2–3)\nComment\n"
  expect(feedback({ kind: "code", title: "src/auth.ts", text: "" }, markdown)).toBe(
    "# Annotations on src/auth.ts\n\n## Annotation 1 (lines 1–2)\nComment\n",
  )
  expect(feedback({ kind: "git", title: "Git review" }, markdown)).toBe(markdown)
})
