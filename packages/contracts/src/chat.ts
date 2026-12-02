import { z } from 'zod';

export const chatImage = z.string().regex(/^[a-f0-9]{64}$/);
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
  .object({ requestId: z.string().uuid(), text: z.string().max(6000), image: chatImage.nullable() })
  .strict()
  .refine((m) => m.text.trim() || m.image);
export const chatMessage = z.object({
  id: z.number().int().positive(),
  self: z.boolean(),
  text: z.string(),
  image: chatImage.nullable(),
  at: z.number(),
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
