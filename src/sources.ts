import { open, realpath } from "node:fs/promises"
import { extname, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { OpenCodeClient, SessionMessageInfo } from "@opencode/client"

export type Review =
  | { kind: "git"; title: string }
  | { kind: "markdown"; title: string; path: string }
  | { kind: "code" | "reply"; title: string; text: string }

export async function* history(client: OpenCodeClient, sessionID: string) {
  let cursor: string | undefined
  do {
    const page = await client.message.list({
      sessionID, limit: 100, ...(cursor ? { cursor } : { order: "desc" }),
    })
    yield* page.data
    cursor = page.cursor.next ?? undefined
  } while (cursor)
}

export async function replies(messages: AsyncIterable<SessionMessageInfo>, limit: number) {
  const results = []
  for await (const message of messages) {
    if (message.type !== "assistant" || message.finish !== "stop" || message.error || !message.time.completed) continue
    const text = message.content.filter(part => part.type === "text").map(part => part.text).join("\n\n")
    if (!text.trim()) continue
    const time = new Date(message.time.created).toLocaleString()
    results.push({
      title: text.trim().replace(/\s+/g, " ").slice(0, 100),
      footer: time,
      value: { kind: "reply", title: `Assistant reply · ${time}`, text } as const,
    })
    if (results.length === limit) break
  }
  return results
}

function projectPath(root: string, path: string) {
  if (!path || /[\x00-\x1f\x7f]/.test(path)) return
  const name = relative(root, resolve(root, path))
  if (!name || name === ".." || name.startsWith("../")) return
  if (/(^|\/)(\.git|\.ssh|\.aws|\.gnupg|\.env(?:\..*)?|\.netrc|\.npmrc|\.pypirc|id_(?:rsa|ed25519|dsa|ecdsa)|credentials(?:\..*)?|secrets?(?:\..*)?|[^/]+\.(?:key|pem|p12|pfx|jks))($|\/)/i.test(name)) return
  return name
}

function referencePath(raw: string) {
  try {
    const path = raw.replace(/#L\d+.*$|:\d+(?:[-:]\d+)?$/, "")
    if (path.startsWith("file://")) return fileURLToPath(path)
    if (!/^\w+:|^~|[?#]/.test(path)) return decodeURIComponent(path)
  } catch {
    // Ignore malformed URLs in conversation text.
  }
}

// Read message metadata, never tool output or private reasoning. The newest change
// determines whether a file still belongs in the list, including after deletion.
export async function chatFiles(root: string, messages: AsyncIterable<SessionMessageInfo>) {
  const changed = new Map<string, boolean>()
  const referenced = new Set<string>()
  function add(raw: unknown, action: "change" | "delete" | "mention") {
    if (typeof raw !== "string") return
    const path = projectPath(root, raw)
    if (!path) return
    if (action === "mention") referenced.add(path)
    else changed.set(path, action === "change")
  }
  function links(text: string) {
    for (const match of text.matchAll(/\]\((?:<([^>\n]+)>|([^)\n]+))\)|`([^`\n]+)`|\b(file:\/\/[^\s)`]+)|(?:^|\s)@([^\s`]+)/g)) {
      const path = referencePath(match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5])
      if (path && (!match[3] || /\/|\.\w+$/.test(path))) add(path, "mention")
    }
  }
  for await (const message of messages) {
    if (message.type === "user") {
      for (const file of message.files ?? []) {
        if (file.source.type === "uri") add(referencePath(file.source.uri), "mention")
      }
      links(message.text)
    }
    if (message.type !== "assistant") continue
    for (const part of message.content) {
      if (part.type === "text") links(part.text)
      if (part.type !== "tool" || part.state.status !== "completed") continue
      if (!["write", "edit", "patch", "apply_patch", "execute"].includes(part.name)) continue
      const files = part.state.metadata?.files
      if (Array.isArray(files)) {
        for (const item of files) {
          if (item && typeof item === "object" && "file" in item)
            add(item.file, item.status === "deleted" ? "delete" : "change")
        }
      }
      if (part.name === "write" || part.name === "edit") add(part.state.input.path, "change")
    }
    for (const file of message.snapshot?.files ?? []) add(file, "change")
  }
  return [
    ...Array.from(changed).filter(([, alive]) => alive).map(([path]) => ({ title: path, value: path, category: "Changed" })),
    ...Array.from(referenced).filter(path => !changed.has(path)).map(path => ({ title: path, value: path, category: "Referenced" })),
  ]
}

export async function fileReview(root: string, input: string): Promise<Review> {
  const title = projectPath(root, input.trim().replace(/^(['"])(.*)\1$/, "$2"))
  if (!title) throw new Error("Choose a non-sensitive file inside the session directory.")
  const path = await realpath(resolve(root, title))
  if (!projectPath(await realpath(root), path)) throw new Error("This link points outside the project or to a sensitive file.")
  const file = await open(path, "r")
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw new Error("Choose a text file up to 2 MiB.")
    const bytes = await file.readFile()
    if (bytes.includes(0) || !bytes.length) throw new Error("Choose a nonempty UTF-8 text file.")
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    if (/\.(md|mdx|markdown)$/i.test(title)) return { kind: "markdown", title, path }
    const language = extname(title).slice(1).replace(/[^a-zA-Z0-9_+-]/g, "") || "text"
    const fence = (text.match(/`+/g) ?? []).reduce((f, run) => run.length >= f.length ? run + "`" : f, "```")
    return { kind: "code", title, text: `${fence}${language}\n${text}\n${fence}` }
  } finally {
    await file.close()
  }
}

export function feedback(review: Review, markdown: string) {
  if (review.kind === "git") return markdown
  const named = markdown.replace(/^# Annotations on .+$/m, () => `# Annotations on ${review.title}`)
  if (review.kind !== "code") return named
  // The literal code fence adds one line to Plannotator's source positions.
  return named.replace(/^(## Annotation \d+ \(lines? )(\d+)(?:–(\d+))?\)$/gm,
    (_, heading, first, last) => `${heading}${first - 1}${last ? `–${last - 1}` : ""})`)
}
