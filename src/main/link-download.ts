import { app, BrowserWindow, net, session } from 'electron'
import type { DownloadItem } from 'electron'
import { dirname, join } from 'node:path'
import { renameSync, existsSync, rmSync } from 'node:fs'
import type { DownloadProgress } from '@shared/types'
import { sanitizeFilename } from './file-writer'
import { BUSINESS_DEFAULT_TYPES, isAllowedAttachment } from './rule-engine'
import { createLogger } from './log'
import { qqFileLink, qqWebSession } from './qq-web'

const log = createLogger('web-download')

/** 同一封邮件同时只允许一个网页下载实例，避免多个窗口同时点击/写同一个临时文件 */
const activeLinkedDownloads = new Set<number>()

function httpsUrl(value: string): URL | null {
  const url = URL.parse(value)
  return url?.protocol === 'https:' && !url.username && !url.password ? url : null
}

/**
 * QQ 分享页（func=3）→ 直传页（func=4）。
 *
 * 实测（2026-12）：func=4 由 Chromium 打开会直接返回文件并开始下载，不需要登录、
 * 也不需要点页面按钮；服务端 302 到 gzc-dfsdown.mail.ftn.qq.com 的签名地址。
 * 页面改版（QQMail Drive / 文件云盘）只影响按钮位置，不影响这个接口。
 */
export function qqDirectDownloadUrl(value: string): string | null {
  const url = httpsUrl(value)
  if (!url) return null
  if (!/(^|\.)(wx\.mail\.qq\.com|mail\.qq\.com|ftn\.qq\.com)$/i.test(url.hostname)) return null
  if (!/\/ftn\/download\/?$/i.test(url.pathname)) return null
  const key = url.searchParams.get('key')
  if (!key) return null
  const direct = new URL(url.href)
  direct.searchParams.set('func', '4')
  direct.searchParams.delete('k')
  direct.searchParams.delete('from')
  direct.searchParams.delete('funcFrom')
  return direct.href
}

/**
 * 多线程下载 QQ 中转站直链。
 *
 * 关键点：QQ CDN 会拒绝 Node https 的请求（返回 400），所以用 Electron 的 net.request
 * ——它走 Chromium 网络栈，和浏览器同指纹，实测支持 Range（206）且速度正常。
 * 先请求 func=4 拿到 302 的真实 CDN 地址，再把文件切成 N 段并行拉取。
 */
