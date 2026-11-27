import { create } from "zustand"
import { invoke } from "@tauri-apps/api/core"
import {
  STOPPED_LIVE_VIEWER_STATUS,
  type LiveViewerStatus,
} from "@/lib/live-viewer"
import { useSettingsStore } from "./settings-store"

/**
 * Runtime state of the Live Viewer server (not persisted — the persisted
 * on/off and port live in settings-store). Shared by the launch auto-start
 * and the settings UI so a failed auto-start shows up in Settings.
 */
interface LiveViewerState {
  status: LiveViewerStatus
  error: string | null
  busy: boolean
  refresh: () => Promise<void>
  start: (port: number) => Promise<void>
  stop: () => Promise<void>
}

async function fetchStatus(): Promise<LiveViewerStatus | null> {
  try {
    return await invoke<LiveViewerStatus>("get_live_viewer_status")
  } catch {
    return null
  }
}

export const useLiveViewerStore = create<LiveViewerState>((set, get) => ({
  status: STOPPED_LIVE_VIEWER_STATUS,
  error: null,
  busy: false,

  refresh: async () => {
    const status = await fetchStatus()
    if (status) set({ status, ...(status.running ? { error: null } : {}) })
  },

  start: async (port) => {
    if (get().busy) return
    set({ busy: true })
    try {
      const status = await invoke<LiveViewerStatus>("start_live_viewer", { port })
      set({ status, error: null })
      const settings = useSettingsStore.getState()
      settings.setLiveViewerEnabled(true)
      settings.setLiveViewerPort(status.port ?? port)
    } catch (e) {
      // "Already running" (a webview reload keeps the Rust server alive) is
      // success as far as the operator is concerned — ask what is actually
      // running rather than matching the error text.
      const status = await fetchStatus()
      if (status?.running) {
        set({ status, error: null })
        useSettingsStore.getState().setLiveViewerEnabled(true)
      } else {
        set({ status: status ?? STOPPED_LIVE_VIEWER_STATUS, error: String(e) })
      }
    } finally {
      set({ busy: false })
    }
  },

  stop: async () => {
    if (get().busy) return
    set({ busy: true })
    try {
      await invoke("stop_live_viewer")
      set({ error: null })
    } catch (e) {
      const status = await fetchStatus()
      // Rejects when it wasn't running — the outcome the operator wanted.
      if (status && !status.running) set({ error: null })
      else set({ error: String(e) })
    } finally {
      useSettingsStore.getState().setLiveViewerEnabled(false)
      const status = await fetchStatus()
      set({ status: status ?? STOPPED_LIVE_VIEWER_STATUS, busy: false })
    }
  },
}))
