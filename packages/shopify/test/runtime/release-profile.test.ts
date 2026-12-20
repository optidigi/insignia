import { describe, expect, it } from 'vitest';
import { RUNTIME_RELEASE_PROFILES, resolveRuntimeReleaseProfile } from '../../src/runtime-release-profile.js';

// Which releases are registered, and their versions, is checked against the binding files in
// scripts/release/profiles.test.mts.
describe('closed server release targets', () => {
  it('resolves each registered profile by its exact name, unchangeable at run time', () => {
    for (const entry of RUNTIME_RELEASE_PROFILES) {
      const profile = resolveRuntimeReleaseProfile(entry.name);
      expect(profile).toBe(entry);
      expect(Object.isFrozen(profile)).toBe(true);
    }
  });
  it('rejects arbitrary versions, JSON, inherited names, retired profiles and missing values', () => {
    const versions = RUNTIME_RELEASE_PROFILES.map((profile) => profile.activeVersionRef);
    expect(versions).not.toHaveLength(0);
    for (const value of [
      ...versions,
      JSON.stringify({ version: versions[0] }),
      'm5-functions-9c2e56b42fbf',
      'toString',
      '',
      undefined,
      null,
      {},
    ])
      expect(() => resolveRuntimeReleaseProfile(value)).toThrow('Reviewed runtime release profile required');
  });
});
