# iOS tools

- `generate-project.mjs` regenerates the dependency-free Xcode project and shared scheme from native Swift source and test files.
- `render-icon.swift OUTPUT.png` draws the original geometric companion app icon using Core Graphics.
- `sync-provider-icons.mjs` generates the iOS `ProviderIcons` asset catalog from `src/shared/provider-icon.ts` (`node --import tsx ios/tools/sync-provider-icons.mjs`).
- `ci-gate-tests.mjs check BUNDLE` fails on any failed test or missing required class in an `.xcresult` bundle.