async function qqParallelDownload(opts: {
  directUrl: string
  browserSession: Electron.Session
  dest: string
  connections: number
  isPaused?: () => boolean
  isCancelled?: () => boolean
  onProgress: (received: number, total: number, filename: string) => void
}): Promise<{ path: string; filename: string }> {
  const conns = Math.max(2, Math.min(16, opts.connections))
  const startedAt = Date.now()
  const { open } = await import('node:fs/promises')

  const openRequest = (target: string, range?: string): Promise<{ req: Electron.ClientRequest; res: Electron.IncomingMessage; finalUrl: string }> =>
    new Promise((resolve, reject) => {
      const req = net.request({ url: target, session: opts.browserSession, useSessionCookies: true, redirect: 'manual' })
      req.setHeader('User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36')
      req.setHeader('Accept', '*/*')
      req.setHeader('Accept-Language', 'zh-CN,zh;q=0.9')
      if (range) req.setHeader('Range', range)
      let finalUrl = target
      req.on('redirect', (_status, _method, redirectUrl) => {
        finalUrl = redirectUrl
        req.followRedirect()
      })
      req.on('response', (res) => resolve({ req, res, finalUrl }))
      req.on('error', (e) => reject(new Error(e.message)))
      req.end()
    })

  // 1) 拿到真实 CDN 地址、总大小、文件名（Range 探测，只要 1 字节）
  const probe = await openRequest(opts.directUrl, 'bytes=0-0')
  if (probe.res.statusCode !== 206) {
    probe.res.on('data', () => { /* 丢弃 */ })
    throw new Error(`QQ 直链探测失败：HTTP ${probe.res.statusCode ?? '?'}`)
  }
  const contentRange = String(probe.res.headers['content-range'] ?? '')
  const total = Number(contentRange.split('/')[1] ?? 0)
  const cdnUrl = probe.finalUrl
  probe.res.on('data', () => { /* 探测只要 1 字节，其余丢弃 */ })
  if (!cdnUrl || !total) throw new Error('QQ 直链没有返回文件大小')
  let filename = ''
  try {
    filename = decodeURIComponent(new URL(cdnUrl).searchParams.get('fname') ?? '')
  } catch {
    /* ignore */
  }
  filename = sanitizeFilename(filename, '附件')
  if (!/\.[a-z0-9]{1,5}$/i.test(filename)) filename = `${filename}.bin`

  // 2) 分块并行下载（每块至少 4MB，块数不少于连接数的 2 倍，避免尾部空闲）
  const chunk = Math.max(4 * 1024 * 1024, Math.ceil(total / (conns * 2)))
  const ranges: Array<[number, number]> = []
  for (let start = 0; start < total; start += chunk) ranges.push([start, Math.min(start + chunk, total) - 1])
  const fh = await open(opts.dest, 'w')
  let received = 0
  let next = 0
  let failed = false
  try {
    await fh.truncate(total)
    const workers = Array.from({ length: Math.min(conns, ranges.length) }, async () => {
      for (;;) {
        const idx = next++
        const range = ranges[idx]
        if (!range) return
        while (opts.isPaused?.()) {
          if (opts.isCancelled?.()) throw new Error('下载已取消')
          await new Promise((r) => setTimeout(r, 400))
        }
        if (opts.isCancelled?.()) throw new Error('下载已取消')
        const [start, end] = range
        const expected = end - start + 1
        let lastErr: Error | null = null
        let done = false
        for (let attempt = 0; attempt < 3 && !done; attempt++) {
          try {
            const { req, res } = await openRequest(cdnUrl, `bytes=${start}-${end}`)
            if (res.statusCode !== 206 && res.statusCode !== 200) {
              res.on('data', () => { /* 丢弃 */ })
              throw new Error(`分段 ${idx} 状态 ${res.statusCode}`)
            }
            let written = 0
            let offset = start
            let lastAt = 0
            let idle: NodeJS.Timeout | undefined
            const resetIdle = (): void => {
              if (idle) clearTimeout(idle)
              idle = setTimeout(() => { try { req.abort() } catch { /* ignore */ } }, 30_000)
            }
            resetIdle()
            // 串行化写入，避免一次性把整段（几十 MB）都堆在内存里
            let writing: Promise<void> = Promise.resolve()
            await new Promise<void>((resolve, reject) => {
              res.on('data', (chunkBuf: Buffer) => {
                resetIdle()
                const buf = Buffer.isBuffer(chunkBuf) ? chunkBuf : Buffer.from(chunkBuf)
                const at = offset
                offset += buf.length
                writing = writing.then(async () => {
                  await fh.write(buf, 0, buf.length, at)
                  written += buf.length
                  received += buf.length
                  const now = Date.now()
                  if (now - lastAt > 300) {
                    lastAt = now
                    try { opts.onProgress(received, total, filename) } catch { /* ignore */ }
                  }
                })
              })
              res.on('end', () => { void writing.then(() => resolve(), reject) })
              res.on('error', (e) => reject(new Error(e.message)))
            })
            await writing
            if (idle) clearTimeout(idle)
            if (written !== expected) throw new Error(`分段 ${idx} 长度不符`)
            done = true
          } catch (e) {
            lastErr = e instanceof Error ? e : new Error(String(e))
            if (opts.isCancelled?.()) throw new Error('下载已取消')
            if (attempt < 2) await new Promise((r) => setTimeout(r, 800))
          }
        }
        if (!done) {
          failed = true
          throw lastErr ?? new Error(`分段 ${idx} 下载失败`)
        }
      }
    })
    await Promise.all(workers)
    try { opts.onProgress(total, total, filename) } catch { /* ignore */ }
  } finally {
    await fh.close().catch(() => {})
  }
  if (failed || received !== total) throw new Error('多线程下载未完成')
  const seconds = Math.max(0.1, (Date.now() - startedAt) / 1000)
  log.info(`多线程下载完成 ${filename}`, {
    connections: conns,
    mb: Math.round(total / 1024 / 1024),
    seconds: Math.round(seconds),
    speedMBps: Math.round((total / 1024 / 1024 / seconds) * 10) / 10
  })
  const real = join(dirname(opts.dest), filename)
  if (real !== opts.dest) {
    const { rename } = await import('node:fs/promises')
    if (existsSync(real)) rmSync(real, { force: true })
    await rename(opts.dest, real)
  }
  return { path: real, filename }
}

