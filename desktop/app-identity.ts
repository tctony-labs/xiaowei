export const baseAppId = "com.tctony.xiaowei";

// The packager and Electron main must select the same identity before taking the instance lock.
export function appIdentity(tag?: string) {
  if (tag === undefined) {
    return { tag, appId: baseAppId, productName: "XiaoWei" };
  }
  if (typeof tag !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(tag)) {
    throw new Error("Invalid isolation tag: use lowercase letters and digits separated by hyphens");
  }

  const label = tag.split("-").map((word) => word[0].toUpperCase() + word.slice(1));
  return {
    tag,
    appId: `${baseAppId}.${tag}`,
    productName: `XiaoWei ${label.join(" ")}`,
  };
}
