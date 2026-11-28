export const PHOTO_FRAME_PLUGIN_ID = "google-photos";
export const PHOTOS_CALLBACK_PATH = "/api/dashboard/google-photos/callback";

export function supportsPhotoFrameLayout(layout: string | undefined): boolean {
  return layout === "dashboard" || layout === `plugin:${PHOTO_FRAME_PLUGIN_ID}`;
}

export interface PhotoAlbum {
  id: string;
  title: string;
}

/** Public dashboard settings. Google access credentials remain on the server. */
export interface PhotoFrameStatus {
  available: boolean;
  connected: boolean;
  canConfigure: boolean;
  albumId: string | null;
}

export interface PhotoFrameSnapshot {
  albumId: string | null;
  photos: string[];
}

export interface PhotoImport {
  id: string;
  stage: "picking" | "ready" | "importing" | "complete";
  pollMs?: number;
  photos: Array<{ id: string; name: string; status: "pending" | "added" | "failed" | "unconfirmed" }>;
}
