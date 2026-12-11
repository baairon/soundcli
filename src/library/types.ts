export type SourceId = "youtube" | "soundcloud" | "spotify" | "link" | "local";

/** Human label and top-level library folder name per source. */
export const SOURCE_LABELS: Record<SourceId, string> = {
  youtube: "YouTube",
  soundcloud: "SoundCloud",
  spotify: "Spotify",
  link: "Links",
  // Audio the user dropped into the library folder themselves; adopted by the
  // reconcile rescan rather than written by a download.
  local: "Local",
};

/**
 * The canonical library id for a track: owner-qualified when the track came
 * from someone's collection so the same song from two handles stays two
 * entries. Every writer (queue upsert, restore dedupe, migration) must build
 * ids through this so they agree.
 */
export function libId(
  source: SourceId,
  trackId: string,
  owner?: string,
): string {
  return owner ? `${source}:${owner}:${trackId}` : `${source}:${trackId}`;
}

export interface Track {
  /** Stable id, e.g. "youtube:dQw4w9WgXcQ". */
  id: string;
  source: SourceId;
  sourceTrackId: string;
  title: string;
  artist?: string;
  album?: string;
  durationSec?: number;
  /** Absolute path to the downloaded audio file. */
  filePath: string;
  /** Byte size of the audio file, recorded so a renamed file can be re-linked. */
  fileSize?: number;
  /**
   * Whether the file holds lossless audio, read from the file itself (see
   * reconcile). Unset on a hand-added song means it has not been read yet;
   * a download is never lossless and never carries this.
   */
  lossless?: boolean;
  webpageUrl?: string;
  /** Playlist this track was downloaded under, if any. */
  playlist?: string;
  /**
   * 1-based position in that playlist's source feed. Restamped on every
   * "download all" pass, so the drill-in mirrors the platform's own order.
   */
  playlistPos?: number;
  /**
   * Normalized lowercase handle whose collection this came from (unset for
   * Spotify, for what a pasted link saved, and for pre-owner downloads
   * awaiting migration).
   */
  owner?: string;
  /**
   * Saved from a link that names no handle (a pasted playlist or song): it has
   * no owner on purpose, so the owner migration leaves it where it is.
   */
  fromLink?: true;
  /** ISO timestamp of when it entered the library. */
  addedAt: string;
  /** For Spotify-sourced tracks: the original Spotify id we matched from. */
  spotifyId?: string;
}

export interface LibraryIndex {
  version: 1;
  tracks: Record<string, Track>;
}
