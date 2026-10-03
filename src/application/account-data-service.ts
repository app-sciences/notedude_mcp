import type { OAuthService } from "../oauth/service.js";

export interface DeletedAudioData {
  audioNotes: number;
  notes: number;
  objects: number;
}

export interface AccountDataStore {
  /**
   * Removes the user's stored audio, their audio metadata, and the notes that were created
   * from audio. Notes the user wrote themselves are never touched.
   */
  deleteAudioData(uid: string): Promise<DeletedAudioData>;
}

export class AccountDataService {
  readonly #store: AccountDataStore;
  readonly #oauth: OAuthService;

  constructor(dependencies: { store: AccountDataStore; oauth: OAuthService }) {
    this.#store = dependencies.store;
    this.#oauth = dependencies.oauth;
  }

  /** Grants are revoked only after deletion succeeds, so a failed attempt can be retried. */
  async deleteAudioData(uid: string): Promise<DeletedAudioData> {
    const result = await this.#store.deleteAudioData(uid);
    await this.#oauth.revokeAllForUser(uid);
    return result;
  }
}
