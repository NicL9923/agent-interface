import SwiftUI
import UIKit
import UniformTypeIdentifiers

// Profile section, creation wizard look step, and avatar/portrait controls for `BotSettingsView`.
extension BotSettingsView {
  /// Creation is two short steps in one sheet: name and purpose, then role and model. Sections that
  /// need an existing assistant stay hidden until it exists.
  @ViewBuilder var creationContent: some View {
    if let error { ErrorBanner(message: error, dismiss: { self.error = nil }).padding(.horizontal) }
    Form {
      creationHeader
      Section { unavailable(.botConfiguration) }
      if creationStep == .look {
        nameSection
        purposeSection
        disclosureSection("Change look", open: showLook, identifier: "changeLook") {
          AvatarView(avatar: avatar, size: 44, name: form.name, forceReducedMotion: true).accessibilityHidden(true)
        } toggle: { showLook.toggle() }
        if showLook {
          avatarPreview
          avatarControls
        }
        Section {
          Button { creationStep = .role } label: {
            Text("Next: role and model").frame(maxWidth: .infinity, minHeight: 44)
          }.buttonStyle(.accentProminent).disabled(!nameReady)
            .accessibilityIdentifier("creationNextBottom")
        } footer: { if !nameReady { Text("Name the assistant to continue.").foregroundStyle(Palette.muted) } }
          .listRowBackground(Color.clear).listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0))
      } else {
        roleSections
        Section {
          Button { saveBot() } label: {
            Text(progress.label("details", idle: "Create assistant")).frame(maxWidth: .infinity, minHeight: 44)
          }.buttonStyle(.accentProminent).disabled(!canSave)
        }.listRowBackground(Color.clear).listRowInsets(EdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 0))
      }
    }.id(creationStep) // Each step opens at its top, not at the last step's scroll position.
      .householdListBackground().disabled(busy).accessibilityIdentifier("assistantCreationForm")
  }

  var creationHeader: some View {
    Section {
      VStack(alignment: .leading, spacing: 2) {
        Text(creationStep == .look ? "Step 1 of 2" : "Step 2 of 2").font(.subheadline).foregroundStyle(Palette.muted)
        Text(creationStep == .look ? "Name and purpose" : "Role and model").font(.title3.bold())
          .accessibilityAddTraits(.isHeader)
      }.accessibilityElement(children: .combine).accessibilityIdentifier("creationStep")
    }.listRowBackground(Color.clear).listRowInsets(EdgeInsets(top: 0, leading: 4, bottom: 0, trailing: 4))
  }

  var profilePage: some View {
    Form {
      Section { unavailable(.botConfiguration) }
      if let avatarFailure { avatarFailureSection(avatarFailure) }
      nameSection
      avatarControls
      descriptionSection
      sharingSection
      if let bot { TalkVoiceSection(bot: bot) }
      dangerZoneSection
    }.householdListBackground().accessibilityIdentifier("settings.profile")
      .safeAreaInset(edge: .top, spacing: 0) { compactAvatarPreview }
      .disabled(busy || !detailLoaded)
  }

  /// Split out so the type checker stays fast on slower CI machines.
  var nameSection: some View {
    Section {
      TextField("Name", text: $form.name, prompt: Text("Name").foregroundColor(Palette.muted))
        .focused($nameFocused)
        .task(id: focusNameRequest) {
          guard focusNameRequest > 0 else { return }
          nameFocused = true
          focusNameRequest = 0
        }
        .onChange(of: form.name) { _, value in
          if !Utf16Limit.fits(value, SettingsLimits.name) { form.name = Utf16Limit.clip(value, to: SettingsLimits.name) }
        }
    } header: { settingsHeader("Name") }
  }

  /// Creation asks what the assistant is for in those words; its settings call it the description.
  var purposeSection: some View {
    Section {
      TextField("What is it for?", text: $form.description,
        prompt: Text("Like planning easy dinners and keeping the shopping list").foregroundColor(Palette.muted), axis: .vertical)
        .lineLimit(2...4).accessibilityIdentifier("assistantPurpose")
        .onChange(of: form.description) { _, value in
          if !Utf16Limit.fits(value, SettingsLimits.description) { form.description = Utf16Limit.clip(value, to: SettingsLimits.description) }
        }
    } header: { settingsHeader("What is it for?") }
  }

  /// A row that shows or hides what follows it, for choices most people can leave alone.
  func disclosureSection(
    _ title: String, open: Bool, identifier: String, @ViewBuilder leading: () -> some View = { EmptyView() },
    toggle: @escaping () -> Void
  ) -> some View {
    Section {
      Button(action: toggle) {
        HStack(spacing: 12) {
          leading()
          Text(title).font(.body.weight(.semibold))
          Spacer(minLength: 8)
          Image(systemName: open ? "chevron.down" : "chevron.right").font(.footnote.weight(.semibold))
            .foregroundStyle(Palette.muted).accessibilityHidden(true)
        }.frame(minHeight: 44).contentShape(Rectangle())
      }.buttonStyle(.plain).accessibilityIdentifier(identifier).accessibilityValue(open ? "Expanded" : "Collapsed")
    }
  }

  var descriptionSection: some View {
    Section {
      TextField("Description", text: $form.description, prompt: Text("Description").foregroundColor(Palette.muted), axis: .vertical).lineLimit(1...4)
        .onChange(of: form.description) { _, value in
          if !Utf16Limit.fits(value, SettingsLimits.description) { form.description = Utf16Limit.clip(value, to: SettingsLimits.description) }
        }
    } header: { settingsHeader("Description") }
  }

  static func shapeGroupId(for shape: AvatarShape) -> String {
    AvatarCatalog.groups.first { $0.shapes.contains(shape) }?.id
      ?? AvatarCatalog.groups.first?.id
      ?? "classic"
  }

  var compactAvatarPreview: some View {
    let showProp = previewState == .working && avatar.mode != .portrait
    let activeProp: AvatarProp? = showProp ? previewProp : nil
    return HStack(spacing: 16) {
      AvatarView(
        avatar: avatar, state: previewState, size: 64, name: savedName,
        prop: activeProp, interactive: avatar.mode != .portrait)
      VStack(alignment: .leading, spacing: 6) {
        previewStateMenu
        if showProp { previewPropMenu }
        Text(avatar.mode == .portrait ? "Preview only" : "Preview only. Tap to boop.")
          .font(.caption).foregroundStyle(Palette.muted)
      }
    }.padding(.horizontal, 20).padding(.vertical, 12).background(Palette.surface(scheme))
      .overlay(alignment: .bottom) { Divider() }
      .accessibilityElement(children: .contain).accessibilityIdentifier("avatarPreviewBar")
  }

  var previewStateMenu: some View {
    Menu {
      ForEach([ActivityState.idle, .thinking, .working, .waiting, .blocked, .done], id: \.self) { state in
        Button { previewState = state } label: {
          if previewState == state { Label(state.label, systemImage: "checkmark") } else { Text(state.label) }
        }.accessibilityIdentifier("previewState.\(state.rawValue)")
      }
    } label: {
      HStack { Text("Preview: \(previewState.label)").multilineTextAlignment(.leading); Spacer(); Image(systemName: "chevron.down") }
        .font(.subheadline).padding(.horizontal, 12).frame(minHeight: 44)
        .background(Palette.raised(scheme), in: RoundedRectangle(cornerRadius: 10))
        .modifier(EnabledPrimaryMenuLabel())
    }.accessibilityIdentifier("avatarPreviewState")
      .accessibilityLabel("Preview state").accessibilityValue(previewState.label)
      .disabled(portraitMissing)
      .accessibilityHint("Preview only. Real activity comes from the server.")
  }

  var previewPropMenu: some View {
    let currentLabel = avatarPropLabel(previewProp)
    return Menu {
      ForEach(avatarPropOptions) { option in
        Button { previewProp = option.prop } label: {
          if previewProp == option.prop { Label(option.label, systemImage: "checkmark") } else { Text(option.label) }
        }.accessibilityIdentifier("previewProp.\(option.id)")
      }
    } label: {
      HStack { Text("Tool: \(currentLabel)").multilineTextAlignment(.leading); Spacer(); Image(systemName: "chevron.down") }
        .font(.subheadline).padding(.horizontal, 12).frame(minHeight: 44)
        .background(Palette.raised(scheme), in: RoundedRectangle(cornerRadius: 10))
        .modifier(EnabledPrimaryMenuLabel())
    }.accessibilityIdentifier("avatarPreviewProp")
      .accessibilityLabel("Tool prop").accessibilityValue(currentLabel)
  }

  var avatarPreview: some View {
    Section {
      AvatarStage(
        avatar: avatar, state: $previewState, prop: $previewProp,
        name: bot?.name ?? form.name, caption: bot == nil ? form.name : nil)
    }.listRowInsets(EdgeInsets()).listRowBackground(Color.clear)
  }

  @ViewBuilder var avatarControls: some View {
    avatarStyleSection
    if avatar.mode == .portrait {
      portraitUploadSection
    } else {
      quickStartSection
      if avatar.mode == .wisp {
        wispControls
      } else {
        characterControls
      }
    }
  }

  var avatarStyleSection: some View {
    Section {
      Picker("Style", selection: Binding(get: { avatar.mode }, set: { switchAvatarMode($0) })) {
        Text("Character").tag(AvatarMode.geometric)
        Text("Wisp").tag(AvatarMode.wisp)
        if bot != nil { Text("Portrait").tag(AvatarMode.portrait) }
      }.pickerStyle(.segmented).accessibilityIdentifier("avatarStyle")
    } header: { settingsHeader(bot == nil ? "Style" : "Avatar") } footer: {
      // A portrait is stored with the assistant, so it can only be added once it exists.
      if bot == nil { Text("Want a portrait? Upload one in Profile settings after you create the assistant.").foregroundStyle(Palette.muted) }
    }
  }

  var portraitUploadSection: some View {
    Section {
      Text("Portraits stay still. Activity appears in a separate state indicator.")
        .font(.caption).foregroundStyle(Palette.muted)
      Button("Upload portrait") { beginPortraitImport() }.disabled(
        bot == nil || !store.supports(.uploads) || !store.householdReachable)
      Text("PNG, JPEG, or WebP, up to 15 MB.").font(.caption).foregroundStyle(Palette.muted)
      unavailable(.uploads)
    } header: { settingsHeader("Upload a portrait") }
  }

  var quickStartSection: some View {
    Section {
      Button {
        let next = AvatarStyle.randomAvatar(mode: avatar.mode)
        avatar = next
        if next.mode == .geometric {
          selectedShapeGroup = Self.shapeGroupId(for: next.shape ?? .blob)
        }
      } label: {
        Label("Surprise me", systemImage: "sparkles")
          .font(.subheadline.weight(.medium))
          .frame(maxWidth: .infinity, minHeight: 44)
      }
      .buttonStyle(.bordered)
      .tint(Palette.accent)
      .accessibilityIdentifier("avatarSurpriseMe")

      ScrollView(.horizontal, showsIndicators: false) {
        HStack(spacing: 10) {
          ForEach(AvatarStyle.avatarPresets) { preset in
            let selected = avatar == preset.avatar
            Button {
              avatar = preset.avatar
              if preset.avatar.mode == .geometric {
                selectedShapeGroup = Self.shapeGroupId(for: preset.avatar.shape ?? .blob)
              }
            } label: {
              HStack(spacing: 8) {
                AvatarView(avatar: preset.avatar, size: 40, name: preset.name, forceReducedMotion: true)
                Text(preset.name)
                  .font(.caption.weight(selected ? .semibold : .medium))
                  .foregroundStyle(Color.primary)
                  .lineLimit(1)
              }
              .padding(.horizontal, 10).padding(.vertical, 6)
              .frame(minHeight: 44)
              .background(
                selected ? Palette.accentSoft : Palette.raised(scheme),
                in: RoundedRectangle(cornerRadius: 12)
              )
              .overlay(
                RoundedRectangle(cornerRadius: 12).strokeBorder(
                  selected ? Palette.accent : Palette.line, lineWidth: selected ? 2 : 1)
              )
              .contentShape(RoundedRectangle(cornerRadius: 12))
            }
            .buttonStyle(TactilePressButtonStyle())
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(preset.name)
            .accessibilityAddTraits(selected ? [.isButton, .isSelected] : .isButton)
            .accessibilityIdentifier("avatarPreset.\(preset.id)")
          }
        }.padding(.vertical, 4)
      }
    } header: { settingsHeader("Quick start") }
  }

  // MARK: Character controls

  @ViewBuilder var characterControls: some View {
    characterShapeSection
    characterColorSection
    characterFinishSection
    characterPatternSection
    characterEyesSection
    characterMouthSection
    characterHeadwearSection
    characterEyewearSection
    characterFlairSection
    motionVibeSection
    eyeTuningSection
  }

  var characterShapeSection: some View {
    let activeGroup =
      AvatarCatalog.groups.first { $0.id == selectedShapeGroup }
      ?? AvatarCatalog.groups.first
    return Section {
      Picker("Shape group", selection: $selectedShapeGroup) {
        ForEach(AvatarCatalog.groups, id: \.id) { group in
          Text(group.label).tag(group.id)
        }
      }.pickerStyle(.segmented).accessibilityIdentifier("avatarShapeGroup")
      if let group = activeGroup {
        // A seasonal shape arrives in its own color, and its tile previews it in that color.
        AvatarTiles(
          group: "shape",
          options: group.shapes.map { ($0, $0.label) },
          selected: avatar.shape ?? .blob,
          preview: {
            var a = avatar.showingShape($0)
            a.accessory = .plain
            a.headwear = .plain
            a.eyewear = .plain
            a.flair = .plain
            return a
          },
          select: { avatar = avatar.selectingShape($0) })
      }
    } header: { settingsHeader("Shape") }
  }

  var characterColorSection: some View {
    let baseColor = avatar.color ?? "#1084FE"
    return Section {
      colorSwatchGrid(
        palette: AvatarConfig.colors,
        currentHex: baseColor,
        onSelect: { avatar.color = $0 })
      optionalColorRow(
        label: "Accent color",
        value: avatar.accentColor,
        fallback: AvatarStyle.deriveAccentColor(baseColor),
        identifier: "accentColor",
        onClear: { avatar.accentColor = nil },
        onPick: { avatar.accentColor = $0 })
    } header: { settingsHeader("Color") }
  }

  var characterFinishSection: some View {
    Section {
      AvatarTiles(
        group: "finish",
        options: AvatarFinish.all.map { ($0, finishLabel($0)) },
        selected: avatar.finish ?? .flat,
        preview: {
          var a = avatar
          a.finish = $0
          a.accessory = .plain
          a.headwear = .plain
          a.eyewear = .plain
          return a
        },
        select: { avatar.finish = $0 })
    } header: { settingsHeader("Finish") }
  }

  var characterPatternSection: some View {
    Section {
      AvatarTiles(
        group: "pattern",
        options: AvatarPattern.all.map { ($0, patternLabel($0)) },
        selected: avatar.pattern ?? .plain,
        preview: {
          var a = avatar
          a.pattern = $0
          a.accessory = .plain
          a.headwear = .plain
          a.eyewear = .plain
          return a
        },
        select: { avatar.pattern = $0 })
    } header: { settingsHeader("Pattern") }
  }

  var characterEyesSection: some View {
    let baseColor = avatar.color ?? "#1084FE"
    return Section {
      AvatarTiles(
        group: "eyes",
        options: AvatarEyes.all.map { ($0, eyeLabel($0)) },
        selected: avatar.eyes ?? .oval,
        preview: {
          var a = avatar
          a.eyes = $0
          a.accessory = .plain
          a.headwear = .plain
          a.eyewear = .plain
          return a
        },
        select: { avatar.eyes = $0 })
      optionalColorRow(
        label: "Eye color",
        value: avatar.eyeColor,
        fallback: AvatarMotion.faceInk(baseColor),
        identifier: "eyeColor",
        onClear: { avatar.eyeColor = nil },
        onPick: { avatar.eyeColor = $0 })
    } header: { settingsHeader("Eyes") }
  }

  var characterMouthSection: some View {
    Section {
      AvatarTiles(
        group: "mouth",
        options: AvatarMouth.all.map { ($0, mouthLabel($0)) },
        selected: avatar.mouth ?? .plain,
        preview: {
          var a = avatar
          a.mouth = $0
          a.accessory = .plain
          a.headwear = .plain
          a.eyewear = .plain
          return a
        },
        select: { avatar.mouth = $0 })
    } header: { settingsHeader("Mouth") }
  }

  var characterHeadwearSection: some View {
    Section {
      AvatarTiles(
        group: "headwear",
        options: AvatarHeadwear.all.map { ($0, headwearLabel($0)) },
        selected: avatar.effectiveHeadwear,
        preview: {
          var a = avatar
          a.setHeadwear($0)
          return a
        },
        select: { avatar.setHeadwear($0) })
    } header: { settingsHeader("Headwear") }
  }

  var characterEyewearSection: some View {
    Section {
      AvatarTiles(
        group: "eyewear",
        options: AvatarEyewear.all.map { ($0, eyewearLabel($0)) },
        selected: avatar.effectiveEyewear,
        preview: {
          var a = avatar
          a.setEyewear($0)
          return a
        },
        select: { avatar.setEyewear($0) })
    } header: { settingsHeader("Eyewear") }
  }

  var characterFlairSection: some View {
    Section {
      AvatarTiles(
        group: "flair",
        options: AvatarFlair.all.map { ($0, flairLabel($0)) },
        selected: avatar.flair ?? .plain,
        preview: {
          var a = avatar
          a.flair = $0
          return a
        },
        select: { avatar.flair = $0 })
    } header: { settingsHeader("Flair") }
  }

  var eyeTuningSection: some View {
    Section {
      slider("Eye width", \AvatarConfig.eyeWidth)
      slider("Eye height", \AvatarConfig.eyeHeight)
      slider("Eye spacing", \AvatarConfig.eyeSpacing)
      if [avatar.eyeWidth, avatar.eyeHeight, avatar.eyeSpacing].contains(where: { ($0 ?? 1) != 1 }) {
        Button("Reset eyes") {
          avatar.eyeWidth = 1
          avatar.eyeHeight = 1
          avatar.eyeSpacing = 1
        }
      }
    } header: { settingsHeader("Fine-tune eyes") }
  }

  // MARK: Wisp controls

  @ViewBuilder var wispControls: some View {
    wispVariantSection
    wispColorSection
    wispInkColorSection
    wispStrokeSection
    wispCoreSection
    wispVariationSection
    wispEyesSection
    motionVibeSection
  }

  var wispVariantSection: some View {
    Section {
      AvatarTiles(
        group: "wispVariant",
        options: WispVariant.all.map { ($0, wispVariantLabel($0)) },
        selected: avatar.variant ?? .loop,
        preview: {
          var a = avatar
          a.variant = $0
          return a
        },
        select: { avatar.variant = $0 })
    } header: { settingsHeader("Variant") }
  }

  var wispColorSection: some View {
    let palette = ["#D97757"] + AvatarConfig.colors
    let current = avatar.color ?? "#D97757"
    return Section {
      colorSwatchGrid(palette: palette, currentHex: current, onSelect: { avatar.color = $0 })
    } header: { settingsHeader("Color") }
  }

  var wispInkColorSection: some View {
    let fallback = AvatarStyle.defaultWispInk(
      avatar.color ?? "#D97757", darkSurface: scheme == .dark)
    let isAuto = avatar.inkColor == nil
    let isCustom =
      avatar.inkColor != nil
      && !wispInkSwatches.contains { $0.hex.lowercased() == avatar.inkColor?.lowercased() }
    return Section {
      VStack(alignment: .leading, spacing: 10) {
        HStack(spacing: 10) {
          Button {
            avatar.inkColor = nil
          } label: {
            HStack(spacing: 6) {
              Circle().fill(Color(hex: fallback))
                .overlay(Circle().strokeBorder(Palette.muted.opacity(0.4), lineWidth: 1))
                .frame(width: 14, height: 14)
              Text("Auto").font(.subheadline.weight(isAuto ? .semibold : .regular))
            }
            .padding(.horizontal, 12).frame(minHeight: 44)
            .foregroundStyle(isAuto ? Color.primary : Palette.muted)
            .background(isAuto ? Palette.accentSoft : Palette.raised(scheme), in: Capsule())
            .overlay(
              Capsule().strokeBorder(isAuto ? Palette.accent : Palette.line, lineWidth: isAuto ? 1.5 : 1)
            )
            .contentShape(Capsule())
          }
          .buttonStyle(TactilePressButtonStyle())
          .accessibilityLabel("Auto ink color")
          .accessibilityAddTraits(isAuto ? .isSelected : [])
          .accessibilityIdentifier("avatarAuto.inkColor")
          Spacer()
          Text(avatar.inkColor?.uppercased() ?? "Auto")
            .font(.footnote).monospacedDigit().foregroundStyle(Palette.muted)
        }
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 44), spacing: 6)], spacing: 8) {
          ForEach(wispInkSwatches) { swatch in
            let selected = avatar.inkColor?.lowercased() == swatch.hex.lowercased()
            Button {
              avatar.inkColor = swatch.hex
            } label: {
              Circle().fill(Color(hex: swatch.hex)).padding(2)
                .overlay(Circle().strokeBorder(Palette.muted, lineWidth: 1))
                .frame(width: 36, height: 36).frame(width: 44, height: 44).contentShape(Rectangle())
                .overlay(Circle().strokeBorder(selected ? Palette.accent : .clear, lineWidth: 2))
            }
            .buttonStyle(TactilePressButtonStyle())
            .accessibilityLabel("Ink color \(swatch.label)")
            .accessibilityAddTraits(selected ? .isSelected : [])
          }
          ColorPicker(
            "Custom ink color",
            selection: Binding(
              get: { Color(hex: avatar.inkColor ?? fallback) },
              set: { if let hex = hexString(from: $0) { avatar.inkColor = hex } }),
            supportsOpacity: false
          )
          .labelsHidden().frame(width: 44, height: 44)
          .overlay(
            Circle().strokeBorder(isCustom ? Palette.accent : .clear, lineWidth: 2)
              .allowsHitTesting(false)
          )
          .accessibilityAddTraits(isCustom ? .isSelected : [])
          .accessibilityIdentifier("avatarCustom.inkColor")
        }
      }.padding(.vertical, 4)
    } header: { settingsHeader("Ink color") }
  }

  var wispStrokeSection: some View {
    Section {
      AvatarTiles(
        group: "wispStroke",
        options: WispStrokeStyle.all.map { ($0, wispStrokeLabel($0)) },
        selected: avatar.strokeStyle ?? .smooth,
        preview: {
          var a = avatar
          a.strokeStyle = $0
          return a
        },
        select: { avatar.strokeStyle = $0 })
    } header: { settingsHeader("Stroke style") }
  }

  var wispCoreSection: some View {
    Section {
      AvatarTiles(
        group: "wispCore",
        options: WispCoreStyle.all.map { ($0, wispCoreLabel($0)) },
        selected: avatar.coreStyle ?? .solid,
        preview: {
          var a = avatar
          a.coreStyle = $0
          return a
        },
        select: { avatar.coreStyle = $0 })
    } header: { settingsHeader("Core style") }
  }

  var wispVariationSection: some View {
    let seed = avatar.seed ?? 0
    return Section {
      HStack {
        Button {
          avatar.seed = ((avatar.seed ?? 0) + 37) % 1000
        } label: {
          Label("Shuffle variation", systemImage: "shuffle")
            .font(.subheadline.weight(.medium))
            .frame(minHeight: 44)
        }
        .buttonStyle(.bordered)
        .tint(Palette.accent)
        .accessibilityIdentifier("wispShuffleVariation")
        Spacer()
        Text("#\(seed)")
          .font(.subheadline).monospacedDigit().foregroundStyle(Palette.muted)
          .accessibilityLabel("Variation seed")
          .accessibilityValue("#\(seed)")
      }
      VStack(alignment: .leading, spacing: 2) {
        Text("Seed").font(.subheadline).foregroundStyle(Palette.muted)
        Slider(
          value: Binding(
            get: { Double(avatar.seed ?? 0) },
            set: { avatar.seed = Int($0.rounded()) }),
          in: 0...999, step: 1
        )
        .accessibilityLabel("Variation seed")
        .accessibilityValue("#\(seed)")
        .accessibilityIdentifier("wispSeedSlider")
      }
    } header: { settingsHeader("Variation") }
  }

  var wispEyesSection: some View {
    Section {
      AvatarTiles(
        group: "wispEyes",
        options: WispEyes.all.map { ($0, wispEyesLabel($0)) },
        selected: avatar.effectiveWispEyes,
        preview: {
          var a = avatar
          a.eyes = AvatarEyes(rawValue: $0.rawValue)
          return a
        },
        select: { avatar.eyes = AvatarEyes(rawValue: $0.rawValue) })
    } header: { settingsHeader("Eyes") }
  }

  var motionVibeSection: some View {
    Section {
      Picker(
        "Motion vibe",
        selection: Binding(get: { avatar.vibe ?? .lively }, set: { avatar.vibe = $0 })
      ) {
        ForEach(AvatarVibe.all, id: \.rawValue) { vibe in
          Text(vibeLabel(vibe)).tag(vibe)
        }
      }.pickerStyle(.segmented).accessibilityIdentifier("avatarVibe")
    } header: { settingsHeader("Motion vibe") }
  }

  // MARK: Shared color and editor helpers

  /// Creation went through but the look did not save: say so plainly and offer the retry here.
  func avatarFailureSection(_ message: String) -> some View {
    Section {
      Label(message, systemImage: "exclamationmark.triangle").foregroundStyle(Palette.danger)
        .accessibilityIdentifier("avatarFailure")
      Button(progress.label("changes", idle: "Retry saving avatar")) { saveChanges() }
        .disabled(busy || !store.householdReachable || portraitMissing).accessibilityIdentifier("retryAvatar")
    }
  }

  private static let presetColorNames: [String: String] = [
    "#D97757": "Terracotta",
    "#1084FE": "Blue",
    "#FF6700": "Orange",
    "#00BCA6": "Teal",
    "#FF263C": "Red",
    "#FF309B": "Pink",
    "#9159FE": "Purple",
    "#FF9800": "Amber",
    "#97683D": "Brown",
    "#292929": "Charcoal",
  ]

  static func avatarColorLabel(_ hex: String) -> String {
    presetColorNames[hex.uppercased()] ?? "Color \(hex)"
  }

  func colorSwatchGrid(
    palette: [String],
    currentHex: String,
    onSelect: @escaping (String) -> Void
  ) -> some View {
    let custom = !palette.contains { $0.lowercased() == currentHex.lowercased() }
    return LazyVGrid(columns: [GridItem(.adaptive(minimum: 44), spacing: 6)], spacing: 8) {
      ForEach(palette, id: \.self) { hex in
        let selected = currentHex.lowercased() == hex.lowercased()
        Button {
          onSelect(hex)
        } label: {
          Circle().fill(Color(hex: hex)).padding(2)
            .overlay(Circle().strokeBorder(Palette.muted, lineWidth: 1))
            .frame(width: 36, height: 36).frame(width: 44, height: 44).contentShape(Rectangle())
            .overlay(Circle().strokeBorder(selected ? Palette.accent : .clear, lineWidth: 2))
        }.buttonStyle(TactilePressButtonStyle()).accessibilityLabel(Self.avatarColorLabel(hex))
          .accessibilityAddTraits(selected ? .isSelected : [])
      }
      ColorPicker(
        "Custom color",
        selection: Binding(
          get: { Color(hex: currentHex) },
          set: { if let hex = hexString(from: $0) { onSelect(hex) } }),
        supportsOpacity: false
      ).labelsHidden().frame(width: 44, height: 44)
        .overlay(Circle().strokeBorder(custom ? Palette.accent : .clear, lineWidth: 2).allowsHitTesting(false))
        .accessibilityAddTraits(custom ? .isSelected : [])
    }.padding(.vertical, 4)
  }

  func optionalColorRow(
    label: String,
    value: String?,
    fallback: String,
    identifier: String,
    onClear: @escaping () -> Void,
    onPick: @escaping (String) -> Void
  ) -> some View {
    let isAuto = value == nil
    return HStack(spacing: 10) {
      Text(label).font(.subheadline).foregroundStyle(Palette.muted)
      Spacer(minLength: 4)
      Button(action: onClear) {
        HStack(spacing: 6) {
          Circle().fill(Color(hex: fallback))
            .overlay(Circle().strokeBorder(Palette.muted.opacity(0.4), lineWidth: 1))
            .frame(width: 14, height: 14)
          Text("Auto").font(.subheadline.weight(isAuto ? .semibold : .regular))
        }
        .padding(.horizontal, 12).frame(minHeight: 44)
        .foregroundStyle(isAuto ? Color.primary : Palette.muted)
        .background(isAuto ? Palette.accentSoft : Palette.raised(scheme), in: Capsule())
        .overlay(
          Capsule().strokeBorder(isAuto ? Palette.accent : Palette.line, lineWidth: isAuto ? 1.5 : 1)
        )
        .contentShape(Capsule())
      }
      .buttonStyle(TactilePressButtonStyle())
      .accessibilityLabel("Auto \(label.lowercased())")
      .accessibilityAddTraits(isAuto ? .isSelected : [])
      .accessibilityIdentifier("avatarAuto.\(identifier)")
      ColorPicker(
        "Custom \(label.lowercased())",
        selection: Binding(
          get: { Color(hex: value ?? fallback) },
          set: { if let hex = hexString(from: $0) { onPick(hex) } }),
        supportsOpacity: false
      )
      .labelsHidden().frame(width: 44, height: 44)
      .overlay(
        Circle().strokeBorder(isAuto ? .clear : Palette.accent, lineWidth: 2).allowsHitTesting(false)
      )
      .accessibilityAddTraits(isAuto ? [] : .isSelected)
      .accessibilityIdentifier("avatarCustom.\(identifier)")
    }.padding(.vertical, 2)
  }

  /// Switching styles restores the last Character, Wisp, or Portrait from this session without
  /// losing prior choices in any mode.
  func switchAvatarMode(_ mode: AvatarMode) {
    guard mode != avatar.mode else { return }
    switch mode {
    case .geometric:
      var next = lastGeometric
      next.mode = .geometric
      next.shape = lastGeometric.shape ?? .blob
      avatar = next
      selectedShapeGroup = Self.shapeGroupId(for: next.shape ?? .blob)
    case .wisp:
      var next = lastWisp
      next.mode = .wisp
      next.variant = lastWisp.variant ?? .loop
      avatar = next
    case .portrait:
      if let lastPortrait {
        avatar = lastPortrait
        return
      }
      avatar = AvatarConfig(
        mode: .portrait, shape: nil, color: nil, eyes: nil, accessory: nil,
        eyeWidth: nil, eyeHeight: nil, eyeSpacing: nil, src: nil, origin: "uploaded")
    default:
      var next = lastGeometric
      next.mode = mode
      avatar = next
    }
  }

  func slider(_ title: String, _ key: WritableKeyPath<AvatarConfig, Double?>) -> some View {
    let value = avatar[keyPath: key] ?? 1
    return VStack(alignment: .leading, spacing: 2) {
      HStack {
        Text(title)
        Spacer()
        Text("\(Int((value * 100).rounded()))%").monospacedDigit().foregroundStyle(Palette.muted)
      }.font(.subheadline)
      Slider(
        value: Binding(get: { value }, set: { avatar[keyPath: key] = ($0 * 20).rounded() / 20 }),
        in: 0.6...1.5, step: 0.05
      ).accessibilityLabel(title)
    }
  }

  func hexString(from color: Color) -> String? {
    var r: CGFloat = 0
    var g: CGFloat = 0
    var b: CGFloat = 0
    var a: CGFloat = 0
    guard UIColor(color).getRed(&r, green: &g, blue: &b, alpha: &a) else { return nil }
    func byte(_ v: CGFloat) -> Int { Int((min(max(v, 0), 1) * 255).rounded()) }
    return String(format: "#%02X%02X%02X", byte(r), byte(g), byte(b))
  }

  func putAvatar(_ id: String, _ api: APIClient, _ avatar: AvatarConfig) async throws {
    let _: AvatarConfig = try await api.write("/bots/\(APIClient.component(id))/avatar", avatar, method: "PUT")
  }

  func beginPortraitImport() {
    #if DEBUG
      do {
        if let url = try DebugFixtures.portraitUploadURL() { uploadPortrait(url); return }
      } catch { self.error = error.localizedDescription; return }
    #endif
    portraitImport = true
  }

  func uploadPortrait(_ url: URL) {
    action {
      portraitOperation = "upload"
      defer { portraitOperation = nil }

      guard let bot, let api = store.api else { return }
      let startedScope = store.scope
      let accessed = url.startAccessingSecurityScopedResource()
      defer { if accessed { url.stopAccessingSecurityScopedResource() } }
      let values = try url.resourceValues(forKeys: [.fileSizeKey, .contentTypeKey])
      guard (values.fileSize ?? 0) <= PortraitUpload.maxInputBytes else {
        throw APIError(message: "Choose a portrait no larger than 15 MB.", status: 400)
      }
      let mime = values.contentType?.preferredMIMEType ?? "application/octet-stream"
      guard ["image/png", "image/jpeg", "image/webp"].contains(mime) else {
        throw APIError(message: "Choose a PNG, JPEG, or WebP portrait.", status: 400)
      }
      let data = try await Task.detached(priority: .userInitiated) {
        try PortraitUpload.prepare(Data(contentsOf: url))
      }.value
      let file = try await api.upload(botId: bot.id, name: "portrait.png", mime: "image/png", data: data)
      guard store.scope == startedScope, store.api === api else { return }
      avatar.src = file.url ?? "/api/files/\(APIClient.component(file.id))"
      avatar.origin = "uploaded"
      notice = "Portrait uploaded. Save changes to apply it."
    }
  }
}

