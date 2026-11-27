import { describe, expect, it } from "vitest"
import type { VerseRenderData } from "@/types"
import {
  liveSlideKey,
  parsePort,
  pickLiveViewerUrl,
  sameLiveSlide,
  toLiveSlide,
  type LiveSlideSource,
} from "./live-viewer"

const scripture: VerseRenderData = {
  reference: "John 3:16-17 (KJV)",
  segments: [
    { verseNumber: 16, text: "For God so loved the world," },
    { verseNumber: 17, text: "For God sent not his Son" },
  ],
  presentedAt: 1234,
}

const lyrics: VerseRenderData = {
  reference: "Verse 1",
  segments: [
    { text: "Amazing grace, how sweet the sound", breakAfter: true },
    { text: "That saved a wretch like me", breakAfter: false },
  ],
  noAutoFade: true,
  presentedAt: 99,
  footerLabel: "Amazing Grace",
}

function source(patch: Partial<LiveSlideSource> = {}): LiveSlideSource {
  return {
    isLive: true,
    outputBlanked: false,
    liveVerse: scripture,
    presentationOnAir: false,
    ...patch,
  }
}

describe("toLiveSlide", () => {
  it("is null when not live", () => {
    expect(toLiveSlide(source({ isLive: false }))).toBeNull()
  })

  it("is null when the operator has blanked the output", () => {
    expect(toLiveSlide(source({ outputBlanked: true }))).toBeNull()
  })

  it("is null when there is no live verse", () => {
    expect(toLiveSlide(source({ liveVerse: null }))).toBeNull()
  })

  it("is null while a slide or video owns the output, even with a liveVerse left behind", () => {
    expect(toLiveSlide(source({ liveVerse: lyrics, presentationOnAir: true }))).toBeNull()
  })

  it("maps scripture and keeps verse numbers", () => {
    expect(toLiveSlide(source())).toEqual({
      reference: "John 3:16-17 (KJV)",
      segments: [
        { verseNumber: 16, text: "For God so loved the world," },
        { verseNumber: 17, text: "For God sent not his Son" },
      ],
    })
  })

  it("maps lyrics and keeps line breaks and the song title", () => {
    expect(toLiveSlide(source({ liveVerse: lyrics }))).toEqual({
      reference: "Verse 1",
      segments: [
        { text: "Amazing grace, how sweet the sound", breakAfter: true },
        { text: "That saved a wretch like me" },
      ],
      footerLabel: "Amazing Grace",
    })
  })

  it("copies only contract fields", () => {
    const withExtras = {
      ...lyrics,
      segments: lyrics.segments.map((s) => ({ ...s, internal: "x" })),
      somethingElse: 1,
    } as VerseRenderData
    const slide = toLiveSlide(source({ liveVerse: withExtras }))!
    expect(Object.keys(slide).sort()).toEqual(["footerLabel", "reference", "segments"])
    for (const seg of slide.segments) {
      for (const key of Object.keys(seg)) {
        expect(["text", "verseNumber", "breakAfter"]).toContain(key)
      }
    }
    expect(slide).not.toHaveProperty("presentedAt")
    expect(slide).not.toHaveProperty("noAutoFade")
  })

  it("does not alias the store's segment objects", () => {
    const slide = toLiveSlide(source())!
    expect(slide.segments[0]).not.toBe(scripture.segments[0])
  })
})

describe("liveSlideKey / sameLiveSlide", () => {
  it("ignores presentedAt re-stamps", () => {
    const a = toLiveSlide(source())
    const b = toLiveSlide(source({ liveVerse: { ...scripture, presentedAt: 5678 } }))
    expect(sameLiveSlide(a, b)).toBe(true)
  })

  it("treats null as equal only to null", () => {
    expect(sameLiveSlide(null, null)).toBe(true)
    expect(sameLiveSlide(null, toLiveSlide(source()))).toBe(false)
  })

  it("distinguishes text, reference, verse numbers, breaks and footer", () => {
    const base = { reference: "R", segments: [{ text: "a" }] }
    const key = liveSlideKey(base)
    expect(liveSlideKey({ ...base, reference: "S" })).not.toBe(key)
    expect(liveSlideKey({ ...base, segments: [{ text: "b" }] })).not.toBe(key)
    expect(liveSlideKey({ ...base, segments: [{ text: "a", verseNumber: 1 }] })).not.toBe(key)
    expect(liveSlideKey({ ...base, segments: [{ text: "a", breakAfter: true }] })).not.toBe(key)
    expect(liveSlideKey({ ...base, footerLabel: "Song" })).not.toBe(key)
  })

  it("normalises absent vs false/empty optional fields", () => {
    const base = { reference: "R", segments: [{ text: "a" }] }
    expect(
      liveSlideKey({ reference: "R", segments: [{ text: "a", breakAfter: false }], footerLabel: "" }),
    ).toBe(liveSlideKey(base))
  })

  it("is independent of key insertion order", () => {
    expect(liveSlideKey({ segments: [{ verseNumber: 1, text: "a" }], reference: "R" })).toBe(
      liveSlideKey({ reference: "R", segments: [{ text: "a", verseNumber: 1 }] }),
    )
  })
})

describe("parsePort", () => {
  it("accepts valid ports", () => {
    expect(parsePort("8090")).toBe(8090)
    expect(parsePort(" 1 ")).toBe(1)
    expect(parsePort("65535")).toBe(65535)
  })

  it("rejects everything else", () => {
    for (const bad of ["", "0", "65536", "80.5", "-1", "abc", "1e3"]) {
      expect(parsePort(bad)).toBeNull()
    }
  })
})

describe("pickLiveViewerUrl", () => {
  const urls = ["http://192.168.1.5:8090/", "http://10.0.0.2:8090/"]

  it("defaults to the best (first) url", () => {
    expect(pickLiveViewerUrl(urls, null)).toBe(urls[0])
  })

  it("keeps the operator's pick while it is still offered", () => {
    expect(pickLiveViewerUrl(urls, urls[1])).toBe(urls[1])
  })

  it("falls back when the pick disappears", () => {
    expect(pickLiveViewerUrl(urls, "http://172.16.0.9:8090/")).toBe(urls[0])
  })

  it("is null with no urls", () => {
    expect(pickLiveViewerUrl([], urls[0])).toBeNull()
  })
})
