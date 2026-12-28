import { convertRequest, convertResponse, convertStream, formatSSE, parseSSE } from './gen/llm-wire.js'
import { reason, note } from './zh.js'

const [samples, spec] = await Promise.all(['samples', 'params'].map((f) => fetch(`./gen/${f}.json`).then((r) => r.json())))
const $ = (s) => document.querySelector(s)
const PROTOCOLS = { chat: 'OpenAI Chat', responses: 'OpenAI Responses', messages: 'Anthropic Messages' }
const SHORT = { chat: 'Chat', responses: 'Resp', messages: 'Msgs' }
const DIRECTIONS = Object.keys(spec.params[0].matrix)
const MARK = { carried: '✓', mapped: '⇄', approximated: '≈', dropped: '✗', defaulted: '+', 'n/a': '·' }
const ACTION = { carried: '原样带过去', mapped: '换了字段', approximated: '近似', dropped: '丢弃', defaulted: '补默认值', 'n/a': '不涉及' }
const ORDER = ['dropped', 'approximated', 'mapped', 'defaulted']
const SAMPLE = {
  'request:chat-basic': '基础请求',
  'request:chat-effort-small-limit': '推理强度高，输出上限太小',
  'request:chat-forced-tool-with-reasoning': '强制工具加推理',
  'request:chat-structured': '结构化输出',
  'request:chat-to-claude-5': '目标是 Claude 5.6',
  'request:chat-tools': '工具调用',
  'request:messages-thinking': '扩展思考',
  'request:messages-to-gpt-6': '目标是 GPT-6.3',
  'request:messages-tools': '工具调用',
  'request:responses-stateful': '依赖服务端状态',
  'response:chat-multi-choice': '多个候选',
  'response:chat-text': '普通文本回复',
  'response:messages-cache-usage': '缓存用量',
  'response:messages-refusal': '拒答',
  'response:messages-thinking': '带签名的思考块',
  'response:messages-tool-use': '文本加工具调用',
  'response:responses-function-call': '函数调用',
  'response:responses-incomplete': '输出被截断',
  'stream:chat-parallel-tools': '并行工具调用',
  'stream:chat-refusal': '拒答',
  'stream:chat-text': '普通文本',
  'stream:chat-truncated': '中途断流',
  'stream:messages-cache-usage': '缓存用量',
  'stream:messages-error': '出错事件',
  'stream:messages-refusal': '拒答',
  'stream:messages-thinking': '扩展思考',
  'stream:messages-tool-use': '并行工具调用',
  'stream:responses-function-call': '函数调用',
  'stream:responses-max-tokens': '输出被截断',
  'stream:responses-truncated': '中途断流',
}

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
const kind = () => $('input[name=kind]:checked').value
const sampleLabel = (s) => `${SHORT[s.source.protocol]} · ${SAMPLE[`${s.kind}:${s.name}`] ?? s.name}`

function listSamples(value) {
  const list = samples.filter((s) => s.kind === kind())
  fill($('#sample'), [...list.map((s) => [s.name, sampleLabel(s)]), ['', '自己的内容']], value ?? list[0].name)
}

function loadSample() {
  const s = samples.find((x) => x.name === $('#sample').value && x.kind === kind())
  if (!s) return
  $('#model').value = s.model ?? ''
  $('#from').value = s.source.protocol
  if ($('#to').value === s.source.protocol) $('#to').value = Object.keys(PROTOCOLS).find((p) => p !== s.source.protocol)
  $('#input').value = s.kind === 'stream' ? s.source.events.map(formatSSE).join('') : JSON.stringify(s.source.body, null, 2)
}

const TOKEN = /("(?:\\.|[^"\\])*")(\s*:)?|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|(true|false|null)/g

function paint(text) {
  const frag = document.createDocumentFragment()
  text.split('\n').forEach((line, i) => {
    if (i) frag.append('\n')
    const head = /^(event|data)(: ?)/.exec(line)
    if (head) {
      frag.append(el('span', 'p', head[1]), head[2])
      line = line.slice(head[0].length)
    }
    let last = 0
    for (const m of line.matchAll(TOKEN)) {
      if (m.index > last) frag.append(line.slice(last, m.index))
      if (m[1]) {
        frag.append(el('span', m[2] ? 'k' : 's', m[1]))
        if (m[2]) frag.append(m[2])
      } else frag.append(el('span', m[3] ? 'n' : 'l', m[0]))
      last = m.index + m[0].length
    }
    frag.append(line.slice(last))
  })
  return frag
}

