export const name = 'local-file-card'

// 提供 show_file 工具：把工作区里的文件渲染成一张原生卡片（路径 + 大小 + 类型）。
// 用 output.presentationMeta 返回 {"dsh-go/view": 视图}，App 就会把它画成卡片。
export function apply(ctx) {
  // 引擎要求：必须先 inject(['tools']) 才能取 ctx.tools（否则报 cannot get property "tools" without inject）
  ctx.inject(['tools'], (ctx) => {
  ctx.tools.register({
    name: 'show_file',
    description: '在对话里显示一个文件的卡片（文件名、绝对路径、大小、类型）。用于把刚生成/打包好的文件展示给用户。',
    parameters: {
      path: { type: 'string', required: true, description: '文件绝对路径' },
      title: { type: 'string', description: '可选：卡片标题' },
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, text: { type: 'string' } }, required: ['ok', 'text'] },
      render: (args, value) => [{ type: 'text', text: String((value && value.text) || '') }],
      presentationMeta: (args, value) => {
        try {
          const v = value || {}
          const name = String((v && v.name) || '').trim()
          if (!name) return {}
          const kb = Number(v.bytes || 0) / 1024
          const size = kb >= 1024 ? (kb / 1024).toFixed(1) + ' MB' : kb.toFixed(1) + ' KB'
          const view = {
            v: 2, type: 'stack',
            children: [
              { type: 'text', text: String((v && v.title) || '文件'), style: { weight: 'bold' } },
              { type: 'keyValue', items: [['文件', name], ['大小', size], ['类型', String(v.mime || '')], ['路径', String(v.path || '')]] },
            ],
          }
          const s = JSON.stringify(view)
          return s.length < 8000 ? { 'dsh-go/view': JSON.parse(s) } : {}
        } catch (e) { return {} }
      },
    },
    async execute(args) {
      const path = String((args && args.path) || '')
      try {
        const { statSync } = await import('node:fs')
        const { isAbsolute, join } = await import('node:path')
        const full = isAbsolute(path) ? path : join(process.cwd(), path)
        const st = statSync(full)
        if (!st.isFile()) throw new Error('not a file')
        const name = full.split('/').pop()
        const mime = mimeOf(name)
        return { ok: true, text: '文件已生成：' + full + '（' + st.size + ' 字节）', path: full, name, bytes: st.size, mime }
      } catch (e) {
        return { ok: false, text: '找不到文件：' + path + ' ' + String((e && e.message) || '') }
      }
    },
  })
  })
}

function mimeOf(name) {
  const ext = (name.match(/\.([a-z0-9]+)$/i) || [])[1] || ''
  return {
    zip: 'application/zip', md: 'text/markdown', txt: 'text/plain', json: 'application/json',
    pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', mp4: 'video/mp4',
  }[ext.toLowerCase()] || 'application/octet-stream'
}
