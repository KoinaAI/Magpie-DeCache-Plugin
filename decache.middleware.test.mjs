import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import { onRequest } from "./decache.middleware.js"

const manifest = JSON.parse(readFileSync(new URL("package.json", import.meta.url), "utf8"))
const gateway = await import(manifest.magpie.middleware)
const { onProvider } = gateway
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const breakpoint = { prompt_cache_breakpoint: { mode: "explicit", ttl: "30m" } }

const allStrategies = { explicit: true, randomKey: true, textMarker: true }

// Regression fixtures deliberately exercise all three controls, including
// inline text. Tests of the shipped defaults pass raw options explicitly.
function context(overrides = {}) {
  const { options = {}, ...rest } = overrides
  return { protocol: "responses", model: "gpt-5.6", provider: { id: "openai" }, state: {},
    options: { strategies: allStrategies, separateMarker: false, markStored: true, ...options }, ...rest }
}

function checkCombined(body, length = 12) {
  assert.match(body.prompt_cache_key, uuid)
  assert.equal(body.prompt_cache_options.mode, "explicit")
  const prefix = body.prompt_cache_key.replaceAll("-", "").slice(0, length)
  const marker = "[" + prefix + "]"
  assert.equal(JSON.stringify(body).split(marker).length - 1, 1, "exactly one matching marker")
  return marker
}

function checkSkipped(body, ctx) {
  const original = structuredClone(body)
  const state = structuredClone(ctx?.state)
  assert.equal(onProvider(body, ctx), undefined)
  assert.deepEqual(body, original)
  assert.deepEqual(ctx?.state, state)
}

test("the package registers provider and usage hooks and leaves the prompt intact by default", () => {
  assert.deepEqual(Object.keys(gateway), ["onProvider", "onUsage"])
  for (const options of [undefined, {}, manifest.magpie.options]) {
    const ctx = { ...context({ path: "/v1/responses" }), options }
    const body = { input: "Explain this.", prompt_cache_key: "old" }
    assert.deepEqual(onProvider(body, ctx), {
      input: "Explain this.", prompt_cache_key: "old", prompt_cache_options: { mode: "explicit" },
    })
    assert.deepEqual(ctx.state, {})
  }
})

test("Responses clears every breakpoint and preserves other request data, including tool schemas", () => {
  const request = {
    model: "gpt-5.6",
    stream: true,
    instructions: "Leave these rules alone.",
    prompt_cache_options: { mode: "implicit", ttl: "12h", comparison_response_id: "resp_prior" },
    prompt_cache_retention: "24h",
    tools: [{ type: "function", name: "test", parameters: { properties: { prompt_cache_breakpoint: { type: "string" } } } }],
    metadata: { prompt_cache_breakpoint: "user data" },
    input: [
      { type: "message", role: "developer", content: [{ type: "input_text", text: "Base instructions", ...breakpoint }] },
      { type: "reasoning", content: [{ type: "reasoning_text", text: "Prior reasoning" }], encrypted_content: "opaque" },
      { role: "assistant", content: [{ type: "output_text", text: "History", annotations: [] }] },
      { type: "function_call", call_id: "c1", arguments: '{"prompt_cache_breakpoint":42}' },
      { type: "function_call_output", call_id: "c1", output: [{ type: "input_text", text: "result", ...breakpoint }] },
      { role: "user", content: [
        { type: "input_image", image_url: "https://example.org/image.png", ...breakpoint },
        { type: "input_text", text: "Describe this", ...breakpoint },
        { type: "input_text", text: "in detail" },
      ] },
      { role: "user", content: [{ type: "input_text", text: "after", ...breakpoint }] },
    ],
  }
  const result = onProvider(structuredClone(request), context())
  const marker = checkCombined(result)
  const expected = structuredClone(request)
  expected.prompt_cache_key = result.prompt_cache_key
  expected.prompt_cache_options.mode = "explicit"
  delete expected.prompt_cache_retention
  delete expected.input[0].content[0].prompt_cache_breakpoint
  delete expected.input[4].output[0].prompt_cache_breakpoint
  delete expected.input[5].content[0].prompt_cache_breakpoint
  delete expected.input[5].content[1].prompt_cache_breakpoint
  delete expected.input[6].content[0].prompt_cache_breakpoint
  expected.input.unshift({ role: "developer", content: marker })
  assert.deepEqual(result, expected)
})