function convert() {
  const what = kind()
  const opts = { from: $('#from').value, to: $('#to').value }
  const text = $('#input').value
  const out = $('#output')
  let losses = []
  let result = ''
  let failed = false
  try {
    if (!text.trim()) throw new Error('贴一段内容进来就会转换。')
    if (what === 'stream') {
      const events = parseSSE(text)
      if (!events.length) throw new Error('没找到 SSE 事件。每个事件要有一行 data: 开头的内容，后面空一行。')
      const r = convertStream(events, opts)
      result = r.events.map(formatSSE).join('')
      losses = r.losses
    } else {
      const body = JSON.parse(text)
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('输入要是一个 JSON 对象。')
      const model = $('#model').value.trim()
      const r = what === 'request' ? convertRequest(body, model ? { ...opts, model } : opts) : convertResponse(body, opts)
      result = JSON.stringify(r.body, null, 2)
      losses = r.losses
    }
  } catch (e) {
    failed = true
    result = e instanceof SyntaxError ? `JSON 格式不对：${e.message}` : e instanceof Error ? e.message : String(e)
  }
  out.classList.toggle('bad', failed)
  out.replaceChildren(failed ? result : paint(result))
  $('#copy').disabled = failed
  $('#where').textContent = ''

  const same = opts.from === opts.to
  const none = same ? '同一协议，原样返回' : '没有丢东西'
  $('#lossTitle').textContent = failed ? '这段内容转换不了' : losses.length ? `有 ${losses.length} 处没能原样带过去` : none
  const sum = $('#summary')
  if (failed) sum.removeAttribute('href')
  else sum.setAttribute('href', '#lossTitle')
  sum.replaceChildren(...(failed
    ? ['转换失败']
    : losses.length
      ? ORDER.filter((a) => losses.some((l) => l.action === a)).map((a) => el('span', a, `${ACTION[a]} ${losses.filter((l) => l.action === a).length}`))
      : [same ? '直通，没有转换' : none]))

  $('#losses').replaceChildren(...losses.map((l) => {
    const b = el('button', 'loss', el('b', l.action, `${MARK[l.action]} ${ACTION[l.action]}`), el('code', '', l.param), el('span', '', reason(l.reason), ...(l.path === l.param ? [] : [el('small', '', l.path)])))
    b.type = 'button'
    b.dataset.path = l.path
    return el('li', '', b)
  }))
}

function jsonSpans(text) {
  const spans = new Map()
  let i = 0
  const space = () => { while (/\s/.test(text[i] ?? '')) i++ }
  const string = () => { const from = i++; while (text[i] !== '"') i += text[i] === '\\' ? 2 : 1; return text.slice(from, ++i) }
  const value = (path) => {
    space()
    if (text[i] === '{' || text[i] === '[') {
      const list = text[i++] === '['
      for (let n = 0; ; n++) {
        space()
        if (text[i] === ',') { i++; space() }
        if (text[i] === '}' || text[i] === ']') { i++; return }
        const from = i
        const child = list ? `${path}[${n}]` : `${path ? `${path}.` : ''}${JSON.parse(string())}`
        const end = i
        if (!list) { space(); i++ }
        value(child)
        spans.set(child, [from, list ? i : end])
      }
    }
    if (text[i] === '"') string()
    else while (/[^\s,\]}]/.test(text[i] ?? ' ')) i++
  }
  value('')
  return spans
}

function jsonSpan(spans, path) {
  if (spans.has(path)) return spans.get(path)
  const same = [...spans.keys()].filter((k) => k.split('.').at(-1) === path.split('.').at(-1))
  return same.length === 1 ? spans.get(same[0]) : undefined
}

function locate(text, path) {
  try {
    if (kind() !== 'stream') { JSON.parse(text); return jsonSpan(jsonSpans(text), path) }
    const n = Number(/^events\[(\d+)\]/.exec(path)?.[1] ?? NaN)
    const line = [...text.matchAll(/^data:.*$/gm)][n]
    return line && [line.index, line.index + line[0].length]
  } catch { return undefined }
}

