const maxDimension = 2048;
const patchSize = 32;
const maxPatches = 2500;
const compressionQuality = 0.85;

function promptImageSize(width: number, height: number) {
  const edgeScale = Math.min(1, maxDimension / Math.max(width, height));
  width = Math.max(1, Math.round(width * edgeScale));
  height = Math.max(1, Math.round(height * edgeScale));

  if (Math.ceil(width / patchSize) * Math.ceil(height / patchSize) <= maxPatches) {
    return { width, height };
  }

  const areaScale = Math.sqrt((maxPatches * patchSize ** 2) / (width * height));
  const columns = (width * areaScale) / patchSize;
  const rows = (height * areaScale) / patchSize;
  // Round down the patch grid before converting back to pixels.
  const scale = areaScale * Math.min(Math.floor(columns) / columns, Math.floor(rows) / rows);
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale)),
  };
}

export async function preparePromptImage(file: File, mimeType: string, byteLimit: number) {
  const image = await createImageBitmap(file).catch(() => {
    throw new Error("图片无法读取，请重选。");
  });
  try {
    const { width, height } = promptImageSize(image.width, image.height);
    if (width === image.width && height === image.height && file.size <= byteLimit) return file;

    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Canvas 2D is unavailable");
    context.imageSmoothingQuality = "high";
    context.drawImage(image, 0, 0, width, height);

    let encoded = await canvas.convertToBlob({ type: mimeType, quality: compressionQuality });
    if (encoded.size > byteLimit && mimeType === "image/png") {
      encoded = await canvas.convertToBlob({ type: "image/webp", quality: compressionQuality });
    }
    console.debug(
      "Re-encoded chat image attachment",
      JSON.stringify({
        inputWidth: image.width,
        inputHeight: image.height,
        inputBytes: file.size,
        width,
        height,
        bytes: encoded.size,
        mimeType: encoded.type,
      }),
    );
    return encoded;
  } catch {
    throw new Error("图片压缩失败，请重选。");
  } finally {
    image.close();
  }
}
