<script setup lang="ts">
/**
 * 大文件上传组件（分片直传 MinIO）
 *
 * 控件：Uppy 6（@uppy/core + @uppy/dashboard + @uppy/aws-s3）
 *   - Dashboard 自带：拖拽/选择、总进度+单文件进度、暂停/继续/取消、失败重试
 *   - AwsS3 的 signRequest 模式：浏览器把每个分片直接 PUT 到 MinIO 兼容接口，
 *     签名由本地 server.mjs 提供，密钥始终留在服务端（.env 的 MINIO_* 不带 VITE_ 前缀）
 *
 * 链路：浏览器 -> <VITE_UPLOAD_ORIGIN><VITE_UPLOAD_API>/presign（拿预签名 URL，默认 /other）
 *            -> <VITE_UPLOAD_ORIGIN><VITE_UPLOAD_API>/s3/<bucket>/<key>?签名（Flask 后端流式透传到 MinIO）
 * VITE_UPLOAD_ORIGIN（如 http://127.0.0.1:5000）为直连 Flask 后端基址（需后端开 CORS）；
 * 后端是 lichtblick-server 的 Flask 服务，已脱离 server.mjs；
 * MinIO 侧无需配 CORS，2G+ 文件不整文件入内存。
 */
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import Uppy from '@uppy/core'
import Dashboard from '@uppy/dashboard'
import AwsS3 from '@uppy/aws-s3'

import '@uppy/core/css/style.min.css'
import '@uppy/dashboard/css/style.min.css'

// 直连后端基址：拼到所有上传请求前
const UPLOAD_ORIGIN = (import.meta.env.VITE_UPLOAD_ORIGIN || '').replace(/\/$/, '')
const UPLOAD_API = `${UPLOAD_ORIGIN}${(import.meta.env.VITE_UPLOAD_API || '/other').replace(/\/$/, '')}`
// 上传落地桶名：从后端预签名 URL 解析，前端零配置（桶名以 [UPLOAD_MINIO] 为唯一来源）
let uploadBucket = ''
const DEFAULT_PREFIX = import.meta.env.VITE_UPLOAD_PREFIX || 'uploads'
// S3/MinIO 要求单分片 >= 5MiB、最多 10000 片；2G 文件按 64MiB 约 32 片
const CHUNK_MB = Math.max(5, Number(import.meta.env.VITE_UPLOAD_CHUNK_SIZE_MB) || 64)
// 超过 100MiB 才走分片；小文件单次 PUT 更省请求开销
const MULTIPART_THRESHOLD = 100 * 1024 * 1024

const prefixInput = ref(DEFAULT_PREFIX)
const dashboardHost = ref<HTMLElement | null>(null)
const lastResult = ref('')
const errorMsg = ref('')
let uppy: Uppy | null = null

interface OrphanUpload {
  key: string
  uploadId: string
  initiated: string
  parts: number | null
  bytes: number | null
  mb: number | null
  error?: string
}
const orphans = ref<OrphanUpload[]>([])
const loadingOrphans = ref(false)
const aborting = ref(false)

/* ---- 未完成会话的跨刷新跟踪：刷新/关闭时不给 MinIO 留孤儿分片 ---- */
const SESSION_STORE_KEY = 'large-upload-active-sessions'
const ABORT_ENDPOINT = `${UPLOAD_API}/incomplete/abort`
interface StoredSession {
  key: string
  uploadId: string
}
function loadSessions(): StoredSession[] {
  try {
    const raw = sessionStorage.getItem(SESSION_STORE_KEY)
    return raw ? (JSON.parse(raw) as StoredSession[]) : []
  } catch {
    return []
  }
}
function saveSessions(list: StoredSession[]) {
  try {
    sessionStorage.setItem(SESSION_STORE_KEY, JSON.stringify(list))
  } catch {
    /* 隐私模式下 sessionStorage 可能不可用，静默忽略 */
  }
}
function rememberSession(key: string, uploadId: string) {
  const list = loadSessions()
  if (list.some((s) => s.uploadId === uploadId)) return
  list.push({ key, uploadId })
  saveSessions(list)
}
/** 按 key 清除（Complete 成功时用；key 带时间戳，每次上传唯一） */
function forgetSessionByKey(key: string) {
  saveSessions(loadSessions().filter((s) => s.key !== key))
}