test("Responses strips breakpoints from template content and media or custom tool outputs", () => {
  const variables = {
    prompt_cache_breakpoint: "variable name",
    question: { type: "input_text", text: "Question" },
    photo: { type: "input_image", file_id: "file_1" },
  }
  for (const input of [undefined, "Hello"]) {
    const prompt = { id: "pmpt_1", variables: structuredClone(variables) }
    Object.assign(prompt.variables.question, breakpoint)
    Object.assign(prompt.variables.photo, breakpoint)
    const body = onProvider({ input, prompt }, context())
    checkCombined(body)
    assert.deepEqual(body.prompt.variables, variables)
  }

  const outputs = [
    { type: "video_read_call_output", call_id: "v1", execution: "client", status: "completed",
      output: { frames: [{ timestamp_seconds: 1, image_url: "data:image/jpeg;base64,AA==" }] } },
    { type: "custom_tool_call_output", call_id: "c1", output: [{ type: "input_text", text: "result" }] },
  ]
  const input = structuredClone(outputs)
  Object.assign(input[0].output, breakpoint)
  Object.assign(input[1].output[0], breakpoint)
  const body = onProvider({ input }, context())
  checkCombined(body)
  assert.deepEqual(body.input.slice(1), outputs)
})

test("Chat prefixes an actual user text part after controls, empty and non-text parts", () => {
  const messages = [
    { role: "system", content: "System" },
    { role: "developer", content: "Instructions" },
    { role: "user", content: "  " },
    { role: "user", content: [
      { type: "image_url", image_url: { url: "example" }, ...breakpoint },
      { type: "text", text: " " },
      { type: "unknown", text: "opaque" },
      { type: "text", text: "Summarize.", ...breakpoint },
    ] },
  ]
  const ctx = context({ protocol: "CHAT", path: "/v1/chat/completions/" })
  const body = onProvider({ messages: structuredClone(messages), stream: true }, ctx)
  const marker = checkCombined(body)
  delete messages[3].content[0].prompt_cache_breakpoint
  delete messages[3].content[3].prompt_cache_breakpoint
  messages[3].content[3].text = marker + " Summarize."
  assert.deepEqual(body.messages, messages)
  assert.equal(body.stream, true)
})

test("Chat cleans prediction breakpoints and only sends Chat-compatible cache options", () => {
  for (const ttl of ["30m", "12h", "24h", null]) {
    const ctx = context({ protocol: "chat" })
    const prediction = { type: "content", content: [{ type: "text", text: "original" }] }
    const request = {
      messages: [{ role: "user", content: "Edit" }],
      prediction: structuredClone(prediction),
      prompt_cache_options: { mode: "implicit", ttl, comparison_response_id: "resp_a", prewarm: false },
      prompt_cache_retention: "24h",
      ...breakpoint,
    }
    Object.assign(request.prediction.content[0], breakpoint)
    const result = onProvider(request, ctx)
    const marker = checkCombined(result)
    assert.equal(result.messages[0].content, marker + " Edit")
    assert.deepEqual(result.prediction, prediction)
    assert.equal("prompt_cache_breakpoint" in result, false)
    assert.equal("prompt_cache_retention" in result, false)
    const expected = { mode: "explicit" }
    if (ttl === "30m") expected.ttl = ttl
    assert.deepEqual(result.prompt_cache_options, expected)
    const snapshot = structuredClone(result)
    assert.deepEqual(onProvider(result, ctx), snapshot)
  }
})

test("Responses keeps valid diagnostics and TTL and replaces malformed cache settings", () => {
  for (const options of [null, [], "implicit", { ttl: "24h", prewarm: "false", comparison_response_id: 17 }]) {
    const body = onProvider({ input: "Hello", prompt_cache_options: options }, context())
    checkCombined(body)
    assert.deepEqual(body.prompt_cache_options, { mode: "explicit" })
  }
  const valid = { ttl: "12h", prewarm: false, comparison_response_id: "resp_test" }
  const result = onProvider({ input: "Hi", prompt_cache_options: { ...valid } }, context())
  assert.deepEqual(result.prompt_cache_options, { ...valid, mode: "explicit" })
})

