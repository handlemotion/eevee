import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  MAX_KNOWN_SPEAKERS,
  MAX_VOICE_PROFILE_EMBEDDINGS,
  SPEAKER_EMBEDDING_MODEL_ID,
  l2Normalize,
  normalizeKnownSpeakers,
  validateVoiceEmbeddings,
  type KnownSpeaker,
  type VoiceProfile,
} from '@eevee/shared';

/**
 * Local main-process persistence for the user's enrolled voiceprint and
 * dynamically learned household voices (`<userData>/voice-profile.json`, 0600).
 *
 * Synced with cloud `/v1/voice-profile` when signed in, and works fully offline
 * when using a local API key.
 */
export class VoiceProfileStore {
  private readonly filePath: string;
  private cached: VoiceProfile | null | undefined = undefined;

  constructor(userDataDir: string) {
    mkdirSync(userDataDir, { recursive: true });
    this.filePath = join(userDataDir, 'voice-profile.json');
  }

  get(): VoiceProfile | null {
    if (this.cached !== undefined) {
      return this.cached ? this.clone(this.cached) : null;
    }
    if (!existsSync(this.filePath)) {
      this.cached = null;
      return null;
    }
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<VoiceProfile>;
      const valid = validateVoiceEmbeddings(parsed.embeddings, typeof parsed.dim === 'number' ? parsed.dim : undefined);
      if (!valid.ok) {
        this.cached = null;
        return null;
      }
      const profile: VoiceProfile = {
        label: typeof parsed.label === 'string' && parsed.label.trim() ? parsed.label.trim() : 'Owner',
        modelId:
          typeof parsed.modelId === 'string' && parsed.modelId.trim()
            ? parsed.modelId.trim()
            : SPEAKER_EMBEDDING_MODEL_ID,
        dim: valid.dim,
        embeddings: valid.embeddings,
        requireVoiceAuth: parsed.requireVoiceAuth !== false,
        knownSpeakers: normalizeKnownSpeakers(parsed.knownSpeakers, valid.dim),
        updatedAt: typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : Date.now(),
      };
      this.cached = profile;
      return this.clone(profile);
    } catch {
      this.cached = null;
      return null;
    }
  }

  save(profile: VoiceProfile): VoiceProfile {
    const valid = validateVoiceEmbeddings(profile.embeddings, profile.dim);
    if (!valid.ok) {
      throw new Error(valid.error);
    }
    const normalized: VoiceProfile = {
      label: profile.label.trim() || 'Owner',
      modelId: profile.modelId.trim() || SPEAKER_EMBEDDING_MODEL_ID,
      dim: valid.dim,
      embeddings: valid.embeddings,
      requireVoiceAuth: profile.requireVoiceAuth !== false,
      knownSpeakers: normalizeKnownSpeakers(profile.knownSpeakers, valid.dim),
      updatedAt: Number.isFinite(profile.updatedAt) ? profile.updatedAt : Date.now(),
    };
    writeFileSync(this.filePath, `${JSON.stringify(normalized, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    try {
      chmodSync(this.filePath, 0o600);
    } catch {
      // Best-effort on Windows/non-POSIX filesystems.
    }
    this.cached = normalized;
    return this.clone(normalized);
  }

  setRequireVoiceAuth(requireVoiceAuth: boolean): VoiceProfile | null {
    const current = this.get();
    if (!current) return null;
    return this.save({
      ...current,
      requireVoiceAuth,
      updatedAt: Date.now(),
    });
  }

  addAdaptiveOwnerEmbedding(vec: number[]): VoiceProfile | null {
    const current = this.get();
    if (!current || vec.length !== current.dim) return null;
    if (current.embeddings.length >= MAX_VOICE_PROFILE_EMBEDDINGS) return current;
    return this.save({
      ...current,
      embeddings: [...current.embeddings, l2Normalize(vec)].slice(0, MAX_VOICE_PROFILE_EMBEDDINGS),
      updatedAt: Date.now(),
    });
  }

  upsertKnownSpeaker(speaker: KnownSpeaker): VoiceProfile | null {
    const current = this.get();
    if (!current) return null;
    const existing = current.knownSpeakers ?? [];
    const idx = existing.findIndex(
      (s) => s.id === speaker.id || s.label.toLowerCase() === speaker.label.toLowerCase(),
    );
    const nextList =
      idx >= 0
        ? existing.map((s, i) => (i === idx ? speaker : s))
        : [...existing, speaker].slice(-MAX_KNOWN_SPEAKERS);
    return this.save({
      ...current,
      knownSpeakers: nextList,
      updatedAt: Date.now(),
    });
  }

  removeKnownSpeaker(speakerId: string): VoiceProfile | null {
    const current = this.get();
    if (!current) return null;
    const nextList = (current.knownSpeakers ?? []).filter((s) => s.id !== speakerId);
    return this.save({
      ...current,
      knownSpeakers: nextList,
      updatedAt: Date.now(),
    });
  }

  clear(): void {
    rmSync(this.filePath, { force: true });
    this.cached = null;
  }

  private clone(profile: VoiceProfile): VoiceProfile {
    return {
      ...profile,
      embeddings: profile.embeddings.map((v) => v.slice()),
      knownSpeakers: (profile.knownSpeakers ?? []).map((s) => ({
        ...s,
        embeddings: s.embeddings.map((v) => v.slice()),
      })),
    };
  }
}
