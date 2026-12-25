# iOS tools

- `generate-project.mjs` regenerates the dependency-free Xcode project and shared scheme from native Swift source and test files.
- `render-icon.swift OUTPUT.png` draws the original geometric companion app icon using Core Graphics.
- `sync-provider-icons.mjs` generates the iOS `ProviderIcons` asset catalog from `src/shared/provider-icon.ts` (`node --import tsx ios/tools/sync-provider-icons.mjs`).
- `ci-simulator.sh` prints the UDID of the newest-runtime available iPhone simulator on a CI image.
- `ci-gate-tests.mjs check BUNDLE` checks required classes in an `.xcresult` bundle.
