/**
 * Fork: one shared answer to "is this the same song?", used by catalog
 * imports and by setlist loading so both agree.
 *
 * Ids cannot be that answer: every import path re-issues fresh uuids (see
 * cloneSongWithFreshIds), so re-importing the same file would otherwise pile
 * up copies. Identity is therefore title + artist, normalized — the only two
 * fields every source format (catalog JSON, OpenLyrics, OpenSong,
 * ProPresenter, setlist files) reliably carries.
 */
import type { Song } from "@/types/songs"

/** Curly apostrophes are everywhere in the ProPresenter catalog, so
 * "Jesus’ Name" and "Jesus' Name" must key the same. */
const APOSTROPHES = /[‘’ʼ]/g

function normalize(text: string): string {
  return text
    .normalize("NFC")
    .replace(APOSTROPHES, "'")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
}

/**
 * Normalized identity for a song: `"<title> <artist>"`. Deliberately plain —
 * no article stripping or punctuation removal — so an operator can predict
 * which two songs will be treated as one.
 */
export function songIdentityKey(song: Pick<Song, "title" | "artist">): string {
  return `${normalize(song.title)} ${normalize(song.artist ?? "")}`
}

export interface SongDedupeResult {
  /** Incoming songs not already present, in their original order. */
  added: Song[]
  /** Incoming songs dropped as repeats, in their original order. */
  duplicates: Song[]
}

/**
 * Split `incoming` into the songs worth adding and the repeats. A song is a
 * repeat when its identity matches something in `existing` or an earlier
 * entry of `incoming` itself (a file with internal repeats collapses too).
 * Pure: no ids are generated and neither argument is mutated.
 */
export function dedupeIncomingSongs(incoming: Song[], existing: Song[]): SongDedupeResult {
  const seen = new Set(existing.map(songIdentityKey))
  const added: Song[] = []
  const duplicates: Song[] = []
  for (const song of incoming) {
    const key = songIdentityKey(song)
    if (seen.has(key)) {
      duplicates.push(song)
      continue
    }
    seen.add(key)
    added.push(song)
  }
  return { added, duplicates }
}

/**
 * Everything an operator can see or edit about a song, with ids and dates
 * left out: two copies of one song never share section ids, so the
 * arrangement is compared as positions in the section list instead.
 */
function contentFingerprint(song: Song): string {
  const position = new Map(song.sections.map((section, index) => [section.id, index]))
  return JSON.stringify([
    song.title,
    song.artist ?? "",
    song.ccliNumber ?? "",
    song.linesPerBlock ?? 0,
    song.sections.map((section) => [section.label, section.lines]),
    song.arrangement.map((id) => position.get(id) ?? id),
  ])
}

/** True when two songs present identically (ids and dates aside). */
export function sameSongContent(a: Song, b: Song): boolean {
  return contentFingerprint(a) === contentFingerprint(b)
}

export interface SongMergeResult extends SongDedupeResult {
  /** Replacements for catalog songs the file holds a newer version of. Each
   * keeps the catalog song's id and createdAt, so setlists and saved setlist
   * files that point at it still resolve. */
  updated: Song[]
}

/**
 * Like dedupeIncomingSongs, but an incoming song that matches a catalog song
 * replaces it when the incoming copy is strictly newer (`updatedAt`) and its
 * content actually differs. Older, same-age, undated and identical copies
 * stay duplicates, so re-importing an old export can never roll back a newer
 * edit. Pure: nothing is mutated.
 */
export function mergeIncomingSongs(incoming: Song[], existing: Song[]): SongMergeResult {
  const current = new Map(existing.map((song) => [songIdentityKey(song), song]))
  const addedKeys = new Set<string>()
  const added: Song[] = []
  const updated = new Map<string, Song>()
  const duplicates: Song[] = []
  for (const song of incoming) {
    const key = songIdentityKey(song)
    const match = current.get(key)
    if (!match) {
      current.set(key, song)
      addedKeys.add(key)
      added.push(song)
      continue
    }
    const newer = (song.updatedAt || 0) > (match.updatedAt || 0)
    if (addedKeys.has(key) || !newer || sameSongContent(song, match)) {
      duplicates.push(song)
      continue
    }
    const replacement = { ...song, id: match.id, createdAt: match.createdAt }
    current.set(key, replacement)
    updated.set(key, replacement)
  }
  return { added, updated: [...updated.values()], duplicates }
}
