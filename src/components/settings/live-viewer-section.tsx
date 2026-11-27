import { useEffect, useState } from "react"
import { CheckIcon, CopyIcon } from "lucide-react"
import { QRCodeSVG } from "qrcode.react"
import { toast } from "sonner"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { StatusDot } from "@/components/settings/status-dot"
import { parsePort, pickLiveViewerUrl } from "@/lib/live-viewer"
import { useLiveViewerStore } from "@/stores/live-viewer-store"
import { useSettingsStore } from "@/stores/settings-store"

/** Network addresses can change (Wi-Fi switch) while the dialog is open. */
const STATUS_POLL_MS = 3000

/**
 * Fork: Settings → Remote Control → Live Viewer. Starts/stops the read-only
 * phone page and shows its address as text and a QR code. All server state
 * lives in useLiveViewerStore; this component only renders it.
 */
export function LiveViewerSection() {
  const savedPort = useSettingsStore((s) => s.liveViewerPort)
  const status = useLiveViewerStore((s) => s.status)
  const error = useLiveViewerStore((s) => s.error)
  const busy = useLiveViewerStore((s) => s.busy)
  const [portInput, setPortInput] = useState(String(savedPort))
  const [portError, setPortError] = useState<string | null>(null)
  const [selectedUrl, setSelectedUrl] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    const { refresh } = useLiveViewerStore.getState()
    void refresh()
    const interval = setInterval(() => void refresh(), STATUS_POLL_MS)
    return () => clearInterval(interval)
  }, [])

  // Show the port actually bound while running.
  const shownPort = status.running && status.port ? String(status.port) : portInput
  const url = status.running ? pickLiveViewerUrl(status.urls, selectedUrl) : null

  const handleToggle = async () => {
    const { start, stop } = useLiveViewerStore.getState()
    if (status.running) {
      await stop()
      return
    }
    const port = parsePort(portInput)
    if (port === null) {
      setPortError("Enter a port between 1 and 65535")
      return
    }
    setPortError(null)
    await start(port)
  }

  const handleCopy = async () => {
    if (!url) return
    try {
      await navigator.clipboard.writeText(url)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch (e) {
      toast.error("Could not copy the address", { description: String(e) })
    }
  }

  const shownError = portError ?? error

  return (
    <div className="flex flex-col gap-3">
      <label className="text-xs font-medium uppercase tracking-wider text-muted-foreground">
        Live Viewer
      </label>
      <div className="flex items-center gap-3">
        <div className="flex items-center gap-2 flex-1">
          <label htmlFor="live-viewer-port" className="text-xs text-muted-foreground">
            Port
          </label>
          <Input
            id="live-viewer-port"
            type="number"
            value={shownPort}
            onChange={(e) => setPortInput(e.target.value)}
            className="h-7 w-24 text-xs"
            disabled={status.running || busy}
          />
        </div>
        <StatusDot running={status.running} label="Serving" />
        <Button
          size="sm"
          variant={status.running ? "destructive" : "default"}
          onClick={() => void handleToggle()}
          disabled={busy}
          className="text-xs"
        >
          {status.running ? "Stop" : "Start"}
        </Button>
      </div>
      {shownError && <p className="text-[0.625rem] text-red-500">{shownError}</p>}

      {status.running && status.urls.length === 0 && (
        <p className="text-[0.625rem] text-amber-500">
          This computer isn&apos;t connected to a network, so phones can&apos;t reach the
          page. Join the Wi-Fi the congregation uses.
        </p>
      )}

      {url && (
        <div className="flex items-start gap-4 rounded-lg border border-border bg-card p-3">
          {/* White plate = quiet zone, so it scans in the dark theme too. */}
          <div className="shrink-0 rounded-md bg-white p-1">
            <QRCodeSVG
              value={url}
              size={180}
              marginSize={4}
              bgColor="#ffffff"
              fgColor="#000000"
              title={`QR code for ${url}`}
            />
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <p className="text-[0.625rem] text-muted-foreground">
              Scan with a phone camera, or open:
            </p>
            <div className="flex items-center gap-1.5">
              <code className="min-w-0 flex-1 truncate rounded bg-muted px-1.5 py-1 font-mono text-xs select-all">
                {url}
              </code>
              <Button
                size="icon"
                variant="outline"
                className="size-7 shrink-0"
                onClick={() => void handleCopy()}
                aria-label="Copy address"
              >
                {copied ? <CheckIcon className="size-3.5" /> : <CopyIcon className="size-3.5" />}
              </Button>
            </div>
            {status.urls.length > 1 && (
              <div className="flex flex-col gap-1">
                <label
                  id="live-viewer-url-label"
                  className="text-[0.625rem] text-muted-foreground"
                >
                  This computer has several network addresses. If phones can&apos;t
                  connect, try another:
                </label>
                <Select value={url} onValueChange={setSelectedUrl}>
                  <SelectTrigger
                    aria-labelledby="live-viewer-url-label"
                    className="h-7 w-full text-xs"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {status.urls.map((u) => (
                      <SelectItem key={u} value={u} className="font-mono text-xs">
                        {u}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            )}
          </div>
        </div>
      )}

      <p className="text-[0.625rem] text-muted-foreground">
        A read-only web page showing the verse or lyrics on air, for when the projector
        fails. Phones must be on the same Wi-Fi as this computer. Viewers can&apos;t
        control anything.
      </p>
    </div>
  )
}
