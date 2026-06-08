export interface LocalTrack {
  id: string;
  title: string;
  artist: string;
  durationSeconds: number;
  filePath: string;
  fileSizeBytes: number;
  sha256Checksum: string;
  createdAt: string;
}

export interface VaultPlaylist {
  id: string;
  name: string;
  tracks: LocalTrack[];
  createdAt: string;
}

export interface PurgeReport {
  purgedBytes: number;
  cachedTelemetryCleared: boolean;
  externalConnectionsClosed: number;
  timestamp: string;
}

export interface IPistonMusicStreamPort {
  /**
   * Initializes local playback for a secured media file from the secure local storage.
   * Runs offline with low-latency and no external buffering requests.
   */
  playTrackLocally(trackId: string): Promise<void>;

  /**
   * Scans local secure directories and syncs track metadata.
   */
  syncLocalMetadata(): Promise<LocalTrack[]>;

  /**
   * Completely purges all temporary files, local telemetry logs,
   * cached track headers, and terminates any accidental external endpoints.
   * Essential for Zero-Trust environments.
   */
  forcePurgeCloudDependencies(): Promise<PurgeReport>;
}
