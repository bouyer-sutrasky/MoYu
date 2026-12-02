import { z } from 'zod';
import { attachmentLimits } from './attachments';

export const chatImage = z.string().regex(/^[a-f0-9]{64}$/);
export const chatFile = z.object({
  id: chatImage,
  name: z.string().min(1).max(attachmentLimits.maxFilenameLength),
  kind: z.enum(['image', 'text']),
  sizeBytes: z.number().int().positive().max(attachmentLimits.maxFileBytes),
});
export type ChatFile = z.infer<typeof chatFile>;
export const chatStickers = z.object({
  stickers: z.array(z.object({ image: chatImage, label: z.string() })),
});
export const chatProfile = z.object({
  botName: z.string(),
  userAvatar: chatImage.nullable(),
  botAvatar: chatImage.nullable(),
});
export const chatProfileInput = z
  .object({ field: z.enum(['userAvatar', 'botAvatar']), image: chatImage.nullable() })
  .strict();
export const chatInput = z
  .object({
    requestId: z.string().uuid(),
    text: z.string().max(6000),
    image: chatImage.nullable(),
    files: z.array(chatImage).max(attachmentLimits.maxFilesPerMessage).optional(),
  })
  .strict()
  .refine((m) => m.text.trim() || m.image || m.files?.length);
export const chatMessage = z.object({
  id: z.number().int().positive(),
  self: z.boolean(),
  text: z.string(),
  image: chatImage.nullable(),
  at: z.number(),
  files: z.array(chatFile).optional(),
});
export const chatPage = z.object({
  messages: z.array(chatMessage),
  hasOlder: z.boolean(),
  busy: z.boolean(),
  error: z.string().nullable(),
  profile: chatProfile,
});
export type ChatMessage = z.infer<typeof chatMessage>;
export type ChatProfile = z.infer<typeof chatProfile>;
