import { join } from "node:path";
import { appIdentity } from "../../desktop/app-identity.ts";
import { localUpdateDirectory, localUpdateOrigin, localUpdateTag } from "./local-update-config.mjs";
import { desktopDirectory, feedUrl, releaseVersion } from "./sparkle.mjs";

export function macPackageConfig({ tag, signed, version, localVersion }) {
  const identity = appIdentity(tag);
  if (tag && signed) throw new Error("Isolated packages must not use Developer ID credentials");
  if (localVersion !== undefined && tag !== localUpdateTag) {
    throw new Error("Local update versions require the local-update tag");
  }

  const localUpdate = localVersion !== undefined;
  const packageVersion = releaseVersion(localVersion ?? version);
  let output = join(desktopDirectory, "dist");
  let updateFeed = feedUrl;
  if (localUpdate) {
    output = join(localUpdateDirectory, packageVersion);
    updateFeed = `${localUpdateOrigin}/appcast.xml`;
  } else if (tag) {
    output = join(output, "isolated", tag);
    updateFeed = undefined;
  }

  return { ...identity, version: packageVersion, output, updateFeed, localUpdate };
}