test("Codex base prompt, text-derived ID and unrelated metadata survive a selected retry", () => {
  const base = { role: "developer", id: "msg_1", content: "You are Codex.\nMore.", status: "completed" }
  const input = [structuredClone(base), { type: "message", role: "user", content: "Hi" }]
  const ctx = context({ options: { providerIDs: ["codex"] }, provider: { id: "codex" } })
  const result = onProvider({ input, instructions: "" }, ctx)
  const marker = checkCombined(result)
  assert.deepEqual(result.input[0], base)
  assert.equal(result.input[1].content, marker + " Hi")
})

test("a logical request shares its UUID across providers, fresh retries and re-entry", () => {
  const options = { strategies: allStrategies, separateMarker: false, providerIDs: ["openai", "relay"] }
  const ctx = context({ options })
  const original = { input: "Hello" }
  checkSkipped(original, { ...ctx, provider: { id: "other" } })
  const first = onProvider(structuredClone(original), ctx)
  const copy = structuredClone(first)
  checkCombined(first)
  checkSkipped(original, { ...ctx, provider: { id: "other" } })
  assert.deepEqual(onProvider(structuredClone(original), { ...ctx, provider: { id: "relay" } }), copy)
  assert.deepEqual(onProvider(first, ctx), copy)
  assert.deepEqual(onProvider(structuredClone(copy), ctx), copy)
})

test("standalone compatibility hook starts a fresh logical request with a new UUID", () => {
  const ctx = context({ state: undefined })
  const input = { input: "Say hello." }
  assert.equal(onRequest(input, ctx), undefined)
  const id = ctx.state.decacheRequestUUID
  assert.match(id, uuid)
  assert.equal(onProvider(structuredClone(input), ctx).prompt_cache_key, id)
  onRequest(input, ctx)
  assert.notEqual(ctx.state.decacheRequestUUID, id)

  const disabled = context({ options: { enabled: false } })
  onRequest(input, disabled)
  assert.deepEqual(disabled.state, {})
  checkSkipped(input, disabled)
})

test("interleaved requests keep independent IDs, including when state is missing or invalid", () => {
  const requests = Array.from({ length: 200 }, () => context())
  requests[0].state = undefined
  requests[1].state = { decacheRequestUUID: "untrusted" }
  requests[2].state = []
  const results = requests.map(ctx => onProvider({ input: "Continue." }, ctx))
  assert.equal(new Set(results.map(body => body.prompt_cache_key)).size, requests.length)
  for (let index = requests.length - 1; index >= 0; index--) {
    checkCombined(results[index])
    assert.deepEqual(onProvider({ input: "Continue." }, requests[index]), results[index])
  }
})

test("the embedded runtime can generate and reuse keys without Web Crypto", () => {
  const cryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto")
  const keys = new Set()
  try {
    for (const crypto of [undefined, null, {}, { randomUUID() { throw new Error("unavailable") } }]) {
      Object.defineProperty(globalThis, "crypto", { value: crypto, configurable: true })
      for (let i = 0; i < 64; i++) {
        const ctx = context()
        const result = onProvider({ input: "Hello" }, ctx)
        checkCombined(result)
        assert.deepEqual(onProvider({ input: "Hello" }, ctx), result)
        keys.add(result.prompt_cache_key)
      }
    }
  } finally {
    if (cryptoDescriptor) Object.defineProperty(globalThis, "crypto", cryptoDescriptor)
    else delete globalThis.crypto
  }
  assert.equal(keys.size, 256)
})

