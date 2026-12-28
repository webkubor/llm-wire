import { convertRequest, convertResponse, convertStream, formatSSE, parseSSE } from './gen/llm-wire.js'
import { reason, note, field, GROUPS } from './zh.js'

const [samples, spec] = await Promise.all(['samples', 'params'].map((f) => fetch(`./gen/${f}.json`).then((r) => r.json())))
const $ = (s) => document.querySelector(s)
const NAME = { chat: 'Chat', responses: 'Responses', messages: 'Messages' }
const DIRECTIONS = Object.keys(spec.params[0].matrix)
const MARK = { carried: '✓', mapped: '⇄', approximated: '≈', dropped: '✗', defaulted: '+', 'n/a': '·' }
const ACTION = { carried: '原样带过去', mapped: '换字段', approximated: '近似', dropped: '丢弃', defaulted: '补默认值', 'n/a': '不涉及' }
const ORDER = ['dropped', 'approximated', 'defaulted']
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
const get = (name) => $(`input[name=${name}]:checked`).value
const set = (name, value) => { $(`input[name=${name}][value=${value}]`).checked = true }
const other = (p) => Object.keys(NAME).find((x) => x !== p)
const title = (s) => SAMPLE[`${s.kind}:${s.name}`] ?? s.name

let sample
let items = []
let active = -1

function run(what, source, opts) {
  if (what === 'stream') {
    const r = convertStream(source, opts)
    return { text: r.events.map(formatSSE).join(''), losses: r.losses }
  }
  const r = (what === 'request' ? convertRequest : convertResponse)(source, opts)
  return { text: JSON.stringify(r.body, null, 2), losses: r.losses }
}

const tally = (losses) => ORDER.filter((a) => losses.some((l) => l.action === a))
  .map((a) => el('span', a, `${ACTION[a]} ${losses.filter((l) => l.action === a).length}`))

function load(s) {
  sample = s
  $('#model').value = s?.model ?? ''
  if (s) {
    set('from', s.source.protocol)
    if (get('to') === s.source.protocol) set('to', other(s.source.protocol))
  }
  $('#input').value = !s ? '' : s.kind === 'stream' ? s.source.events.map(formatSSE).join('') : JSON.stringify(s.source.body, null, 2)
  $('#input').scrollTo(0, 0)
  convert()
}

const TOKEN = /^(event|data)(?=:)|("(?:\\.|[^"\\\n])*")(?=(\s*:)?)|(?<!\w)(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)|\b(true|false|null)\b/gm

function paint(text, marks = []) {
  if (text.length > 200000) return text
  const tokens = [...text.matchAll(TOKEN)].map((m) => [m.index, m.index + m[0].length, m[2] ? (m[3] ? 'k' : 's') : m[4] ? 'n' : 'l'])
  const cuts = [...new Set([0, text.length, ...tokens.flatMap((x) => [x[0], x[1]]), ...marks.flatMap((x) => [x.from, x.to])])].sort((a, b) => a - b)
  const frag = document.createDocumentFragment()
  let t = 0
  for (let i = 0; i + 1 < cuts.length; i++) {
    const [a, b] = [cuts[i], cuts[i + 1]]
    while (tokens[t] && tokens[t][1] <= a) t++
    const cls = tokens[t] && tokens[t][0] <= a ? tokens[t][2] : ''
    const mark = marks.filter((m) => m.from <= a && m.to >= b).sort((x, y) => x.to - x.from - (y.to - y.from))[0]
    const piece = text.slice(a, b)
    if (!mark) frag.append(cls ? el('span', cls, piece) : piece)
    else {
      const n = el('mark', `${cls} on-${mark.action}`, piece)
      n.dataset.i = mark.i
      frag.append(n)
    }
  }
  return frag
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
    if (get('kind') !== 'stream') { JSON.parse(text); return jsonSpan(jsonSpans(text), path) }
    const n = Number(/^events\[(\d+)\]/.exec(path)?.[1] ?? NaN)
    const line = [...text.matchAll(/^data:.*$/gm)][n]
    return line && [line.index, line.index + line[0].length]
  } catch { return undefined }
}

