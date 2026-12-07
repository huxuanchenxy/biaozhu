<script setup lang="ts">
/**
 * 大文件上传组件（分片直传 MinIO）
 *
 * 控件：Uppy 6（@uppy/core + @uppy/dashboard + @uppy/aws-s3）
 *   - Dashboard 自带：拖拽/选择、总进度+单文件进度、暂停/继续/取消、失败重试
 *   - AwsS3 的 signRequest 模式：浏览器把每个分片直接 PUT 到 MinIO 兼容接口，
 *     签名由本地 server.mjs 提供，密钥始终留在服务端（.env 的 MINIO_* 不带 VITE_ 前缀）
 *
 * 链路：浏览器 -> 同源 /upload-api/presign（拿预签名 URL）
 *            -> 同源 /upload-api/s3/<bucket>/<key>?签名（server.mjs 流式透传到 MinIO）
 * 因此 MinIO 侧无需配置 CORS，2G+ 文件也不会把整文件读进内存。
 */
import { onBeforeUnmount, onMounted, ref } from 'vue'
import Uppy from '@uppy/core'
import Dashboard from '@uppy/dashboard'
import AwsS3 from '@uppy/aws-s3'

import '@uppy/core/css/style.min.css'
import '@uppy/dashboard/css/style.min.css'

const UPLOAD_API = (import.meta.env.VITE_UPLOAD_API || '/upload-api').replace(/\/$/, '')
const BUCKET = import.meta.env.VITE_MINIO_BUCKET || ''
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

/** 生成对象 key：<前缀>/<时间戳>-<文件名>；文件名只取末段，避免把本地目录带进 MinIO */
function makeObjectKey(file: { name: string }): string {
  const prefix = prefixInput.value.trim().replace(/^\/+|\/+$/g, '')
  const name = file.name.replace(/\\/g, '/').split('/').pop() || file.name
  const leaf = `${Date.now()}-${name}`
  return prefix ? `${prefix}/${leaf}` : leaf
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
      // Uppy 内部会用 new URL() 解析并去掉 query，这里必须给绝对地址
      return { url: new URL(data.url, window.location.origin).href }
    },
  })

  uppy.on('upload-success', (file) => {
    // 用 file-added 时记录的完整 key（含目录前缀与时间戳），而非 Uppy 回调里的原始文件名
    const key = (file?.meta?.objectKey as string) || file?.name || ''
    lastResult.value = `${BUCKET ? `${BUCKET}/` : ''}${key}`
    errorMsg.value = ''
  })
  uppy.on('error', (err) => {
    errorMsg.value = err?.message || String(err)
  })
})

onBeforeUnmount(() => {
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

.uppy-host {
  min-height: 320px;
}
</style>
