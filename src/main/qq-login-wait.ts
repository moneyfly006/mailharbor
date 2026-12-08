/**
 * 「超大附件需要 QQ 网页登录」等待队列。
 *
 * 当 QQ 超大附件链接下载失败且错误属于登录失效（页面提示「登录QQ邮箱」/登录已过期）时，
 * 把邮件记到这里：界面显示横幅提示「有 N 封需要登录 QQ 网页」，
 * 登录窗口关闭后自动重试这些邮件（不需要用户逐条点重试）。
 */
interface WaitingItem {
  messageId: number
  accountId: number
  at: number
}

const waiting = new Map<number, WaitingItem>()
let notifier: ((count: number) => void) | null = null

export function setQqLoginWaitNotifier(fn: ((count: number) => void) | null): void {
  notifier = fn
  try {
    notifier?.(waiting.size)
  } catch {
    /* ignore */
  }
}

export function markQqLoginWaiting(messageId: number, accountId: number): void {
  if (!Number.isSafeInteger(messageId) || messageId <= 0) return
  waiting.set(messageId, { messageId, accountId, at: Date.now() })
  try {
    notifier?.(waiting.size)
  } catch {
    /* ignore */
  }
}

export function clearQqLoginWaiting(messageId: number): void {
  if (waiting.delete(messageId)) {
    try {
      notifier?.(waiting.size)
    } catch {
      /* ignore */
    }
  }
}

export function qqLoginWaitingCount(): number {
  return waiting.size
}

/** 取出全部等待项并清空（登录后自动重试用） */
export function takeQqLoginWaiting(): WaitingItem[] {
  const list = [...waiting.values()]
  waiting.clear()
  try {
    notifier?.(0)
  } catch {
    /* ignore */
  }
  return list
}
