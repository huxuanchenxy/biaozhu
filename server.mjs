/**
 * 生产/开发一体化服务器：静态文件 + MinIO 签名反向代理（零依赖，Node 内置模块）。
 *
 * 架构：浏览器 --(无签名, 同源)--> 本服务 --(SigV4 签名, 服务端时钟)--> MinIO
 *
 * 相比「浏览器签名 + 透明代理」的三大好处：
 *   1. 签名在服务端完成，浏览器时钟偏差不会再触发 RequestTimeTooSkewed；
 *      若服务端与 MinIO 仍有时差，读取 MinIO 响应 Date 头自动校正后重试一次。
 *   2. 签名请求由本服务直连 MinIO（Host=MinIO），不再依赖中间代理保留 Host/路径。
 *   3. 密钥只存在于服务端配置（.env，不带 VITE_ 前缀），不进入前端包。
 *
 * 用法（在 dist 目录下，即含 index.html/assets 的目录）：
 *   node server.mjs
 * 配置（读运行目录 .env / .env.production，或启动环境变量，环境变量优先）：
 *   SERVER_PORT / MINIO_ENDPOINT / MINIO_ACCESS_KEY / MINIO_SECRET_KEY / MINIO_BUCKET(或 VITE_MINIO_BUCKET) / DIST
 */
import http from 'node:http'
import crypto from 'node:crypto'
import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'

// 默认服务当前工作目录（即你运行 node server.mjs 时所在的 dist 目录）
const DIST = path.resolve(process.env.DIST || process.cwd())

/** 极简 .env 解析（KEY = VALUE，忽略注释/空行/包裹引号），不挑 VITE_ 前缀 */
function loadEnvFile(file) {
  const out = {}
  let text = ''
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return out
  }
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/)
    if (!m) continue
    let v = m[2].trim()
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
    out[m[1]] = v
  }
  return out
}
const fileEnv = {
  ...loadEnvFile(path.resolve(DIST, '.env')),
  ...loadEnvFile(path.resolve(DIST, '.env.production')),
}

// 监听端口：环境变量 PORT > .env 文件 SERVER_PORT > 默认 3344
const PORT = Number(process.env.PORT || fileEnv.SERVER_PORT || 3344)
// 监听地址：环境变量 HOST > .env 文件 SERVER_HOST > 默认 0.0.0.0（生产全接口）；开发由 scripts/dev.mjs 按 --network 参数传入收窄
const HOST = process.env.HOST || fileEnv.SERVER_HOST || '0.0.0.0'
// MinIO 配置：环境变量 > .env 文件（MINIO_* 优先，兼容旧的 VITE_MINIO_*）> 硬编码默认
const MINIO_ENDPOINT =
  process.env.MINIO_ENDPOINT || fileEnv.MINIO_ENDPOINT || fileEnv.VITE_MINIO_ENDPOINT || 'http://10.89.14.234:12001'
const MINIO_ACCESS_KEY =
  process.env.MINIO_ACCESS_KEY || fileEnv.MINIO_ACCESS_KEY || fileEnv.VITE_MINIO_ACCESS_KEY || ''
const MINIO_SECRET_KEY =
  process.env.MINIO_SECRET_KEY || fileEnv.MINIO_SECRET_KEY || fileEnv.VITE_MINIO_SECRET_KEY || ''
const BUCKET =
  process.env.MINIO_BUCKET || fileEnv.MINIO_BUCKET || fileEnv.VITE_MINIO_BUCKET || 'drivdernet_abc'
// 大文件上传：前端调用/api前缀（生成预签名 URL + 透传代理），预签名 URL 有效期（秒）
// 走本地代理而非 MinIO 直连，浏览器同源请求即可，MinIO 侧无需配置 CORS
const UPLOAD_API = process.env.VITE_UPLOAD_API || fileEnv.VITE_UPLOAD_API || '/upload-api'
const PRESIGN_EXPIRES = Number(process.env.UPLOAD_PRESIGN_EXPIRES || fileEnv.UPLOAD_PRESIGN_EXPIRES || 3600)
// 后端服务地址（生产把 /api/... 反代到它，保存 json 用）：环境变量 > .env > 默认
const API_TARGET =
  process.env.API_TARGET || fileEnv.API_TARGET || fileEnv.VITE_PROXY_TARGET || 'http://10.89.34.77:8080'