// MARK: Display labels and swatches

private struct AvatarPropOption: Identifiable, Sendable {
  let prop: AvatarProp?
  let label: String
  var id: String { prop?.rawValue ?? "none" }
}

private let avatarPropOptions: [AvatarPropOption] = [
  AvatarPropOption(prop: nil, label: "None"),
  AvatarPropOption(prop: .search, label: "Search"),
  AvatarPropOption(prop: .computer, label: "Computer"),
  AvatarPropOption(prop: .read, label: "Read"),
  AvatarPropOption(prop: .write, label: "Write"),
]

private func avatarPropLabel(_ prop: AvatarProp?) -> String {
  switch prop {
  case nil: "None"
  case .search: "Search"
  case .computer: "Computer"
  case .read: "Read"
  case .write: "Write"
  }
}

private struct WispInkSwatch: Identifiable, Sendable {
  let hex: String
  let label: String
  var id: String { hex }
}

private let wispInkSwatches: [WispInkSwatch] = [
  WispInkSwatch(hex: "#141413", label: "Charcoal"),
  WispInkSwatch(hex: "#FAF9F5", label: "Cream"),
  WispInkSwatch(hex: "#1084FE", label: "Cobalt"),
  WispInkSwatch(hex: "#E5A024", label: "Gold"),
  WispInkSwatch(hex: "#E05A47", label: "Coral"),
]

