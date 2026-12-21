import { constants } from "node:fs"
import { access, lstat, open, realpath } from "node:fs/promises"
import { extname, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import type { OpenCodeClient, SessionMessageInfo } from "@opencode/client"

export type Review =
  | { kind: "git"; title: string }
  | { kind: "markdown"; title: string; path: string }
  | { kind: "code"; title: string; text: string; sourceLines: number }
  | { kind: "reply"; title: string; text: string }

export async function* history(client: OpenCodeClient, sessionID: string, signal?: AbortSignal) {
  let cursor: string | undefined
  do {
    signal?.throwIfAborted()
    const page = await client.message.list({
      sessionID, limit: 100, ...(cursor ? { cursor } : { order: "desc" }),
    }, { signal })
    for (const message of page.data) {
      signal?.throwIfAborted()
      yield message
    }
    cursor = page.cursor.next ?? undefined
  } while (cursor)
}

export async function replies(messages: AsyncIterable<SessionMessageInfo>, limit = Infinity) {
  const results = []
  for await (const message of messages) {
    if (message.type !== "assistant" || message.time.completed === undefined || message.error) continue
    if (message.finish !== "stop" && message.finish !== "length") continue
    const text = message.content.filter(part => part.type === "text").map(part => part.text).join("\n\n")
    if (!text.trim()) continue
    const time = new Date(message.time.created).toLocaleString()
    results.push({
      title: text.trim().replace(/\s+/g, " ").slice(0, 100),
      footer: message.finish === "length" ? `${time} · Truncated` : time,
      value: { kind: "reply", title: `Assistant reply · ${time}`, text } as const,
    })
    if (results.length === limit) break
  }
  return results
}

const fileLimit = 2 * 1024 * 1024

function projectPath(root: string, path: string) {
  if (!path || /[\x00-\x1f\x7f]/.test(path)) return
  const name = relative(root, resolve(root, path))
  if (!name || name === ".." || name.startsWith("../")) return
  if (/(^|\/)(\.git|\.ssh|\.aws|\.gnupg|\.env(?:\..*)?|\.envrc|\.netrc|\.npmrc|\.pypirc|id_(?:rsa|ed25519|dsa|ecdsa)|credentials(?:\..*)?|secrets?(?:\..*)?|[^/]+\.(?:env|key|pem|p12|pfx|jks))($|\/)/i.test(name)) return
  return name
}

async function checkedPath(root: string, title: string, realRoot: string) {
  const path = await realpath(resolve(root, title)).catch(() => {
    throw new Error("The selected file is missing or inaccessible.")
  })
  if (!projectPath(realRoot, path)) throw new Error("This link points outside the project or to a sensitive file.")
  const stat = await lstat(path)
  if (!stat.isFile() || stat.size > fileLimit) throw new Error("Choose a regular text file up to 2 MiB.")
  return { path, stat }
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
export async function chatFiles(root: string, messages: AsyncIterable<SessionMessageInfo>, signal?: AbortSignal) {
  const changed = new Map<string, boolean>()
  const referenced = new Set<string>()
  function mention(raw: string | undefined) {
    const path = raw && projectPath(root, raw)
    if (path) referenced.add(path)
  }
  function links(text: string) {
    for (const match of text.matchAll(/\]\((?:<([^>\n]+)>|([^)\n]+))\)|`([^`\n]+)`|\b(file:\/\/[^\s)`]+)|(?:^|\s)@([^\s`]+)/g)) {
      const path = referencePath(match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5])
      if (path && (!match[3] || /\/|\.\w+$/.test(path))) mention(path)
    }
  }
  for await (const message of messages) {
    if (message.type === "user") {
      for (const file of message.files ?? []) {
        if (file.source.type === "uri") mention(referencePath(file.source.uri))
      }
      links(message.text)
    }
    if (message.type !== "assistant") continue
    const operations = new Map<string, boolean>()
    function record(raw: unknown, exists: boolean) {
      const path = typeof raw === "string" && projectPath(root, raw)
      if (path) operations.set(path, exists)
    }
    for (const part of message.content) {
      if (part.type === "text") links(part.text)
      if (part.type !== "tool" || part.state.status !== "completed") continue
      if (!["write", "edit", "patch", "apply_patch", "execute"].includes(part.name)) continue
      if (part.name === "write" || part.name === "edit") record(part.state.input.path, true)
      const files = part.state.metadata?.files
      if (Array.isArray(files)) {
        for (const item of files) {
          if (item && typeof item === "object" && "file" in item)
            record(item.file, item.status !== "deleted")
        }
      }
    }
    for (const [path, exists] of operations) {
      if (!changed.has(path)) changed.set(path, exists)
    }
    for (const file of message.snapshot?.files ?? []) {
      const path = projectPath(root, file)
      if (path && !changed.has(path)) changed.set(path, true)
    }
  }
  const candidates = [
    ...Array.from(changed).filter(([, alive]) => alive).map(([path]) => ({ title: path, value: path, category: "Changed" })),
    ...Array.from(referenced).filter(path => !changed.has(path)).map(path => ({ title: path, value: path, category: "Referenced" })),
  ]
  const realRoot = await realpath(root)
  const options = []
  for (const option of candidates) {
    signal?.throwIfAborted()
    try {
      const { path } = await checkedPath(root, option.value, realRoot)
      await access(path, constants.R_OK)
      options.push(option)
    } catch {
      // The picker only shows files that are still available.
    }
  }
  return options
}

export async function fileReview(root: string, input: string): Promise<Review> {
  const title = projectPath(root, input)
  if (!title) throw new Error("Choose a non-sensitive file inside the session directory.")
  const realRoot = await realpath(root)
  const { path } = await checkedPath(root, title, realRoot)
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW).catch(() => {
    throw new Error("The selected file changed or is inaccessible. Open it again to retry.")
  })
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > fileLimit) throw new Error("Choose a regular text file up to 2 MiB.")
    const current = await checkedPath(root, title, realRoot)
    if (current.path !== path || current.stat.dev !== stat.dev || current.stat.ino !== stat.ino) {
      throw new Error("The selected file changed. Open it again to retry.")
    }
    const buffer = Buffer.allocUnsafe(fileLimit + 1)
    let size = 0
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size, size)
      if (!bytesRead) break
      size += bytesRead
    }
    if (size > fileLimit) throw new Error("Choose a regular text file up to 2 MiB.")
    const invalidText = "Choose a nonempty UTF-8 text file."
    let text: string
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, size))
    } catch {
      throw new Error(invalidText)
    }
    if (!text || /[\x00-\x08\x0e-\x1f\x7f]/.test(text)) throw new Error(invalidText)
    if (/\.(md|mdx|markdown)$/i.test(title)) return { kind: "markdown", title, path }
    const language = extname(title).slice(1).replace(/[^a-zA-Z0-9_+-]/g, "") || "text"
    const fence = (text.match(/`+/g) ?? []).reduce((f, run) => run.length >= f.length ? run + "`" : f, "```")
    let sourceLines = text.endsWith("\n") ? 0 : 1
    for (let newline = text.indexOf("\n"); newline !== -1; newline = text.indexOf("\n", newline + 1)) {
      sourceLines++
    }
    return { kind: "code", title, text: `${fence}${language}\n${text}\n${fence}`, sourceLines }
  } finally {
    await file.close()
  }
}