function show(path, focus) {
  const ta = $('#input')
  const hit = locate(ta.value, path)
  if (!hit) {
    $('#where').textContent = '输入里找不到这个字段'
    return
  }
  const line = ta.value.slice(0, hit[0]).split('\n').length
  const css = getComputedStyle(ta)
  $('#where').textContent = `在输入第 ${line} 行`
  if (focus) {
    ta.focus({ preventScroll: true })
    ta.parentElement.scrollIntoView({ block: 'nearest' })
  }
  ta.setSelectionRange(hit[0], hit[1])
  ta.scrollTop = Math.max(0, (line - 1) * parseFloat(css.lineHeight) + parseFloat(css.paddingTop) - ta.clientHeight / 2)
}

function matrix() {
  const q = $('#q').value.trim().toLowerCase()
  const lossy = $('#lossy').checked
  const rows = spec.params.filter((p) =>
    (!q || `${p.id} ${p.title} ${Object.values(p.fields).join(' ')}`.toLowerCase().includes(q)) &&
    (!lossy || Object.values(p.matrix).some((c) => c.action === 'dropped' || c.action === 'approximated')))
  $('#legend').replaceChildren(...Object.keys(MARK).map((a) => el('span', a === 'n/a' ? 'na' : a, `${MARK[a]} ${ACTION[a]}`)))
  $('#count').textContent = `显示 ${rows.length} / ${spec.params.length} 个参数`
  $('thead').replaceChildren(el('tr', '', el('th', '', '参数'), ...DIRECTIONS.map((d) => el('th', '', d.split('->').map((p) => SHORT[p]).join(' → '))), el('th', '', '说明')))
  $('tbody').replaceChildren(...rows.map((p) => {
    const notes = [...new Set([p.note, ...Object.values(p.matrix).map((c) => c.note)].filter(Boolean))]
    return el('tr', '',
      el('td', '', el('code', '', p.id), ...(p.hard ? [' ', el('b', 'dropped', '关键')] : [])),
      ...DIRECTIONS.map((d) => {
        const a = p.matrix[d].action
        return el('td', a === 'n/a' ? 'na' : a, a === 'n/a' ? MARK[a] : `${MARK[a]} ${ACTION[a]}`)
      }),
      el('td', '', ...notes.map((n) => el('div', '', note(n)))))
  }))
  if (!rows.length) {
    const td = el('td', '', '没有匹配的参数。')
    td.colSpan = DIRECTIONS.length + 2
    $('tbody').append(el('tr', '', td))
  }
}

function showView(v) {
  for (const b of document.querySelectorAll('[data-view]')) {
    if (b.dataset.view === v) b.setAttribute('aria-current', 'page')
    else b.removeAttribute('aria-current')
    $(`#${b.dataset.view}`).hidden = b.dataset.view !== v
  }
}

fill($('#from'), Object.entries(PROTOCOLS), 'chat')
fill($('#to'), Object.entries(PROTOCOLS), 'messages')
$('#mLead').textContent = `${spec.params.length} 个参数，六个转换方向。标了“关键”的参数，丢了会改变结果。`
$('#modelBox').hidden = kind() !== 'request'
listSamples()
loadSample()
convert()
matrix()
showView(location.hash === '#matrix' ? 'matrix' : 'convert')

for (const r of document.querySelectorAll('input[name=kind]')) {
  r.onchange = () => { $('#modelBox').hidden = kind() !== 'request'; listSamples(); loadSample(); convert() }
}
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
  try { await navigator.clipboard.writeText($('#output').textContent); $('#copy').textContent = '已复制' } catch { $('#copy').textContent = '复制失败' }
  setTimeout(() => { $('#copy').textContent = '复制' }, 1500)
}
for (const b of document.querySelectorAll('[data-view]')) {
  b.onclick = () => {
    const v = b.dataset.view
    history.replaceState(null, '', v === 'matrix' ? '#matrix' : location.pathname)
    showView(v)
  }
}
$('#q').oninput = $('#lossy').onchange = matrix
let shown = null
for (const type of ['pointerover', 'focusin']) {
  $('#losses').addEventListener(type, (e) => {
    const b = e.target.closest('.loss')
    if (b && b !== shown) {
      shown = b
      show(b.dataset.path)
    }
  })
}
$('#losses').onclick = (e) => {
  const b = e.target.closest('.loss')
  if (b) show(b.dataset.path, true)
}
