(() => {
  const $ = id => document.getElementById(id)
  const host = window.magpie
  const protocols = ["responses", "chat"]
  const methods = ["explicit", "randomKey", "textMarker"]
  const ruleKeys = ["strategies", "models", "protocols", "separateMarker", "prefixLength", "markStored", "skipLegacyModels"]
  const modelDrafts = new Map()
  const listedMode = () => $("listMode").checked
  const normalize = value => typeof value === "string" ? value.trim().toLowerCase() : ""
  const ids = items => Array.isArray(items) ? [...new Set(items.map(normalize).filter(Boolean))] : []
  const object = value => value !== null && typeof value === "object" && !Array.isArray(value)
  const copy = value => JSON.parse(JSON.stringify(value))
  const isLegacy = rule => rule.strategies === undefined && (rule.prefixLength !== undefined || rule.separateMarker !== undefined)
  const selected = () => ids(draft.providerIDs === undefined ? ["openai"] : draft.providerIDs)
  const profiles = () => draft.providerOverrides || {}
  const keyOf = id => Object.keys(profiles()).find(key => normalize(key) === id)
  const ownRule = () => {
    const key = keyOf(current)
    return key === undefined ? Object.fromEntries(ruleKeys.filter(k => k in draft).map(k => [k, draft[k]])) : profiles()[key]
  }
  const dirty = () => JSON.stringify(draft) !== savedJSON
  let t = labels.zh
  let saved, savedJSON, draft, current
  let providers = new Map()
  let loading = false, saving = false, conflict = false
  let listFailed = false, listVersion = 0, lastWrite = 0

  function translate(theme) {
    t = /^zh/i.test(theme?.lang || "zh") ? labels.zh : labels.en
    document.querySelectorAll("[data-t]").forEach(node => node.textContent = t[node.dataset.t])
    document.querySelectorAll("[data-label]").forEach(node => {
      const label = t[node.dataset.label]
      node.setAttribute("aria-label", label)
      if (node.tagName === "BUTTON") node.title = label
      if (node === $("search")) node.placeholder = label
    })
    $("debugLabel").title = t.debugHelp
    if (draft) render()
  }

  function logo(provider) {
    const box = document.createElement("span")
    box.className = "avatar"
    const fallback = () => { box.textContent = Array.from(provider.name)[0]?.toUpperCase() || "?" }
    if (/^data:image\//i.test(provider.icon?.src)) {
      const img = new Image()
      img.alt = ""
      img.onerror = fallback
      img.className = provider.icon.mono ? "mono" : ""
      img.src = provider.icon.src
      box.append(img)
    } else fallback()
    return box
  }

  function showList(enabled = new Set(selected())) {
    $("listError").hidden = !listFailed
    $("listError").textContent = t.listError
    const query = normalize($("search").value)
    const list = $("list")
    const focusID = document.activeElement?.dataset.provider
    const fragment = document.createDocumentFragment()
    let focus
    for (const provider of providers.values()) {
      const { id, name } = provider
      if (!normalize(name + " " + id).includes(query)) continue
      const button = document.createElement("button")
      button.className = "provider"
      button.dataset.provider = id
      button.setAttribute("aria-current", String(id === current))
      button.title = name + " · " + id + " · " + (enabled.has(id) ? t.on : t.off)
      button.setAttribute("aria-label", button.title)
      const title = document.createElement("span")
      title.className = "title"
      const primary = document.createElement("strong")
      const secondary = document.createElement("small")
      primary.textContent = name
      secondary.textContent = id
      title.append(primary, secondary)
      const dot = document.createElement("span")
      dot.className = enabled.has(id) ? "dot on" : "dot"
      button.append(logo(provider), title, dot)
      if (focusID === id) focus = button
      fragment.append(button)
    }
    list.replaceChildren(fragment)
    focus?.focus({ preventScroll: true })
    $("empty").hidden = list.childElementCount > 0
    $("empty").textContent = providers.size ? t.empty : t.noProviders
  }

  function status(message, error = false) {
    $("status").textContent = message
    $("status").classList.toggle("error", error)
  }

  function updateFooter() {
    const changed = dirty()
    const busy = saving || loading
    $("save").disabled = busy || conflict || !changed
    $("discard").disabled = busy || (!changed && !conflict)
    $("discard").textContent = conflict ? t.reload : t.discard
    $("layout").inert = busy
    $("enabled").disabled = $("debug").disabled = busy
    if (conflict) status(t.conflict, true)
    else status(saving ? t.saving : changed ? t.dirty : "")
  }

  function showHints(rule) {
    const listed = listedMode()
    $("models").hidden = !listed
    const skipOlder = $("skipLegacyModels").checked
    if (listed) $("modelHint").textContent = $("explicit").checked ? t.listHint : t.listOnly
    else {
      const hints = []
      if ($("explicit").checked) hints.push(t.autoHint)
      if ($("randomKey").checked || $("textMarker").checked) hints.push(skipOlder ? t.olderHint : t.allHint)
      $("modelHint").textContent = hints.join(" ")
    }
    $("legacy").hidden = listed || (!isLegacy(rule) && rule.skipLegacyModels === undefined)
    $("markerOptions").hidden = !$("textMarker").checked
    $("example").textContent = $("length").value
    $("markerNote").textContent = ($("placement").value === "inline" ? t.inlineNote + " " : "") +
      ($("markStored").checked ? t.storedNote : t.safeNote)
    const note = !$("active").checked ? t.inactive
      : !methods.some(key => $(key).checked) ? t.noMethods
      : !protocols.some(key => $(key).checked) ? t.noProtocols
      : listed && !modelIDs().length ? t.noModels : ""
    $("ruleNote").hidden = !note
    $("ruleNote").textContent = note
  }

  function renderRule(provider, active) {
    const rule = ownRule()
    const legacy = isLegacy(rule)
    const strategies = rule.strategies === undefined
      ? { explicit: true, randomKey: legacy, textMarker: legacy } : rule.strategies
    $("name").textContent = provider.name
    $("id").textContent = provider.id
    $("avatar").replaceChildren(logo(provider))
    $("active").checked = active
    $("activeLabel").textContent = $("active").checked ? t.on : t.off
    $("skipLegacyModels").checked = legacy || rule.skipLegacyModels === true
    for (const key of methods) $(key).checked = strategies?.[key] === true
    for (const key of protocols) $(key).checked = rule.protocols === undefined || ids(rule.protocols).includes(key)
    const separate = rule.separateMarker === undefined ? !legacy : rule.separateMarker !== false
    $("placement").value = separate ? "separate" : "inline"
    $("markStored").checked = rule.markStored === true
    const length = rule.prefixLength
    $("length").value = Number.isInteger(length) || (typeof length === "string" && /^\d+$/.test(length)) ? length : 12
    $(rule.models === undefined ? "autoMode" : "listMode").checked = true
    $("models").value = modelDrafts.get(current) ?? ids(rule.models).join("\n")
    showHints(rule)
  }

  function render() {
    const active = new Set(selected())
    const visibleActive = [...providers.keys()].filter(id => active.has(id))
    if (!providers.has(current)) current = visibleActive[0] || providers.keys().next().value || null
    $("enabled").checked = draft.enabled === undefined || draft.enabled === true
    $("debug").checked = draft.debug === true
    $("debugHelp").hidden = !$("debug").checked
    $("count").textContent = visibleActive.length + " / " + providers.size
    $("summary").textContent = $("enabled").checked ? t.running(visibleActive.length) : t.paused
    $("detail").hidden = !current
    $("noSelection").hidden = !!current
    showList(active)
    if (current) renderRule(providers.get(current), active.has(current))
    updateFooter()
  }

  function setActive(on) {
    const active = new Set(selected())
    if (on) active.add(current)
    else active.delete(current)
    draft.providerIDs = [...active]
    render()
  }

  function setRule(rule) {
    const key = keyOf(current) ?? current
    draft.providerOverrides = { ...profiles(), [key]: rule }
  }

  const modelIDs = () => ids($("models").value.split(/[,，\n]+/))
  function editRule(event) {
    const id = event.target.name || event.target.id
    if (id === "active") return setActive(event.target.checked)
    const rule = { ...ownRule() }
    if (protocols.includes(id)) rule.protocols = protocols.filter(key => $(key).checked)
    else if (id === "models" || id === "mode") {
      modelDrafts.set(current, $("models").value)
      if (!listedMode()) delete rule.models
      else rule.models = modelIDs()
    } else {
      if (isLegacy(rule) || rule.skipLegacyModels !== undefined) {
        rule.skipLegacyModels = $("skipLegacyModels").checked
      }
      rule.strategies = { ...rule.strategies, ...Object.fromEntries(methods.map(key => [key, $(key).checked])) }
      rule.separateMarker = $("placement").value === "separate"
      rule.prefixLength = Number($("length").value)
      rule.markStored = $("markStored").checked
    }
    setRule(rule)
    showHints(rule)
    updateFooter()
  }

  async function refresh() {
    const version = ++listVersion
    $("refresh").disabled = true
    try {
      const rows = await host.read("providers:list")
      if (version !== listVersion) return
      if (!Array.isArray(rows)) throw new Error()
      providers = new Map()
      for (const row of rows) {
        const id = normalize(row?.id)
        if (id) providers.set(id, { id, name: normalize(row.name) ? row.name.trim() : row.id, icon: row.icon })
      }
      listFailed = false
    } catch {
      if (version !== listVersion) return
      listFailed = true
    }
    $("refresh").disabled = false
    if (draft) render()
  }

  function accept(options) {
    if (!object(options)) throw new Error(t.loadError)
    const rules = options.providerOverrides
    if (rules !== undefined && (!object(rules) || !Object.values(rules).every(object))) throw new Error(t.invalid)
    if (rules && ids(Object.keys(rules)).length !== Object.keys(rules).length) throw new Error(t.duplicate)
    saved = copy(options)
    savedJSON = JSON.stringify(saved)
    draft = copy(saved)
    modelDrafts.clear()
    conflict = false
  }

  async function load() {
    if (saving || loading) return
    loading = true
    $("loadError").hidden = true
    $("layout").inert = true
    $("enabled").disabled = $("debug").disabled = true
    try {
      await host.ready
      translate(host.theme)
      const [options] = await Promise.all([host.options.get(), refresh()])
      accept(options)
      render()
      $("layout").hidden = document.querySelector("footer").hidden = false
    } catch (err) {
      $("loadError").hidden = false
      $("loadError").querySelector("span").textContent = t.loadError + " · " + err.message
    } finally {
      loading = false
      if (draft) updateFooter()
    }
  }

  // Go's JSON map order may differ from the order in the page's draft.
  const canonical = value => JSON.stringify(value, (_, v) => object(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)
  const wait = ms => new Promise(resolve => setTimeout(resolve, Math.max(0, ms)))

  async function writeDraft() {
    const expected = canonical(draft)
    const baseline = canonical(saved)
    for (let attempt = 0; attempt < 2; ++attempt) {
      await wait(lastWrite + 1100 - Date.now())
      const latest = await host.options.get()
      const actual = canonical(latest)
      // A previous write may have succeeded despite a lost acknowledgement.
      if (actual === expected) return latest
      if (actual !== baseline) return null

      lastWrite = Date.now()
      let result
      try {
        result = await host.options.set(copy(draft))
      } catch (err) {
        if (attempt || !/429|once a second|rate limit|too many requests|每秒/i.test(err.message)) throw err
        continue
      }
      if (canonical(result) !== expected) return null
      const stored = await host.options.get()
      return canonical(stored) === expected ? stored : null
    }
  }

  async function save() {
    if (saving || loading || !dirty() || conflict) return
    saving = true
    updateFooter()
    let error
    try {
      const stored = await writeDraft()
      if (!stored) {
        conflict = true
        return
      }
      accept(stored)
      render()
    } catch (err) { error = err }
    finally {
      saving = false
      updateFooter()
      if (error) status(t.saveError + " · " + error.message, true)
      else if (!conflict) status(t.saved)
    }
  }

  translate()
  if (!host) {
    $("loadError").hidden = false
    $("loadError").querySelector("span").textContent = t.host
    $("retry").hidden = true
    return
  }
  $("refresh").onclick = refresh
  $("retry").onclick = load
  $("save").onclick = save
  $("discard").onclick = () => {
    if (conflict) return load()
    draft = copy(saved)
    modelDrafts.clear()
    render()
  }
  $("enabled").onchange = () => { draft.enabled = $("enabled").checked; render() }
  $("debug").onchange = () => {
    draft.debug = $("debug").checked
    $("debugHelp").hidden = !draft.debug
    updateFooter()
  }
  $("search").oninput = () => showList()
  $("list").onclick = event => {
    const button = event.target.closest("[data-provider]")
    if (button) { current = button.dataset.provider; render() }
  }
  $("detail").oninput = editRule
  $("reset").onclick = () => {
    modelDrafts.delete(current)
    const rule = { ...ownRule() }
    for (const key of ruleKeys) delete rule[key]
    setRule({ ...rule, strategies: { explicit: true, randomKey: false, textMarker: false } })
    render()
  }
  host.onTheme(translate)
  host.onVisibility?.(visible => {
    if (visible && !saving && !loading && draft) {
      if (dirty()) refresh()
      else load()
    }
  })
  load()
})()
