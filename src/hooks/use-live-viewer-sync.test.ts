import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { VerseRenderData } from "@/types"

const mockInvoke = vi.fn()

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockInvoke(...args),
}))

vi.mock("@tauri-apps/api/event", () => ({
  emitTo: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("@tauri-apps/plugin-store", () => ({
  load: vi.fn(),
}))

const verse: VerseRenderData = {
  reference: "John 3:16 (KJV)",
  segments: [{ verseNumber: 16, text: "For God so loved the world" }],
  presentedAt: 1,
}

const lyrics: VerseRenderData = {
  reference: "Chorus",
  segments: [{ text: "How great is our God", breakAfter: true }],
  noAutoFade: true,
  footerLabel: "How Great Is Our God",
}

/** Fresh module graph per test: the stores and the once-per-load auto-start guard. */
async function loadModules() {
  vi.resetModules()
  const hook = await import("./use-live-viewer-sync")
  const { useBroadcastStore } = await import("@/stores/broadcast-store")
  const { useSettingsStore } = await import("@/stores/settings-store")
  const { useLiveViewerStore } = await import("@/stores/live-viewer-store")
  const presentation = await import("@/lib/presentation-broadcast")
  return { ...hook, useBroadcastStore, useSettingsStore, useLiveViewerStore, presentation }
}

function slidePushes() {
  return mockInvoke.mock.calls
    .filter(([cmd]) => cmd === "update_live_slide")
    .map(([, args]) => (args as { slide: unknown }).slide)
}

async function flush() {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

describe("startLiveViewerSync", () => {
  let stop: (() => void) | null = null

  beforeEach(() => {
    mockInvoke.mockReset()
    mockInvoke.mockResolvedValue(undefined)
  })

  afterEach(() => {
    stop?.()
    stop = null
  })

  it("pushes the initial state on start, null when nothing is on air", async () => {
    const m = await loadModules()
    stop = m.startLiveViewerSync()
    expect(slidePushes()).toEqual([null])
  })

  it("pushes the initial on-air verse", async () => {
    const m = await loadModules()
    m.useBroadcastStore.setState({ isLive: true, liveVerse: verse })
    stop = m.startLiveViewerSync()
    expect(slidePushes()).toEqual([
      { reference: "John 3:16 (KJV)", segments: [{ verseNumber: 16, text: "For God so loved the world" }] },
    ])
  })

  it("pushes on every real change", async () => {
    const m = await loadModules()
    m.useBroadcastStore.setState({ isLive: true })
    stop = m.startLiveViewerSync()
    m.useBroadcastStore.getState().setLiveVerse(verse)
    m.useBroadcastStore.getState().setLiveVerse(lyrics)
    expect(slidePushes()).toEqual([
      null,
      expect.objectContaining({ reference: "John 3:16 (KJV)" }),
      {
        reference: "Chorus",
        segments: [{ text: "How great is our God", breakAfter: true }],
        footerLabel: "How Great Is Our God",
      },
    ])
  })

  it("does not push on unrelated store changes or identical content", async () => {
    const m = await loadModules()
    m.useBroadcastStore.setState({ isLive: true, liveVerse: verse })
    stop = m.startLiveViewerSync()
    m.useBroadcastStore.getState().setAutoLive(false)
    m.useBroadcastStore.getState().setDesignerOpen(true)
    // Keepalive-style re-present: same text, new object and presentedAt.
    m.useBroadcastStore.getState().setLiveVerse({ ...verse, presentedAt: 2 })
    expect(slidePushes()).toHaveLength(1)
  })

  it("pushes null when going off air and when blanked, and the text again after", async () => {
    const m = await loadModules()
    m.useBroadcastStore.setState({ isLive: true, liveVerse: verse })
    stop = m.startLiveViewerSync()
    m.useBroadcastStore.getState().setLive(false)
    m.useBroadcastStore.getState().setLive(true)
    m.useBroadcastStore.getState().setOutputBlanked(true)
    m.useBroadcastStore.getState().setOutputBlanked(false)
    const pushes = slidePushes()
    expect(pushes.map((p) => (p === null ? null : "verse"))).toEqual([
      "verse",
      null,
      "verse",
      null,
      "verse",
    ])
  })

  it("pushes null while a slide is on air and the verse when it returns", async () => {
    const m = await loadModules()
    m.useBroadcastStore.setState({ isLive: true, liveVerse: lyrics })
    stop = m.startLiveViewerSync()
    m.presentation.presentSlide("data:image/png;base64,AAAA")
    // The store keeps the stale lyrics — the phone must not.
    expect(m.useBroadcastStore.getState().liveVerse).not.toBeNull()
    m.presentation.clearPresentation()
    expect(slidePushes().map((p) => (p === null ? null : "lyrics"))).toEqual([
      "lyrics",
      null,
      "lyrics",
    ])
  })

  it("pushes null while a video is on air", async () => {
    const m = await loadModules()
    m.useBroadcastStore.setState({ isLive: true, liveVerse: verse })
    stop = m.startLiveViewerSync()
    m.presentation.presentVideo("asset://video.mp4")
    expect(slidePushes().at(-1)).toBeNull()
  })

  it("swallows invoke rejections and synchronous throws", async () => {
    const m = await loadModules()
    mockInvoke.mockRejectedValue("command update_live_slide not found")
    m.useBroadcastStore.setState({ isLive: true })
    expect(() => {
      stop = m.startLiveViewerSync()
    }).not.toThrow()
    mockInvoke.mockImplementation(() => {
      throw new Error("no IPC")
    })
    expect(() => m.useBroadcastStore.getState().setLiveVerse(verse)).not.toThrow()
    await flush()
  })

  it("retries the same content after a failed push", async () => {
    const m = await loadModules()
    mockInvoke.mockRejectedValueOnce("backend not ready")
    m.useBroadcastStore.setState({ isLive: true, liveVerse: verse })
    stop = m.startLiveViewerSync()
    await flush()
    m.useBroadcastStore.getState().setAutoLive(false)
    expect(slidePushes()).toHaveLength(2)
    m.useBroadcastStore.getState().setAutoLive(true)
    expect(slidePushes()).toHaveLength(2)
  })

  it("stops pushing after unsubscribe", async () => {
    const m = await loadModules()
    m.useBroadcastStore.setState({ isLive: true })
    m.startLiveViewerSync()()
    m.useBroadcastStore.getState().setLiveVerse(verse)
    expect(slidePushes()).toEqual([null])
  })
})

describe("autoStartLiveViewer", () => {
  beforeEach(() => {
    mockInvoke.mockReset()
  })

  function commands() {
    return mockInvoke.mock.calls.map(([cmd, args]) => [cmd, args])
  }

  it("starts with the persisted port when enabled", async () => {
    const m = await loadModules()
    const status = { running: true, port: 9001, urls: ["http://192.168.1.5:9001/"] }
    mockInvoke.mockImplementation(async (cmd: string) =>
      cmd === "start_live_viewer" ? status : undefined,
    )
    m.useSettingsStore.setState({ liveViewerEnabled: true, liveViewerPort: 9001 })
    m.autoStartLiveViewer()
    await flush()
    expect(commands()).toContainEqual(["start_live_viewer", { port: 9001 }])
    expect(m.useLiveViewerStore.getState().status).toEqual(status)
    expect(m.useLiveViewerStore.getState().error).toBeNull()
  })

  it("does not start when disabled (only reads the status)", async () => {
    const m = await loadModules()
    mockInvoke.mockResolvedValue({ running: false, port: null, urls: [] })
    m.autoStartLiveViewer()
    await flush()
    expect(commands().map(([cmd]) => cmd)).toEqual(["get_live_viewer_status"])
  })

  it("runs once per page load", async () => {
    const m = await loadModules()
    mockInvoke.mockResolvedValue({ running: true, port: 8090, urls: [] })
    m.useSettingsStore.setState({ liveViewerEnabled: true })
    m.autoStartLiveViewer()
    m.autoStartLiveViewer()
    await flush()
    expect(commands().filter(([cmd]) => cmd === "start_live_viewer")).toHaveLength(1)
  })

  it("treats 'already running' as success", async () => {
    const m = await loadModules()
    const status = { running: true, port: 8090, urls: ["http://10.0.0.2:8090/"] }
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "start_live_viewer") throw "Live viewer is already running"
      if (cmd === "get_live_viewer_status") return status
    })
    m.useSettingsStore.setState({ liveViewerEnabled: true })
    m.autoStartLiveViewer()
    await flush()
    expect(m.useLiveViewerStore.getState().status).toEqual(status)
    expect(m.useLiveViewerStore.getState().error).toBeNull()
  })

  it("surfaces a bind failure without throwing, and keeps the viewer enabled", async () => {
    const m = await loadModules()
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    mockInvoke.mockImplementation(async (cmd: string) => {
      if (cmd === "start_live_viewer") throw "Address already in use (port 8090)"
      if (cmd === "get_live_viewer_status") return { running: false, port: null, urls: [] }
    })
    m.useSettingsStore.setState({ liveViewerEnabled: true })
    expect(() => m.autoStartLiveViewer()).not.toThrow()
    await flush()
    expect(m.useLiveViewerStore.getState().error).toBe("Address already in use (port 8090)")
    expect(m.useLiveViewerStore.getState().status.running).toBe(false)
    expect(m.useSettingsStore.getState().liveViewerEnabled).toBe(true)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Address already in use"))
    warn.mockRestore()
  })
})
