# November 29 iOS composer first-tap keyboard focus fix (Build 37)

Code state: `824bab559f87189fe03bda9603cc0c4461f6e69f` on `t3/fix-mobile-keyboard-focus` (iOS source fingerprint `1130b76e103c9e9a7df840108a337a12f511a872541080f88467d9a8500cdb1b`), TestFlight `1.0 (37)`.

Runtime: Xcode 27.2 (`27B52`), iOS 27.0 Simulator (`iPhone 18 Pro`, `39F5329D-FA70-4259-9B8A-6AECECDE2227`), watchOS 27.0 Simulator (`Apple Watch Series 12 (46mm)`, `B4C61407-0D51-4F4A-ABDA-CF6EB1A1B1AD`) on Nicolas's Mac Mini.

## Summary of fix

Reproduced the multi-tap keyboard focus bug on iOS 27.0 (`10/24` direct taps lost focus; `0/12` padding taps inside the 52 pt pill reached `ComposerUITextView`):

1. `ComposerParts.swift`: Replaced the single `Coordinator.focused` flag with `ComposerTextView.FocusSync`, keeping SwiftUI's last applied `focused` binding separate from UIKit delegate notifications (`textViewDidBeginEditing` / `textViewDidEndEditing`) and guarding async `becomeFirstResponder()` / `resignFirstResponder()` tasks with a monotonic generation and current state checks so stale `updateUIView` passes never dismiss the keyboard. Moved composer touch padding into `UITextView.textContainerInset` (`top: 11, left: 6, bottom: 11, right: 6`) with a 44 pt minimum height.
2. `ComposerView.swift` & `SecondaryWindows.swift`: Removed `interactive: true` from the composer card `.glassSurface(...)` container so `UIPlatformGlassFlexInteraction` no longer triggers SwiftUI subtree invalidation on every text-input touch (keeping interactive glass on individual buttons).
3. `ios/tools/generate-project.mjs` & `ios/AgentInterface.xcodeproj/project.pbxproj`: Bumped `CURRENT_PROJECT_VERSION` to `37`.

## Checks run

- **Focused iOS unit & UI tests** (`ShellFeatureTests`, `FixedWaitRuleTests`, `DailyFlowTests`, including new `FocusSync` / height unit tests and `DailyFlowTests/testComposerFocusesOnFirstTapAcrossItsFullTouchArea`):
  - **Passed**: `53` passed, `0` failed, `0` skipped.
- **Full iOS scheme validation** (`bash .agents/tools/validate-ios.sh 39F5329D-FA70-4259-9B8A-6AECECDE2227 test --allow-full-suite`):
  - **Passed**: `1134` passed, `0` failed, `29` skipped, `0` expected failures.
- **watchOS companion build** (`AgentInterfaceWatch` & `AgentInterfaceWatchWidgets`):
  - **Passed**: `BUILD SUCCEEDED`.
- **Not exercised here**: Physical-device TestFlight installation and live household server check (covered after TestFlight build 37 distribution). Web/server code was not modified.
