import { describe, test, expect } from "bun:test"
import {
  readSchema, bashSchema, taskSchema,
  toolSchemas, toolNames, TOOL_COUNT,
  stripFrontmatter, parseSkillMarkdown,
} from "./index.js"

describe("tool schemas", () => {
  test("every registered schema parses valid input", () => {
    expect(readSchema.safeParse({ path: "src/a.ts" }).success).toBe(true)
    expect(bashSchema.safeParse({ command: "ls -la" }).success).toBe(true)
    expect(taskSchema.safeParse({ description: "explore repo", prompt: "find entry points" }).success).toBe(true)
  })

  test("schemas reject invalid input", () => {
    expect(readSchema.safeParse({}).success).toBe(false)
    expect(bashSchema.safeParse({ command: "" }).success).toBe(false)
  })

  test("tool registry metadata is consistent", () => {
    expect(toolNames.length).toBeGreaterThan(0)
    expect(TOOL_COUNT).toBe(toolNames.length)
    for (const name of toolNames) {
      expect(toolSchemas[name]).toBeDefined()
    }
  })
})

describe("skill markdown parsing", () => {
  test("stripFrontmatter separates frontmatter from body", () => {
    const { frontmatter, content } = stripFrontmatter('---\nname: tdd\n---\n\n# Body')
    expect(frontmatter).toEqual({ name: "tdd" })
    expect(content.trim()).toBe("# Body")
  })

  test("content without frontmatter is returned as-is", () => {
    const { frontmatter, content } = stripFrontmatter("# Just a doc")
    expect(frontmatter).toBeNull()
    expect(content).toContain("# Just a doc")
  })

  test("parseSkillMarkdown falls back to directory name", () => {
    const parsed = parseSkillMarkdown("# No frontmatter here", "my-skill")
    expect(parsed.name).toBe("my-skill")
    expect(parsed.content).toContain("No frontmatter")
  })
})

describe("CHT-04: chat stream SSE protocol & parser", () => {
  test("parseSseFrame parses id, event, and multiline json data correctly", async () => {
    const { parseSseFrame } = await import("./index.js")
    const frame = ": ping\nid: stream-1:5\nevent: text_delta\ndata: {\ndata:   \"delta\": \"hello\"\ndata: }\n"
    const parsed = parseSseFrame(frame)
    expect(parsed).not.toBeNull()
    expect(parsed?.id).toBe("stream-1:5")
    expect(parsed?.event).toBe("text_delta")
    expect((parsed?.data as any).delta).toBe("hello")
  })

  test("createSseBufferParser handles chunk boundaries and CRLF", async () => {
    const { createSseBufferParser } = await import("./index.js")
    const received: any[] = []
    const parser = createSseBufferParser((ev) => received.push(ev))

    parser.push("id: 1\r\nevent: step_start\r\ndata: {\"step\":1}\r\n\r\nid: 2\r\nevent: text_delta\r\n")
    expect(received.length).toBe(1)
    expect(received[0].id).toBe("1")

    parser.push("data: {\"delta\":\"hi\"}\r\n\r\n")
    expect(received.length).toBe(2)
    expect(received[1].id).toBe("2")
    expect(received[1].data.delta).toBe("hi")
  })
})
