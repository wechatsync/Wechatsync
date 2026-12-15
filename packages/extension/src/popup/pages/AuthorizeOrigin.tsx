import { useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { ShieldAlert, Check, X } from 'lucide-react'
import type { PendingOriginRequest } from '../../lib/trusted-origins'

export function AuthorizeOriginPage() {
  const [searchParams] = useSearchParams()
  const targetOrigin = searchParams.get('origin') || undefined
  const [request, setRequest] = useState<PendingOriginRequest | null>(null)
  const [submitting, setSubmitting] = useState(false)

  useEffect(() => {
    chrome.runtime.sendMessage({
      type: 'GET_PENDING_ORIGIN_REQUEST',
      payload: targetOrigin ? { origin: targetOrigin } : undefined,
    })
      .then((resp) => {
        if (resp?.request) {
          setRequest(resp.request)
        } else {
          window.close()
        }
      })
      .catch(() => window.close())
  }, [targetOrigin])

  const handleResolve = async (allow: boolean) => {
    if (!request || submitting) return
    setSubmitting(true)
    try {
      await chrome.runtime.sendMessage({
        type: 'RESOLVE_ORIGIN_AUTH',
        payload: { origin: request.origin, allow },
      })
    } finally {
      window.close()
    }
  }

  if (!request) {
    return (
      <div className="h-screen flex items-center justify-center bg-background text-sm text-muted-foreground">
        加载中...
      </div>
    )
  }

  return (
    <div className="min-h-screen flex flex-col bg-background text-foreground p-5">
      {/* Header */}
      <div className="flex items-center gap-2.5 pb-4 border-b">
        <img src="/assets/icon-48.png" alt="Logo" className="w-6 h-6" />
        <h1 className="font-semibold text-base">网站授权请求</h1>
      </div>

      {/* Body */}
      <div className="flex-1 py-4 space-y-4">
        <div className="flex items-start gap-2.5 p-3 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800">
          <ShieldAlert className="w-5 h-5 text-amber-600 dark:text-amber-400 flex-shrink-0 mt-0.5" />
          <div className="min-w-0 flex-1">
            <p className="text-xs text-amber-900 dark:text-amber-200 font-medium">
              以下网站请求调用文章同步助手 API
            </p>
            <p className="font-mono text-sm font-semibold text-amber-950 dark:text-amber-100 break-all mt-1">
              {request.origin}
            </p>
            {request.title && (
              <p className="text-xs text-muted-foreground truncate mt-0.5">
                {request.title}
              </p>
            )}
          </div>
        </div>

        <div className="space-y-2 text-xs text-muted-foreground">
          <p className="font-medium text-foreground">允许后，该网站将可以：</p>
          <ul className="space-y-1.5 pl-4 list-disc">
            <li>读取你已登录的同步平台列表</li>
            <li>向已登录平台及自建站点草稿箱发起文章同步</li>
          </ul>
          <p className="pt-1 text-[11px]">
            仅对你信任的编辑器网站授权，可随时在「设置 → 网页 API 白名单」中撤销。
          </p>
        </div>
      </div>

      {/* Footer buttons */}
      <div className="flex items-center gap-2.5 pt-3 border-t">
        <button
          onClick={() => handleResolve(false)}
          disabled={submitting}
          className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg border border-border bg-background hover:bg-muted text-sm font-medium transition-colors disabled:opacity-50"
        >
          <X className="w-4 h-4" />
          拒绝
        </button>
        <button
          onClick={() => handleResolve(true)}
          disabled={submitting}
          className="flex-1 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-primary text-primary-foreground hover:opacity-90 text-sm font-medium transition-opacity disabled:opacity-50"
        >
          <Check className="w-4 h-4" />
          允许该网站
        </button>
      </div>
    </div>
  )
}