private func wispVariantLabel(_ variant: WispVariant) -> String {
  switch variant {
  case .loop: "Loop"
  case .orbit: "Orbit"
  case .ribbon: "Ribbon"
  case .scribble: "Scribble"
  case .spirit: "Spirit"
  case .thread: "Thread"
  default: variant.rawValue.capitalized
  }
}

private func wispStrokeLabel(_ style: WispStrokeStyle) -> String {
  switch style {
  case .smooth: "Smooth"
  case .tapered: "Tapered"
  case .sketch: "Sketch"
  case .dotted: "Dotted"
  default: style.rawValue.capitalized
  }
}

private func wispCoreLabel(_ style: WispCoreStyle) -> String {
  switch style {
  case .solid: "Solid"
  case .soft: "Soft glow"
  case .ring: "Ring"
  case .plain: "Line only"
  default: style.rawValue.capitalized
  }
}

private func wispEyesLabel(_ eyes: WispEyes) -> String {
  switch eyes {
  case .plain: "None"
  case .dots: "Dots"
  case .oval: "Oval"
  case .spark: "Spark"
  default: eyes.rawValue.capitalized
  }
}

private func finishLabel(_ finish: AvatarFinish) -> String {
  switch finish {
  case .flat: "Flat"
  case .duotone: "Duotone"
  case .soft3D: "Soft 3D"
  case .ink: "Ink"
  case .grain: "Grain"
  default: finish.rawValue.capitalized
  }
}