const why = (l) => {
  const text = reason(l.reason)
  return /^没有对应的[^，]*$/.test(text) ? `${NAME[get('to')]} 没有对应的设置` : text
}

function convert() {
  const what = get('kind')
  const opts = { from: get('from'), to: get('to') }
  const text = $('#input').value
  let result = { text: '', losses: [] }
  let error = ''
  try {
    if (!text.trim()) throw new Error('贴一段内容进来就会转换')
    let source
    if (what === 'stream') {
      source = parseSSE(text)
      if (!source.length) throw new Error('没找到 SSE 事件。每个事件要有一行 data: 开头的内容，后面空一行')
    } else {
      source = JSON.parse(text)
      if (!source || typeof source !== 'object' || Array.isArray(source)) throw new Error('输入要是一个 JSON 对象')
      const model = $('#model').value.trim()
      if (what === 'request' && model) opts.model = model
    }
    result = run(what, source, opts)
  } catch (e) {
    error = e instanceof SyntaxError ? `JSON 格式不对：${e.message}` : e instanceof Error ? e.message : String(e)
  }

  active = -1
  items = result.losses
    .map((l) => {
      const side = l.action === 'defaulted' ? 'output' : 'input'
      const body = side === 'input' ? text : result.text
      const hit = locate(body, l.path)
      return { ...l, side, from: hit?.[0], to: hit?.[1], line: hit && body.slice(0, hit[0]).split('\n').length }
    })
    .sort((a, b) => ORDER.indexOf(a.action) - ORDER.indexOf(b.action) || (a.line ?? 1e9) - (b.line ?? 1e9))
    .map((l, i) => ({ ...l, i }))
  const marks = (side) => items.filter((l) => l.side === side && l.line)

  $('#ink').replaceChildren(paint(text, marks('input')))
  $('#output').classList.toggle('bad', !!error)
  $('#output').replaceChildren(error || paint(result.text, marks('output')))
  $('#copy').disabled = $('#swap').disabled = !!error
  $('#modelBox').hidden = what !== 'request'
  $('#sample').textContent = sample ? `样例：${title(sample)}` : '自己的内容'
  $('#tip').textContent = marks('input').length ? '有底色的字段没能原样带过去，点一下看原因' : ''

  const none = opts.from === opts.to ? '两边是同一种接口，内容原样返回' : '全部带过去了，没有丢东西'
  $('#lossTitle').textContent = error ? '还没有转换结果' : items.length ? `${items.length} 处没能原样带过去` : none
  $('#summary').replaceChildren(...(error ? [] : tally(items)))
  $('#losses').replaceChildren(...items.map(row))
}

function row(l) {
  const [name, use] = field(l.param)
  const event = /^events\[(\d+)\]/.exec(l.path)
  const b = el('button', 'loss',
    el('span', 'what', el('b', '', name), el('code', '', event ? l.param : l.path)),
    el('span', 'use', use),
    el('span', 'got', el('b', l.action, `${MARK[l.action]} ${ACTION[l.action]}`), el('span', '', why(l))),
    el('span', 'line', l.line ? `${l.side === 'input' ? '输入' : '输出'}第 ${l.line} 行` : ''))
  b.type = 'button'
  b.dataset.i = l.i
  return el('li', '', b)
}

function point(i, from) {
  if (i === active) return
  active = i
  for (const n of document.querySelectorAll('[data-i]')) n.classList.toggle('active', Number(n.dataset.i) === i)
  const l = items[i]
  if (!l) return
  if (from === 'text') {
    $('#tip').textContent = `${field(l.param)[0]}：${ACTION[l.action]}，${why(l)}`
    return
  }
  if (!l.line) return
  const box = $(l.side === 'input' ? '#input' : '#output')
  const css = getComputedStyle(box)
  const top = (l.line - 1) * parseFloat(css.lineHeight) + parseFloat(css.paddingTop)
  if (top < box.scrollTop || top > box.scrollTop + box.clientHeight - 40) box.scrollTop = Math.max(0, top - box.clientHeight / 2)
}

