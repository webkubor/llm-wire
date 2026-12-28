import { convertRequest, convertResponse, convertStream, formatSSE, parseSSE } from './gen/llm-wire.js'

const [samples, spec] = await Promise.all(['samples', 'params'].map((f) => fetch(`./gen/${f}.json`).then((r) => r.json())))
const $ = (s) => document.querySelector(s)
const PROTOCOLS = { chat: 'OpenAI Chat', responses: 'OpenAI Responses', messages: 'Anthropic Messages' }
const SHORT = { chat: 'Chat', responses: 'Resp', messages: 'Msgs' }
const DIRECTIONS = Object.keys(spec.params[0].matrix)
const TEXT = {
  en: {
    convert: 'Convert', matrix: 'Parameter matrix', lang: '中文',
    title: 'Convert between three LLM APIs and see what gets lost',
    lead: 'Paste a body or edit a sample. It is converted in your browser with llm-wire; nothing you type is uploaded.',
    kind: 'What to convert', request: 'Request', response: 'Response', stream: 'Streaming response (SSE)',
    sample: 'Sample', custom: 'Your own', model: 'Target model (optional)', from: 'From', to: 'To', swap: 'Swap ⇄',
    input: 'Input', output: 'Output', copy: 'Copy', copied: 'Copied', failed: 'Copy failed',
    none: 'Nothing was lost', count: (n) => `${n} ${n === 1 ? 'value' : 'values'} did not carry over as is`, bad: 'Cannot convert this input',
    empty: 'Paste a body to convert.', noEvents: 'No SSE events found. Each event needs a "data:" line and a blank line after it.', notObject: 'The input must be a JSON object.',
    carried: 'carried', mapped: 'mapped', dropped: 'dropped', approximated: 'approximated', defaulted: 'filled in', 'n/a': 'not applicable',
    mTitle: 'What survives each conversion', mLead: `${spec.params.length} parameters in all six directions. A hard parameter changes the result when it is lost.`,
    search: 'Find a parameter', lossy: 'Only parameters that can be lost', param: 'Parameter', notes: 'Notes', hard: 'hard', nothing: 'No parameter matches.',
  },
  zh: {
    convert: '在线转换', matrix: '参数对照表', lang: 'English',
    title: '三种大模型接口互相转换，看看丢了什么',
    lead: '贴上自己的内容，或者改一改样例。转换由 llm-wire 在浏览器里完成，你输入的东西不会上传。',
    kind: '转换什么', request: '请求', response: '响应', stream: '流式响应（SSE）',
    sample: '样例', custom: '自己的内容', model: '目标模型（可不填）', from: '从', to: '转成', swap: '对调 ⇄',
    input: '输入', output: '输出', copy: '复制', copied: '已复制', failed: '复制失败',
    none: '没有丢东西', count: (n) => `有 ${n} 处没能原样带过去`, bad: '这段内容转换不了',
    empty: '贴一段内容进来就会转换。', noEvents: '没找到 SSE 事件。每个事件要有一行 data: 开头的内容，后面空一行。', notObject: '输入要是一个 JSON 对象。',
    carried: '原样带过去', mapped: '换了字段', dropped: '丢弃', approximated: '近似', defaulted: '补默认值', 'n/a': '不涉及',
    mTitle: '每个参数转过去还在不在', mLead: `${spec.params.length} 个参数，六个转换方向。标了“关键”的参数，丢了会改变结果。`,
    search: '找参数', lossy: '只看可能丢的', param: '参数', notes: '说明', hard: '关键', nothing: '没有匹配的参数。',
  },
}
const MARK = { carried: '✓', mapped: '⇄', approximated: '≈', dropped: '✗', defaulted: '+', 'n/a': '·' }
let lang = /^zh/i.test(navigator.language) ? 'zh' : 'en'
let view = location.hash === '#matrix' ? 'matrix' : 'convert'
let t = TEXT[lang]

const el = (tag, cls, ...kids) => {
  const n = document.createElement(tag)
  if (cls) n.className = cls
  n.append(...kids)
  return n
}
const fill = (select, entries, value) => {
  select.replaceChildren(...entries.map(([v, label]) => new Option(label, v)))
  select.value = value
}

function loadSample() {
  const s = samples.find((x) => x.name === $('#sample').value && x.kind === $('#kind').value)
  if (!s) return
  $('#from').value = s.source.protocol
  if ($('#to').value === s.source.protocol) $('#to').value = Object.keys(PROTOCOLS).find((p) => p !== s.source.protocol)
  $('#input').value = s.kind === 'stream' ? s.source.events.map(formatSSE).join('') : JSON.stringify(s.source.body, null, 2)
}

function listSamples(value) {
  const list = samples.filter((s) => s.kind === $('#kind').value)
  fill($('#sample'), [...list.map((s) => [s.name, s.name]), ['', t.custom]], value ?? list[0].name)
}