private func patternLabel(_ pattern: AvatarPattern) -> String {
  switch pattern {
  case .plain: "None"
  case .belly: "Belly"
  case .stripes: "Stripes"
  case .spots: "Spots"
  case .split: "Split"
  case .blush: "Blush"
  default: pattern.rawValue.capitalized
  }
}

private func eyeLabel(_ eyes: AvatarEyes) -> String {
  switch eyes {
  case .oval: "Oval"
  case .round: "Round"
  case .visor: "Visor"
  case .spark: "Spark"
  case .dots: "Dots"
  case .sleepy: "Sleepy"
  case .cat: "Cat"
  case .pixel: "Pixel"
  case .cyclops: "Cyclops"
  case .plain: "None"
  default: eyes.rawValue.capitalized
  }
}

private func mouthLabel(_ mouth: AvatarMouth) -> String {
  switch mouth {
  case .plain: "None"
  case .smile: "Smile"
  case .cat: "Cat"
  case .o: "Surprised"
  case .mustache: "Mustache"
  default: mouth.rawValue.capitalized
  }
}

private func headwearLabel(_ headwear: AvatarHeadwear) -> String {
  switch headwear {
  case .plain: "None"
  case .hat: "Cowboy hat"
  case .beanie: "Beanie"
  case .crown: "Crown"
  case .headphones: "Headphones"
  case .sprout: "Sprout"
  case .halo: "Halo"
  case .antenna: "Antenna"
  case .bow: "Bow"
  default: headwear.rawValue.capitalized
  }
}

