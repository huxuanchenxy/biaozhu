import {
  createRouter,
  createWebHashHistory,
  createWebHistory,
  type RouteRecordRaw,
} from 'vue-router'

/** 路由表：新增页面在这里注册即可 */
const routes: RouteRecordRaw[] = [
  {
    path: '/',
    // 根目录不再是可浏览的首页：统一跳转 401 未授权页（配合下方守卫）
    redirect: '/401',
  },
  {
    path: '/401',
    name: 'Unauthorized',
    component: () => import('@/views/UnauthorizedView.vue'),
    /** hideNav: 401 作为独立提示页，不显示平台导航 */
    meta: { title: '401 未授权', hideNav: true },
  },
  {
    path: '/home',
    name: 'Home',
    component: () => import('@/views/HomeView.vue'),
    meta: { title: '首页' },
  },
  {
    path: '/about',
    name: 'About',
    component: () => import('@/views/AboutView.vue'),
    meta: { title: '关于' },
  },
  {
    /** 大文件上传（分片直传 MinIO）：独立工具页，守卫放行 */
    path: '/upload',
    name: 'LargeFileUpload',
    component: () => import('@/views/LargeFileUploadView.vue'),
    meta: { title: '大文件上传' },
  },
  {
    path: '/markdown',
    name: 'MarkdownAnnotator',
    component: () => import('@/views/MarkdownAnnotatorView.vue'),
    /** hideNav: 保留平台抬头，但隐藏首页/关于等导航 tab */
    meta: { title: 'Markdown 标注', hideNav: true },
  },
  {
    /**
     * 带 MinIO 对象路径的标注页：/markdown/<object key>
     * :key(.*) 通配剩余全部路径（含 '/'、中文、空格等），key 即桶内对象路径。
     * 例：#/markdown/drivdernet_abc/P2024112600002_ 工业/.../xxx.md
     */
    path: '/markdown/:key(.*)',
    name: 'MarkdownAnnotatorDoc',
    component: () => import('@/views/MarkdownAnnotatorView.vue'),
    meta: { title: 'Markdown 标注', hideNav: true },
  },
  {
    /**
     * CAD 图纸标注页：/cad/<object key>
     * :key(.*) 通配剩余全部路径（含 '/'、中文、空格等），key 即桶内对象路径，
     * 约定结尾为 <任务目录>/annotations/<任务编号>/annotations.json。
     * 例：#/cad/drivdernet_abc/国拨/.../annotations/1934653195106424210/annotations.json
     */
    path: '/cad/:key(.*)',
    name: 'CadAnnotator',
    component: () => import('@/views/CadAnnotatorView.vue'),
    meta: { title: 'CAD 标注', hideNav: true },
  },
  {
    path: '/:pathMatch(.*)*',
    name: 'NotFound',
    component: () => import('@/views/NotFoundView.vue'),
    meta: { title: '页面不存在' },
  },
]

/**
 * 路由模式，由 .env 的 VITE_ROUTER_MODE 控制：
 *  - hash    （默认）URL 形如 http://localhost:3000/#/home，刷新/直开子路径都不会 404，部署无需服务端配置
 *  - history URL 形如 http://localhost:3000/home，干净好看，但刷新子路径需要服务端把所有路径回退到 index.html
 */
const useHashMode = import.meta.env.VITE_ROUTER_MODE !== 'history'

const router = createRouter({
  history: useHashMode
    ? createWebHashHistory(import.meta.env.BASE_URL)
    : createWebHistory(import.meta.env.BASE_URL),
  routes,
  scrollBehavior: () => ({ top: 0 }),
})

/**
 * 访问控制守卫：本平台仅允许通过具体的标注任务链接进入。
 * 只放行带 object key 的深链（/cad/<key>、/markdown/<key>）；
 * 其余「前台入口」（/、/home、/about、裸 /cad、裸 /markdown、乱路径等）一律跳 401 未授权。
 * 注：hash 路由下服务端无法区分深链与根目录（都是 GET /），故只能在路由层拦截。
 */
router.beforeEach((to) => {
  // 401 页自身放行，避免死循环；上传工具页为独立入口，一并放行
  if (to.name === 'Unauthorized' || to.name === 'LargeFileUpload') return true
  // :key(.*) 可能为空串（裸 /cad、/markdown），此时视为未授权
  const raw = to.params.key
  const key = Array.isArray(raw) ? raw.join('/') : raw ?? ''
  const hasKey = key.trim() !== ''
  const isDoc = (to.name === 'CadAnnotator' || to.name === 'MarkdownAnnotatorDoc') && hasKey
  return isDoc ? true : { name: 'Unauthorized' }
})

/** 切换页面时更新浏览器标签标题 */
router.afterEach((to) => {
  const title = (to.meta.title as string) || ''
  const appTitle = import.meta.env.VITE_APP_TITLE || ''
  document.title = title ? `${title} - ${appTitle}` : appTitle
})

export default router