/**
 * 用 sendBeacon 静默清理（fire-and-forget，不占用常规 fetch 连接池）。
 * 点 × 时上传中的大量分片 XHR 会占满 Chrome 同域连接（HTTP/1.1 每域约 6 条），
 * 此时再发 fetch 会排队 pending，因此改用 beacon 兜底，避免误报"超时"。
 *
 * 关键：sendBeacon 不保证送达，所以这里【不清除】sessionStorage 登记。
 * 登记只由 upload-success（上传成功）与 cleanupLeftoverSessions（下次进页面兜底）清除，
 * 确保 beacon 在刷新瞬间丢失时，仍有 pagehide / onMounted 两道兜底可以补清。
 */
function beaconCleanup(onlyKey?: string) {
  const all = loadSessions()
  const list = onlyKey ? all.filter((s) => s.key === onlyKey) : all
  if (!list.length) return
  const payload = JSON.stringify({ uploads: list.map((s) => ({ key: s.key, uploadId: s.uploadId })) })
  navigator.sendBeacon?.(ABORT_ENDPOINT, new Blob([payload], { type: 'application/json' }))
}

/** pagehide 监听器：无参包装，避免把 Event 当成 onlyKey 传进去 */
function onPageHide() {
  beaconCleanup()
}

/** 新页面加载时清掉上次遗留的会话（覆盖 sendBeacon 失败 / 崩溃 / 强关标签页） */
async function cleanupLeftoverSessions() {
  const list = loadSessions()
  if (!list.length) return
  try {
    const res = await fetch(ABORT_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ uploads: list.map((s) => ({ key: s.key, uploadId: s.uploadId })) }),
    })
    if (res.ok && (res.headers.get('content-type') || '').includes('application/json')) {
      const data = (await res.json()) as { succeeded?: number }
      if (data.succeeded && data.succeeded > 0) ElMessage.info(`已自动清理 ${data.succeeded} 个未完成的临时上传`)
    }
  } catch {
    /* 静默：服务端生命周期规则是最后兜底 */
  } finally {
    saveSessions([])
  }
}

/** 生成对象 key：<前缀>/<时间戳>-<文件名>；文件名只取末段，避免把本地目录带进 MinIO */
function makeObjectKey(file: { name: string }): string {
  const prefix = prefixInput.value.trim().replace(/^\/+|\/+$/g, '')
  const name = file.name.replace(/\\/g, '/').split('/').pop() || file.name
  const leaf = `${Date.now()}-${name}`
  return prefix ? `${prefix}/${leaf}` : leaf
}

/** 列出当前前缀下未完成的分片上传（ListObjectsV2 看不到，必须走 ListMultipartUploads） */
async function loadOrphans() {
  loadingOrphans.value = true
  try {
    const prefix = prefixInput.value.trim().replace(/^\/+|\/+$/g, '')
    const query = prefix ? `?prefix=${encodeURIComponent(prefix)}/` : ''
    const res = await fetch(`${UPLOAD_API}/incomplete${query}`)
    if (!res.ok) {
      const detail = await res.text()
      throw new Error(`查询失败（HTTP ${res.status}）：${detail.slice(0, 200)}`)
    }
    if (!(res.headers.get('content-type') || '').includes('application/json')) {
      throw new Error('签名服务尚未重启，请重启 npm run dev 后刷新页面')
    }
    const data = (await res.json()) as { uploads?: OrphanUpload[] }
    orphans.value = data.uploads || []
  } catch (e: any) {
    ElMessage.error(e?.message || String(e))
  } finally {
    loadingOrphans.value = false
  }
}

function formatTime(iso: string): string {
  if (!iso) return '-'
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString('zh-CN', { hour12: false })
}