private func eyewearLabel(_ eyewear: AvatarEyewear) -> String {
  switch eyewear {
  case .plain: "None"
  case .glasses: "Glasses"
  case .shades: "Shades"
  case .monocle: "Monocle"
  case .starGlasses: "Star shades"
  default: eyewear.rawValue.capitalized
  }
}

private func flairLabel(_ flair: AvatarFlair) -> String {
  switch flair {
  case .plain: "None"
  case .loop: "Loop"
  case .sparkles: "Sparkles"
  case .haloRing: "Halo ring"
  default: flair.rawValue.capitalized
  }
}

private func vibeLabel(_ vibe: AvatarVibe) -> String {
  switch vibe {
  case .calm: "Calm"
  case .lively: "Lively"
  case .energetic: "Energetic"
  case .still: "Still"
  default: vibe.rawValue.capitalized
  }
}

/// Preserve native disabled styling instead of forcing the enabled label color through it.
private struct EnabledPrimaryMenuLabel: ViewModifier {
  @Environment(\.isEnabled) private var enabled
  @ViewBuilder func body(content: Content) -> some View {
    if enabled { content.foregroundStyle(.primary) } else { content }
  }
}

private struct AvatarStage: View {
  var avatar: AvatarConfig
  @Binding var state: ActivityState
  @Binding var prop: AvatarProp?
  var name: String
  /// The name as it is being typed, shown under the avatar while creating.
  var caption: String? = nil
  @Environment(\.colorScheme) private var scheme
  private let states: [ActivityState] = [.idle, .thinking, .working, .waiting, .blocked, .done]
  var body: some View {
    let showProp = state == .working && avatar.mode != .portrait
    let activeProp: AvatarProp? = showProp ? prop : nil
    VStack(spacing: 18) {
      AvatarView(
        avatar: avatar, state: state, size: 124, name: name,
        prop: activeProp, interactive: avatar.mode != .portrait
      ).padding(.top, 12)
      if let caption {
        Text(caption.trimmingCharacters(in: .whitespaces).isEmpty ? "Your new assistant" : caption)
          .font(.title3.weight(.semibold)).lineLimit(1).foregroundStyle(caption.isEmpty ? Palette.muted : Color.primary)
          .accessibilityHidden(true)
      }
      ChipFlow(spacing: 6) {
        ForEach(states, id: \.self) { option in
          let selected = option == state
          Button { state = option } label: {
            // The capsule is part of the label, so the whole chip gives under a press.
            Text(option.label).font(.caption).padding(.horizontal, 11).padding(.vertical, 6)
              .frame(minHeight: 44)
              .foregroundStyle(selected ? Palette.surface(scheme) : Color.primary)
              .background(selected ? Palette.accent : Palette.raised(scheme), in: Capsule())
              .overlay(Capsule().strokeBorder(selected ? Palette.accent : Palette.line))
              .contentShape(Capsule())
          }.buttonStyle(TactilePressButtonStyle())
            .accessibilityAddTraits(selected ? .isSelected : [])
            .accessibilityIdentifier("previewState.\(option.rawValue)")
        }
      }
      if showProp {
        VStack(spacing: 6) {
          Text("Tool prop").font(.caption).foregroundStyle(Palette.muted)
          ChipFlow(spacing: 6) {
            ForEach(avatarPropOptions) { option in
              let selected = option.prop == prop
              Button { prop = option.prop } label: {
                Text(option.label).font(.caption).padding(.horizontal, 11).padding(.vertical, 6)
                  .frame(minHeight: 44)
                  .foregroundStyle(selected ? Palette.surface(scheme) : Color.primary)
                  .background(selected ? Palette.accent : Palette.raised(scheme), in: Capsule())
                  .overlay(Capsule().strokeBorder(selected ? Palette.accent : Palette.line))
                  .contentShape(Capsule())
              }.buttonStyle(TactilePressButtonStyle())
                .accessibilityAddTraits(selected ? .isSelected : [])
                .accessibilityIdentifier("previewProp.\(option.id)")
            }
          }
        }
      }
      Text(
        avatar.mode == .portrait
          ? "Preview only. The real state always comes from the server."
          : "Preview only. Tap the avatar to boop. Real activity comes from the server."
      ).font(.footnote).foregroundStyle(Palette.messageMetadata).multilineTextAlignment(.center)
    }
    .frame(maxWidth: .infinity).padding(.horizontal, 16).padding(.top, 16).padding(.bottom, 14)
    .background(
      RadialGradient(
        stops: [
          .init(color: Palette.raised(scheme), location: 0.28),
          .init(color: Palette.rail(scheme), location: 0.62),
        ], center: UnitPoint(x: 0.5, y: 0.38), startRadius: 0, endRadius: 260),
      in: RoundedRectangle(cornerRadius: 18))
  }
}

