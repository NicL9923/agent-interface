#!/usr/bin/env node
/** Regenerate the dependency-free Xcode project after adding Swift files. */

import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// One version for the app and every extension: App Store validation rejects extensions whose
// versions differ from the app's. Read from ios/version.json so version bumps touch data, not code.
const LINK_DOMAIN = "agentui.wildflowersranch.com";
const EXTENSIONS = ["AgentInterfaceShare", "AgentInterfaceWidgets", "AgentInterfaceNotifications"];

export function readVersion(iosRoot = ROOT, read = readFileSync) {
  let parsed;
  try {
    parsed = JSON.parse(read(join(iosRoot, "version.json"), "utf8"));
  } catch {
    throw new Error(
      "ios/version.json has no readable MARKETING_VERSION and CURRENT_PROJECT_VERSION",
    );
  }
  const version = parsed?.MARKETING_VERSION;
  const build = parsed?.CURRENT_PROJECT_VERSION;
  if (
    typeof version !== "string" ||
    version.length === 0 ||
    typeof build !== "string" ||
    !/^[1-9][0-9]{0,8}$/.test(build)
  ) {
    throw new Error(
      "ios/version.json has no readable MARKETING_VERSION and CURRENT_PROJECT_VERSION",
    );
  }
  return { MARKETING_VERSION: version, CURRENT_PROJECT_VERSION: build };
}

function ident(name) {
  return createHash("sha1").update(name).digest("hex").slice(0, 24).toUpperCase();
}

function array(items) {
  return `(${items.join(", ")})`;
}

function settings(values) {
  return `{${Object.entries(values)
    .map(([key, value]) => `${key} = "${value}";`)
    .join(" ")}}`;
}

function swiftFilesIn(dir) {
  try {
    const results = [];
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (entry.name.startsWith(".") || entry.name.endsWith(".xcassets")) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        results.push(...swiftFilesIn(full));
      } else if (entry.isFile() && entry.name.endsWith(".swift")) {
        results.push(full);
      }
    }
    return results;
  } catch {
    return [];
  }
}

const SHARED_FOLDERS_BY_TARGET = {
  AgentInterface: ["Core", "Share", "Notifications", "Snapshots", "Widgets", "Watch"],
  AgentInterfaceShare: ["Core", "Share"],
  AgentInterfaceWidgets: ["Core", "Snapshots", "Widgets"],
  AgentInterfaceNotifications: ["Core", "Notifications"],
  AgentInterfaceWatch: ["Core", "Watch", "Snapshots"],
  AgentInterfaceWatchWidgets: ["Core", "Watch", "Snapshots"],
};

function reference(name, suffix) {
  const ext =
    suffix ?? (name === "AgentInterface" || name === "AgentInterfaceWatch" ? "app" : "xctest");
  return `<BuildableReference BuildableIdentifier="primary" BlueprintIdentifier="${ident(`target:${name}`)}" BuildableName="${name}.${ext}" BlueprintName="${name}" ReferencedContainer="container:AgentInterface.xcodeproj"/>`;
}