export function feedback(review: Review, markdown: string) {
  if (review.kind === "git") return markdown
  const named = markdown.replace(/^# Annotations on [^\r\n]+/, () => `# Annotations on ${review.title}`)
  if (review.kind !== "code") return named
  let fence = ""
  let annotation = 1
  return named.split("\n").map((line, index, lines) => {
    if (fence) {
      if (line === fence) fence = ""
      return line
    }
    if (lines[index - 1] === "Remove this:" && /^`{3,}$/.test(line)) fence = line
    if (lines[index - 1] !== "") return line
    const heading = /^## Annotation (\d+)(?: \((lines? )(\d+)(?:–(\d+))?\))?$/.exec(line)
    if (!heading || Number(heading[1]) !== annotation) return line
    if (!/^(From: |Remove this:$|Comment on: "|Looks good: ")/.test(lines[index + 1] ?? "")) return line
    annotation++
    if (!heading[3]) return line
    // The wrapper adds one line. A whole-block annotation also touches the fences.
    const first = Math.min(review.sourceLines, Math.max(1, Number(heading[3]) - 1))
    const last = Math.min(review.sourceLines, Math.max(first, Number(heading[4] ?? heading[3]) - 1))
    return `## Annotation ${heading[1]} (${first === last ? `line ${first}` : `lines ${first}–${last}`})`
  }).join("\n")
}