// 界面主题（背景配色）：环境变量 > .env 文件（dist/.env.production）> 默认 light。
// 不带 VITE_ 前缀故不编译进包，运行时注入 index.html；改完重启 node server.mjs 即切换，无需重新 build。
const APP_THEME = (process.env.APP_THEME || fileEnv.APP_THEME || 'light').trim() === 'dark' ? 'dark' : 'light'

/** 与 vite.config.ts 的 themeBootstrap 保持一致：首屏前给 <html> 打标并设定 color-scheme；localStorage 选择优先于 APP_THEME 默认 */
function themeBootstrap(theme) {
  const t = theme === 'dark' ? 'dark' : 'light'
  return (
    '<script>(function(){var K=\'app-theme\',cfg=' +
    JSON.stringify(t) +
    ';var t;try{t=localStorage.getItem(K)}catch(e){}if(t!==\'dark\'&&t!==\'light\')t=cfg;' +
    'var d=document.documentElement;d.classList.toggle(\'dark\',t===\'dark\');d.setAttribute(\'data-theme\',t);' +
    'var m=document.querySelector(\'meta[name="color-scheme"]\');if(!m){m=document.createElement(\'meta\');' +
    'm.setAttribute(\'name\',\'color-scheme\');document.head.appendChild(m)}' +
    'm.setAttribute(\'content\',t===\'dark\'?\'dark\':\'light only\');})();</' +
    'script>'
  )
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
}

/* ---------------- SigV4 签名（GET Object，空 query、空 body） ---------------- */
const REGION = 'us-east-1'
const SERVICE = 's3'
const EMPTY_SHA256 = crypto.createHash('sha256').update('').digest('hex')

function sha256hex(s) {
  return crypto.createHash('sha256').update(s).digest('hex')
}
function hmac(key, s) {
  return crypto.createHmac('sha256', key).update(s).digest()
}
/** 生成 ISO 基本格式时间戳：YYYYMMDDTHHMMSSZ */
function amzDateOf(date) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
}
/**
 * 把路径规范化为「严格编码」形式：先 decode 再按段 encodeURIComponent 并补上它不编码的 !'()*。
 * MinIO 计算 canonical URI 时会对路径做规范化（如把字面 '(' 变成 %28），
 * 若我们签名用的路径与它规范化后的不一致就会 SignatureDoesNotMatch。
 * 统一成严格编码后，「线上路径 == 签名 canonical == MinIO canonical」，三者一致。
 */
