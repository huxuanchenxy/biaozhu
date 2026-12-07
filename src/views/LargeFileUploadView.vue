<script setup lang="ts">
/** 大文件上传页：把上传组件嵌入平台布局，桶名与分片配置来自 .env */
import LargeFileUploader from '@/components/LargeFileUploader.vue'

const bucket = import.meta.env.VITE_MINIO_BUCKET || '（未配置）'
const chunkMb = import.meta.env.VITE_UPLOAD_CHUNK_SIZE_MB || '64'
</script>

<template>
  <div class="upload-page">
    <el-card shadow="never">
      <template #header>
        <div class="card-header">
          <span>大文件上传（MinIO）</span>
          <div class="header-meta">
            <el-tag type="info" size="small">目标桶：{{ bucket }}</el-tag>
            <el-tag type="info" size="small">{{ chunkMb }} MiB / 片</el-tag>
          </div>
        </div>
      </template>

      <el-alert
        title="超过 100MiB 自动分片上传，失败只重传出错分片；支持暂停 / 继续 / 取消。"
        type="info"
        show-icon
        :closable="false"
        class="tip"
      />

      <LargeFileUploader />
    </el-card>
  </div>
</template>

<style scoped>
.upload-page {
  width: 100%;
}

.card-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.header-meta {
  display: flex;
  gap: 8px;
}

.tip {
  margin-bottom: 16px;
}
</style>