export function renderProject(iosRoot = ROOT) {
  const { MARKETING_VERSION, CURRENT_PROJECT_VERSION } = readVersion(iosRoot);
  const objects = new Map();
  const add = (name, content) => {
    const key = ident(name);
    objects.set(key, content);
    return key;
  };

  const targets = [];
  const products = [];
  const groups = [];

  for (const [name, kind] of [
    ...EXTENSIONS.map((extension) => [extension, "extension"]),
    ["AgentInterfaceWatchWidgets", "watchExtension"],
    ["AgentInterfaceWatch", "watchApp"],
    ["AgentInterface", "app"],
    ["AgentInterfaceTests", "unit"],
    ["AgentInterfaceUITests", "ui"],
  ]) {
    const files = [...swiftFilesIn(join(iosRoot, name))];
    for (const folder of SHARED_FOLDERS_BY_TARGET[name] ?? []) {
      files.push(...swiftFilesIn(join(iosRoot, "Shared", folder)));
    }

    const references = [];
    const builds = [];
    const targetDir = join(iosRoot, name);
    for (const filePath of files) {
      const relFromTarget = relative(targetDir, filePath);
      const relPath = relFromTarget.startsWith("..")
        ? `../${relative(iosRoot, filePath)}`
        : relFromTarget;
      const fileRef = add(
        `ref:${name}/${relFromTarget}`,
        `{isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = "${relPath}"; sourceTree = "<group>";}`,
      );
      references.push(fileRef);
      builds.push(
        add(`build:${name}/${relFromTarget}`, `{isa = PBXBuildFile; fileRef = ${fileRef};}`),
      );
    }

    const isWatch = kind === "watchApp" || kind === "watchExtension";
    const hasAppResources = kind === "app" || kind === "extension" || isWatch;

    const resourceBuilds = [];
    if (hasAppResources) {
      for (const [filename, filetype] of [
        ["Info.plist", "text.plist.xml"],
        [`${name}.entitlements`, "text.plist.entitlements"],
        ["PrivacyInfo.xcprivacy", "text.plist.xml"],
      ]) {
        const fileRef = add(
          `ref:${name}/${filename}`,
          `{isa = PBXFileReference; lastKnownFileType = ${filetype}; path = "${filename}"; sourceTree = "<group>";}`,
        );
        references.push(fileRef);
        if (filename === "PrivacyInfo.xcprivacy") {
          resourceBuilds.push(
            add(`build:${name}/${filename}`, `{isa = PBXBuildFile; fileRef = ${fileRef};}`),
          );
        }
      }
    }

    if (kind === "app" || kind === "watchApp") {
      const assetKey = kind === "app" ? "Assets" : `${name}/Assets`;
      const assets = add(
        `ref:${assetKey}`,
        '{isa = PBXFileReference; lastKnownFileType = folder.assetcatalog; path = "Assets.xcassets"; sourceTree = "<group>";}',
      );
      references.push(assets);
      resourceBuilds.push(add(`build:${assetKey}`, `{isa = PBXBuildFile; fileRef = ${assets};}`));
    }

    groups.push(
      add(
        `group:${name}`,
        `{isa = PBXGroup; children = ${array(references)}; path = "${name}"; sourceTree = "<group>";}`,
      ),
    );

    const explicitFileType =
      kind === "app" || kind === "watchApp"
        ? "wrapper.application"
        : kind === "extension" || kind === "watchExtension"
          ? "wrapper.app-extension"
          : "wrapper.cfbundle";
    const ext =
      kind === "app" || kind === "watchApp"
        ? "app"
        : kind === "extension" || kind === "watchExtension"
          ? "appex"
          : "xctest";
    const product = add(
      `product:${name}`,
      `{isa = PBXFileReference; explicitFileType = ${explicitFileType}; path = "${name}.${ext}"; sourceTree = BUILT_PRODUCTS_DIR;}`,
    );
    products.push(product);

    const source = add(
      `sources:${name}`,
      `{isa = PBXSourcesBuildPhase; buildActionMask = 2147483647; files = ${array(builds)}; runOnlyForDeploymentPostprocessing = 0;}`,
    );
    const resources = add(
      `resources:${name}`,
      `{isa = PBXResourcesBuildPhase; buildActionMask = 2147483647; files = ${array(resourceBuilds)}; runOnlyForDeploymentPostprocessing = 0;}`,
    );
    const frameworks = add(
      `frameworks:${name}`,
      "{isa = PBXFrameworksBuildPhase; buildActionMask = 2147483647; files = (); runOnlyForDeploymentPostprocessing = 0;}",
    );

    const configs = [];
    for (const configuration of ["Debug", "Release"]) {
      const bundleIdentifier =
        kind === "app"
          ? "dev.agentinterface.ios"
          : kind === "watchApp"
            ? "dev.agentinterface.ios.watchkitapp"
            : kind === "watchExtension"
              ? "dev.agentinterface.ios.watchkitapp.widgets"
              : `dev.agentinterface.ios.${name}`;
      const values = {
        PRODUCT_NAME: "$(TARGET_NAME)",
        PRODUCT_BUNDLE_IDENTIFIER: bundleIdentifier,
        SDKROOT: isWatch ? "watchos" : "iphoneos",
        SUPPORTED_PLATFORMS: isWatch ? "watchos watchsimulator" : "iphoneos iphonesimulator",
        ...(isWatch
          ? { WATCHOS_DEPLOYMENT_TARGET: "10.0", TARGETED_DEVICE_FAMILY: "4" }
          : { IPHONEOS_DEPLOYMENT_TARGET: "17.0", TARGETED_DEVICE_FAMILY: "1,2" }),
        SWIFT_VERSION: "6.0",
        SWIFT_STRICT_CONCURRENCY: "complete",
        // Keep SDK deprecation warnings non-fatal (iOS 17 fallback branches call deprecated APIs).
        // Xcode emits SWIFT_TREAT_WARNINGS_AS_ERRORS after OTHER_SWIFT_FLAGS, which overrides
        // SE-0443 group flags, so pass both flags here in left-to-right order.
        OTHER_SWIFT_FLAGS: "$(inherited) -warnings-as-errors -Wwarning DeprecatedDeclaration",
        CODE_SIGN_STYLE: "Automatic",
        ENABLE_USER_SCRIPT_SANDBOXING: "YES",
        SWIFT_EMIT_LOC_STRINGS: "YES",
        MARKETING_VERSION,
        CURRENT_PROJECT_VERSION,
        LD_RUNPATH_SEARCH_PATHS: "$(inherited) @executable_path/Frameworks @loader_path/Frameworks",
        GENERATE_INFOPLIST_FILE: hasAppResources ? "NO" : "YES",
      };
      if (kind === "app") {
        Object.assign(values, {
          INFOPLIST_FILE: "AgentInterface/Info.plist",
          CODE_SIGN_ENTITLEMENTS: "AgentInterface/AgentInterface.entitlements",
          APNS_ENVIRONMENT: configuration === "Debug" ? "development" : "production",
          ASSETCATALOG_COMPILER_APPICON_NAME: "AppIcon",
          ENABLE_PREVIEWS: "YES",
          // The household server whose chat and Today links open the app. Another household builds with its own.
          WILDBOTS_LINK_DOMAIN: LINK_DOMAIN,
        });
      } else if (kind === "extension") {
        Object.assign(values, {
          INFOPLIST_FILE: `${name}/Info.plist`,
          CODE_SIGN_ENTITLEMENTS: `${name}/${name}.entitlements`,
          APPLICATION_EXTENSION_API_ONLY: "YES",
          SKIP_INSTALL: "YES",
        });
      } else if (kind === "watchApp") {
        Object.assign(values, {
          INFOPLIST_FILE: `${name}/Info.plist`,
          CODE_SIGN_ENTITLEMENTS: `${name}/${name}.entitlements`,
          ASSETCATALOG_COMPILER_APPICON_NAME: "AppIcon",
          SKIP_INSTALL: "YES",
        });
      } else if (kind === "watchExtension") {
        Object.assign(values, {
          INFOPLIST_FILE: `${name}/Info.plist`,
          CODE_SIGN_ENTITLEMENTS: `${name}/${name}.entitlements`,
          APPLICATION_EXTENSION_API_ONLY: "YES",
          SKIP_INSTALL: "YES",
        });
      } else if (kind === "unit") {
        Object.assign(values, {
          TEST_HOST:
            "$(BUILT_PRODUCTS_DIR)/AgentInterface.app/$(BUNDLE_EXECUTABLE_FOLDER_PATH)/AgentInterface",
          BUNDLE_LOADER: "$(TEST_HOST)",
        });
      } else {
        values.TEST_TARGET_NAME = "AgentInterface";
      }
      if (
        configuration === "Release" &&
        (kind === "app" || kind === "extension" || kind === "watchApp" || kind === "watchExtension")
      ) {
        values.PROVISIONING_PROFILE_SPECIFIER = `$(WILDBOTS_PROFILE_${name})`;
      }
      if (configuration === "Debug") {
        Object.assign(values, {
          SWIFT_ACTIVE_COMPILATION_CONDITIONS: "DEBUG $(inherited)",
          SWIFT_OPTIMIZATION_LEVEL: "-Onone",
          ENABLE_TESTABILITY: "YES",
          ONLY_ACTIVE_ARCH: "YES",
        });
      }
      configs.push(
        add(
          `config:${name}:${configuration}`,
          `{isa = XCBuildConfiguration; buildSettings = ${settings(values)}; name = ${configuration};}`,
        ),
      );
    }

    const configList = add(
      `configs:${name}`,
      `{isa = XCConfigurationList; buildConfigurations = ${array(configs)}; defaultConfigurationIsVisible = 0; defaultConfigurationName = Release;}`,
    );

    const dependencies = [];
    if (kind === "unit" || kind === "ui") {
      const proxy = add(
        `proxy:${name}`,
        `{isa = PBXContainerItemProxy; containerPortal = ${ident("project")}; proxyType = 1; remoteGlobalIDString = ${ident("target:AgentInterface")}; remoteInfo = AgentInterface;}`,
      );
      dependencies.push(
        add(
          `dependency:${name}`,
          `{isa = PBXTargetDependency; target = ${ident("target:AgentInterface")}; targetProxy = ${proxy};}`,
        ),
      );
    }

    const phases = [source, frameworks, resources];
    if (kind === "watchApp") {
      const watchWidgetsEmbed = add(
        "embed:AgentInterfaceWatchWidgets",
        `{isa = PBXBuildFile; fileRef = ${ident("product:AgentInterfaceWatchWidgets")}; settings = {ATTRIBUTES = (RemoveHeadersOnCopy);};}`,
      );
      const proxy = add(
        "proxy:AgentInterfaceWatchWidgets",
        `{isa = PBXContainerItemProxy; containerPortal = ${ident("project")}; proxyType = 1; remoteGlobalIDString = ${ident("target:AgentInterfaceWatchWidgets")}; remoteInfo = AgentInterfaceWatchWidgets;}`,
      );
      dependencies.push(
        add(
          "dependency:AgentInterfaceWatchWidgets",
          `{isa = PBXTargetDependency; target = ${ident("target:AgentInterfaceWatchWidgets")}; targetProxy = ${proxy};}`,
        ),
      );
      phases.push(
        add(
          "phase:WatchExtensions",
          `{isa = PBXCopyFilesBuildPhase; buildActionMask = 2147483647; dstPath = ""; dstSubfolderSpec = 13; files = (${watchWidgetsEmbed}); name = "Embed watch extensions"; runOnlyForDeploymentPostprocessing = 0;}`,
        ),
      );
    }
    if (kind === "app") {
      const embedded = [];
      for (const extension of EXTENSIONS) {
        // The share extension keeps its original identifiers so the project diff stays small.
        const key = extension === "AgentInterfaceShare" ? "Share" : extension;
        embedded.push(
          add(
            `embed:${key}`,
            `{isa = PBXBuildFile; fileRef = ${ident(`product:${extension}`)}; settings = {ATTRIBUTES = (RemoveHeadersOnCopy);};}`,
          ),
        );
        const proxy = add(
          `proxy:${key}`,
          `{isa = PBXContainerItemProxy; containerPortal = ${ident("project")}; proxyType = 1; remoteGlobalIDString = ${ident(`target:${extension}`)}; remoteInfo = ${extension};}`,
        );
        dependencies.push(
          add(
            `dependency:${key}`,
            `{isa = PBXTargetDependency; target = ${ident(`target:${extension}`)}; targetProxy = ${proxy};}`,
          ),
        );
      }
      phases.push(
        add(
          "phase:Share",
          `{isa = PBXCopyFilesBuildPhase; buildActionMask = 2147483647; dstPath = ""; dstSubfolderSpec = 13; files = ${array(embedded)}; name = "Embed app extensions"; runOnlyForDeploymentPostprocessing = 0;}`,
        ),
      );
      const watchEmbed = add(
        "embed:AgentInterfaceWatch",
        `{isa = PBXBuildFile; fileRef = ${ident("product:AgentInterfaceWatch")}; settings = {ATTRIBUTES = (RemoveHeadersOnCopy);};}`,
      );
      const watchProxy = add(
        "proxy:AgentInterfaceWatch",
        `{isa = PBXContainerItemProxy; containerPortal = ${ident("project")}; proxyType = 1; remoteGlobalIDString = ${ident("target:AgentInterfaceWatch")}; remoteInfo = AgentInterfaceWatch;}`,
      );
      dependencies.push(
        add(
          "dependency:AgentInterfaceWatch",
          `{isa = PBXTargetDependency; target = ${ident("target:AgentInterfaceWatch")}; targetProxy = ${watchProxy};}`,
        ),
      );
      phases.push(
        add(
          "phase:WatchContent",
          `{isa = PBXCopyFilesBuildPhase; buildActionMask = 2147483647; dstPath = "$(CONTENTS_FOLDER_PATH)/Watch"; dstSubfolderSpec = 16; files = (${watchEmbed}); name = "Embed Watch Content"; runOnlyForDeploymentPostprocessing = 0;}`,
        ),
      );
    }

    const productType = {
      extension: "app-extension",
      watchExtension: "app-extension",
      watchApp: "application",
      app: "application",
      unit: "bundle.unit-test",
      ui: "bundle.ui-testing",
    }[kind];

    targets.push(
      add(
        `target:${name}`,
        `{isa = PBXNativeTarget; buildConfigurationList = ${configList}; buildPhases = ${array(phases)}; buildRules = (); dependencies = ${array(dependencies)}; name = ${name}; productName = ${name}; productReference = ${product}; productType = "com.apple.product-type.${productType}";}`,
      ),
    );
  }

  const productsGroup = add(
    "group:Products",
    `{isa = PBXGroup; children = ${array(products)}; name = Products; sourceTree = "<group>";}`,
  );
  const mainGroup = add(
    "group:Main",
    `{isa = PBXGroup; children = ${array([...groups, productsGroup])}; sourceTree = "<group>";}`,
  );
  const projectConfigs = ["Debug", "Release"].map((configuration) =>
    add(
      `project-config:${configuration}`,
      `{isa = XCBuildConfiguration; buildSettings = {CLANG_ENABLE_MODULES = YES; CLANG_ENABLE_OBJC_ARC = YES; DEBUG_INFORMATION_FORMAT = "${configuration === "Debug" ? "dwarf" : "dwarf-with-dsym"}";}; name = ${configuration};}`,
    ),
  );
  const projectConfigList = add(
    "project-configs",
    `{isa = XCConfigurationList; buildConfigurations = ${array(projectConfigs)}; defaultConfigurationIsVisible = 0; defaultConfigurationName = Release;}`,
  );
  const project = add(
    "project",
    `{isa = PBXProject; attributes = {BuildIndependentTargetsInParallel = YES; LastUpgradeCheck = 2700;}; buildConfigurationList = ${projectConfigList}; compatibilityVersion = "Xcode 14.0"; developmentRegion = en; hasScannedForEncodings = 0; knownRegions = (en, Base); mainGroup = ${mainGroup}; productRefGroup = ${productsGroup}; projectDirPath = ""; projectRoot = ""; targets = ${array(targets)};}`,
  );

  const pbxproj =
    "// !$*UTF8*$!\n{ archiveVersion = 1; classes = {}; objectVersion = 56; objects = {\n" +
    [...objects.entries()].map(([key, value]) => `${key} = ${value};`).join("\n") +
    `\n}; rootObject = ${project}; }\n`;

  const appScheme = `<?xml version="1.0" encoding="UTF-8"?>
<Scheme LastUpgradeVersion="2700" version="1.7">
<BuildAction parallelizeBuildables="YES" buildImplicitDependencies="YES"><BuildActionEntries><BuildActionEntry buildForTesting="YES" buildForRunning="YES" buildForProfiling="YES" buildForArchiving="YES" buildForAnalyzing="YES">${reference("AgentInterface", "app")}</BuildActionEntry></BuildActionEntries></BuildAction>
<TestAction buildConfiguration="Debug" selectedDebuggerIdentifier="Xcode.DebuggerFoundation.Debugger.LLDB" selectedLauncherIdentifier="Xcode.IDEFoundation.Launcher.LLDB" shouldUseLaunchSchemeArgsEnv="YES"><Testables><TestableReference skipped="NO" parallelizable="NO">${reference("AgentInterfaceTests", "xctest")}</TestableReference><TestableReference skipped="NO" parallelizable="NO">${reference("AgentInterfaceUITests", "xctest")}</TestableReference></Testables></TestAction>
<LaunchAction buildConfiguration="Debug" selectedDebuggerIdentifier="Xcode.DebuggerFoundation.Debugger.LLDB" selectedLauncherIdentifier="Xcode.IDEFoundation.Launcher.LLDB" launchStyle="0" useCustomWorkingDirectory="NO" ignoresPersistentStateOnLaunch="NO" debugServiceExtension="internal" allowLocationSimulation="YES"><BuildableProductRunnable runnableDebuggingMode="0">${reference("AgentInterface", "app")}</BuildableProductRunnable></LaunchAction>
<ProfileAction buildConfiguration="Release" shouldUseLaunchSchemeArgsEnv="YES" savedToolIdentifier="" useCustomWorkingDirectory="NO" debugServiceExtension="internal"><BuildableProductRunnable runnableDebuggingMode="0">${reference("AgentInterface", "app")}</BuildableProductRunnable></ProfileAction>
<AnalyzeAction buildConfiguration="Debug"/><ArchiveAction buildConfiguration="Release" revealArchiveInOrganizer="YES"/>
</Scheme>
`;

  const watchScheme = `<?xml version="1.0" encoding="UTF-8"?>
<Scheme LastUpgradeVersion="2700" version="1.7">
<BuildAction parallelizeBuildables="YES" buildImplicitDependencies="YES"><BuildActionEntries><BuildActionEntry buildForTesting="YES" buildForRunning="YES" buildForProfiling="YES" buildForArchiving="YES" buildForAnalyzing="YES">${reference("AgentInterfaceWatch", "app")}</BuildActionEntry></BuildActionEntries></BuildAction>
<TestAction buildConfiguration="Debug" selectedDebuggerIdentifier="Xcode.DebuggerFoundation.Debugger.LLDB" selectedLauncherIdentifier="Xcode.IDEFoundation.Launcher.LLDB" shouldUseLaunchSchemeArgsEnv="YES"><Testables/></TestAction>
<LaunchAction buildConfiguration="Debug" selectedDebuggerIdentifier="Xcode.DebuggerFoundation.Debugger.LLDB" selectedLauncherIdentifier="Xcode.IDEFoundation.Launcher.LLDB" launchStyle="0" useCustomWorkingDirectory="NO" ignoresPersistentStateOnLaunch="NO" debugServiceExtension="internal" allowLocationSimulation="YES"><BuildableProductRunnable runnableDebuggingMode="0">${reference("AgentInterfaceWatch", "app")}</BuildableProductRunnable></LaunchAction>
<ProfileAction buildConfiguration="Release" shouldUseLaunchSchemeArgsEnv="YES" savedToolIdentifier="" useCustomWorkingDirectory="NO" debugServiceExtension="internal"><BuildableProductRunnable runnableDebuggingMode="0">${reference("AgentInterfaceWatch", "app")}</BuildableProductRunnable></ProfileAction>
<AnalyzeAction buildConfiguration="Debug"/><ArchiveAction buildConfiguration="Release" revealArchiveInOrganizer="YES"/>
</Scheme>
`;

  return { pbxproj, appScheme, watchScheme };
}

