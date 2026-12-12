const base = require("./electron-builder.json");
const { embeddedBinDirectory, embeddedRgLicenses } = require("../scripts/embedded-rg.mjs");
const { macPackageConfig } = require("../scripts/release/mac-package-config.mjs");
const { publicKey, sparkleDirectory } = require("../scripts/release/sparkle.mjs");
const { signingConfiguration } = require("../scripts/release/signing.mjs");
const signed = process.env.XIAOWEI_MAC_SIGNED === "1";
const config = macPackageConfig({
  tag: process.env.XIAOWEI_MAC_TAG || undefined,
  signed,
  version: require("./package.json").version,
  localVersion: process.env.XIAOWEI_LOCAL_UPDATE_VERSION || undefined,
});
const { tag, appId, productName, version, output, updateFeed, localUpdate } = config;
const signing = signed ? signingConfiguration() : undefined;

module.exports = {
  ...base,
  appId,
  productName,
  directories: { output },
  extraMetadata: tag ? { version, productName, xiaoweiTag: tag, localUpdate } : undefined,
  // Builder collects dependency directories separately and ignores their npm files lists.
  // Reset that collector's default **/* before declaring the runtime files to copy.
  files: [
    {
      from: ".",
      filter: [
        "!**/*",
        ...base.files,
        ...["xiaowei-agent", "xiaowei-rust"].map(
          (name) => `node_modules/${name}/{index.js,package.json,${name}.darwin-arm64.node}`,
        ),
      ],
    },
  ],
  buildVersion: version,
  // biome-ignore lint/suspicious/noTemplateCurlyInString: electron-builder expands these artifact macros.
  artifactName: "${productName}-${version}-${arch}.${ext}",
  forceCodeSigning: signed,
  extraResources: [
    ...base.extraResources,
    {
      from: process.env.XIAOWEI_INSPECT_BINARY ?? "../target/release/xiaowei-inspect",
      to: "bin/xiaowei-inspect",
    },
    { from: `${embeddedBinDirectory}/rg`, to: "bin/rg" },
    { from: embeddedRgLicenses, to: "licenses/ripgrep", filter: ["LICENSE-MIT", "UNLICENSE"] },
    ...(updateFeed ? [{ from: `${sparkleDirectory}/LICENSE`, to: "Sparkle-LICENSE" }] : []),
  ],
  extraFiles: updateFeed
    ? [{ from: `${sparkleDirectory}/Sparkle.framework`, to: "Frameworks/Sparkle.framework" }]
    : [],
  dmg: { writeUpdateInfo: false, sign: signed },
  mac: {
    ...base.mac,
    binaries: ["Contents/Resources/bin/xiaowei-inspect", "Contents/Resources/bin/rg"],
    electronLanguages: ["zh_CN", "en"],
    type: "distribution",
    target: [
      { target: "dmg", arch: ["arm64"] },
      { target: "zip", arch: ["arm64"] },
    ],
    identity: signed ? signing.identity : "-",
    hardenedRuntime: signed,
    // Submit only the final DMG; its notarization also covers the signed app inside.
    notarize: false,
    entitlements: "resources/entitlements.mac.plist",
    entitlementsInherit: "resources/entitlements.mac.plist",
    // Parent signatures seal resources; executable helpers and native modules need signing.
    // Signing binary data separately stores signatures in xattrs that Sparkle cannot diff.
    signIgnore: ["/Resources/(?!.*\\.node$|ShipIt$|bin/(?:xiaowei-inspect|rg)$)"],
    extendInfo: {
      ...(updateFeed
        ? {
            SUFeedURL: updateFeed,
            SUPublicEDKey: publicKey(process.env.SPARKLE_ED_PUBLIC_KEY),
            SURequireSignedFeed: true,
            SUVerifyUpdateBeforeExtraction: true,
            SUEnableAutomaticChecks: true,
            SUScheduledCheckInterval: 604800,
            SUAutomaticallyUpdate: false,
            SUSendProfileInfo: false,
          }
        : {}),
      ...(localUpdate ? { NSAppTransportSecurity: { NSAllowsLocalNetworking: true } } : {}),
      CFBundleDevelopmentRegion: "zh_CN",
      CFBundleLocalizations: ["zh_CN", "en"],
    },
  },
};
