import SwiftUI
import UIKit
import UniformTypeIdentifiers

// Profile section, creation wizard look step, and avatar/portrait controls for `BotSettingsView`.
extension BotSettingsView {
  /// Creation is two short steps in one sheet: name and look, then role and model. Sections that
  /// need an existing assistant stay hidden until it exists.
  @ViewBuilder var creationContent: some View {
    if let error { ErrorBanner(message: error, dismiss: { self.error = nil }).padding(.horizontal) }
    Form {
      creationHeader
      Section { unavailable(.botConfiguration) }
      if creationStep == .look {
        nameSection
        avatarPreview
        avatarControls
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
        Text(creationStep == .look ? "Name and look" : "Role and model").font(.title3.bold())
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
          if value.count > SettingsLimits.name { form.name = String(value.prefix(SettingsLimits.name)) }
        }
    } header: { settingsHeader("Name") }
  }

  var descriptionSection: some View {
    Section {
      TextField("Description", text: $form.description, prompt: Text("Description").foregroundColor(Palette.muted), axis: .vertical).lineLimit(1...4)
    } header: { settingsHeader("Description") }
  }

  var compactAvatarPreview: some View {
    HStack(spacing: 16) {
      AvatarView(avatar: avatar, state: previewState, size: 64, name: savedName)
      VStack(alignment: .leading, spacing: 6) {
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
        Text("Preview only").font(.caption).foregroundStyle(Palette.muted)
      }
    }.padding(.horizontal, 20).padding(.vertical, 12).background(Palette.surface(scheme))
      .overlay(alignment: .bottom) { Divider() }
      .accessibilityElement(children: .contain).accessibilityIdentifier("avatarPreviewBar")
  }

  var avatarPreview: some View {
    Section {
      AvatarStage(avatar: avatar, state: $previewState, name: bot?.name ?? form.name,
        caption: bot == nil ? form.name : nil)
    }.listRowInsets(EdgeInsets()).listRowBackground(Color.clear)
  }