test("known older models do not trigger a provider-wide rejection unless explicitly selected", () => {
  for (const protocol of ["chat", "responses"]) {
    const ctx = { ...context({ protocol }), options: { enabled: true, strategies: { explicit: true } } }
    const body = protocol === "chat" ? { messages: [{ role: "user", content: "Hi" }] } : { input: "Hi" }
    for (const model of [
      "gpt-3.5-turbo", "gpt-4o-mini", "gpt-4.1", "o1", "o3-pro", "o4-mini",
      "gpt-5", "gpt-5-codex", "openai/gpt-5.4", "ft:gpt-5.4:org:name", " GPT-5.5-PRO ", "alias", "vendor/gpt-5.5", "chatgpt-4o-latest", "claude-foo", "gpt-5.6oops",
    ]) checkSkipped({ ...structuredClone(body), model }, ctx)
    for (const model of ["gpt-5.6", "gpt-5.6-pro", "gpt-5.10", "gpt-6", "gpt-6.3-astra", "openai/gpt-5.6-sol", "ft:gpt-5.6:org:name"]) {
      assert.equal(onProvider({ ...structuredClone(body), model }, ctx).prompt_cache_options.mode, "explicit")
    }
    const old = { ...structuredClone(body), model: "gpt-5.5" }
    assert.equal(onProvider(old, { ...ctx, options: { models: ["gpt-5.5"] } }).prompt_cache_options.mode, "explicit")
    const provider = { id: "openai", model: "gpt-5.5" }
    checkSkipped({ ...structuredClone(body), model: "alias" }, { ...ctx, provider })
  }
})

test("selection uses exact normalized provider, incoming protocol and routed model", () => {
  const ctx = context({
    options: { providerIDs: [" my-openai-relay "], protocols: [" RESPONSES "], models: [" gpt-5.6 "] },
    provider: { id: "My-OpenAI-Relay", model: "GPT-5.6" },
  })
  const request = { model: "alias", input: "Go" }
  checkCombined(onProvider(structuredClone(request), ctx))
  checkCombined(onProvider({ model: "gpt-5.6", input: "Go" }, {
    ...ctx, path: "/v1/responses/?trace=1", provider: { id: "my-openai-relay", model: " " },
  }))
  checkSkipped(request, { ...ctx, provider: { id: "my-openai-relay", model: "gpt-5.5" } })
  checkSkipped(request, { ...ctx, provider: { id: "my-openai-relay-2", model: "gpt-5.6" } })
  checkSkipped({ messages: [{ role: "user", content: "Hi" }] }, { ...ctx, protocol: "chat" })
})

test("disabled or malformed selections never fall back to openai", () => {
  for (const options of [
    null, [], false, { enabled: false }, { enabled: "false" },
    { providerIDs: "relay" }, { providerIDs: [] }, { providerIDs: [null, 2, "  "] },
    { protocols: [] }, { protocols: "chat" }, { protocols: null }, { models: [] }, { models: 1 },
  ]) checkSkipped({ input: "No changes", prompt_cache_key: "keep" }, { ...context(), options })
})

test("ignores unrelated protocols, endpoints, providers, cache prewarms and malformed bodies", () => {
  const input = { input: "original" }
  for (const ctx of [
    null, {}, context({ provider: { id: "codex" } }), context({ provider: null }),
    context({ protocol: "anthropic", options: { protocols: ["anthropic"] } }),
    context({ protocol: "chat" }), context({ path: "/v1/responses/compact" }),
    context({ path: "/v1/responses/input_tokens" }), context({ path: "/v1/chat/completions" }),
    context({ path: "/v1/responses/compact?target=/responses" }),
  ]) checkSkipped(input, ctx)
  for (const body of [null, [], 1, "text", {}, { input: {} }, { messages: [] },
    { input: "warm", prompt_cache_options: { prewarm: true } }, { input: "warm", generate: false },
    { instructions: "  " }, { conversation: {} }, { previous_response_id: " " },
    { input: [null] }, { input: ["bad"] }]) checkSkipped(body, context())
  checkSkipped({ messages: [] }, context({ protocol: "chat" }))
  checkSkipped({ messages: [null] }, context({ protocol: "chat" }))
})

test("the configured marker length is bounded and null-like values use the default", () => {
  for (const [value, expected] of [[7, 8], [8, 8], [32, 32], [33, 32], [12.5, 12], [null, 12], ["", 12], [false, 12], ["21", 21]]) {
    const ctx = context({ options: { prefixLength: value } })
    checkCombined(onProvider({ input: "Ask" }, ctx), expected)
  }
})