/** 让网页自行完成登录、跳转及签发下载地址。实际文件由同一 Chromium 会话接收。 */
export async function downloadLinkedFile(options: {
  url: string
  parent?: BrowserWindow
  accountId: number
  messageId: number
  background?: { dest: string; timeoutMs: number }
  /** 多线程分段下载连接数（2–32），用于非 QQ 的普通直链加速 */
  connections?: number
  isPaused?: () => boolean
  isCancelled?: () => boolean
  onProgress: (progress: DownloadProgress) => void
}): Promise<{ path: string; filename: string } | null> {
  const url = httpsUrl(options.url)
  if (!url) throw new Error('应用内下载需要 HTTPS 链接，请用系统浏览器打开此链接')
  if (activeLinkedDownloads.has(options.messageId)) {
    throw new Error('这封邮件正在下载中，请等待当前下载完成（或点「取消」后再重试）')
  }
  activeLinkedDownloads.add(options.messageId)
  const isQq = qqFileLink(options.url)
  const background = options.background
  if (background && !isQq) throw new Error('此链接不属于 QQ 文件中转站')

  /** QQ 分享页改走 func=4 直传页：不点按钮、不依赖页面结构 */
  const directUrl = isQq ? qqDirectDownloadUrl(options.url) : null
  const browserSession = isQq ? qqWebSession(options.accountId) : session.fromPartition(`attachment-web-${options.accountId}`)

  // 后台下载优先走多线程直链（net.request 走 Chromium 网络栈，支持 Range）
  if (directUrl && background) {
    const connections = Math.max(2, Math.min(16, options.connections ?? 8))
    try {
      const file = await qqParallelDownload({
        directUrl,
        browserSession,
        dest: background.dest,
        connections,
        isPaused: options.isPaused,
        isCancelled: options.isCancelled,
        onProgress: (received, total, filename) => {
          try {
            options.onProgress({
              messageId: options.messageId,
              attachmentId: -options.messageId,
              filename,
              received,
              total,
              percent: total > 0 ? Math.min(100, Math.round((received / total) * 1000) / 10) : null,
              state: received >= total ? 'done' : 'active',
              attempt: 1,
              bytesPerSec: 0,
              message: received >= total ? '下载完成' : `多线程下载（${connections} 连接）`,
              updatedAt: Date.now()
            })
          } catch { /* ignore */ }
        }
      })
      activeLinkedDownloads.delete(options.messageId)
      log.info(`QQ 中转站多线程下载完成：${file.filename}`, { connections })
      return file
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e)
      if (/取消/.test(message)) {
        activeLinkedDownloads.delete(options.messageId)
        rmSync(background.dest, { force: true })
        return null
      }
      log.warn('多线程下载失败，回退 Chromium 单连接下载', { error: message })
      rmSync(background.dest, { force: true })
    }
  }
  browserSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false))
  browserSession.setPermissionCheckHandler(() => false)
  const webPreferences = {
    session: browserSession,
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    webviewTag: false,
    backgroundThrottling: !background
  }
  const win = new BrowserWindow({
    parent: options.parent,
    show: !background,
    width: 1080,
    height: 760,
    autoHideMenuBar: true,
    title: `文件下载 · ${url.hostname}`,
    webPreferences
  })
  const windows = new Set<BrowserWindow>()
  const configure = (window: BrowserWindow): void => {
    windows.add(window)
    window.on('closed', () => windows.delete(window))
    window.on('page-title-updated', (event) => event.preventDefault())
    window.webContents.on('will-navigate', (event) => {
      if (!httpsUrl(event.url)) event.preventDefault()
    })
    window.webContents.on('will-redirect', (event) => {
      if (event.isMainFrame && !httpsUrl(event.url)) event.preventDefault()
    })
    window.webContents.on('did-navigate', (_event, currentUrl) => {
      const current = httpsUrl(currentUrl)
      if (current) window.setTitle(`文件下载 · ${current.hostname}`)
    })
    window.webContents.setWindowOpenHandler(({ url: target }) => {
      if (!httpsUrl(target)) return { action: 'deny' }
      // 子窗口一律后台不可见：QQ 下载页会 window.open 一个下载弹窗，
      // 用户不希望看到空白页面，下载由 session 的 will-download 接住。
      return { action: 'allow', overrideBrowserWindowOptions: { parent: window, show: false, autoHideMenuBar: true, webPreferences } }
    })
    window.webContents.on('did-create-window', (child) => {
      configure(child)
      // 子窗口不可见；如果加载失败或长时间空白，直接销毁
      child.webContents.on('did-fail-load', () => {
        try { child.destroy() } catch { /* ignore */ }
      })
      setTimeout(() => {
        try {
          if (!child.isDestroyed()) {
            const current = child.webContents.getURL()
            if (!current || current === 'about:blank') child.destroy()
          }
        } catch { /* ignore */ }
      }, 8000)
    })
  }
  configure(win)

  let item: DownloadItem | null = null
  let settled = false
  let shareLoaded = false
  let shareLoadedAt = 0
  let shareWatchTimer: NodeJS.Timeout | undefined
  let clickTimer: NodeJS.Timeout | undefined
  let clickAttempts = 0
  let firstClickAt = 0
  let finishRef: ((file: { path: string; filename: string } | null, error?: Error) => void) | null = null

  const stopAutoClick = (): void => {
    if (clickTimer) {
      clearInterval(clickTimer)
      clickTimer = undefined
    }
  }

  /** 打开分享页并自动点「下载」（直传页失效、或老链接的兜底路径） */
  const loadSharePage = (reason: string): void => {
    if (settled || shareLoaded || item || win.isDestroyed()) return
    log.warn(`回退分享页自动点击（${reason}）`, { item: !!item })
    shareLoaded = true
    shareLoadedAt = Date.now()
    void win.loadURL(url.href).catch(() => { /* did-fail-load 会处理 */ })
  }

  const autoClickDownload = async (): Promise<void> => {
    if (win.isDestroyed() || settled) return
    try {
      const loginNeeded = (await win.webContents.executeJavaScript(
        `(() => {
          const t = (document.body && document.body.innerText) || '';
          return /登录QQ邮箱|登录 QQ 邮箱|请先登录/.test(t);
        })()`,
        true
      )) as boolean
      if (loginNeeded) {
        stopAutoClick()
        finishRef?.(null, new Error('QQ 网页登录已过期，请到「邮箱账户」页点「登录 QQ 网页」重新扫码登录后再试'))
        return
      }
      // 先拿到按钮在页面里的坐标，再用真实鼠标事件点击：
      // 纯 JS click() 没有用户手势，Chromium 会拦截由此触发的下载。
      const found = (await win.webContents.executeJavaScript(
        `(() => {
          const visible = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' };
          const text = (el) => (el.textContent || '').trim();
          const nodes = [...document.querySelectorAll('a, button, [role="button"], div, span')];
          const labels = ['下载','下载文件','普通下载','立即下载','下载附件','直接下载','高速下载','保存到本地'];
          let target = nodes.find((el) => visible(el) && labels.includes(text(el)) && el.children.length === 0);
          if (!target) target = nodes.find((el) => visible(el) && /下载/.test(text(el)) && text(el).length <= 8 && el.children.length === 0);
          if (!target) {
            // QQMail Drive 改版：页面是文件列表，没有「下载」按钮 → 点文件名（触发下载/预览页）
            const fileRe = /\\.(zip|rar|7z|tar|gz|tif|tiff|jpg|jpeg|png|pdf|psd|ai|cdr|eps)$/i;
            target = nodes.find((el) => visible(el) && fileRe.test(text(el)) && text(el).length < 120 && el.children.length === 0);
          }
          if (!target) return null;
          const r = target.getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), label: text(target).slice(0, 50) };
        })()`,
        true
      )) as { x: number; y: number; label: string } | null
      if (found && found.x > 0 && found.y > 0) {
        if (!firstClickAt) firstClickAt = Date.now()
        win.webContents.sendInputEvent({ type: 'mouseMove', x: found.x, y: found.y })
        win.webContents.sendInputEvent({ type: 'mouseDown', x: found.x, y: found.y, button: 'left', clickCount: 1 })
        win.webContents.sendInputEvent({ type: 'mouseUp', x: found.x, y: found.y, button: 'left', clickCount: 1 })
        log.info(`已用真实鼠标点击页面元素「${found.label}」`, { x: found.x, y: found.y })
        clickAttempts++
        if (clickAttempts >= 6) stopAutoClick()
        return
      }
    } catch {
      /* 页面还没加载好或已关闭 */
    }
    clickAttempts++
    if (clickAttempts > 20) stopAutoClick()
  }

  win.webContents.on('did-finish-load', () => {
    if (settled) return
    log.info('页面加载完成', { url: win.webContents.getURL().slice(0, 100), direct: !!directUrl, shareLoaded, item: !!item })
    if (directUrl && !shareLoaded) {
      // 直传页没有触发下载（链接失效/接口变化）→ 8 秒后改走分享页 + 自动点击
      shareWatchTimer = setTimeout(() => {
        if (settled || item || shareLoaded) return
        loadSharePage('直传页 8 秒未开始下载')
      }, 8000)
      return
    }
    stopAutoClick()
    clickAttempts = 0
    clickTimer = setInterval(() => void autoClickDownload(), 2000)
    void autoClickDownload()
  })

  return new Promise<{ path: string; filename: string } | null>((resolve, reject) => {
    let totalTimer: NodeJS.Timeout | undefined
    let noDownloadTimer: NodeJS.Timeout | undefined
    let pageTimer: NodeJS.Timeout | undefined
    let pauseTimer: NodeJS.Timeout | undefined
    const finish = (file: { path: string; filename: string } | null, error?: Error): void => {
      if (settled) return
      settled = true
      activeLinkedDownloads.delete(options.messageId)
      stopAutoClick()
      if (shareWatchTimer) clearTimeout(shareWatchTimer)
      clearInterval(pageTimer)
      clearTimeout(totalTimer)
      if (noDownloadTimer) clearInterval(noDownloadTimer)
      if (pauseTimer) clearInterval(pauseTimer)
      browserSession.removeListener('will-download', onDownload)
      item?.cancel()
      for (const window of windows) if (!window.isDestroyed()) window.destroy()
      // 下载保存路径是临时 .part 名；这里改回真实文件名（如 原图.rar），
      // 否则后续归档会把 .part 当普通文件、不会解压。
      if (file && background) {
        try {
          const real = join(dirname(file.path), file.filename)
          if (real !== file.path) {
            if (existsSync(real)) rmSync(real, { force: true })
            renameSync(file.path, real)
            file = { ...file, path: real }
          }
        } catch (e) {
          log.warn('finish 重命名失败（保留 .part）', e instanceof Error ? e.message : String(e))
        }
      }
      if (error) reject(error)
      else resolve(file)
    }
    finishRef = finish

    const reportProgress = (filename: string, state: DownloadProgress['state'], received: number, total: number, bytesPerSec: number, message?: string): void => {
      try {
        options.onProgress({
          messageId: options.messageId,
          attachmentId: -options.messageId,
          filename,
          received,
          total,
          percent: total > 0 ? Math.min(100, Math.round((received / total) * 1000) / 10) : null,
          state,
          attempt: 1,
          bytesPerSec,
          message,
          updatedAt: Date.now()
        })
      } catch {
        /* ignore */
      }
    }

    const onDownload = (event: Electron.Event, download: DownloadItem, contents: Electron.WebContents): void => {
      if (![...windows].some((window) => window.webContents === contents)) return
      const chain = download.getURLChain()
      const actualUrl = chain.at(-1) ?? download.getURL()
      const mimeType = download.getMimeType()
      const raw = download.getFilename() || (() => {
        try {
          return decodeURIComponent(new URL(actualUrl).searchParams.get('fname') ?? '')
        } catch {
          return ''
        }
      })()
      const filename = sanitizeFilename(raw, '附件')
      const downloadable = httpsUrl(actualUrl) || (actualUrl.startsWith('blob:') && httpsUrl(actualUrl.slice(5)))
      if (!downloadable || mimeType === 'text/html' || !isAllowedAttachment(filename, undefined, BUSINESS_DEFAULT_TYPES)) {
        event.preventDefault()
        finish(
          null,
          new Error(
            isQq
              ? 'QQ 中转站返回的是网页而不是文件（链接可能已过期或需要重新登录），请点「在系统浏览器打开链接」手动下载后归档'
              : '此网页返回的文件类型无法自动归档，请使用系统浏览器下载'
          )
        )
        return
      }
      if (item) {
        event.preventDefault()
        return
      }
      item = download
      if (shareWatchTimer) clearTimeout(shareWatchTimer)
      stopAutoClick()
      if (pageTimer) clearInterval(pageTimer)
      const savePath = background?.dest ?? join(app.getPath('downloads'), 'MailHarbor', `${Date.now()}`, filename)
      download.setSavePath(savePath)
      log.info(`开始接收文件：${filename}`, { from: downloadable.hostname, bytes: download.getTotalBytes() })

      let lastReport = 0
      let resumeAttempts = 0
      let interrupted = false
      const total = (): number => download.getTotalBytes()
      const report = (state: DownloadProgress['state'], message?: string): void => {
        const received = download.getReceivedBytes()
        const bytesPerSec = state === 'active' ? download.getCurrentBytesPerSecond() : 0
        const speed = bytesPerSec > 0 ? ` · ${(bytesPerSec / 1024 / 1024).toFixed(1)} MB/s` : ''
        reportProgress(filename, state, received, total(), bytesPerSec, message ? message + speed : (state === 'active' ? `下载中${speed}` : undefined))
      }
      download.on('updated', (_event, state) => {
        if (state === 'interrupted') {
          if (resumeAttempts < 2 && download.canResume()) {
            resumeAttempts++
            log.warn(`下载中断，自动续传（第 ${resumeAttempts} 次）：${filename}`)
            download.resume()
          } else {
            interrupted = true
            download.cancel()
            return
          }
        }
        if (Date.now() - lastReport < 500) return
        lastReport = Date.now()
        report('active')
      })
      download.once('done', (_event, state) => {
        item = null
        if (state === 'completed') {
          report('done', '下载完成')
          log.info(`网页附件已下载 #${options.messageId}`, {
            host: downloadable.hostname,
            bytes: download.getReceivedBytes(),
            seconds: download.getEndTime() - download.getStartTime()
          })
          finish({ path: savePath, filename })
        } else if (state === 'cancelled' && !interrupted) finish(null)
        else finish(null, new Error('网页文件下载中断，请重新打开下载链接'))
      })
      // 暂停 / 取消（下载记录页的按钮）
      pauseTimer = setInterval(() => {
        if (!item) return
        try {
          if (options.isCancelled?.()) download.cancel()
          else if (options.isPaused?.()) { if (download.isPaused() === false) download.pause() }
          else if (download.isPaused()) download.resume()
        } catch {
          /* ignore */
        }
      }, 500)
      report('active')
    }
    browserSession.on('will-download', onDownload)

    if (background) {
      totalTimer = setTimeout(
        () =>
          finish(
            null,
            new Error(
              `QQ 中转站下载超时（超过 ${Math.round(background.timeoutMs / 60000)} 分钟）：文件较大或 QQ 限速，请到「下载设置」把超时调大（2–4 小时）后重试`
            )
          ),
        background.timeoutMs
      )
      // 分享页加载 75 秒后仍没有下载 → 把页面提示带进错误里，便于判断登录过期/链接失效/改版
      const watchSharePage = (): void => {
        pageTimer = setInterval(() => {
          if (settled || item || win.isDestroyed() || !shareLoaded || win.webContents.isLoading()) return
          if (Date.now() - shareLoadedAt < 75_000) return
          clearInterval(pageTimer)
          void win.webContents
            .executeJavaScript('(() => (document.body && document.body.innerText || "").replace(/\\s+/g, " ").slice(0, 180))()')
            .then((text: string) => {
              if (/登录QQ邮箱|请先登录/.test(text)) {
                finish(null, new Error('QQ 网页登录已过期：请点顶部横幅「登录 QQ 网页」，登录关闭后会自动重新下载'))
              } else if (/文件已过期|附件已过期|链接已失效|文件不存在|已取消分享/.test(text)) {
                finish(null, new Error('QQ 中转站的文件或链接已失效（发件人需重新发送）'))
              } else {
                finish(null, new Error(`QQ 中转站未发起下载（页面提示：${text || '空白'}）`))
              }
            })
            .catch(() => {
              finish(null, new Error('QQ 中转站未发起下载，请检查网页登录和文件有效期'))
            })
        }, 2000)
      }
      watchSharePage()
      // 自动点击后 90 秒仍没有下载 → 判定失败，避免用户以为软件卡死
      noDownloadTimer = setInterval(() => {
        if (settled || item) return
        if (firstClickAt && Date.now() - firstClickAt > 90_000) {
          finish(null, new Error('自动点击「下载」后 90 秒仍未开始下载，请点「在系统浏览器打开链接」手动下载后归档'))
        }
      }, 5000)
    }
    win.once('closed', () => {
      finish(null)
    })
    const startUrl = directUrl ?? url.href
    if (directUrl) log.info(`QQ 直传下载：${directUrl.slice(0, 120)}`)
    void win.loadURL(startUrl).catch((error: { code?: string }) => {
      // 直接返回文件时，Chromium 会取消导航并触发 will-download（有时报 ERR_ABORTED，有时报 ERR_FAILED）。
      // 已经接住下载就不能再回退到分享页，否则会重复点击/重复下载。
      if (settled || item) return
      if (error.code !== 'ERR_ABORTED') {
        if (directUrl) loadSharePage(`直传页加载失败 ${error.code ?? ''}`)
        else finish(null, new Error('下载页面加载失败，请用系统浏览器打开'))
      }
    })
    // 直传页可能在 did-finish-load 前就被下载接管；兜底检查一次
    if (directUrl && !shareLoaded) {
      setTimeout(() => {
        if (!settled && !item && !shareLoaded) loadSharePage('20 秒保护检查')
      }, 20_000)
    }
  })
}