function convert() {
  const kind = $('#kind').value
  const opts = { from: $('#from').value, to: $('#to').value }
  const text = $('#input').value
  const out = $('#output')
  let losses = []
  let failed = false
  try {
    if (!text.trim()) throw new Error(t.empty)
    if (kind === 'stream') {
      const events = parseSSE(text)
      if (!events.length) throw new Error(t.noEvents)
      const r = convertStream(events, opts)
      out.textContent = r.events.map(formatSSE).join('')
      losses = r.losses
    } else {
      const body = JSON.parse(text)
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error(t.notObject)
      const model = $('#model').value.trim()
      const r = kind === 'request' ? convertRequest(body, model ? { ...opts, model } : opts) : convertResponse(body, opts)
      out.textContent = JSON.stringify(r.body, null, 2)
      losses = r.losses
    }
  } catch (e) {
    failed = true
    out.textContent = e instanceof Error ? e.message : String(e)
  }
  out.classList.toggle('bad', failed)
  $('#copy').disabled = failed
  $('#lossTitle').textContent = failed ? t.bad : losses.length ? t.count(losses.length) : t.none
  $('#losses').replaceChildren(...losses.map((l) => el('li', '', el('b', l.action, `${MARK[l.action]} ${t[l.action]}`), el('code', '', l.param), el('span', '', l.reason, el('small', '', l.path)))))
}

function matrix() {
  const q = $('#q').value.trim().toLowerCase()
  const lossy = $('#lossy').checked
  $('#legend').replaceChildren(...Object.keys(MARK).map((a) => el('span', a === 'n/a' ? 'na' : a, `${MARK[a]} ${t[a]}`)))
  $('thead').replaceChildren(el('tr', '', el('th', '', t.param), ...DIRECTIONS.map((d) => el('th', '', d.split('->').map((p) => SHORT[p]).join(' → '))), el('th', '', t.notes)))
  const rows = spec.params.filter((p) =>
    (!q || `${p.id} ${p.title} ${Object.values(p.fields).join(' ')}`.toLowerCase().includes(q)) &&
    (!lossy || Object.values(p.matrix).some((c) => c.action === 'dropped' || c.action === 'approximated')))
  $('tbody').replaceChildren(...rows.map((p) => {
    const notes = [...new Set([p.note, ...Object.values(p.matrix).map((c) => c.note)].filter(Boolean))]
    return el('tr', '',
      el('td', '', el('code', '', p.id), ...(p.hard ? [' ', el('b', 'dropped', t.hard)] : [])),
      ...DIRECTIONS.map((d) => {
        const a = p.matrix[d].action
        return el('td', a === 'n/a' ? 'na' : a, a === 'n/a' ? MARK[a] : `${MARK[a]} ${t[a]}`)
      }),
      el('td', '', ...notes.map((n) => el('div', '', n))))
  }))
  if (!rows.length) {
    const td = el('td', '', t.nothing)
    td.colSpan = DIRECTIONS.length + 2
    $('tbody').append(el('tr', '', td))
  }
}

function render() {
  t = TEXT[lang]
  document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en'
  for (const n of document.querySelectorAll('[data-t]')) n.textContent = t[n.dataset.t]
  for (const b of document.querySelectorAll('[data-view]')) {
    b.textContent = t[b.dataset.view]
    if (b.dataset.view === view) b.setAttribute('aria-current', 'page')
    else b.removeAttribute('aria-current')
    $(`#${b.dataset.view}`).hidden = b.dataset.view !== view
  }
  $('#lang').textContent = t.lang
  $('#swap').textContent = t.swap
  $('#copy').textContent = t.copy
  const kind = $('#kind').value || 'request'
  fill($('#kind'), ['request', 'response', 'stream'].map((k) => [k, t[k]]), kind)
  $('#modelBox').hidden = kind !== 'request'
  listSamples($('#sample').options.length ? $('#sample').value : undefined)
  convert()
  matrix()
}

fill($('#from'), Object.entries(PROTOCOLS), 'chat')
fill($('#to'), Object.entries(PROTOCOLS), 'messages')
render()
loadSample()
convert()

$('#kind').onchange = () => { $('#modelBox').hidden = $('#kind').value !== 'request'; listSamples(); loadSample(); convert() }
$('#sample').onchange = () => { if ($('#sample').value) loadSample(); else $('#input').value = ''; convert() }
$('#from').onchange = $('#to').onchange = convert
$('#model').oninput = convert
$('#input').oninput = () => { $('#sample').value = ''; convert() }
$('#swap').onclick = () => {
  const usable = !$('#output').classList.contains('bad')
  const from = $('#from').value
  $('#from').value = $('#to').value
  $('#to').value = from
  if (usable) $('#input').value = $('#output').textContent
  $('#sample').value = ''
  convert()
}
$('#copy').onclick = async () => {
  try { await navigator.clipboard.writeText($('#output').textContent); $('#copy').textContent = t.copied } catch { $('#copy').textContent = t.failed }
  setTimeout(() => { $('#copy').textContent = t.copy }, 1500)
}
$('#lang').onclick = () => { lang = lang === 'zh' ? 'en' : 'zh'; render() }
for (const b of document.querySelectorAll('[data-view]')) b.onclick = () => { view = b.dataset.view; history.replaceState(null, '', view === 'matrix' ? '#matrix' : location.pathname); render() }
$('#q').oninput = $('#lossy').onchange = matrix