function openMenu(open) {
  const list = $('#sampleList')
  list.hidden = !open
  $('#sample').setAttribute('aria-expanded', open)
  if (!open) return
  const option = (s, ...kids) => {
    const b = el('button', '', ...kids)
    b.type = 'button'
    b.setAttribute('role', 'option')
    b.setAttribute('aria-selected', s === sample)
    b.onclick = () => { openMenu(false); $('#sample').focus(); load(s) }
    return b
  }
  const mine = samples.filter((s) => s.kind === get('kind'))
  list.replaceChildren(...Object.keys(NAME).flatMap((p) => {
    const some = mine.filter((s) => s.source.protocol === p)
    if (!some.length) return []
    const to = get('to') === p ? other(p) : get('to')
    const group = el('div', '', el('p', '', `${NAME[p]} 转 ${NAME[to]}`), ...some.map((s) => {
      const { losses } = run(s.kind, s.source.body ?? s.source.events, { from: p, to, ...(s.model ? { model: s.model } : {}) })
      return option(s, el('span', '', title(s)), el('small', '', ...(losses.length ? tally(losses) : ['没有丢'])))
    }))
    group.setAttribute('role', 'group')
    group.setAttribute('aria-label', NAME[p])
    return [group]
  }), el('div', '', option(undefined, el('span', '', '清空，贴自己的内容'))))
  ;(list.querySelector('[aria-selected=true]') ?? list.querySelector('button')).focus()
}

const expanded = new Set()

function detail(p) {
  const notes = new Map()
  if (p.note) notes.set(p.note, [])
  for (const d of DIRECTIONS) {
    const n = p.matrix[d].note
    if (n) notes.set(n, [...(notes.get(n) ?? []), d.split('->').map((x) => NAME[x]).join(' → ')])
  }
  const td = el('td', '',
    el('div', 'detail',
      el('dl', '', ...Object.keys(NAME).flatMap((k) => [el('dt', '', NAME[k]), el('dd', '', p.fields[k] ? el('code', '', p.fields[k]) : '没有这个字段')])),
      el('div', '', ...[...notes].map(([n, where]) => el('p', '', ...(where.length ? [el('b', '', where.join('、'))] : []), note(n))))))
  td.colSpan = DIRECTIONS.length + 2
  return el('tr', 'more', td)
}

function matrix() {
  const q = $('#q').value.trim().toLowerCase()
  const lossy = $('#lossy').checked
  const rows = spec.params.filter((p) =>
    (!q || `${p.id} ${field(p.id).join(' ')} ${Object.values(p.fields).join(' ')}`.toLowerCase().includes(q)) &&
    (!lossy || Object.values(p.matrix).some((c) => c.action === 'dropped' || c.action === 'approximated')))
  $('#count').textContent = `${rows.length} / ${spec.params.length} 个字段`
  const table = $('table')
  for (const b of [...table.tBodies]) b.remove()
  table.append(...Object.keys(GROUPS).flatMap((g) => {
    const some = rows.filter((p) => p.group === g)
    if (!some.length) return []
    const th = el('th', '', el('span', '', GROUPS[g]))
    th.colSpan = DIRECTIONS.length + 2
    return [el('tbody', '', el('tr', 'group', th), ...some.flatMap((p) => {
      const [name, use] = field(p.id)
      const b = el('button', 'what', el('b', '', name), el('code', '', p.id))
      b.type = 'button'
      b.dataset.id = p.id
      b.setAttribute('aria-expanded', expanded.has(p.id))
      const tr = el('tr', '',
        el('td', '', b),
        el('td', 'use', use, ...(p.hard ? [el('em', '', '丢了会改变结果')] : [])),
        ...DIRECTIONS.map((d) => {
          const a = p.matrix[d].action
          const quiet = a === 'carried' || a === 'n/a'
          const td = el('td', a === 'n/a' ? 'na' : a, quiet ? MARK[a] : `${MARK[a]} ${ACTION[a]}`)
          if (quiet) td.setAttribute('aria-label', ACTION[a])
          return td
        }))
      return expanded.has(p.id) ? [tr, detail(p)] : [tr]
    }))]
  }))
  if (!rows.length) {
    const td = el('td', 'use', '没有匹配的字段，换个词试试')
    td.colSpan = DIRECTIONS.length + 2
    table.append(el('tbody', '', el('tr', '', td)))
  }
}