function projectFiles(iosRoot = ROOT) {
  const { pbxproj, appScheme, watchScheme } = renderProject(iosRoot);
  const projectPath = join(iosRoot, "AgentInterface.xcodeproj");
  const schemeDir = join(projectPath, "xcshareddata", "xcschemes");
  return [
    {
      label: "ios/AgentInterface.xcodeproj/project.pbxproj",
      fullPath: join(projectPath, "project.pbxproj"),
      content: pbxproj,
    },
    {
      label: "ios/AgentInterface.xcodeproj/xcshareddata/xcschemes/AgentInterface.xcscheme",
      fullPath: join(schemeDir, "AgentInterface.xcscheme"),
      content: appScheme,
    },
    {
      label: "ios/AgentInterface.xcodeproj/xcshareddata/xcschemes/AgentInterfaceWatch.xcscheme",
      fullPath: join(schemeDir, "AgentInterfaceWatch.xcscheme"),
      content: watchScheme,
    },
  ];
}

export function checkProjectSync(iosRoot = ROOT) {
  const staleFiles = [];
  for (const { label, fullPath, content } of projectFiles(iosRoot)) {
    let existing;
    try {
      existing = readFileSync(fullPath);
    } catch {
      staleFiles.push(label);
      continue;
    }
    if (Buffer.compare(existing, Buffer.from(content, "utf8")) !== 0) {
      staleFiles.push(label);
    }
  }
  return { ok: staleFiles.length === 0, staleFiles };
}

export function writeProject(iosRoot = ROOT) {
  const projectPath = join(iosRoot, "AgentInterface.xcodeproj");
  const schemeDir = join(projectPath, "xcshareddata", "xcschemes");
  mkdirSync(schemeDir, { recursive: true });
  for (const { fullPath, content } of projectFiles(iosRoot)) {
    writeFileSync(fullPath, content);
  }
  return projectPath;
}

const isMain =
  Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const args = process.argv.slice(2);
  if (args.length === 0) {
    console.log(writeProject(ROOT));
  } else if (args.length === 1 && args[0] === "--check") {
    const { ok, staleFiles } = checkProjectSync(ROOT);
    if (!ok) {
      console.error(
        `Xcode project files are out of sync with ios/tools/generate-project.mjs:\n- ${staleFiles.join("\n- ")}\nRun: node ios/tools/generate-project.mjs`,
      );
      process.exit(1);
    }
    console.log("Xcode project is in sync.");
  } else {
    console.error("Usage: node ios/tools/generate-project.mjs [--check]");
    process.exit(2);
  }
}