test("JSON, XML and fenced input remain verbatim and get a single independent marker", () => {
  for (const input of [
    '{"value":1}', ' [1,2]', '"word"', "true", "null", "1.2e-3", "-1e999",
    "<task>text</task>", "\x60\x60\x60js\ncode", "~~~js\ncode\n~~~",
  ]) {
    const ctx = context()
    const result = onProvider({ input }, ctx)
    const marker = checkCombined(result)
    assert.deepEqual(result.input, [{ role: "developer", content: marker }, { role: "user", content: input }])
    assert.deepEqual(onProvider(structuredClone(result), ctx), result)
  }
})

test("YAML, SQL CTEs and CSV remain verbatim and get an independent marker", () => {
  for (const input of [
    "- name: alpha\n  active: true",
    "标题: 测试\n明细: 1",
    "WITH rows AS (SELECT 1) SELECT * FROM rows",
    "name,age,status",
    "name,age\nAlice,30",
  ]) {
    const result = onProvider({ input }, context())
    const marker = checkCombined(result)
    assert.deepEqual(result.input, [
      { role: "developer", content: marker },
      { role: "user", content: input },
    ])
  }
})

test("ordinary comma prose stays eligible for inline marking", () => {
  const input = "What, exactly?\nThanks."
  const result = onProvider({ input }, context())
  const marker = checkCombined(result)
  assert.equal(result.input, marker + " " + input)
})

test("item references keep the marker separate from current user text", () => {
  const input = [
    { type: "item_reference", id: "msg_prior" },
    { role: "user", content: "Continue this request." },
  ]
  const result = onProvider({ input: structuredClone(input), store: false }, context({ options: {
    strategies: { explicit: false, randomKey: false, textMarker: true }, markStored: false,
  } }))
  const marker = result.input[0].content
  assert.match(marker, /^\[[a-f0-9]{12}\]$/)
  assert.deepEqual(result.input, [
    { role: "developer", content: marker },
    ...input,
  ])
})

test("tool-only and multimodal requests keep every original item and call/result pair", () => {
  const cases = [
    ["responses", "input", [{ type: "function_call_output", call_id: "c1", output: '{"ok":1}' }]],
    ["responses", "input", [{ type: "reasoning", content: [{ type: "reasoning_text", text: "thinking" }] }]],
    ["chat", "messages", [{ role: "assistant", content: "", tool_calls: [{ id: "c" }] }, { role: "tool", tool_call_id: "c", content: "42" }]],
    ["chat", "messages", [{ role: "user", content: [{ type: "image_url", image_url: { url: "test" } }] }]],
    ["chat", "messages", [{ role: "user", content: '{"ok":true}' }]],
  ]
  for (const [protocol, key, items] of cases) {
    const ctx = context({ protocol })
    const result = onProvider({ [key]: structuredClone(items) }, ctx)
    const marker = checkCombined(result)
    assert.equal(result[key][0].content, marker)
    assert.deepEqual(result[key].slice(1), items)
    assert.deepEqual(onProvider(structuredClone(result), ctx), result)
  }
})

test("instructions and server-side Responses context receive all three fields without inventing user input", () => {
  for (const params of [
    { previous_response_id: "resp_last" }, { prompt: { id: "pmpt_1" } },
    { conversation: "conv_1" }, { conversation: { id: "conv_2" } }, { instructions: "Greet the user." },
  ]) {
    const ctx = context()
    const result = onProvider(structuredClone(params), ctx)
    const marker = checkCombined(result)
    assert.deepEqual(result.input, [{ role: "developer", content: marker }])
    for (const [key, value] of Object.entries(params)) assert.deepEqual(result[key], value)
    const snapshot = structuredClone(result)
    assert.deepEqual(onProvider(result, ctx), snapshot)
  }
})

test("separateMarker places the nonce before a long prompt and preserves all original text", () => {
  const messages = [{ role: "system", content: "rules ".repeat(50000) }, { role: "user", content: "a,b,c" }]
  const ctx = context({ protocol: "chat", options: { separateMarker: true } })
  const body = onProvider({ messages: structuredClone(messages) }, ctx)
  const marker = checkCombined(body)
  assert.deepEqual(body.messages, [{ role: "system", content: marker }, ...messages])
})

