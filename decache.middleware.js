const DEFAULT_PROVIDERS = ["openai"]
const PROTOCOLS = ["responses", "chat"]
// Unknown aliases must not probe support on a whole shared provider.
const EXPLICIT_MODEL = /^(?:openai\/)?(?:ft:)?gpt-(?:5\.(?:[6-9]|[1-9]\d+)|(?:[6-9]|[1-9]\d+)(?:\.\d+)?)(?:[-:]|$)/
const LEGACY_MODEL = /^(?:openai\/)?(?:ft:)?(?:gpt-3\.5|gpt-4(?:o|\.\d+)?|gpt-5(?:\.[0-5])?|o[134])(?:[-:]|$)/
const UUID_V4 = "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx"
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const JSON_NUMBER = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function isText(value) {
  return typeof value === "string" && /\S/.test(value)
}

function randomUUID() {
  if (typeof crypto !== "undefined" && typeof crypto?.randomUUID === "function") {
    try {
      return crypto.randomUUID()
    } catch {
      // Some runtimes expose Web Crypto but cannot use it in this context.
    }
  }
  // Magpie 0.1.7457 has Math.random but no Web Crypto. This ID is for cache routing.
  return UUID_V4.replace(/[xy]/g, (character) => {
    const randomNibble = Math.floor(Math.random() * 16)
    const value = character === "x" ? randomNibble : (randomNibble & 0x3) | 0x8
    return value.toString(16)
  })
}

function normalized(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : ""
}

function matches(list, value) {
  return value !== "" && Array.isArray(list) && list.some((item) => normalized(item) === value)
}

function enabledOptions(options = {}) {
  if (!isObject(options)) return null
  if (options.enabled !== undefined && options.enabled !== true) return null
  return options
}

function providerRule(options, id) {
  const { providerIDs = DEFAULT_PROVIDERS } = options
  if (!matches(providerIDs, id)) return null
  const rules = options.providerOverrides
  if (rules === undefined) return options
  if (!isObject(rules)) return null
  // Overrides are complete, independent profiles. Never look up inherited keys.
  let matched
  for (const key of Object.keys(rules)) {
    if (normalized(key) !== id) continue
    // Never let JSON key order decide which profile rewrites a request.
    if (matched || !isObject(rules[key])) return null
    matched = rules[key]
  }
  return matched ?? options
}

