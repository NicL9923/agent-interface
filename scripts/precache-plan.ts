export interface BuildManifestEntry {
  file: string;
  isEntry?: boolean | undefined;
  isDynamicEntry?: boolean | undefined;
  imports?: string[] | undefined;
  dynamicImports?: string[] | undefined;
  css?: string[] | undefined;
  assets?: string[] | undefined;
}

// Packages whose code only administrators run: the terminal and the remote desktop. Vite records a package
// by the path it resolved, which is outside the project when node_modules is a symlink (`../../shared/node_modules/...`,
// or an absolute path), so the match is on the directory name, not on the manifest key's start.
const onDemandSources = /(?:^|[\\/])node_modules[\\/]@(?:novnc|xterm)[\\/]/;
// Self-hosted webfonts (Inter UI variable font, JetBrains Mono fallback for code):
// keep out of eager install so devices only cache the faces they actually render (e.g. skipping
// italic or JetBrains Mono fallback when unused or locally installed).
const onDemandPublic = /^fonts\//;
// Renderers few replies need: KaTeX for math and Pele for Mermaid, which loads a chunk per diagram
// type. Warming them would fetch about 360 KB gzipped in the background on every install.
const rareRenderers = /^src\/components\/(?:math|mermaid)-render\.ts$/;
// Voice previews in assistant settings: 300 KB of audio that few visits play. Media elements fetch
// with Range requests, which a cached full response would answer wrongly in Safari, so the worker
// leaves them to the network.
const networkOnly = /^voice-previews\//;

const reach = (
  manifest: Record<string, BuildManifestEntry>,
  keys: readonly string[],
  { dynamic = false }: { dynamic?: boolean } = {},
): Set<string> => {
  const seen = new Set<string>();
  const visit = (key: string): void => {
    const entry = manifest[key];
    if (seen.has(key) || !entry) return;
    seen.add(key);
    for (const next of entry.imports ?? []) visit(next);
    if (dynamic) for (const next of entry.dynamicImports ?? []) visit(next);
  };
  keys.forEach(visit);
  return seen;
};

const filesOf = (
  manifest: Record<string, BuildManifestEntry>,
  keys: Iterable<string>,
): Set<string> =>
  new Set(
    [...keys].flatMap((key) => {
      const entry = manifest[key];
      if (!entry) return [];
      return [entry.file, ...(entry.css ?? []), ...(entry.assets ?? [])];
    }),
  );

/** The files every page load needs: the static import graph of each HTML entry. */
const eagerFiles = (manifest: Record<string, BuildManifestEntry>): Set<string> =>
  filesOf(
    manifest,
    reach(
      manifest,
      Object.keys(manifest).filter((key) => manifest[key]?.isEntry),
    ),
  );

/**
 * Sorts built files by when a device fetches them. `manifest` is Vite's build manifest.
 * - `install`: the pages and the static import graph of each HTML entry, the files needed to open
 *   offline, plus anything the manifest does not know, such as icons. Fetched while installing.
 * - `warm`: the other chunks, such as lazy screens. Fetched in the background after activation.
 * - `onDemand`: chunks loaded only through the admin-only dynamic imports, and anything only they
 *   import, and the math and diagram renderers with every chunk they load and nothing else does.
 *   Fetched when first used.
 * - `network`: files the worker never caches or intercepts, such as the voice previews.
 */
export function precachePlan(
  manifest: Record<string, BuildManifestEntry>,
  files: string[],
): { install: string[]; warm: string[]; onDemand: string[]; network: string[] } {
  const roots = Object.keys(manifest).filter(
    (key) => onDemandSources.test(key) && manifest[key]?.isDynamicEntry,
  );
  // A silent mismatch would put 500 KB back on every phone, so a renamed or removed import fails the build.
  if (!roots.length)
    throw new Error(
      "The build has no terminal or remote desktop chunks to keep out of the install cache.",
    );
  const eager = eagerFiles(manifest);
  if (!eager.size) throw new Error("The build has no HTML entries to install.");
  const firstUse = new Set(
    [...filesOf(manifest, reach(manifest, roots))].filter((file) => !eager.has(file)),
  );
  const renderers = Object.keys(manifest).filter(
    (key) => rareRenderers.test(key) && manifest[key]?.isDynamicEntry,
  );
  if (renderers.length !== 2)
    throw new Error(
      "The build has no separate math and diagram renderer chunks to load on first use.",
    );
  const rendererKeys = reach(manifest, renderers, { dynamic: true });
  // A chunk another lazy screen imports stays warm, so that screen still opens offline.
  const elsewhere = filesOf(
    manifest,
    reach(
      manifest,
      Object.keys(manifest).filter(
        (key) => manifest[key]?.isDynamicEntry && !rendererKeys.has(key),
      ),
    ),
  );
  for (const file of filesOf(manifest, rendererKeys)) {
    if (!eager.has(file) && !elsewhere.has(file)) firstUse.add(file);
  }
  const lazy = new Set(
    [...filesOf(manifest, Object.keys(manifest))].filter(
      (file) => !eager.has(file) && !firstUse.has(file),
    ),
  );
  const cached = files.filter((file) => !networkOnly.test(file));
  const isOnDemand = (file: string): boolean => firstUse.has(file) || onDemandPublic.test(file);
  return {
    install: cached.filter((file) => !lazy.has(file) && !isOnDemand(file)),
    warm: cached.filter((file) => lazy.has(file) && !onDemandPublic.test(file)),
    onDemand: cached.filter(isOnDemand),
    network: files.filter((file) => networkOnly.test(file)),
  };
}