  @ViewBuilder var avatarControls: some View {
    Group {
      Section {
        Picker("Style", selection: Binding(get: { avatar.mode }, set: { switchAvatarMode($0) })) {
          Text("Character").tag(AvatarMode.geometric)
          if bot != nil { Text("Portrait").tag(AvatarMode.portrait) }
        }.pickerStyle(.segmented).accessibilityIdentifier("avatarStyle")
      } header: { settingsHeader(bot == nil ? "Style" : "Avatar") } footer: {
        // A portrait is stored with the assistant, so it can only be added once it exists.
        if bot == nil { Text("Want a portrait? Upload one in Profile settings after you create the assistant.").foregroundStyle(Palette.muted) }
      }
      if avatar.mode == .portrait {
        Section {
          Text("Portraits stay still. Activity appears in a separate state indicator.")
            .font(.caption).foregroundStyle(Palette.muted)
          Button("Upload portrait") { beginPortraitImport() }.disabled(
            bot == nil || !store.supports(.uploads) || !store.householdReachable)
          Text("PNG, JPEG, or WebP, up to 15 MB.").font(.caption).foregroundStyle(Palette.muted)
          unavailable(.uploads)
        } header: { settingsHeader("Upload a portrait") }
      } else {
        // A seasonal shape arrives in its own color, and its tile previews it in that color.
        ForEach(AvatarCatalog.groups, id: \.id) { group in
          Section {
            AvatarTiles(
              group: "shape", options: group.shapes.map { ($0, $0.label) },
              selected: avatar.shape ?? .blob,
              preview: { var a = avatar.showingShape($0); a.accessory = .plain; return a },
              select: { avatar = avatar.selectingShape($0) })
          } header: { settingsHeader(group.label) }
        }
        Section { colorSwatches } header: { settingsHeader("Color") }
        Section {
          AvatarTiles(
            group: "eyes", options: AvatarEyes.all.map { ($0, $0.rawValue.capitalized) },
            selected: avatar.eyes ?? .oval,
            preview: { var a = avatar; a.eyes = $0; a.accessory = .plain; return a },
            select: { avatar.eyes = $0 })
        } header: { settingsHeader("Eyes") }
        Section {
          AvatarTiles(
            group: "accessory",
            options: [(.plain, "None"), (.hat, "Cowboy hat"), (.glasses, "Glasses")],
            selected: avatar.accessory ?? .plain,
            preview: { var a = avatar; a.accessory = $0; return a },
            select: { avatar.accessory = $0 })
        } header: { settingsHeader("Accessory") }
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
    }
  }

  /// Creation went through but the look did not save: say so plainly and offer the retry here.
  func avatarFailureSection(_ message: String) -> some View {
    Section {
      Label(message, systemImage: "exclamationmark.triangle").foregroundStyle(Palette.danger)
        .accessibilityIdentifier("avatarFailure")
      Button(progress.label("changes", idle: "Retry saving avatar")) { saveChanges() }
        .disabled(busy || !store.householdReachable || portraitMissing).accessibilityIdentifier("retryAvatar")
    }
  }

  var colorSwatches: some View {
    let custom = !AvatarConfig.colors.contains { $0.lowercased() == (avatar.color ?? "#1084FE").lowercased() }
    return LazyVGrid(columns: [GridItem(.adaptive(minimum: 44), spacing: 6)], spacing: 8) {
      ForEach(AvatarConfig.colors, id: \.self) { hex in
        let selected = avatar.color?.lowercased() == hex.lowercased()
        Button {
          avatar.color = hex
        } label: {
          Circle().fill(Color(hex: hex)).padding(2)
            .overlay(Circle().strokeBorder(Palette.muted, lineWidth: 1))
            .frame(width: 36, height: 36).frame(width: 44, height: 44).contentShape(Rectangle())
            .overlay(Circle().strokeBorder(selected ? Palette.accent : .clear, lineWidth: 2))
        }.buttonStyle(TactilePressButtonStyle()).accessibilityLabel("Color \(hex)")
          .accessibilityAddTraits(selected ? .isSelected : [])
      }
      ColorPicker(
        "Custom color",
        selection: Binding(
          get: { Color(hex: avatar.color ?? "#1084FE") },
          set: { color in
            var r: CGFloat = 0
            var g: CGFloat = 0
            var b: CGFloat = 0
            var a: CGFloat = 0
            if UIColor(color).getRed(&r, green: &g, blue: &b, alpha: &a) {
              func byte(_ v: CGFloat) -> Int { Int((min(max(v, 0), 1) * 255).rounded()) }
              avatar.color = String(format: "#%02X%02X%02X", byte(r), byte(g), byte(b))
            }
          }), supportsOpacity: false
      ).labelsHidden().frame(width: 44, height: 44)
        .overlay(Circle().strokeBorder(custom ? Palette.accent : .clear, lineWidth: 2).allowsHitTesting(false))
        .accessibilityAddTraits(custom ? .isSelected : [])
    }.padding(.vertical, 4)
  }

  /// Switching styles keeps the drawn character's color, eyes, accessory, and eye tuning,
  /// returning from Portrait restores the last drawn character, and returning to Portrait
  /// restores the last portrait.
  func switchAvatarMode(_ mode: AvatarMode) {
    guard mode != avatar.mode else { return }
    if mode == .portrait {
      // Restore the last uploaded, generated, or saved portrait from this session.
      if let lastPortrait {
        avatar = lastPortrait
        return
      }
      var next = avatar
      next.mode = .portrait
      next.src = nil
      next.origin = "uploaded"
      avatar = next
      return
    }
    var next = lastDrawn
    next.mode = mode
    next.shape = lastDrawn.shape ?? .blob
    avatar = next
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
      let file = try await api.upload(
        botId: bot.id, name: "portrait.png", mime: "image/png", data: PortraitUpload.prepare(Data(contentsOf: url)))
      guard store.scope == startedScope, store.api === api else { return }
      avatar.src = file.url ?? "/api/files/\(APIClient.component(file.id))"
      avatar.origin = "uploaded"
      notice = "Portrait uploaded. Save changes to apply it."
    }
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
  var name: String
  /// The name as it is being typed, shown under the avatar while creating.
  var caption: String? = nil
  @Environment(\.colorScheme) private var scheme
  private let states: [ActivityState] = [.idle, .thinking, .working, .waiting, .blocked, .done]
  var body: some View {
    VStack(spacing: 18) {
      AvatarView(avatar: avatar, state: state, size: 124, name: name).padding(.top, 12)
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
      Text("Preview only. The real state always comes from the server.").font(.footnote)
        .foregroundStyle(Palette.messageMetadata)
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