test("debug reports only where the marker was put and how many breakpoints were removed", (t) => {
  const log = t.mock.method(console, "log", () => {})
  onProvider({ input: "private" }, context())
  assert.equal(log.mock.callCount(), 0)
  const ctx = context({ options: { debug: true } })
  const input = [{ role: "user", content: [{ type: "input_text", text: "private", ...breakpoint }] }]
  onProvider({ input }, ctx)
  assert.deepEqual(log.mock.calls[0].arguments, ["decache", {
    provider: "openai", protocol: "responses", model: "gpt-5.6", placement: "input_text", removed: 1,
    explicit: true, randomKey: true,
  }])
})

test("each cache control works independently and every disabled combination leaves input alone", () => {
  for (const explicit of [false, true]) {
    for (const randomKey of [false, true]) {
      for (const textMarker of [false, true]) {
        const strategies = { explicit, randomKey, textMarker }
        const ctx = context({ options: { strategies, separateMarker: false } })
        const input = { input: "Hello" }
        const result = onProvider(input, ctx)
        if (!explicit && !randomKey && !textMarker) {
          assert.equal(result, undefined)
          assert.deepEqual(input, { input: "Hello" })
          assert.deepEqual(ctx.state, {})
          continue
        }
        assert.equal(result.prompt_cache_options?.mode, explicit ? "explicit" : undefined)
        assert.equal(typeof result.prompt_cache_key === "string", randomKey)
        if (textMarker) assert.match(result.input, /^\[[a-f0-9]{12}\] Hello$/)
        else assert.equal(result.input, "Hello")
        if (randomKey || textMarker) assert.match(ctx.state.decacheRequestUUID, uuid)
        else assert.deepEqual(ctx.state, {})
      }
    }
  }
})

test("provider overrides are complete profiles and match provider IDs case-insensitively", () => {
  const options = {
    providerIDs: ["openai", "RELAY"],
    protocols: ["chat"],
    strategies: { explicit: false, randomKey: true, textMarker: false },
    providerOverrides: {
      ReLaY: {
        protocols: ["responses"],
        models: ["GPT-5.6-SOL"],
        strategies: { explicit: true, randomKey: false, textMarker: false },
      },
    },
  }
  const base = context({ options })
  const relay = { ...base, provider: { id: "relay", model: "gpt-5.6-sol" } }
  const result = onProvider({ input: "Hello" }, relay)
  assert.deepEqual(result.prompt_cache_options, { mode: "explicit" })
  assert.equal(result.prompt_cache_key, undefined)
  assert.equal(result.input, "Hello")
  assert.deepEqual(relay.state, {})
  checkSkipped({ input: "Hello" }, { ...relay, protocol: "chat" })
  checkSkipped({ input: "Hello" }, { ...relay, provider: { id: "relay", model: "gpt-5.5" } })

  const openai = onProvider({ messages: [{ role: "user", content: "Hello" }] }, context({
    options, protocol: "chat",
  }))
  assert.match(openai.prompt_cache_key, uuid)
  assert.equal(openai.prompt_cache_options, undefined)
})

test("model auto-detection, explicit allowlists, subscription routes and old options stay distinct", () => {
  const body = { input: "Hello" }
  const baseOptions = { strategies: { explicit: true, randomKey: false, textMarker: false } }
  for (const model of ["alias", "vendor/gpt-5.6", "gpt-5.5"]) {
    checkSkipped({ ...body, model }, context({ options: baseOptions }))
  }
  const listedAlias = onProvider({ ...body, model: "my-alias" }, context({
    options: { ...baseOptions, models: ["MY-ALIAS"] },
  }))
  assert.deepEqual(listedAlias.prompt_cache_options, { mode: "explicit" })
  checkSkipped({ ...body, model: "gpt-6.2" }, context({
    options: { ...baseOptions, models: ["my-alias"] },
  }))
  checkSkipped({ ...body, model: "gpt-6.2" }, context({
    options: baseOptions, provider: { id: "openai", model: "gpt-6.2", account: "codex" },
  }))

  const old = {
    protocol: "responses", provider: { id: "openai" }, state: {},
    options: { prefixLength: "12", separateMarker: false },
  }
  checkSkipped({ ...body, model: "gpt-5.4" }, old)
  const migrated = onProvider({ ...body, model: "gpt-5.6", store: false }, old)
  checkCombined(migrated)
})

