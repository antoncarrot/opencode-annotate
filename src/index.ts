import { Plugin } from "@opencode/plugin"

// The server entry lets `opencode plugin add` load the TUI from the same package.
export default Plugin.define({ id: "opencode-annotate", setup() {} })
