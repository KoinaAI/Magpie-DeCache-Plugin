import test, { before, after } from "node:test"
import assert from "node:assert/strict"
import { fileURLToPath } from "node:url"
import { chromium } from "playwright"
import { onProvider } from "../gateway.js"

let browser
before(async () => { browser = await chromium.launch() })
after(async () => { await browser?.close() })

// Serve the real packaged assets with a controllable, offline page bridge.
async function openSettings(t, options = {}, { lang = "zh", dark = false, failList = false } = {}) {
  const page = await browser.newPage()
  const errors = []
  page.on("pageerror", error => errors.push(error.message))
  t.after(async () => {
    await page.close()
    assert.deepEqual(errors, [])
  })
  page.setDefaultTimeout(5000)
  await page.addInitScript(({ options, theme, failList }) => {
    window.stored = options
    window.failList = failList
    window.writes = 0
    window.magpie = {
      theme,
      onTheme(fn) { window.updateTheme = fn },
      onVisibility(fn) { window.showPage = fn },
      async read(name) {
        if (name !== "providers:list" || window.failList) throw new Error("unavailable")
        return [{ id: "OpenAI", name: "OpenAI" }, { id: "relay", name: "Relay" }]
      },
      options: {
        async get() { return structuredClone(window.stored) },
        async set(next) {
          window.writes++
          if (window.limit && window.writes === 1) throw new Error("429")
          window.stored = window.replaceAfterWrite ? { enabled: false } : next
          if (window.lostReply) throw new Error("Connection interrupted")
          return next
        },
      },
    }
  }, { options, theme: { lang, dark }, failList })
  await page.route("https://plugin.test/**", route => {
    const file = new URL(route.request().url()).pathname.slice(1)
    if (file === "_magpie/bridge.js") return route.fulfill({
      contentType: "text/javascript", body: 'document.documentElement.dataset.theme = magpie.theme.dark ? "dark" : "light"',
    })
    return route.fulfill({ path: fileURLToPath(new URL("../page/" + file, import.meta.url)) })
  })
  await page.goto("https://plugin.test/index.html")
  await page.waitForSelector("#layout:visible, #loadError:visible")
  return page
}

async function save(page) {
  await page.click("#save")
  await page.locator("#status").filter({ hasText: "已保存" }).waitFor()
  return page.evaluate(() => window.stored)
}

test("model drafts survive rerenders, search, provider changes and a rate-limited save", async t => {
  const offline = { models: ["archive"], strategies: { randomKey: true } }
  const page = await openSettings(t, { providerOverrides: { offline } })
  await page.click('input[value="list"]')
  const models = "Model-A，model-b\nMODEL-A"
  await page.fill("#models", models)
  await page.click('input[value="auto"]')
  await page.click("#shared summary")
  await page.click("#enabled")
  await page.click("#enabled")
  await page.fill("#search", "Relay")
  await page.click('[data-provider="relay"]')
  await page.click("#randomKey")
  assert.equal(await page.innerText("#summary"), "尚未保存")
  await page.fill("#search", "")
  await page.click('[data-provider="openai"]')
  await page.click('input[value="list"]')
  assert.equal(await page.inputValue("#models"), models)
  await page.evaluate(() => { window.limit = true })
  const result = await save(page)
  assert.equal(await page.isVisible("#summary"), false)
  assert.equal(await page.evaluate(() => window.writes), 2)
  assert.deepEqual(result.providerOverrides.openai.models, ["model-a", "model-b"])
  assert.equal(result.providerOverrides.relay.strategies.randomKey, true)
  assert.deepEqual(result.providerOverrides.offline, offline)
  await page.click("#reset")
  assert.equal(await page.isVisible("#models"), false)
  await page.click("#discard")
  assert.equal(await page.inputValue("#models"), "model-a\nmodel-b")
})