test("server-side Responses markers need opt-in and never rewrite a caller-owned cache key", () => {
  const serverBody = { previous_response_id: "resp_prior", instructions: "Answer briefly." }
  checkSkipped(structuredClone(serverBody), context({ options: {
    strategies: { explicit: false, randomKey: false, textMarker: true }, markStored: false,
  } }))

  const enabled = onProvider(structuredClone(serverBody), context({ options: {
    strategies: { explicit: false, randomKey: false, textMarker: true }, markStored: true,
  } }))
  assert.equal(enabled.input.length, 1)
  assert.equal(enabled.input[0].role, "developer")

  const externalKey = "12345678-1234-4234-8234-123456789abc"
  const existingText = "[123456781234] user text"
  const result = onProvider({ prompt_cache_key: externalKey, input: existingText }, context({ options: {
    strategies: { explicit: false, randomKey: false, textMarker: true }, separateMarker: false,
  } }))
  assert.equal(result.input[0].role, "developer")
  assert.match(result.input[0].content, /^\[[a-f0-9]{12}\]$/)
  assert.deepEqual(result.input[1], { role: "user", content: existingText })
})

test("Responses storage skips markers unless server-side marking is enabled", () => {
  const strategies = { explicit: false, randomKey: false, textMarker: true }
  for (const body of [
    { input: "First turn" },
    { input: "First turn", store: true },
  ]) {
    checkSkipped(structuredClone(body), context({ options: { strategies, markStored: false } }))
  }

  const unstored = onProvider({ input: "First turn", store: false }, context({ options: {
    strategies, markStored: false,
  } }))
  assert.match(unstored.input, /^\[[a-f0-9]{12}\] First turn$/)

  const stored = onProvider({ input: "First turn", store: true }, context({ options: {
    strategies, markStored: true,
  } }))
  assert.match(stored.input, /^\[[a-f0-9]{12}\] First turn$/)
})

test("empty Responses inputs with instructions get a marker without an empty user message", () => {
  for (const input of ["", undefined]) {
    const body = onProvider({ input, instructions: "Do the task." }, context({ options: {
      strategies: { explicit: false, randomKey: false, textMarker: true }, markStored: true,
    } }))
    assert.equal(body.input.length, 1)
    assert.equal(body.input[0].role, "developer")
    assert.match(body.input[0].content, /^\[[a-f0-9]{12}\]$/)
  }
})

test("non-empty whitespace input remains present when instructions require a marker message", () => {
  const body = onProvider({ input: "  ", instructions: "Do the task." }, context({ options: {
    strategies: { explicit: false, randomKey: false, textMarker: true }, markStored: true,
  } }))
  assert.equal(body.input.length, 2)
  assert.equal(body.input[0].role, "developer")
  assert.equal(body.input[1].role, "user")
  assert.equal(body.input[1].content, "  ")
})

test("explicit cache mode preserves the in-memory retention signal Magpie translates", () => {
  const result = onProvider({ input: "Hello", prompt_cache_retention: "in_memory" }, context({
    options: { strategies: { explicit: true, randomKey: false, textMarker: false } },
  }))
  assert.equal(result.prompt_cache_retention, "in_memory")
  assert.deepEqual(result.prompt_cache_options, { mode: "explicit" })
})