/// A grid of mini static avatars, one per choice, like the web editor's tile pickers.
private struct AvatarTiles<Value: OpenVocabulary>: View {
  var group: String
  var options: [(Value, String)]
  var selected: Value
  var preview: (Value) -> AvatarConfig
  var select: (Value) -> Void
  @Environment(\.colorScheme) private var scheme
  @ScaledMetric(relativeTo: .caption) private var tileWidth: CGFloat = 64
  var body: some View {
    LazyVGrid(columns: [GridItem(.adaptive(minimum: tileWidth), spacing: 8)], spacing: 10) {
      ForEach(options, id: \.0.rawValue) { value, label in
        let on = value == selected
        Button {
          select(value)
        } label: {
          VStack(spacing: 6) {
            AvatarView(avatar: preview(value), size: 40, name: label, forceReducedMotion: true)
              .frame(maxWidth: .infinity).frame(height: 56)
              .background(
                on ? Palette.accentSoft : Palette.raised(scheme),
                in: RoundedRectangle(cornerRadius: 14)
              )
              .overlay(
                RoundedRectangle(cornerRadius: 14).strokeBorder(
                  on ? Palette.accent : Palette.line, lineWidth: on ? 2 : 1))
            Text(label).font(.caption).fontWeight(on ? .semibold : .regular)
              .foregroundStyle(on ? Color.primary : Palette.muted).lineLimit(2)
              .multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
          }.contentShape(Rectangle())
        }.buttonStyle(TactilePressButtonStyle()).accessibilityElement(children: .ignore).accessibilityLabel(label)
          .accessibilityAddTraits(on ? [.isButton, .isSelected] : .isButton)
          .accessibilityIdentifier("avatarTile.\(group).\(value.rawValue)")
      }
    }.padding(.vertical, 4)
  }
}

