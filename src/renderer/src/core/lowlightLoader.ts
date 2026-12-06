export type LowlightInstance = ReturnType<typeof import('lowlight').createLowlight>;

let cachedLowlight: LowlightInstance | null = null;
let loadingPromise: Promise<LowlightInstance> | null = null;

/**
 * Returns the cached `lowlight` instance if already loaded, or `null` before lazy load.
 */
export function getLowlightSync(): LowlightInstance | null {
  return cachedLowlight;
}

/**
 * Lazily loads `lowlight` and the common language grammars once on demand.
 */
export async function ensureLowlightLoaded(): Promise<LowlightInstance> {
  if (cachedLowlight) {
    return cachedLowlight;
  }
  if (!loadingPromise) {
    loadingPromise = import('lowlight')
      .then(({ common, createLowlight }) => {
        const instance = createLowlight(common);
        cachedLowlight = instance;
        return instance;
      })
      .catch((error) => {
        loadingPromise = null;
        throw error;
      });
  }
  return loadingPromise;
}