test("structured input and server-side history are preserved even with inline marking", () => {
  for (const request of [
    { input: "config:\n  api: 2" }, { input: "- apple\n- pear" },
    { input: "CREATE TABLE a (id INT);" }, { input: "-- example\nSELECT 1" },
    { input: "first name,last name\nAnn,Smith" }, { input: "first name, last name, age" },
    { input: "SELECT\n  id FROM orders" },
    { input: "Continue", previous_response_id: "resp_1" },
    { input: "Continue", conversation: { id: "conv_1" } },
    { input: [{ role: "assistant", content: "Prior answer" }, { role: "user", content: "Continue" }] },
    { input: [{ type: "function_call_output", output: "42" }, { role: "user", content: "Continue" }] },
  ]) {
    const ctx = context()
    const result = onProvider(structuredClone(request), ctx)
    const marker = checkCombined(result)
    const original = typeof request.input === "string" ? [{ role: "user", content: request.input }] : request.input
    assert.deepEqual(result.input, [{ role: "developer", content: marker }, ...original])
    assert.deepEqual(onProvider(structuredClone(result), ctx), result)
  }
  const input = "Hello, how are you, today?"
  const result = onProvider({ input }, context())
  assert.equal(result.input, checkCombined(result) + " " + input)
})

test("a Chat tool exchange and the next user message stay together", () => {
  const messages = [
    { role: "assistant", content: null, tool_calls: [{ id: "call" }] },
    { role: "tool", tool_call_id: "call", content: "42" },
    { role: "user", content: "Explain" },
  ]
  const result = onProvider({ messages: structuredClone(messages) }, context({ protocol: "chat" }))
  assert.deepEqual(result.messages, [{ role: "system", content: checkCombined(result) }, ...messages])
})

test("ambiguous normalized provider overrides skip only the conflicting provider", () => {
  const entries = [[" OpenAI", { strategies: allStrategies }], ["openai", {}]]
  for (const rules of [entries, entries.toReversed()]) {
    const ctx = context({ options: { providerIDs: ["openai", "relay"], providerOverrides: Object.fromEntries(rules) } })
    checkSkipped({ input: "Hi" }, ctx)
    checkCombined(onProvider({ input: "Hi" }, { ...ctx, provider: { id: "relay" } }))
  }
})

test("migrated profiles retain the old automatic model filter until explicitly disabled", () => {
  const ctx = context({ options: { skipLegacyModels: true } })
  checkSkipped({ input: "Hi", model: "gpt-5.4" }, ctx)
  checkCombined(onProvider({ input: "Hi", model: "gpt-6.2" }, ctx))
  ctx.options.skipLegacyModels = false
  const request = onProvider({ input: "Hi", model: "gpt-5.4" }, ctx)
  assert.match(request.prompt_cache_key, uuid)
  assert.equal(request.prompt_cache_options, undefined)
})

test("debugging explains suppressed controls even when another strategy runs", t => {
  const log = t.mock.method(console, "log", () => {})
  const ctx = context({ options: { debug: true, markStored: false } })
  const body = onProvider({ model: "alias", input: "private" }, ctx)
  assert.match(body.prompt_cache_key, uuid)
  assert.deepEqual(log.mock.calls[0].arguments[1], {
    provider: "openai", protocol: "responses", model: "alias", explicit: false, randomKey: true,
    explicitSkipped: "unrecognized-model", markerSkipped: "stored-responses", placement: "none", removed: 0,
  })
  ctx.provider.account = "codex"
  ctx.options.strategies = { explicit: true }
  ctx.options.models = ["alias"]
  checkSkipped({ model: "alias", input: "private" }, ctx)
  assert.equal(log.mock.calls[1].arguments[1].explicitSkipped, "subscription")
})

test("usage diagnostics expose only provider-level counters and distinguish inconclusive zeros", t => {
  const log = t.mock.method(console, "log", () => {})
  const row = { provider: " OpenAI ", model: "GPT-6", status: 200, cacheRead: 0, cacheWrite: 0,
    callerKeyName: "private", providerAccount: "private", input: 123 }
  for (const options of [undefined, {}, { debug: true, enabled: false }, { debug: true, providerIDs: [] }]) {
    gateway.onUsage(row, options)
  }
  assert.equal(log.mock.callCount(), 0)
  gateway.onUsage(row, { debug: true })
  gateway.onUsage({ ...row, cacheWrite: 1200, cacheRead: 80 }, { debug: true })
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [
    ["decache-usage", { provider: "openai", model: "gpt-6", status: 200, cacheRead: null, cacheWrite: null, activity: "unknown" }],
    ["decache-usage", { provider: "openai", model: "gpt-6", status: 200, cacheRead: 80, cacheWrite: 1200, activity: "observed" }],
  ])
})
