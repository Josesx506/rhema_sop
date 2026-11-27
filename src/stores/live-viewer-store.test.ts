import { beforeEach, describe, expect, it, vi } from "vitest"

const mockInvoke = vi.fn()

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}))

vi.mock("@tauri-apps/plugin-store", () => ({
  load: vi.fn(),
}))

import { useLiveViewerStore } from "./live-viewer-store"
import { useSettingsStore } from "./settings-store"
import { STOPPED_LIVE_VIEWER_STATUS } from "@/lib/live-viewer"

const running = { running: true, port: 8095, urls: ["http://192.168.1.5:8095/"] }

describe("live viewer store", () => {
  beforeEach(() => {
    mockInvoke.mockReset()
    useLiveViewerStore.setState({ status: STOPPED_LIVE_VIEWER_STATUS, error: null, busy: false })
    useSettingsStore.setState({ liveViewerEnabled: false, liveViewerPort: 8090 })
  })

  it("a successful start persists enabled and the bound port", async () => {
    mockInvoke.mockResolvedValue(running)
    await useLiveViewerStore.getState().start(8095)
    expect(mockInvoke).toHaveBeenCalledWith("start_live_viewer", { port: 8095 })
    expect(useLiveViewerStore.getState().status).toEqual(running)
    expect(useSettingsStore.getState().liveViewerEnabled).toBe(true)
    expect(useSettingsStore.getState().liveViewerPort).toBe(8095)
    expect(useLiveViewerStore.getState().busy).toBe(false)
  })

  it("a failed start shows the error and leaves the settings alone", async () => {
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "start_live_viewer") throw "port 8095 is in use"
      return STOPPED_LIVE_VIEWER_STATUS
    })
    await useLiveViewerStore.getState().start(8095)
    expect(useLiveViewerStore.getState().error).toBe("port 8095 is in use")
    expect(useSettingsStore.getState().liveViewerEnabled).toBe(false)
    expect(useSettingsStore.getState().liveViewerPort).toBe(8090)
  })

  it("stop disables the viewer and refreshes the status", async () => {
    useSettingsStore.setState({ liveViewerEnabled: true })
    useLiveViewerStore.setState({ status: running })
    mockInvoke.mockImplementation(async (cmd: string) =>
      cmd === "get_live_viewer_status" ? STOPPED_LIVE_VIEWER_STATUS : undefined,
    )
    await useLiveViewerStore.getState().stop()
    expect(mockInvoke).toHaveBeenCalledWith("stop_live_viewer")
    expect(useSettingsStore.getState().liveViewerEnabled).toBe(false)
    expect(useLiveViewerStore.getState().status).toEqual(STOPPED_LIVE_VIEWER_STATUS)
    expect(useLiveViewerStore.getState().error).toBeNull()
  })

  it("stop when it was not running is not an error", async () => {
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "stop_live_viewer") throw "not running"
      return STOPPED_LIVE_VIEWER_STATUS
    })
    await useLiveViewerStore.getState().stop()
    expect(useLiveViewerStore.getState().error).toBeNull()
  })

  it("refresh tolerates the command being unavailable", async () => {
    mockInvoke.mockRejectedValue("unknown command")
    await expect(useLiveViewerStore.getState().refresh()).resolves.toBeUndefined()
    expect(useLiveViewerStore.getState().status).toEqual(STOPPED_LIVE_VIEWER_STATUS)
  })

  it("refresh picks up the urls", async () => {
    mockInvoke.mockResolvedValue(running)
    await useLiveViewerStore.getState().refresh()
    expect(useLiveViewerStore.getState().status.urls).toEqual(running.urls)
  })
})