function matchesEndpoint(ctx, options, protocol) {
  const { protocols = PROTOCOLS } = options
  if (!PROTOCOLS.includes(protocol) || !matches(protocols, protocol)) return false
  if (ctx.path) {
    if (typeof ctx.path !== "string") return false
    const endpoint = protocol === "responses" ? "/responses" : "/chat/completions"
    const pathname = ctx.path.split(/[?#]/, 1)[0].replace(/\/$/, "")
    if (!pathname.endsWith(endpoint)) return false
  }

  return true
}

function strategiesFor(rule, model, account) {
  const listed = rule.models !== undefined
  if (listed && !matches(rule.models, model)) return null
  // Only settings carrying a v0.2 marker preference opt into its intrusive defaults.
  const legacy = rule.strategies === undefined &&
    (rule.prefixLength !== undefined || rule.separateMarker !== undefined)
  if (!listed && (legacy || rule.skipLegacyModels === true) && LEGACY_MODEL.test(model)) return null
  const { strategies = { explicit: true, randomKey: legacy, textMarker: legacy } } = rule
  if (!isObject(strategies)) return null
  let explicitSkipped
  if (strategies.explicit === true) {
    if (account === "codex" || (account && !listed)) explicitSkipped = "subscription"
    else if (!listed && !EXPLICIT_MODEL.test(model)) explicitSkipped = "unrecognized-model"
  }
  return {
    explicit: strategies.explicit === true && !explicitSkipped,
    explicitSkipped,
    randomKey: strategies.randomKey === true,
    textMarker: strategies.textMarker === true,
    separate: rule.separateMarker === undefined ? !legacy : rule.separateMarker !== false,
  }
}

function storedContext(body) {
  return isText(body.previous_response_id) || isText(body.conversation?.id ?? body.conversation)
}

function storedResponses(body) {
  return body.store !== false || storedContext(body)
}

function requestItems(body, protocol) {
  if (body.prompt_cache_options?.prewarm === true || body.generate === false) return null
  if (protocol === "chat") {
    const messages = body.messages
    if (!Array.isArray(messages) || !messages.length) return null
    return messages.every(isObject) ? messages : null
  }
  const input = body.input
  if (isText(input)) return input
  if (Array.isArray(input) && input.length) return input.every(isObject) ? input : null
  if (input != null && typeof input !== "string" && !Array.isArray(input)) return null
  const hasContext = isText(body.instructions) || storedContext(body) || isText(body.prompt?.id)
  return hasContext ? input ?? [] : null
}

function removeBreakpoint(part) {
  if (!isObject(part) || !("prompt_cache_breakpoint" in part)) return 0
  delete part.prompt_cache_breakpoint
  return 1
}

function stripBreakpoints(parts) {
  let removed = 0
  if (Array.isArray(parts)) {
    for (const part of parts) removed += removeBreakpoint(part)
  }
  return removed
}

function explicitOptions(original, protocol) {
  const options = { mode: "explicit" }
  if (!isObject(original)) return options
  if (original.ttl === "30m") options.ttl = original.ttl
  if (protocol === "responses") {
    if (original.ttl === "12h") options.ttl = original.ttl
    if (original.prewarm === false) options.prewarm = false
    const comparison = original.comparison_response_id
    if (comparison === null || isText(comparison)) options.comparison_response_id = comparison
  }
  return options
}

function setExplicitCacheControl(body, items, protocol) {
  // Explicit mode alone still permits reads and writes at caller-supplied breakpoints.
  body.prompt_cache_options = explicitOptions(body.prompt_cache_options, protocol)
  // Magpie consults in_memory when translating Responses to Anthropic.
  if (body.prompt_cache_retention !== "in_memory") delete body.prompt_cache_retention

  // Visit only protocol containers. Tool schemas and JSON arguments can legitimately
  // contain properties with the same name.
  let removed = removeBreakpoint(body)
  if (protocol === "chat") removed += stripBreakpoints(body.prediction?.content)
  if (protocol === "responses" && isObject(body.prompt?.variables)) {
    for (const value of Object.values(body.prompt.variables)) {
      if (["input_text", "input_image", "input_file"].includes(value?.type)) {
        removed += removeBreakpoint(value)
      }
    }
  }
  if (!Array.isArray(items)) return removed
  for (const item of items) {
    removed += removeBreakpoint(item)
    removed += stripBreakpoints(item.content)
    if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
      removed += stripBreakpoints(item.output)
    } else if (item.type === "video_read_call_output") {
      removed += removeBreakpoint(item.output)
    }
  }
  return removed
}

function looksStructured(text) {
  const trimmed = text.trim()
  if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) return true
  if (["[", "{", '"', "<"].includes(trimmed[0])) return true
  const lines = trimmed.split(/\r?\n/, 2)
  const firstLine = lines[0]
  if (/^(?:---|#!|#include\b|--\s|\/\*|[-?]\s|#\s)/.test(firstLine)) return true
  if (/^(?:SELECT|WITH|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE|REPLACE|MERGE|EXPLAIN|PRAGMA|BEGIN|GRANT|REVOKE)(?:\s|$)/i.test(firstLine)) return true
  if (/^[^:]{1,128}:(?:\s|$)/.test(firstLine)) return true
  if (firstLine.includes("\t")) return true

  if (firstLine.includes(",")) {
    if (!/\s/.test(firstLine) || firstLine.includes('"')) return true
    const commas = commaCount(firstLine)
    if (lines.length === 2 && commas === commaCount(lines[1])) return true
    if (commas >= 2 && !/[.!?]$/.test(firstLine)) return true
  }
  return ["true", "false", "null"].includes(trimmed) || JSON_NUMBER.test(trimmed)
}

function commaCount(line) {
  let count = 0
  for (let i = line.indexOf(","); i !== -1; i = line.indexOf(",", i + 1)) count++
  return count
}

function userText(messages, textType) {
  // A historical user message, especially one with a persistent ID, is immutable.
  const message = messages[messages.length - 1]
  if (message?.role !== "user" || message.id || (message.type !== undefined && message.type !== "message")) return null
  for (let i = 0; i < messages.length - 1; i++) {
    const earlier = messages[i]
    if (earlier.role === "system" || earlier.role === "developer") continue
    if (earlier.role === "user" && typeof earlier.content === "string" && !isText(earlier.content)) continue
    return null
  }
  if (isText(message.content)) return { target: message, key: "content", placement: "content" }
  if (!Array.isArray(message.content)) return null
  const part = message.content.find(item => item?.type === textType && isText(item.text))
  return part ? { target: part, key: "text", placement: textType } : null
}

function injectMarker(body, items, protocol, marker, separate) {
  const responses = protocol === "responses"
  const role = responses ? "developer" : "system"
  const stringInput = typeof items === "string"
  const first = items[0]
  if (first?.role === role && first.content === marker) return "message"
  if (!separate && !(responses && storedContext(body))) {
    const field = stringInput ? { target: body, key: "input", placement: "input" }
      : userText(items, responses ? "input_text" : "text")
    if (field) {
      const { target, key, placement } = field
      const text = target[key]
      if (text.startsWith(marker + " ")) return placement
      if (isText(text) && !looksStructured(text)) {
        target[key] = marker + " " + text
        return placement
      }
    }
  }
  if (stringInput) {
    body.input = [{ role, content: marker }]
    if (items.length > 0) body.input.push({ role: "user", content: items })
    return "message"
  }

  if (responses) body.input = items

  // Preserve tool call/result adjacency and leave Codex's original developer
  // message and its first line available to Magpie's prompt deduplication.
  items.unshift({ role, content: marker })
  return "message"
}

function requestState(ctx) {
  if (!isObject(ctx.state)) ctx.state = {}
  return ctx.state
}

function markerFor(id, configuredLength) {
  // Older installations can have the length saved as a numeric string.
  let length = configuredLength
  if (typeof length === "string" && /^\d+$/.test(length)) length = Number(length)
  if (!Number.isInteger(length)) length = 12
  const hex = id.replace(/-/g, "")
  return "[" + hex.slice(0, Math.min(32, Math.max(8, length))) + "]"
}

// Standalone compatibility. Packaged requests get their UUID lazily in onProvider.
export function onRequest(body, ctx) {
  if (!isObject(body) || !isObject(ctx) || !enabledOptions(ctx.options)) return
  requestState(ctx).decacheRequestUUID = randomUUID()
}

export function onProvider(body, ctx) {
  if (!isObject(body) || !isObject(ctx)) return
  const options = enabledOptions(ctx.options)
  if (!options) return
  const provider = normalized(ctx.provider?.id)
  const rule = providerRule(options, provider)
  if (!rule) return
  const protocol = normalized(ctx.protocol)
  const model = normalized(ctx.provider?.model) || normalized(body.model) || normalized(ctx.model)
  const diagnostics = options.debug === true ? { provider, protocol, model } : null
  const report = details => {
    if (diagnostics) console.log("decache", { ...diagnostics, ...details })
  }
  if (!matchesEndpoint(ctx, rule, protocol)) return report({ skipped: "endpoint" })
  const methods = strategiesFor(rule, model, normalized(ctx.provider?.account))
  if (!methods) return report({ skipped: "model-or-rule" })
  const mark = methods.textMarker && (protocol !== "responses" || !storedResponses(body) || rule.markStored === true)
  if (diagnostics) {
    if (methods.explicitSkipped) diagnostics.explicitSkipped = methods.explicitSkipped
    if (methods.textMarker && !mark) diagnostics.markerSkipped = "stored-responses"
  }
  if (!methods.explicit && !methods.randomKey && !mark) return report({ skipped: "no-applicable-strategy" })
  const items = requestItems(body, protocol)
  if (items === null) return report({ skipped: "non-generation-or-invalid" })

  const removed = methods.explicit ? setExplicitCacheControl(body, items, protocol) : 0
  let placement = "none"
  if (methods.randomKey || mark) {
    const state = requestState(ctx)
    if (typeof state.decacheRequestUUID !== "string" || !UUID_PATTERN.test(state.decacheRequestUUID)) {
      state.decacheRequestUUID = randomUUID()
    }
    if (mark) {
      const marker = markerFor(state.decacheRequestUUID, rule.prefixLength)
      placement = injectMarker(body, items, protocol, marker, methods.separate)
    }
    if (methods.randomKey) body.prompt_cache_key = state.decacheRequestUUID
  }
  if (diagnostics) report({ explicit: methods.explicit, randomKey: methods.randomKey, placement, removed })
  return body
}

// Magpie's asynchronous ledger rows have no request ID or client protocol.
// Report provider-level evidence only. Missing counters also arrive as zero.
export function onUsage(row, options) {
  if (options?.debug !== true || !enabledOptions(options) || !isObject(row)) return
  const provider = normalized(row.provider)
  if (!providerRule(options, provider)) return
  const cacheRead = row.cacheRead > 0 && Number.isInteger(row.cacheRead) ? row.cacheRead : null
  const cacheWrite = row.cacheWrite > 0 && Number.isInteger(row.cacheWrite) ? row.cacheWrite : null
  console.log("decache-usage", {
    provider, model: normalized(row.model), status: row.status, cacheRead, cacheWrite,
    activity: cacheRead || cacheWrite ? "observed" : "unknown",
  })
}
