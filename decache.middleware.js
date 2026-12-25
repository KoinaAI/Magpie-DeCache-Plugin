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
  const key = Object.keys(rules).find(k => normalized(k) === id)
  return key === undefined ? options : isObject(rules[key]) ? rules[key] : null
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
  if (legacy && !listed && LEGACY_MODEL.test(model)) return null
  const { strategies = { explicit: true, randomKey: legacy, textMarker: legacy } } = rule
  if (!isObject(strategies)) return null
  return {
    explicit: strategies.explicit === true && account !== "codex" &&
      (listed || (!account && EXPLICIT_MODEL.test(model))),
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
  if (/^(?:---|[\w.-]+:\s|#!|#include\b|SELECT\s|WITH(?:\s+RECURSIVE)?\s|INSERT\s|UPDATE\s|DELETE\s)/i.test(firstLine)) return true
  if (/^[-?]\s+[^:\n]+:\s|^\S[^:\n]{0,63}:\s/.test(firstLine)) return true
  if (firstLine.includes("\t")) return true

  const firstFields = firstLine.split(",")
  const firstCommaCount = firstFields.length - 1
  if (firstCommaCount >= 2 || (firstFields.length === 2 && firstFields.every(field => field.trim() && !/\s/.test(field)))) return true
  if (lines.length === 2 && firstCommaCount > 0 && firstCommaCount === lines[1].split(",").length - 1) return true
  return ["true", "false", "null"].includes(trimmed) || JSON_NUMBER.test(trimmed)
}

function prefixText(target, key, marker) {
  const text = target[key]
  if (text.startsWith(marker + " ")) return true
  // Keep structured input intact. The nonce gets its own message in this case.
  if (looksStructured(text)) return false
  target[key] = marker + " " + text
  return true
}

function userText(messages, textType) {
  // A historical user message, especially one with a persistent ID, is immutable.
  const message = messages[messages.length - 1]
  if (message?.role !== "user" || message.id || (message.type !== undefined && message.type !== "message")) return null
  if (messages.some(item => item.type === "item_reference")) return null
  if (messages.some(m => m !== message && m.role === "user" &&
    (isText(m.content) || Array.isArray(m.content)))) return null
  if (isText(message.content)) return { target: message, key: "content", placement: "content" }
  if (!Array.isArray(message.content)) return null
  const part = message.content.find(item => item?.type === textType && isText(item.text))
  return part ? { target: part, key: "text", placement: textType } : null
}

function injectMarker(body, items, protocol, marker, separate, previousKey) {
  const responses = protocol === "responses"
  const role = responses ? "developer" : "system"
  const stringInput = typeof items === "string"
  const first = items[0]
  // Recognize a previous pass only with a matching UUID, never by guessing
  // that an arbitrary user-supplied bracketed string belongs to us.
  const prior = typeof previousKey === "string" && UUID_PATTERN.test(previousKey)
    ? markerFor(previousKey, marker.length - 2) : marker
  if (first?.role === role && (first.content === marker || first.content === prior)) {
    first.content = marker
    return "message"
  }
  const field = stringInput ? { target: body, key: "input", placement: "input" }
    : userText(items, responses ? "input_text" : "text")
  if (field && isText(field.target[field.key])) {
    const { target, key, placement } = field
    if (target[key].startsWith(prior + " ")) {
      target[key] = marker + target[key].slice(prior.length)
      return placement
    }
    if (!separate && prefixText(target, key, marker)) return placement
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

// Standalone file compatibility. The package entry uses only onProvider since
// Magpie creates one state per request and retains it across provider retries.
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
  const report = (details) => {
    if (options.debug === true) console.log("decache", { provider, protocol, model, ...details })
  }
  if (!matchesEndpoint(ctx, rule, protocol)) return report({ skipped: "endpoint" })
  const methods = strategiesFor(rule, model, normalized(ctx.provider?.account))
  if (!methods) return report({ skipped: "model-or-rule" })
  const mark = methods.textMarker && (protocol !== "responses" || !storedResponses(body) || rule.markStored === true)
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
      const previousKey = body.prompt_cache_key === state.decacheRequestUUID ? body.prompt_cache_key : undefined
      placement = injectMarker(body, items, protocol, marker, methods.separate, previousKey)
    }
    if (methods.randomKey) body.prompt_cache_key = state.decacheRequestUUID
  }
  report({ explicit: methods.explicit, randomKey: methods.randomKey, placement, removed })
  return body
}