function strictEncodePath(p) {
  return p
    .split('/')
    .map((seg) => {
      let dec = seg
      try {
        dec = decodeURIComponent(seg)
      } catch {
        /* 保持原样 */
      }
      return encodeURIComponent(dec).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
    })
    .join('/')
}
/** 把 query 参数编成 SigV4 canonical query string（按字典序，RFC3986 严格编码） */
function canonicalQueryOf(params) {
  return [...params.entries()]
    .map(([k, v]) => [strictEncodeComponent(k), strictEncodeComponent(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&')
}
/** 计算 SigV4 Authorization 头 */
function buildAuth({ host, pathname, canonicalQuery, now, method = 'GET' }) {
  const amzDate = amzDateOf(now)
  const dateStamp = amzDate.slice(0, 8)
  const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${EMPTY_SHA256}\nx-amz-date:${amzDate}\n`
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date'
  const canonicalRequest = [method, pathname, canonicalQuery, canonicalHeaders, signedHeaders, EMPTY_SHA256].join('\n')
  const scope = `${dateStamp}/${REGION}/${SERVICE}/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonicalRequest)].join('\n')
  const kDate = hmac(`AWS4${MINIO_SECRET_KEY}`, dateStamp)
  const kRegion = hmac(kDate, REGION)
  const kService = hmac(kRegion, SERVICE)
  const kSigning = hmac(kService, 'aws4_request')
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex')
  return {
    authorization: `AWS4-HMAC-SHA256 Credential=${MINIO_ACCESS_KEY}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    amzDate,
  }
}

/* ---------------- SigV4 预签名（浏览器分片上传：Uppy signRequest 用） ---------------- */
/**
 * 为一次 S3 操作生成预签名 URL，指向本地透传代理（同源），而非 MinIO 直连。
 * 密钥只在服务端；签名时 host 用 MinIO，代理转发时保留该 host 即可通过校验，
 * 浏览器无需直连 MinIO，故 MinIO 侧无需配置 CORS。
 *
 * Uppy @uppy/aws-s3 的 signRequest 会为 6 种操作调用本函数：
 *   PUT{key}                     -> PutObject
 *   POST{key}                    -> CreateMultipartUpload（query: uploads）
 *   PUT{key,uploadId,partNumber} -> UploadPart
 *   GET{key,uploadId}            -> ListParts
 *   POST{key,uploadId}           -> CompleteMultipartUpload
 *   DELETE{key,uploadId}         -> AbortMultipartUpload
 */
function presignS3Operation({ method, key, uploadId, partNumber }) {
  if (!MINIO_ACCESS_KEY || !MINIO_SECRET_KEY) {
    throw new Error('server.mjs 未配置 MinIO 密钥（MINIO_ACCESS_KEY / MINIO_SECRET_KEY）')
  }
  const objectKey = String(key || '').replace(/^\/+/, '')
  if (!objectKey) throw new Error('对象 key 为空')
  const pathname = strictEncodePath(`/${BUCKET}/${objectKey}`)
  const target = new URL(MINIO_ENDPOINT)
  const host = target.host

  const amzDate = amzDateOf(new Date())
  const dateStamp = amzDate.slice(0, 8)
  const scope = `${dateStamp}/${REGION}/${SERVICE}/aws4_request`
  const params = new URLSearchParams()
  params.set('X-Amz-Algorithm', 'AWS4-HMAC-SHA256')
  params.set('X-Amz-Credential', `${MINIO_ACCESS_KEY}/${scope}`)
  params.set('X-Amz-Date', amzDate)
  params.set('X-Amz-Expires', String(PRESIGN_EXPIRES))
  params.set('X-Amz-SignedHeaders', 'host')
  if (method === 'POST' && !uploadId) params.set('uploads', '')
  if (uploadId) params.set('uploadId', String(uploadId))
  if (partNumber !== undefined && partNumber !== null) params.set('partNumber', String(partNumber))

  // 只签 host；payload 用 UNSIGNED-PAYLOAD（S3/MinIO 对预签名 URL 的标准做法）
  const canonicalRequest = [
    method,
    pathname,
    canonicalQueryOf(params),
    `host:${host}\n`,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n')
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonicalRequest)].join('\n')
  const kDate = hmac(`AWS4${MINIO_SECRET_KEY}`, dateStamp)
  const kRegion = hmac(kDate, REGION)
  const kService = hmac(kRegion, SERVICE)
  const kSigning = hmac(kService, 'aws4_request')
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex')
  params.set('X-Amz-Signature', signature)

  return `${UPLOAD_API}/s3${pathname}?${canonicalQueryOf(params)}`
}

/** 以服务端时钟（+offsetMs 校正）签名并向 MinIO 发起请求，返回上游响应 */
function signedRequest(method, pathname, offsetMs, query = '') {
  return new Promise((resolve, reject) => {
    const target = new URL(MINIO_ENDPOINT)
    const host = target.host
    const { authorization, amzDate } = buildAuth({
      host,
      pathname,
      canonicalQuery: query.startsWith('?') ? query.slice(1) : query,
      now: new Date(Date.now() + offsetMs),
      method,
    })
    const req = http.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === 'https:' ? 443 : 80),
        method,
        path: query ? `${pathname}${query}` : pathname,
        headers: {
          host,
          'x-amz-date': amzDate,
          'x-amz-content-sha256': EMPTY_SHA256,
          authorization,
        },
      },
      resolve,
    )
    req.on('error', reject)
    req.end()
  })
}
/** 签名的 GET（列目录、ListParts 等） */
function signedGet(pathname, offsetMs, query = '') {
  return signedRequest('GET', pathname, offsetMs, query)
}
function readBody(res) {
  return new Promise((resolve) => {
    const chunks = []
    res.on('data', (c) => chunks.push(c))
    res.on('end', () => resolve(Buffer.concat(chunks)))
    res.on('error', () => resolve(Buffer.alloc(0)))
  })
}
function pipeUpstream(upstream, res) {
  res.writeHead(upstream.statusCode || 502, {
    ...upstream.headers,
    'Access-Control-Allow-Origin': '*',
  })
  upstream.pipe(res)
}

/** 把 /<bucket>/... 请求签名后转发 MinIO；遇时钟偏差自动校正重试一次 */
async function proxyToMinio(req, res) {
  const pathname = strictEncodePath((req.url || '/').split('?')[0])
  if (!MINIO_ACCESS_KEY || !MINIO_SECRET_KEY) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('server.mjs 未配置 MinIO 密钥（MINIO_ACCESS_KEY / MINIO_SECRET_KEY）')
    return
  }
  let upstream
  try {
    upstream = await signedGet(pathname, 0)
  } catch (e) {
    res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end(`MinIO 连接失败：${e.message}`)
    return
  }
  // 时钟偏差：读 MinIO 的 Date 头算出偏移，用校正后的时间重签一次
  if (upstream.statusCode === 403) {
    const body = await readBody(upstream)
    if (/RequestTimeTooSkewed/.test(body.toString('utf8'))) {
      const serverTime = Date.parse(upstream.headers.date || '')
      const offset = Number.isNaN(serverTime) ? 0 : serverTime - Date.now()
      try {
        upstream = await signedGet(pathname, offset)
      } catch (e) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end(`MinIO 连接失败：${e.message}`)
        return
      }
      pipeUpstream(upstream, res)
      return
    }
    res.writeHead(403, { ...upstream.headers, 'Access-Control-Allow-Origin': '*' })
    res.end(body)
    return
  }
  pipeUpstream(upstream, res)
}

/* ---------------- 大文件上传：预签名接口 + 透传代理 ---------------- */
/** POST /upload-api/presign：接收 Uppy signRequest 的操作描述，返回预签名 URL */
async function handlePresign(req, res) {
  try {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    let body = {}
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    } catch {
      sendJson(res, 400, { error: '请求体必须是合法 JSON' })
      return
    }
    const { method, key, uploadId, partNumber } = body
    if (!['PUT', 'POST', 'GET', 'DELETE'].includes(method)) {
      sendJson(res, 400, { error: `不支持的签名方法：${method}` })
      return
    }
    const url = presignS3Operation({ method, key, uploadId, partNumber })
    // Uppy 期望 { url }；不返回 headers（只签了 host，避免浏览器无法设置自定义头）
    sendJson(res, 200, { url })
  } catch (e) {
    sendJson(res, 500, { error: `生成预签名 URL 失败：${e.message}` })
  }
}

/**
 * 把 /<upload-api>/s3/<bucket>/<key>?<预签名参数> 透传到 MinIO。
 * URL 已含 X-Amz-Signature，服务端不重新签名；只需把 host 头改回 MinIO host，
 * 使 MinIO 校验签名时看到的 host 与签名时一致。body 用 pipe 流式转发，支持 2G+ 文件。
 */
function proxyPresignedToMinio(req, res, urlPath) {
  const s3Path = urlPath.slice(`${UPLOAD_API}/s3`.length) || '/'
  const qIndex = (req.url || '').indexOf('?')
  const query = qIndex >= 0 ? req.url.slice(qIndex) : ''
  const target = new URL(MINIO_ENDPOINT)
  const headers = { host: target.host }
  // 预签名只签了 host，其余头不参与签名；只透传与 body 相关的头
  for (const name of ['content-type', 'content-length']) {
    if (req.headers[name]) headers[name] = req.headers[name]
  }
  const upstreamReq = http.request(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: `${s3Path}${query}`,
      headers,
    },
    (upstream) => {
      // 保留 MinIO 原始响应（CompleteMultipart/ListParts 依赖 XML 响应体）
      res.writeHead(upstream.statusCode || 502, {
        ...upstream.headers,
        'Access-Control-Allow-Origin': '*',
      })
      upstream.pipe(res)
    },
  )
  upstreamReq.on('error', (e) => {
    if (!res.headersSent) {
      res.writeHead(502, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
      })
    }
    res.end(JSON.stringify({ error: `MinIO 上传代理失败：${e.message}` }))
  })
  req.pipe(upstreamReq)
}

/* ---------------- CAD 标注：列目录接口 ---------------- */
/** 单段路径的严格编码（与 strictEncodePath 同规则，供签名与请求 URL 共用） */
function strictEncodeComponent(seg) {
  return encodeURIComponent(seg).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())
}
function sendJson(res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
  })
  res.end(body)
}
/** 从 ListObjectsV2 的 XML 响应里抽 <Key>（encoding-type=url 时需 decode）、判截断、取续传 token */
function parseListXml(xml) {
  const keys = []
  for (const m of xml.matchAll(/<Key>([^<]*)<\/Key>/g)) {
    let k = m[1]
    try {
      k = decodeURIComponent(k)
    } catch {
      /* 保持原样 */
    }
    keys.push(k)
  }
  const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml)
  const token = xml.match(/<NextContinuationToken>([^<]*)<\/NextContinuationToken>/)?.[1] || ''
  return { keys, truncated, token }
}
/** GET /cad-api/list?prefix=<桶内前缀>：签名调 ListObjectsV2 并自动翻页，返回 { objects } */
async function handleList(req, res, url) {
  let prefix = url.searchParams.get('prefix') || ''
  // ListObjectsV2 的 prefix 相对桶内根，需去掉前端传来的桶名前缀段（<bucket>/）
  if (prefix === BUCKET) prefix = ''
  else if (prefix.startsWith(`${BUCKET}/`)) prefix = prefix.slice(BUCKET.length + 1)
  if (!MINIO_ACCESS_KEY || !MINIO_SECRET_KEY) {
    sendJson(res, 500, { error: 'server.mjs 未配置 MinIO 密钥（MINIO_ACCESS_KEY / MINIO_SECRET_KEY）' })
    return
  }
  const pathname = strictEncodePath(`/${BUCKET}`)
  const objects = []
  let token = ''
  for (let page = 0; page < 20; page += 1) {
    const params = new URLSearchParams({
      'list-type': '2',
      'encoding-type': 'url',
      'max-keys': '1000',
      prefix,
    })
    if (token) params.set('continuation-token', token)
    const query = `?${canonicalQueryOf(params)}`
    let upstream
    try {
      upstream = await signedGet(pathname, 0, query)
    } catch (e) {
      sendJson(res, 502, { error: `MinIO 连接失败：${e.message}` })
      return
    }
    const body = (await readBody(upstream)).toString('utf8')
    if (upstream.statusCode !== 200) {
      sendJson(res, 502, { error: `列目录失败 HTTP ${upstream.statusCode}`, detail: body.slice(0, 800) })
      return
    }
    const parsed = parseListXml(body)
    objects.push(...parsed.keys)
    if (!parsed.truncated || !parsed.token) break
    token = parsed.token
  }
  sendJson(res, 200, { objects })
}

/* ---------------- 查询未完成的分片上传（临时文件） ---------------- */
/**
 * 对象浏览器（ListObjectsV2）只能列已完成的对象，看不到上传到一半的临时分片。
 * 必须用 ListMultipartUploads（GET /?uploads）才能列出来，再用 ListParts 统计每个会话已传了多少。
 */
function parseIncompleteXml(xml) {
  const uploads = []
  for (const m of xml.matchAll(/<Upload>([\s\S]*?)<\/Upload>/g)) {
    const block = m[1]
    const pick = (tag) => block.match(new RegExp(`<${tag}>([^<]*)<\/${tag}>`))?.[1] || ''
    let key = pick('Key')
    try {
      key = decodeURIComponent(key)
    } catch {
      /* 保持原样 */
    }
    uploads.push({ key, uploadId: pick('UploadId'), initiated: pick('Initiated') })
  }
  const truncated = /<IsTruncated>\s*true\s*<\/IsTruncated>/i.test(xml)
  const nextKey = xml.match(/<NextKeyMarker>([^<]*)<\/NextKeyMarker>/)?.[1] || ''
  const nextId = xml.match(/<NextUploadIdMarker>([^<]*)<\/NextUploadIdMarker>/)?.[1] || ''
  return { uploads, truncated, nextKey, nextId }
}

/** 统计某个 uploadId 已传的分片数与总字节数（ListParts，默认最多 1000 片） */
async function partsSummary(objectKey, uploadId) {
  const pathname = strictEncodePath(`/${BUCKET}/${objectKey}`)
  const params = new URLSearchParams({ uploadId, 'encoding-type': 'url' })
  const query = `?${canonicalQueryOf(params)}`
  const upstream = await signedGet(pathname, 0, query)
  const xml = (await readBody(upstream)).toString('utf8')
  if (upstream.statusCode !== 200) return { parts: null, bytes: null, error: `HTTP ${upstream.statusCode}` }
  const sizes = [...xml.matchAll(/<Size>(\d+)<\/Size>/g)].map((m) => Number(m[1]))
  return { parts: sizes.length, bytes: sizes.reduce((a, b) => a + b, 0) }
}

/**
 * GET /upload-api/incomplete?prefix=<桶内前缀>：列出未完成的上传及其已传大小。
 * 返回 { bucket, count, uploads: [{ key, uploadId, initiated, parts, bytes, mb }] }
 */
async function handleIncomplete(req, res, url) {
  let prefix = url.searchParams.get('prefix') || ''
  if (prefix === BUCKET) prefix = ''
  else if (prefix.startsWith(`${BUCKET}/`)) prefix = prefix.slice(BUCKET.length + 1)
  if (!MINIO_ACCESS_KEY || !MINIO_SECRET_KEY) {
    sendJson(res, 500, { error: 'server.mjs 未配置 MinIO 密钥（MINIO_ACCESS_KEY / MINIO_SECRET_KEY）' })
    return
  }
  const pathname = strictEncodePath(`/${BUCKET}`)
  const uploads = []
  let keyMarker = ''
  let uploadIdMarker = ''
  for (let page = 0; page < 20; page += 1) {
    const params = new URLSearchParams({ 'encoding-type': 'url', 'max-uploads': '1000', prefix })
    params.set('uploads', '')
    if (keyMarker) params.set('key-marker', keyMarker)
    if (uploadIdMarker) params.set('upload-id-marker', uploadIdMarker)
    const query = `?${canonicalQueryOf(params)}`
    let upstream
    try {
      upstream = await signedGet(pathname, 0, query)
    } catch (e) {
      sendJson(res, 502, { error: `MinIO 连接失败：${e.message}` })
      return
    }
    const xml = (await readBody(upstream)).toString('utf8')
    if (upstream.statusCode !== 200) {
      sendJson(res, 502, { error: `列未完成上传失败 HTTP ${upstream.statusCode}`, detail: xml.slice(0, 800) })
      return
    }
    const parsed = parseIncompleteXml(xml)
    for (const u of parsed.uploads) {
      let summary = { parts: null, bytes: null }
      try {
        summary = await partsSummary(u.key, u.uploadId)
      } catch (e) {
        summary.error = e.message
      }
      uploads.push({
        ...u,
        ...summary,
        mb: summary.bytes == null ? null : Math.round((summary.bytes / 1048576) * 100) / 100,
      })
    }
    if (!parsed.truncated || (!parsed.nextKey && !parsed.nextId)) break
    keyMarker = parsed.nextKey
    uploadIdMarker = parsed.nextId
  }
  sendJson(res, 200, { bucket: BUCKET, count: uploads.length, uploads })
}

/**
 * POST /upload-api/incomplete/abort：按 key + uploadId 精确中止分片上传。
 * 只接受明确传入的会话，不做前缀/模糊匹配，避免误删他人正在上传的任务。
 * body: { uploads: [{ key, uploadId }] } 或 { key, uploadId }
 */
async function handleAbortIncomplete(req, res) {
  try {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    let body = {}
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
    } catch {
      sendJson(res, 400, { error: '请求体必须是合法 JSON' })
      return
    }
    const list = Array.isArray(body.uploads)
      ? body.uploads
      : body.key && body.uploadId ? [{ key: body.key, uploadId: body.uploadId }] : []
    if (!list.length) {
      sendJson(res, 400, { error: '缺少 uploads 数组或 key + uploadId' })
      return
    }
    if (list.length > 100) {
      sendJson(res, 400, { error: '单次最多清理 100 个上传会话' })
      return
    }
    if (!MINIO_ACCESS_KEY || !MINIO_SECRET_KEY) {
      sendJson(res, 500, { error: 'server.mjs 未配置 MinIO 密钥（MINIO_ACCESS_KEY / MINIO_SECRET_KEY）' })
      return
    }
    console.log(`[abort] 收到清理请求，会话数=${list.length}`)
    const results = []
    for (const item of list) {
      const key = String(item?.key || '').replace(/^\/+/, '')
      const uploadId = String(item?.uploadId || '')
      const entry = { key, uploadId, ok: false }
      console.log(`[abort] 开始 DELETE ${key} | ${uploadId}`)
      if (!key || !uploadId) {
        entry.error = 'key 或 uploadId 为空'
        results.push(entry)
        continue
      }
      try {
        const pathname = strictEncodePath(`/${BUCKET}/${key}`)
        const params = new URLSearchParams({ uploadId })
        const upstream = await signedRequest('DELETE', pathname, 0, `?${canonicalQueryOf(params)}`)
        const text = (await readBody(upstream)).toString('utf8')
        entry.status = upstream.statusCode
        entry.ok = upstream.statusCode === 204
        console.log(`[abort] MinIO 响应 ${key} -> HTTP ${entry.status}`)
        if (!entry.ok) entry.error = text.slice(0, 300)
      } catch (e) {
        entry.error = e.message
      }
      results.push(entry)
    }
    sendJson(res, 200, {
      total: results.length,
      succeeded: results.filter((r) => r.ok).length,
      results,
    })
  } catch (e) {
    sendJson(res, 500, { error: `中止上传失败：${e.message}` })
  }
}

/** 普通反向代理：把 /api/... 透传到后端（保存 json 的 uploadOverwrite 走这里），不改路径 */
function proxyToApi(req, res) {
  const target = new URL(API_TARGET)
  const headers = { ...req.headers, host: target.host }
  const proxyReq = http.request(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path: req.url,
      headers,
    },
    (up) => {
      res.writeHead(up.statusCode || 502, up.headers)
      up.pipe(res)
    },
  )
  proxyReq.on('error', (e) => {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end(`后端代理错误：${e.message}`)
  })
  req.pipe(proxyReq)
}

/* ---------------- 静态文件服务 ---------------- */
/** 静态文件服务；找不到时回退 index.html（hash 路由 SPA） */
function sendStatic(res, urlPath) {
  const root = path.resolve(DIST)
  let filePath = path.join(root, decodeURIComponent(urlPath))
  // 防目录穿越
  if (!path.resolve(filePath).startsWith(root)) {
    res.writeHead(403).end('forbidden')
    return
  }
  let st = existsSync(filePath) ? statSync(filePath) : null
  if (st && st.isDirectory()) {
    filePath = path.join(filePath, 'index.html')
    st = existsSync(filePath) ? statSync(filePath) : null
  }
  if (!st) {
    filePath = path.join(root, 'index.html')
    st = existsSync(filePath) ? statSync(filePath) : null
  }
  if (!st) {
    res.writeHead(404).end('not found')
    return
  }
  const ext = path.extname(filePath).toLowerCase()
  // index.html：运行时把主题占位符替换为引导脚本（其余静态文件原样流式输出）
  if (ext === '.html' && path.basename(filePath).toLowerCase() === 'index.html') {
    let html
    try {
      html = readFileSync(filePath, 'utf8')
    } catch {
      res.writeHead(500).end('read index.html failed')
      return
    }
    if (html.includes('<!--APP_THEME_BOOTSTRAP-->')) {
      html = html.replace('<!--APP_THEME_BOOTSTRAP-->', themeBootstrap(APP_THEME))
    } else if (/<\/head>/i.test(html)) {
      // 兼容：若 build 过程删除了占位符注释，退而求其次插到 </head> 前（仍在首屏前执行）
      html = html.replace(/<\/head>/i, themeBootstrap(APP_THEME) + '</head>')
    }
    const buf = Buffer.from(html, 'utf8')
    res.writeHead(200, { 'Content-Type': MIME['.html'], 'Content-Length': buf.length })
    res.end(buf)
    return
  }
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': st.size,
  })
  createReadStream(filePath).pipe(res)
}

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0]
  // 大文件上传：预签名 URL + 预签名请求透传（浏览器同源，密钥不进前端）
  if (urlPath === `${UPLOAD_API}/presign`) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST,OPTIONS',
        'Access-Control-Allow-Headers': '*',
      })
      res.end()
      return
    }
    if (req.method === 'POST') {
      handlePresign(req, res)
      return
    }
  }
  // 查询上传到一半的临时分片（对象浏览器看不到，必须走 ListMultipartUploads）
  if (urlPath === `${UPLOAD_API}/incomplete` && req.method === 'GET') {
    handleIncomplete(req, res, new URL(req.url, 'http://localhost')).catch((e) =>
      sendJson(res, 500, { error: `查询未完成上传失败：${e.message}` }),
    )
    return
  }
  // 精确中止指定分片上传（按 key + uploadId，不做模糊匹配）
  if (urlPath === `${UPLOAD_API}/incomplete/abort` && req.method === 'POST') {
    handleAbortIncomplete(req, res)
    return
  }
  if (urlPath.startsWith(`${UPLOAD_API}/s3/`)) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'PUT,POST,GET,DELETE,OPTIONS',
        'Access-Control-Allow-Headers': '*',
        'Access-Control-Max-Age': '86400',
      })
      res.end()
      return
    }
    proxyPresignedToMinio(req, res, urlPath)
    return
  }
  // CAD 标注页的列目录接口（服务端签名，前端不接触密钥）
  if (urlPath === '/cad-api/list' && req.method === 'GET') {
    handleList(req, res, new URL(req.url, 'http://localhost')).catch((e) =>
      sendJson(res, 500, { error: `列目录失败：${e.message}` }),
    )
    return
  }
  // 后端接口（保存 json 等）：普通反代，不签名
  if (urlPath === '/api' || urlPath.startsWith('/api/')) {
    proxyToApi(req, res)
    return
  }
  const isMinioRoute = urlPath === `/${BUCKET}` || urlPath.startsWith(`/${BUCKET}/`)
  if (isMinioRoute && req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET,HEAD,OPTIONS',
      'Access-Control-Allow-Headers': '*',
    })
    res.end()
    return
  }
  if (isMinioRoute) {
    proxyToMinio(req, res)
  } else if (urlPath === UPLOAD_API || urlPath.startsWith(`${UPLOAD_API}/`)) {
    // 未知上传接口不回退到 index.html，否则前端 res.json() 会拿到 HTML 报语法错
    sendJson(res, 404, { error: `未知上传接口：${urlPath}（请确认 server.mjs 已重启）` })
  } else {
    sendStatic(res, urlPath)
  }
})

server.listen(PORT, HOST, () => {
  console.log(`[server] 静态目录: ${DIST}`)
  console.log(`[server] 监听端口: ${PORT}（绑定 ${HOST}）`)
  console.log(`[server] 界面主题 APP_THEME: ${APP_THEME}（改 dist/.env.production 后重启即切换，无需 build）`)
  console.log(`[server] 代理 /${BUCKET}/* -> ${MINIO_ENDPOINT}（服务端 SigV4 签名，时钟自动校正）`)
  console.log(`[server] 列目录 /cad-api/list?prefix=... -> ${MINIO_ENDPOINT}（ListObjectsV2）`)
  console.log(`[server] 大文件上传 ${UPLOAD_API}/presign 预签名 + ${UPLOAD_API}/s3/* 透传（分片直传，密钥不进前端）`)
  console.log(`[server] 查临时分片 ${UPLOAD_API}/incomplete?prefix=... -> ${MINIO_ENDPOINT}（ListMultipartUploads）`)
  console.log(`[server] 清理临时分片 POST ${UPLOAD_API}/incomplete/abort（按 key + uploadId 精确中止）`)
  console.log(`[server] 代理 /api/* -> ${API_TARGET}（普通反代，保存 json）`)
})