/// Wraps chips onto centered rows.
private struct ChipFlow: Layout {
  var spacing: CGFloat
  private func rows(_ width: CGFloat, _ subviews: Subviews) -> [[(Int, CGSize)]] {
    var rows: [[(Int, CGSize)]] = [[]]
    var x: CGFloat = 0
    for (index, view) in subviews.enumerated() {
      let size = view.sizeThatFits(.unspecified)
      if x > 0 && x + size.width > width {
        rows.append([])
        x = 0
      }
      rows[rows.count - 1].append((index, size))
      x += size.width + spacing
    }
    return rows
  }
  // Small typed steps keep older Swift type checkers within their time limit.
  private func width(of row: [(Int, CGSize)]) -> CGFloat {
    let content: CGFloat = row.map(\.1.width).reduce(0, +)
    return content + spacing * CGFloat(max(row.count - 1, 0))
  }
  private func height(of row: [(Int, CGSize)]) -> CGFloat {
    row.map(\.1.height).max() ?? 0
  }
  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    let rows = rows(proposal.width ?? .infinity, subviews)
    let content: CGFloat = rows.map(height(of:)).reduce(0, +)
    let height = content + spacing * CGFloat(max(rows.count - 1, 0))
    let widest: CGFloat = rows.map(width(of:)).max() ?? 0
    return CGSize(width: proposal.width ?? widest, height: height)
  }
  func placeSubviews(
    in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()
  ) {
    var y = bounds.minY
    for row in rows(bounds.width, subviews) {
      let rowWidth = width(of: row)
      let rowHeight = height(of: row)
      var x = bounds.midX - rowWidth / 2
      for (index, size) in row {
        subviews[index].place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
        x += size.width + spacing
      }
      y += rowHeight + spacing
    }
  }
}