/** 确认后精确中止；单条与全部复用同一逻辑，服务端只认 key + uploadId */
async function abortOrphans(items: OrphanUpload[]) {
  if (!items.length) return
  const label = items.length === 1 ? `对象 ${items[0].key}` : `${items.length} 个上传会话`
  try {
    await ElMessageBox.confirm(
      `确认清理 ${label}？已上传的分片会被丢弃且不可恢复。`,
      '清理临时分片',
      { type: 'warning', confirmButtonText: '清理', cancelButtonText: '取消' },
    )
  } catch {
    return
  }
  aborting.value = true
  try {
    const res = await fetch(`${UPLOAD_API}/incomplete/abort`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ uploads: items.map((i) => ({ key: i.key, uploadId: i.uploadId })) }),
    })
    if (!(res.headers.get('content-type') || '').includes('application/json')) {
      throw new Error('签名服务尚未重启，请重启 npm run dev 后重试')
    }
    const data = (await res.json()) as { succeeded?: number; total?: number; error?: string }
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`)
    const ok = data.succeeded ?? 0
    const fail = (data.total ?? items.length) - ok
    if (fail > 0) ElMessage.warning(`已清理 ${ok} 个，失败 ${fail} 个`)
    else ElMessage.success(`已清理 ${ok} 个临时上传`)
    await loadOrphans()
  } catch (e: any) {
    ElMessage.error(e?.message || String(e))
  } finally {
    aborting.value = false
  }
}

onMounted(() => {
  if (!dashboardHost.value) return

  uppy = new Uppy({
    // 由用户点击 Dashboard 的「开始上传」触发；不设 maxFileSize，支持 2G+ 文件
    autoProceed: false,
    allowMultipleUploadBatches: true,
  })

  uppy.use(Dashboard, {
    target: dashboardHost.value,
    inline: true,
    hideProgressDetails: false,
    proudlyDisplayPoweredByUppy: false,
    note: '支持 2G+ 大文件：自动分片、并发上传、进度显示、暂停/续传',
    locale: {
      strings: {
        dropPasteFiles: '拖拽文件到这里，或 %{browse}',
        browse: '选择文件',
        uploadFiles: '开始上传',
        pauseUpload: '暂停',
        resumeUpload: '继续',
        cancelUpload: '取消',
        removeFile: '移除',
        complete: '上传完成',
        uploading: '上传中',
        uploadFailed: '上传失败',
      },
    } as any,
  })

  // 文件加入时就确定 object key 并写入 meta：上传成功后用它显示路径，
  // 不依赖 Uppy 回调里的 response.body.key（那里可能只是原始文件名）
  uppy.on('file-added', (file) => {
    uppy?.setFileMeta(file.id, { objectKey: makeObjectKey(file) })
  })

  uppy.use(AwsS3, {
    shouldUseMultipart: (file) => (file.size ?? 0) > MULTIPART_THRESHOLD,
    getChunkSize: () => CHUNK_MB * 1024 * 1024,
    generateObjectKey: (file) => (file.meta.objectKey as string) || makeObjectKey(file),
    // 浏览器对同域的并发连接限制通常约 6，留一格给签名请求
    limit: 4,
    /**
     * 服务端预签名：6 种 S3 操作（PutObject / CreateMultipart / UploadPart /
     * ListParts / CompleteMultipart / AbortMultipart）都走同一个端点。
     */
    signRequest: async (request) => {
      // uploadId / partNumber 只在分片相关操作上存在，联合类型里直接解构会报错
      const { method, key } = request
      const uploadId = (request as any).uploadId as string | undefined
      const partNumber = (request as any).partNumber as number | undefined
      // 跟踪会话生命周期：CreateMultipart 后第一次带 uploadId 的请求即登记。
      // 取消时 Uppy 自己会发 DELETE（AbortMultipart），但这里不急着清登记——
      // 若 DELETE 网络失败，登记留着，下次进页面由 cleanupLeftoverSessions 幂等补清。
      if (uploadId && key && method !== 'DELETE') rememberSession(String(key), uploadId)
      const res = await fetch(`${UPLOAD_API}/presign`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ method, key, uploadId, partNumber }),
      })
      if (!res.ok) {
        const detail = await res.text()
        throw new Error(`获取上传签名失败（HTTP ${res.status}）：${detail}`)
      }
      const data = (await res.json()) as { url?: string }
      if (!data?.url) throw new Error('签名服务未返回 url')
      // Uppy 内部会用 new URL() 解析并去掉 query，这里必须给绝对地址。
      // 直连时基址用 UPLOAD_ORIGIN（后端返回的是相对 /other/s3/...），否则用当前站点同源。
      const base = UPLOAD_ORIGIN || window.location.origin
      const signed = new URL(data.url, base)
      // MinIO path-style 签名 URL：/<bucket>/<key>?...，pathname 第一段即桶名。
      // 桶名以后端签名为准，前端不另配，避免与 [UPLOAD_MINIO] 的 bucket 不一致。
      const firstSeg = signed.pathname.split('/').filter(Boolean)[0]
      if (firstSeg) uploadBucket = decodeURIComponent(firstSeg)
      return { url: signed.href }
    },
  })

  // 点 × 时 Uppy 内置的 abort() 已会发 AbortMultipartUpload 清理 MinIO 临时分片，
  // 这里只做 sendBeacon 兜底（不排队、不误报超时），并延迟刷新列表让它落地。
  uppy.on('file-removed', (file) => {
    const key = (file?.meta?.objectKey as string) || ''
    if (!key) return
    beaconCleanup(key)
    // 给内置 DELETE 一点时间完成，再刷新列表，避免刚清完就查到旧数据
    setTimeout(() => void loadOrphans(), 800)
  })

  uppy.on('upload-success', (file) => {
    // 用 file-added 时记录的完整 key（含目录前缀与时间戳），而非 Uppy 回调里的原始文件名
    const key = (file?.meta?.objectKey as string) || file?.name || ''
    lastResult.value = `${uploadBucket ? `${uploadBucket}/` : ''}${key}`
    errorMsg.value = ''
    // CompleteMultipart 已成功，Remove 会话登记，避免下次进页面误清理
    forgetSessionByKey(key)
  })
  uppy.on('upload-error', (file) => {
    // 上传失败：Uppy 会保留 uploadId 供重试，这里不清除；若用户放弃并刷新，由 onMounted 清理
    void file
  })
  uppy.on('error', (err) => {
    errorMsg.value = err?.message || String(err)
  })

  // 页面离开时尽力即时清理；下次进页面再兜底一次（覆盖 sendBeacon 失败的情况）
  window.addEventListener('pagehide', onPageHide)
  cleanupLeftoverSessions().then(() => loadOrphans())
})

onBeforeUnmount(() => {
  window.removeEventListener('pagehide', onPageHide)
  uppy?.destroy()
  uppy = null
})
</script>

<template>
  <div class="large-uploader">
    <el-form label-position="top" size="small" class="config-bar">
      <el-form-item label="MinIO 对象目录前缀">
        <el-input v-model="prefixInput" placeholder="如 uploads（留空表示桶根目录）" clearable />
      </el-form-item>
      <el-form-item :label="`分片大小（.env 配置 ${CHUNK_MB} MiB）`">
        <el-input :model-value="`${CHUNK_MB} MiB / 片`" disabled />
      </el-form-item>
      <el-form-item label="临时分片">
        <el-button size="small" :loading="loadingOrphans" @click="loadOrphans">检查临时分片</el-button>
      </el-form-item>
    </el-form>

    <el-alert
      v-if="errorMsg"
      :title="errorMsg"
      type="error"
      show-icon
      :closable="false"
      class="result-alert"
    />
    <el-alert
      v-if="lastResult"
      :title="`上传成功：${lastResult}`"
      type="success"
      show-icon
      :closable="false"
      class="result-alert"
    />

    <div v-if="orphans.length" class="orphan-section">
      <div class="orphan-head">
        <span class="orphan-title">临时分片（{{ orphans.length }}）</span>
        <el-button size="small" type="danger" plain :loading="aborting" @click="abortOrphans(orphans)">
          全部清理
        </el-button>
      </div>
      <el-table :data="orphans" size="small" border stripe>
        <el-table-column prop="key" label="对象 key" min-width="220" show-overflow-tooltip />
        <el-table-column prop="uploadId" label="UploadId" min-width="170" show-overflow-tooltip />
        <el-table-column label="已传" width="120">
          <template #default="{ row }">{{ row.parts ?? '-' }} 片 / {{ row.mb ?? '-' }} MiB</template>
        </el-table-column>
        <el-table-column label="发起时间" width="180">
          <template #default="{ row }">{{ formatTime(row.initiated) }}</template>
        </el-table-column>
        <el-table-column label="操作" width="80" fixed="right">
          <template #default="{ row }">
            <el-button link type="danger" size="small" @click="abortOrphans([row])">清理</el-button>
          </template>
        </el-table-column>
      </el-table>
    </div>

    <div ref="dashboardHost" class="uppy-host"></div>
  </div>
</template>

<style scoped>
.large-uploader {
  width: 100%;
}

.config-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 16px;
  align-items: flex-start;
  margin-bottom: 4px;
}

.config-bar :deep(.el-form-item) {
  margin-bottom: 8px;
}

.config-bar :deep(.el-input) {
  min-width: 260px;
}

.result-alert {
  margin-bottom: 12px;
}

.orphan-section {
  margin: 12px 0 16px;
  padding-top: 12px;
  border-top: 1px solid var(--el-border-color-lighter);
}

.orphan-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 8px;
}

.orphan-title {
  font-size: 13px;
  font-weight: 500;
}

.uppy-host {
  min-height: 320px;
}
</style>
