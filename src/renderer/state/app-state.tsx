/** 全局轻量状态：API 入口 / 概览数据 / 事件订阅 / 路由 / Toast */
import {
  createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type JSX, type ReactNode
} from 'react'
import type { Api } from '@shared/ipc'
import type { DashboardData, DownloadProgress } from '@shared/types'
import { getApi, isDemoMode } from '../lib/api'
import { errMsg } from '../lib/format'
import type { ToastItem, ToastLevel } from '../components/Toast'

export type Page = 'dashboard' | 'accounts' | 'rules' | 'autoreply' | 'records'
export type RefreshKey = 'accounts' | 'rules' | 'records'

const PAGE_KEYS: Page[] = ['dashboard', 'accounts', 'rules', 'autoreply', 'records']

function pageFromHash(): Page | null {
  const raw = window.location.hash.replace(/^#\/?/, '')
  return (PAGE_KEYS as string[]).includes(raw) ? (raw as Page) : null
}

export interface LiveLogItem {
  id: number
  at: number
  level: 'info' | 'success' | 'warn' | 'error'
  text: string
}

interface AppContextValue {
  api: Api
  demo: boolean
  page: Page
  navigate: (page: Page) => void
  dashboard: DashboardData | null
  dashboardLoading: boolean
  dashboardError: string | null
  refreshDashboard: () => void
  refresh: Record<RefreshKey, number>
  bump: (key: RefreshKey) => void
  rulesCount: number
  toasts: ToastItem[]
  /** 正在下载的附件（大附件/弱网时给用户看进度） */
  downloads: DownloadProgress[]
  /** 实时日志（下载/归档/收信/回信/错误），下载记录页底部展示 */
  liveLogs: LiveLogItem[]
  clearLogs: () => void
  /** 有 N 封超大附件需要登录 QQ 网页 */
  qqLoginNeeded: number
  /** 手动重试「下载失败」的邮件 */
  retryDownload: (messageId: number) => Promise<void>
  pushToast: (level: ToastLevel, title: string, body?: string) => void
  dismissToast: (id: number) => void
}

const AppContext = createContext<AppContextValue | null>(null)

export function AppProvider({ children }: { children: ReactNode }): JSX.Element {
  const api = useMemo(() => getApi(), [])
  const demo = useMemo(() => isDemoMode(), [])
  const [page, setPage] = useState<Page>(() => pageFromHash() ?? 'dashboard')
  const [dashboard, setDashboard] = useState<DashboardData | null>(null)
  const [dashboardLoading, setDashboardLoading] = useState(true)
  const [dashboardError, setDashboardError] = useState<string | null>(null)
  const [refresh, setRefresh] = useState<Record<RefreshKey, number>>({ accounts: 0, rules: 0, records: 0 })
  const [rulesCount, setRulesCount] = useState(0)
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const [downloads, setDownloads] = useState<DownloadProgress[]>([])
  const [liveLogs, setLiveLogs] = useState<LiveLogItem[]>([])
  const [qqLoginNeeded, setQqLoginNeeded] = useState(0)
  const logSeq = useRef(0)
  const lastLogKey = useRef('')
  const progressLogAt = useRef<Map<number, { pct: number; message: string }>>(new Map())
  const downloadTimers = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map())
  const toastSeq = useRef(0)
  const timers = useRef<Map<number, ReturnType<typeof setTimeout>>>(new Map())

  const addLog = useCallback((text: string, level: LiveLogItem['level'] = 'info') => {
    if (!text) return
    const key = `${level}|${text}`
    if (lastLogKey.current === key) return
    lastLogKey.current = key
    logSeq.current += 1
    setLiveLogs((list) => [...list, { id: logSeq.current, at: Date.now(), level, text }].slice(-500))
  }, [])

  const clearLogs = useCallback(() => {
    setLiveLogs([])
    lastLogKey.current = ''
    progressLogAt.current.clear()
  }, [])

  const dismissToast = useCallback((id: number) => {
    setToasts((list) => list.filter((t) => t.id !== id))
    const timer = timers.current.get(id)
    if (timer) {
      clearTimeout(timer)
      timers.current.delete(id)
    }
  }, [])

  const pushToast = useCallback(
    (level: ToastLevel, title: string, body?: string) => {
      toastSeq.current += 1
      const id = toastSeq.current
      const item: ToastItem = { id, level, title, body, at: Date.now() }
      setToasts((list) => [...list.slice(-3), item])
      const timer = setTimeout(() => {
        setToasts((list) => list.filter((t) => t.id !== id))
        timers.current.delete(id)
      }, 4200)
      timers.current.set(id, timer)
    },
    []
  )

  useEffect(() => {
    const map = timers.current
    return () => {
      for (const timer of map.values()) clearTimeout(timer)
      map.clear()
      for (const timer of downloadTimers.current.values()) clearTimeout(timer)
      downloadTimers.current.clear()
    }
  }, [])

  const loadDashboard = useCallback(async () => {
    try {
      // 主进程忙（大附件下载/解压）偶发 IPC 变慢：超时后明确报错，避免页面一直停在加载骨架
      const data = await Promise.race([
        api.dashboard(),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('概览数据加载超时（10 秒），请点「重新加载」或稍后再试')), 10_000))
      ])
      setDashboard(data)
      setDashboardError(null)
    } catch (e) {
      setDashboardError(errMsg(e))
    } finally {
      setDashboardLoading(false)
    }
  }, [api])

  const loadRulesCount = useCallback(async () => {
    try {
      const rules = await api.rules.list()
      setRulesCount(rules.length)
    } catch {
      /* 侧栏计数失败不打扰用户 */
    }
  }, [api])

  const refreshDashboard = useCallback(() => {
    void loadDashboard()
  }, [loadDashboard])

  const bump = useCallback((key: RefreshKey) => {
    setRefresh((prev) => ({ ...prev, [key]: prev[key] + 1 }))
  }, [])

  const retryDownload = useCallback(
    async (messageId: number) => {
      try {
        const r = await api.records.retryDownload(messageId)
        if (r.ok) {
          pushToast('success', '已重新下载', '下载完成后会自动归档到目标路径')
          bump('records')
          void loadDashboard()
        } else {
          pushToast('error', '重新下载失败', r.message ?? '请稍后再试')
        }
      } catch (e) {
        pushToast('error', '重新下载失败', errMsg(e))
      }
    },
    [api, bump, loadDashboard, pushToast]
  )

  const navigate = useCallback((next: Page) => {
    setPage(next)
    window.location.hash = next
    document.querySelector('.content')?.scrollTo({ top: 0 })
  }, [])

  useEffect(() => {
    void loadDashboard()
    void loadRulesCount()
  }, [loadDashboard, loadRulesCount])

  useEffect(() => {
    const onHash = (): void => setPage(pageFromHash() ?? 'dashboard')
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  useEffect(() => {
    return api.onEvent((e) => {
      switch (e.type) {
        case 'toast':
          pushToast(e.level, e.title, e.body)
          break
        case 'account:changed':
          bump('accounts')
          void loadDashboard()
          break
        case 'rules:changed':
          bump('rules')
          void loadRulesCount()
          void loadDashboard()
          break
        case 'message:upserted':
        case 'delivery:changed':
          bump('records')
          void loadDashboard()
          break
        case 'dashboard:changed':
          void loadDashboard()
          break
        case 'listening:changed':
          void loadDashboard()
          break
        case 'gmail:auth':
          bump('accounts')
          void loadDashboard()
          break
        case 'qq:login-needed': {
          setQqLoginNeeded(e.count)
          if (e.count > 0) addLog(`有 ${e.count} 封超大附件需要登录 QQ 网页后自动下载`, 'warn')
          break
        }
        case 'log': {
          const e2 = e.entry
          if (e2.level === 'debug') break
          if (/已连接|IDLE|代理|拉取完成|search uid|调度器已|已暂停|已恢复|首次接入|垃圾邮件|恢复卡住|规则|未命中|类型不符/.test(e2.text)) break
          const keep = /下载|解压|重命名|复制|归档|落盘|投递|收到新邮件|收到邮件|回信|附件|失败|错误|取消/.test(e2.text) || e2.level === 'error' || e2.level === 'warn'
          if (!keep) break
          const level = e2.level === 'error' ? 'error' : e2.level === 'warn' ? 'warn' : 'info'
          addLog(`[${e2.scope}] ${e2.text}`, level)
          break
        }
        case 'download:progress': {
          const p = e.progress
          // 完成/归档完成：把这封邮件相关的所有进度卡片都清掉（下载卡片与归档阶段卡片可能用不同 attachmentId）
          const finished =
            p.state === 'done' ||
            p.state === 'failed' ||
            /归档完成|已归档完成|已完成归档/.test(p.message ?? '')
          if (finished) {
            const timer = setTimeout(() => {
              setDownloads((list) => list.filter((d) => d.messageId !== p.messageId))
            }, 1200)
            downloadTimers.current.set(p.attachmentId, timer)
            if (p.state === 'failed') bump('records')
            if (p.state === 'failed') return
          }
          {
            // 按阶段/每 10% 记录一条，避免每 300ms 刷屏
            const prev = progressLogAt.current.get(p.attachmentId)
            const pct = p.percent ?? 0
            const stageChanged = !prev || prev.message !== (p.message ?? '') || p.state !== 'active'
            const pctJump = !prev || Math.abs(pct - prev.pct) >= 10 || p.state !== 'active'
            if (stageChanged || pctJump) {
              progressLogAt.current.set(p.attachmentId, { pct, message: p.message ?? '' })
              const label =
                p.state === 'done'
                  ? `完成 ${p.filename}`
                  : p.state === 'failed'
                    ? `失败 ${p.filename}：${p.message ?? ''}`
                    : `${p.filename} ${p.percent != null ? p.percent + '%' : ''}${p.message ? ' · ' + p.message : ''}`
              addLog(label, p.state === 'done' ? 'success' : p.state === 'failed' ? 'error' : 'info')
            }
          }
          setDownloads((list) => {
            const rest = list.filter((d) => d.attachmentId !== p.attachmentId)
            if (p.state === 'failed') return rest
            return [...rest, p].slice(-6)
          })
          if (finished) break
          break
        }
        default:
          break
      }
    })
  }, [api, bump, loadDashboard, loadRulesCount, pushToast])

  const value = useMemo<AppContextValue>(
    () => ({
      api,
      demo,
      page,
      navigate,
      dashboard,
      dashboardLoading,
      dashboardError,
      refreshDashboard,
      refresh,
      bump,
      rulesCount,
      toasts,
      downloads,
      liveLogs,
      clearLogs,
      qqLoginNeeded,
      retryDownload,
      pushToast,
      dismissToast
    }),
    [
      api, demo, page, navigate, dashboard, dashboardLoading, dashboardError, refreshDashboard,
      refresh, bump, rulesCount, toasts, pushToast, dismissToast, downloads, retryDownload
    ]
  )

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>
}

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext)
  if (!ctx) throw new Error('useApp 必须在 AppProvider 内使用')
  return ctx
}

export function useRefresh(key: RefreshKey): number {
  return useApp().refresh[key]
}