function showView(v) {
  for (const b of document.querySelectorAll('[data-view]')) {
    if (b.dataset.view === v) b.setAttribute('aria-current', 'page')
    else b.removeAttribute('aria-current')
    $(`#${b.dataset.view}`).hidden = b.dataset.view !== v
  }
}

const first = () => load(samples.find((s) => s.kind === get('kind')))
$('#mLead').textContent = `${spec.params.length} 个字段，六个转换方向。点开一行，看它在三种接口里怎么写、什么情况下会变。`
$('#legend').replaceChildren(...Object.keys(MARK).map((a) => el('span', a === 'n/a' ? 'na' : a, `${MARK[a]} ${ACTION[a]}`)))
$('thead').replaceChildren(el('tr', '', el('th', '', '字段'), el('th', 'use', '干什么用'), ...DIRECTIONS.map((d) => {
  const [from, to] = d.split('->')
  return el('th', '', el('span', '', NAME[from]), el('span', '', `→ ${NAME[to]}`))
})))
first()
matrix()
showView(location.hash === '#matrix' ? 'matrix' : 'convert')

for (const r of document.querySelectorAll('input[name=kind]')) r.onchange = first
for (const r of document.querySelectorAll('input[name=from], input[name=to]')) r.onchange = convert
$('#model').oninput = convert
$('#input').oninput = () => { sample = undefined; convert() }
$('#input').onscroll = () => { $('#ink').style.transform = `translate(${-$('#input').scrollLeft}px, ${-$('#input').scrollTop}px)` }
$('#input').onclick = () => {
  const at = $('#input').selectionStart
  const hit = items.filter((l) => l.side === 'input' && l.from <= at && l.to >= at).sort((a, b) => a.to - a.from - (b.to - b.from))[0]
  if (hit) point(hit.i, 'text')
}
$('#swap').onclick = () => {
  const [from, to] = [get('from'), get('to')]
  $('#input').value = $('#output').textContent
  set('from', to)
  set('to', from)
  sample = undefined
  $('#model').value = ''
  convert()
}
$('#copy').onclick = async () => {
  try { await navigator.clipboard.writeText($('#output').textContent); $('#copy').textContent = '已复制' } catch { $('#copy').textContent = '复制失败' }
  setTimeout(() => { $('#copy').textContent = '复制' }, 1500)
}
$('#sample').onclick = () => openMenu($('#sampleList').hidden)
$('#sampleBox').onkeydown = (e) => {
  if (e.key === 'Escape' && !$('#sampleList').hidden) { openMenu(false); $('#sample').focus() }
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
  e.preventDefault()
  if ($('#sampleList').hidden) return openMenu(true)
  const all = [...$('#sampleList').querySelectorAll('button')]
  all[(all.indexOf(document.activeElement) + (e.key === 'ArrowDown' ? 1 : -1) + all.length) % all.length].focus()
}
$('#sampleBox').addEventListener('focusout', (e) => { if (e.relatedTarget && !$('#sampleBox').contains(e.relatedTarget)) openMenu(false) })
document.addEventListener('pointerdown', (e) => { if (!$('#sampleBox').contains(e.target)) openMenu(false) })
for (const b of document.querySelectorAll('[data-view]')) {
  b.onclick = () => {
    const v = b.dataset.view
    history.replaceState(null, '', v === 'matrix' ? '#matrix' : location.pathname)
    showView(v)
  }
}
$('#q').oninput = $('#lossy').onchange = matrix
$('table').onclick = (e) => {
  const id = e.target.closest('tr:not(.more)')?.querySelector('[data-id]')?.dataset.id
  if (!id) return
  if (!expanded.delete(id)) expanded.add(id)
  matrix()
  $(`[data-id="${id}"]`).focus({ preventScroll: true })
}
for (const type of ['pointerover', 'focusin']) {
  $('#losses').addEventListener(type, (e) => {
    const b = e.target.closest('.loss')
    if (b) point(Number(b.dataset.i))
  })
}
$('#losses').onclick = (e) => {
  const l = items[e.target.closest('.loss')?.dataset.i]
  if (l?.line) $('.bench').scrollIntoView({ block: 'nearest' })
}
