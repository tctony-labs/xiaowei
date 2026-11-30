import { create } from "@bufbuild/protobuf";
import {
  type AgentAttachment,
  AgentAttachmentKind,
  AgentAttachmentSchema,
  type AgentUserInput,
  AgentUserInputSchema,
} from "proto-desktop-ts";
import { agentIdentity } from "./identity";
import { preparePromptImage } from "./prompt-image";

const textLimit = 64 * 1024;
const imageLimit = 4 * 1024 * 1024;
const imageTotalLimit = 8 * 1024 * 1024;
const attachmentLimit = 8;
const imageReferences = /\[图 #[1-9]\d*\]/gu;

interface InputAttachment {
  attachment: AgentAttachment;
  reference?: string;
  referenceOffset?: number;
}

export interface DraftAttachment extends InputAttachment {
  data: Uint8Array<ArrayBuffer>;
}

export function attachmentLimitError(text: string, attachments: AgentAttachment[]) {
  if (attachments.length > attachmentLimit) return "每条消息最多可添加 8 个附件。";
  let textBytes = text.trim() ? new TextEncoder().encode(text).length : 0;
  let imageBytes = 0;
  for (const attachment of attachments) {
    if (attachment.kind === AgentAttachmentKind.IMAGE) imageBytes += attachment.sizeBytes;
    else textBytes += attachment.sizeBytes;
  }
  if (attachments.length && textBytes > textLimit) return "文字和文本附件合计最多 64 KiB。";
  if (imageBytes > imageTotalLimit) return "每条消息的图片合计最多 8 MiB。";
  return undefined;
}

function imageType(data: Uint8Array) {
  if ([137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => data[index] === byte)) {
    return "image/png";
  }
  if (data[0] === 255 && data[1] === 216 && data[2] === 255) return "image/jpeg";
  if (data.length >= 12) {
    const label = new TextDecoder();
    if (
      label.decode(data.subarray(0, 4)) === "RIFF" &&
      label.decode(data.subarray(8, 12)) === "WEBP"
    ) {
      return "image/webp";
    }
  }
  return undefined;
}

async function readBytes(blob: Blob) {
  try {
    return new Uint8Array(await blob.arrayBuffer());
  } catch {
    throw new Error("读取附件失败，请重选。");
  }
}

export async function readDraftAttachments(
  files: File[],
  existing: DraftAttachment[],
  text: string,
  source?: "image" | "file",
) {
  if (existing.length + files.length > attachmentLimit) {
    throw new Error("每条消息最多可添加 8 个附件。");
  }
  const attachments = [...existing];
  for (const file of files) {
    const expectsImage = source === "image" || file.type.startsWith("image/");
    const sourceType = imageType(await readBytes(file.slice(0, 12)));
    if (expectsImage && !sourceType) throw new Error("请选择 PNG、JPEG 或 WebP 图片。");
    if (!sourceType && file.size > textLimit) {
      throw new Error("单个文本附件最多 64 KiB。");
    }

    const prepared = sourceType ? await preparePromptImage(file, sourceType, imageLimit) : file;
    if (sourceType && prepared.size > imageLimit) {
      throw new Error("图片压缩后仍超过 4 MiB。");
    }
    const data = await readBytes(prepared);
    const mimeType = sourceType && imageType(data);
    if (sourceType && !mimeType) throw new Error("图片压缩失败，请重选。");
    if (!mimeType) {
      const textFileError = "仅支持直接发送普通的文本文件";
      try {
        if (data.includes(0)) throw new Error();
        new TextDecoder("utf-8", { fatal: true }).decode(data);
      } catch {
        throw new Error(textFileError);
      }
      if (
        file.type === "application/pdf" ||
        /^%PDF-/u.test(new TextDecoder().decode(data.subarray(0, 5)))
      ) {
        throw new Error(textFileError);
      }
    }
    const name = file.name.trim() ? file.name : `图片.${mimeType?.split("/")[1] ?? "png"}`;
    if (new TextEncoder().encode(name).length > 240 || /[/\\\p{Cc}]/u.test(name)) {
      throw new Error("附件名称无效，请重命名。");
    }
    const attachment = create(AgentAttachmentSchema, {
      attachmentId: agentIdentity(),
      kind: mimeType ? AgentAttachmentKind.IMAGE : AgentAttachmentKind.FILE,
      name,
      mimeType: mimeType ?? (file.type || undefined),
      sizeBytes: data.byteLength,
    });
    attachments.push({ attachment, data });
    const error = attachmentLimitError(
      text,
      attachments.map((item) => item.attachment),
    );
    if (error) throw new Error(error);
  }
  return attachments;
}

export function insertImageReferences(
  text: string,
  cursor: number,
  existing: DraftAttachment[],
  added: DraftAttachment[],
) {
  const used = new Set(text.match(imageReferences) ?? []);
  for (const { reference } of existing) {
    if (reference) used.add(reference);
  }

  let inserted = "";
  let number = 0;
  const attachments = added.map((item) => {
    if (item.attachment.kind !== AgentAttachmentKind.IMAGE) return item;
    number += 1;
    let reference = `[图 #${number}]`;
    while (used.has(reference)) {
      number += 1;
      reference = `[图 #${number}]`;
    }
    if (inserted) inserted += " ";
    const referenceOffset = cursor + inserted.length;
    inserted += reference;
    return { ...item, reference, referenceOffset };
  });

  const shifted = existing.map((item) => {
    const { referenceOffset } = item;
    return inserted && referenceOffset !== undefined && referenceOffset >= cursor
      ? { ...item, referenceOffset: referenceOffset + inserted.length }
      : item;
  });
  return {
    text: text.slice(0, cursor) + inserted + text.slice(cursor),
    cursor: cursor + inserted.length,
    attachments: [...shifted, ...attachments],
  };
}

export function imageReferenceRanges<T extends InputAttachment>(text: string, attachments: T[]) {
  const ranges: { item: T; reference: string; start: number; end: number }[] = [];
  for (const item of attachments) {
    const { reference } = item;
    if (!reference) continue;
    const start = item.referenceOffset ?? text.indexOf(reference);
    if (start < 0 || !text.startsWith(reference, start)) continue;
    ranges.push({ item, reference, start, end: start + reference.length });
  }
  return ranges.sort((a, b) => a.start - b.start);
}

export function draftAttachmentsWithout(
  text: string,
  attachments: DraftAttachment[],
  removed: ReadonlySet<string>,
  keepText = true,
) {
  const offsets = new Map<string, number>();
  let next = "";
  let start = 0;
  for (const range of imageReferenceRanges(text, attachments)) {
    if (keepText) next += text.slice(start, range.start);
    const id = range.item.attachment.attachmentId;
    if (!removed.has(id)) {
      if (!keepText && next) next += " ";
      offsets.set(id, next.length);
      next += range.reference;
    }
    start = range.end;
  }
  if (keepText) next += text.slice(start);
  return {
    text: next,
    attachments: attachments
      .filter(({ attachment }) => !removed.has(attachment.attachmentId))
      .map((item) => {
        const referenceOffset = offsets.get(item.attachment.attachmentId);
        const reference = referenceOffset === undefined ? undefined : item.reference;
        return { ...item, reference, referenceOffset };
      }),
  };
}

export function messageInput(text: string, attachments: InputAttachment[]): AgentUserInput[] {
  const remaining = new Set(attachments);
  const blocks: AgentUserInput[] = [];
  let start = 0;
  for (const { item, end } of imageReferenceRanges(text, attachments)) {
    remaining.delete(item);
    blocks.push(
      create(AgentUserInputSchema, {
        content: { case: "text", value: text.slice(start, end) },
      }),
      create(AgentUserInputSchema, { content: { case: "attachment", value: item.attachment } }),
    );
    start = end;
  }

  const tail = text.slice(start);
  if (tail.trim()) {
    blocks.push(create(AgentUserInputSchema, { content: { case: "text", value: tail } }));
  }
  for (const { attachment } of remaining) {
    blocks.push(
      create(AgentUserInputSchema, { content: { case: "attachment", value: attachment } }),
    );
  }

  return blocks;
}

export function inputImageReference(input: AgentUserInput[], index: number) {
  const image = input[index]?.content;
  const previous = input[index - 1]?.content;
  if (
    image?.case === "attachment" &&
    image.value.kind === AgentAttachmentKind.IMAGE &&
    previous?.case === "text"
  ) {
    return previous.value.match(/\[图 #[1-9]\d*\]$/u)?.[0];
  }
}

export function inputAttachments(input: AgentUserInput[]): InputAttachment[] {
  return input.flatMap(({ content }, index) =>
    content.case === "attachment"
      ? [{ attachment: content.value, reference: inputImageReference(input, index) }]
      : [],
  );
}

export function inputText(input: AgentUserInput[]) {
  let text = "";
  for (const [index, { content }] of input.entries()) {
    if (content.case !== "text") continue;
    if (text && !inputImageReference(input, index - 1)) text += "\n";
    text += content.value;
  }
  return text;
}
