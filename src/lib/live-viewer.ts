/**
 * Live Viewer (fork-owned): pure mapping from broadcast state to what the
 * read-only phone page shows. The Rust side serves the page and holds the
 * latest slide; this module decides what that slide is.
 *
 * No runtime imports — everything here is plain data in, plain data out.
 */

import type { VerseRenderData } from "@/types"

export const DEFAULT_LIVE_VIEWER_PORT = 8090

/** Mirrors the Rust `LiveSlide` (serde camelCase). */
export interface LiveSlideSegment {
  text: string
  verseNumber?: number
  breakAfter?: boolean
}

export interface LiveSlide {
  reference: string
  segments: LiveSlideSegment[]
  footerLabel?: string
}

/** Mirrors the Rust `LiveViewerStatus`. `urls` are best first, empty when stopped. */
export interface LiveViewerStatus {
  running: boolean
  port: number | null
  urls: string[]
}

export const STOPPED_LIVE_VIEWER_STATUS: LiveViewerStatus = {
  running: false,
  port: null,
  urls: [],
}

/** The slice of app state that decides what the projector's text layer shows. */
export interface LiveSlideSource {
  isLive: boolean
  outputBlanked: boolean
  liveVerse: VerseRenderData | null
  /**
   * True while a slide image or video owns the output. Presenting one does
   * NOT clear `liveVerse` (see presentation-broadcast.ts — the verse is only
   * displaced visually, the output draws presentation content over it), so
   * without this the phones would keep showing the last lyrics under an
   * announcement slide.
   */
  presentationOnAir: boolean
}

/**
 * What the phones should show, or null for "nothing on air". Text is
 * returned exactly when the projector's text layer would be showing it.
 * The output window's idle fade is deliberately not replicated: phones
 * keep the text until it changes.
 */
export function toLiveSlide(source: LiveSlideSource): LiveSlide | null {
  const { isLive, outputBlanked, liveVerse, presentationOnAir } = source
  if (!isLive || outputBlanked || presentationOnAir || !liveVerse) return null

  const segments = liveVerse.segments.map((seg) => {
    const out: LiveSlideSegment = { text: seg.text }
    if (typeof seg.verseNumber === "number") out.verseNumber = seg.verseNumber
    if (seg.breakAfter) out.breakAfter = true
    return out
  })
  const slide: LiveSlide = { reference: liveVerse.reference, segments }
  if (liveVerse.footerLabel) slide.footerLabel = liveVerse.footerLabel
  return slide
}

/**
 * Stable identity of a slide's content. `toLiveSlide` builds objects with a
 * fixed key order and no undefined fields, so JSON is canonical; segments are
 * re-normalised here too so hand-built slides compare the same way.
 */
export function liveSlideKey(slide: LiveSlide | null): string {
  if (!slide) return "null"
  return JSON.stringify([
    slide.reference,
    slide.footerLabel || null,
    slide.segments.map((s) => [
      s.text,
      typeof s.verseNumber === "number" ? s.verseNumber : null,
      s.breakAfter === true,
    ]),
  ])
}

export function sameLiveSlide(a: LiveSlide | null, b: LiveSlide | null): boolean {
  return liveSlideKey(a) === liveSlideKey(b)
}

/** Port from a text field, or null when it isn't a usable TCP port. */
export function parsePort(input: string): number | null {
  const trimmed = input.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const port = Number(trimmed)
  return port >= 1 && port <= 65535 ? port : null
}

/** The URL the QR code should encode: the operator's pick if still offered, else the best one. */
export function pickLiveViewerUrl(urls: string[], selected: string | null): string | null {
  if (selected && urls.includes(selected)) return selected
  return urls[0] ?? null
}