test("changing legacy marker length preserves the actual old-model boundary", async t => {
  const page = await openSettings(t, { prefixLength: "12" })
  await page.locator("#length").press("ArrowRight")
  const options = await save(page)
  const rule = options.providerOverrides.openai
  assert.equal(rule.prefixLength, 13)
  assert.equal(rule.skipLegacyModels, true)
  const ctx = { provider: { id: "openai", model: "gpt-5.4" }, protocol: "responses", options }
  assert.equal(onProvider({ input: "Hi", store: false }, ctx), undefined)
  await page.uncheck("#skipLegacyModels")
  ctx.options = await save(page)
  assert.match(onProvider({ input: "Hi", store: false }, ctx).input, /^\[[a-f0-9]{13}\] Hi$/)
})

for (const phase of ["before", "after"]) {
  test("a concurrent change " + phase + " writing never reports a successful save", async t => {
    const page = await openSettings(t)
    await page.click("#shared summary")
    await page.check("#debug")
    await page.evaluate(phase => {
      if (phase === "before") window.stored = { enabled: false }
      else window.replaceAfterWrite = true
    }, phase)
    await page.click("#save")
    await page.waitForSelector("#status.error")
    assert.equal(await page.evaluate(() => window.writes), phase === "before" ? 0 : 1)
    assert.equal(await page.isChecked("#debug"), true)
    assert.equal(await page.isDisabled("#save"), true)
    await page.click("#discard")
    await page.waitForSelector("#enabled:enabled:not(:checked)")
    assert.equal(await page.isChecked("#debug"), false)
  })
}

test("a lost save acknowledgement can be retried without a second write", async t => {
  const page = await openSettings(t)
  await page.evaluate(() => { window.lostReply = true })
  await page.check("#randomKey")
  await page.click("#save")
  await page.waitForSelector("#status.error")
  assert.equal(await page.isChecked("#randomKey"), true)
  const options = await save(page)
  assert.equal(options.providerOverrides.openai.strategies.randomKey, true)
  assert.equal(await page.evaluate(() => window.writes), 1)
})

test("reports duplicate profiles and handles unavailable providers", async t => {
  const invalid = await openSettings(t, { providerOverrides: { OPENAI: {}, openai: {} } })
  assert.match(await invalid.innerText("#loadError"), /重复/)
  const page = await openSettings(t, {}, { failList: true })
  assert.equal(await page.isVisible("#listError"), true)
  assert.equal(await page.isVisible("#detail"), false)
  await page.evaluate(() => { window.failList = false })
  await page.click("#refresh")
  await page.waitForSelector("#detail")
  assert.equal(await page.isVisible("#listError"), false)
})

test("expanded controls fit narrow, landscape and desktop viewports in both languages", async t => {
  const page = await openSettings(t, {}, { lang: "en", dark: true })
  assert.equal(await page.locator('.provider[aria-pressed="true"] .provider-name').innerText(), "OpenAI")
  await page.check("#textMarker")
  await page.click("#markerOptions summary")
  assert.equal(await page.isVisible("#placement"), false)
  await page.click("#markerOptions summary")
  await page.selectOption("#placement", "inline")
  await page.check("#markStored")
  await page.click('input[value="list"]')
  await page.click("#shared summary")
  await page.check("#debug")
  for (const lang of ["en", "zh"]) {
    await page.evaluate(lang => window.updateTheme({ lang }), lang)
    for (const [width, height] of [[320, 640], [390, 844], [481, 800], [640, 380], [641, 420], [700, 380], [701, 420], [960, 680], [1280, 800]]) {
      await page.setViewportSize({ width, height })
      const clipped = await page.evaluate(() => {
        const fields = document.querySelectorAll(
          "html, .settings, .providers, .section-head, .field-grid, .limit, .choices, .field, .toggle-row, .inline-note, .actions, .action-buttons"
        )
        return [...fields].filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.id || el.className || el.tagName)
      })
      assert.deepEqual(clipped, [], lang + " @ " + width + "px: " + clipped)
    }
  }
})
