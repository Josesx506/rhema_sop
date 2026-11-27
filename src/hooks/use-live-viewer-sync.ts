import { useEffect } from "react"
import { invoke } from "@tauri-apps/api/core"
import { useBroadcastStore } from "@/stores/broadcast-store"
import { useSettingsStore } from "@/stores/settings-store"
import { useLiveViewerStore } from "@/stores/live-viewer-store"
import { usePresentationOnAir } from "@/lib/presentation-broadcast"
import { liveSlideKey, toLiveSlide, type LiveSlide } from "@/lib/live-viewer"

function currentLiveSlide(): LiveSlide | null {
  const broadcast = useBroadcastStore.getState()
  return toLiveSlide({
    isLive: broadcast.isLive,
    outputBlanked: broadcast.outputBlanked,
    liveVerse: broadcast.liveVerse,
    presentationOnAir: usePresentationOnAir.getState().onAir !== null,
  })
}

/**
 * Push the on-air text to the Rust Live Viewer whenever it changes, starting
 * with the current state. Identical consecutive slides are sent once (the
 * transcript keepalive re-presents the same verse with a new presentedAt).
 * The backend accepts updates whether or not the server is running, so the
 * page is current the moment it is started. Returns the unsubscribe.
 */
export function startLiveViewerSync(): () => void {
  let lastKey: string | null = null

  const push = () => {
    const slide = currentLiveSlide()
    const key = liveSlideKey(slide)
    if (key === lastKey) return
    lastKey = key
    const forget = () => {
      // Let the next store change retry instead of trusting a failed send.
      if (lastKey === key) lastKey = null
    }
    try {
      void invoke("update_live_slide", { slide }).catch(forget)
    } catch {
      forget()
    }
  }

  push()
  const unsubBroadcast = useBroadcastStore.subscribe(push)
  const unsubPresentation = usePresentationOnAir.subscribe(push)
  return () => {
    unsubBroadcast()
    unsubPresentation()
  }
}

let autoStartAttempted = false

/**
 * Start the Live Viewer at launch when the operator left it on. Once per
 * page load (StrictMode mounts effects twice). Settings are hydrated before
 * the app renders (main.tsx). Failures land in the live-viewer store's
 * `error`, which the settings section shows.
 */
export function autoStartLiveViewer(): void {
  if (autoStartAttempted) return
  autoStartAttempted = true
  const { liveViewerEnabled, liveViewerPort } = useSettingsStore.getState()
  if (!liveViewerEnabled) {
    void useLiveViewerStore.getState().refresh()
    return
  }
  void useLiveViewerStore
    .getState()
    .start(liveViewerPort)
    .then(() => {
      const { error } = useLiveViewerStore.getState()
      if (error) console.warn(`[live-viewer] Auto-start failed: ${error}`)
    })
}

/** Mount once at the app root, next to useRemoteControl(). */
export function useLiveViewerSync() {
  useEffect(() => {
    autoStartLiveViewer()
    return startLiveViewerSync()
  }, [])
}
