import { request as httpRequest } from 'node:http';
import type { FastifyInstance } from 'fastify';
import {
  ATTACHMENT_ALLOWED_TYPES,
  attachmentMimeFromFilename,
  attachmentLimits,
  chatFile,
  chatStickers,
  chatImage,
  chatInput,
  chatProfileInput,
  chatMessage,
  chatProfile,
  chatPage,
} from '@moyu/contracts';
import { z } from 'zod';
import type { Authenticate } from '../auth/guards';
import { decideUploadType } from '../domain/mime-sniff';
import { ApiProblem } from '../lib/errors';
import { parseInput, sendData } from '../lib/http';

const maxBytes = 8 * 1024 * 1024;
async function callAgent(owner: string, method: string, route: string, body?: Buffer) {
  return new Promise<{ bytes: Buffer; type: string }>((resolve, reject) => {
    const request = httpRequest(
      {
        socketPath: process.env.MOYU_CHAT_SOCKET || '/run/moyu-chat.sock',
        path: '/' + owner + '/' + route,
        method,
        signal: AbortSignal.timeout(12000),
        headers: body ? { 'content-length': body.length } : {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > attachmentLimits.maxFileBytes) {
            res.destroy(new Error('Oversize response'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', () => reject(ApiProblem.unavailable('机器人连接中断')));
        res.on('end', () => {
          const bytes = Buffer.concat(chunks);
          switch (res.statusCode) {
            case 200:
            case 201:
              resolve({ bytes, type: String(res.headers['content-type']) });
              return;
            case 404:
              reject(ApiProblem.notFound('图片不存在'));
              return;
            case 409:
              reject(ApiProblem.conflict('消息编号冲突'));
              return;
            case 413:
              reject(ApiProblem.payloadTooLarge('附件超出大小限制'));
              return;
            case 422:
              reject(ApiProblem.invalid('消息或图片格式无效'));
              return;
            default:
              reject(ApiProblem.unavailable('机器人暂时无法处理请求'));
          }
        });
      },
    );
    request.on('error', () => reject(ApiProblem.unavailable('暂时无法连接聊天机器人')));
    request.end(body);
  });
}
export function registerChatRoutes(app: FastifyInstance, authenticate: Authenticate) {
  const guard = { preHandler: authenticate };
  const base = '/api/v1/chat';
  app.get(base + '/messages', guard, async (req, reply) => {
    const { before } = parseInput(
      z.object({ before: z.coerce.number().int().positive().optional() }),
      req.query,
    );
    const r = await callAgent(
      req.auth!.owner.id,
      'GET',
      'messages' + (before ? '?before=' + before : ''),
    );
    return sendData(reply, req, chatPage.parse(JSON.parse(r.bytes.toString())));
  });
  app.post(base + '/messages', guard, async (req, reply) => {
    const r = await callAgent(
      req.auth!.owner.id,
      'POST',
      'messages',
      Buffer.from(JSON.stringify(parseInput(chatInput, req.body))),
    );
    return sendData(reply, req, chatMessage.parse(JSON.parse(r.bytes.toString())));
  });
  app.get(base + '/stickers', guard, async (req, reply) => {
    const r = await callAgent(req.auth!.owner.id, 'GET', 'stickers');
    return sendData(reply, req, chatStickers.parse(JSON.parse(r.bytes.toString())));
  });
  app.get(base + '/profile', guard, async (req, reply) => {
    const r = await callAgent(req.auth!.owner.id, 'GET', 'profile');
    return sendData(reply, req, chatProfile.parse(JSON.parse(r.bytes.toString())));
  });
  app.put(base + '/profile', guard, async (req, reply) => {
    const r = await callAgent(
      req.auth!.owner.id,
      'PUT',
      'profile',
      Buffer.from(JSON.stringify(parseInput(chatProfileInput, req.body))),
    );
    return sendData(reply, req, chatProfile.parse(JSON.parse(r.bytes.toString())));
  });
  app.post(base + '/files', guard, async (req, reply) => {
    const file = await req.file({ limits: { fileSize: attachmentLimits.maxFileBytes, files: 1 } });
    if (!file) throw ApiProblem.invalid('请选择附件');
    const name = file.filename.split(/[/\\]/).pop()?.trim();
    if (
      !name ||
      name.length > attachmentLimits.maxFilenameLength ||
      [...name].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)
    )
      throw ApiProblem.invalid('附件名称无效');
    const candidate = ATTACHMENT_ALLOWED_TYPES.includes(file.mimetype)
      ? file.mimetype
      : attachmentMimeFromFilename(name);
    if (!candidate) throw ApiProblem.invalid('请选择图片或文本类文件');
    const bytes = await file.toBuffer();
    if (file.file.truncated) throw ApiProblem.payloadTooLarge('单个附件最大为 10 MiB');
    const decision = decideUploadType(candidate, bytes);
    if (!decision.ok) throw ApiProblem.invalid(decision.reason);
    const r = await callAgent(
      req.auth!.owner.id,
      'POST',
      'files?' + new URLSearchParams({ name }),
      bytes,
    );
    return sendData(reply, req, chatFile.parse(JSON.parse(r.bytes.toString())), 201);
  });
  app.get(base + '/files/:id', guard, async (req, reply) => {
    const { id } = parseInput(z.object({ id: chatImage }), req.params);
    const r = await callAgent(req.auth!.owner.id, 'GET', 'files/' + id);
    return reply
      .header('cache-control', 'private, no-store')
      .header(
        'content-disposition',
        r.type === 'application/octet-stream' ? 'attachment' : 'inline',
      )
      .type(
        ['image/jpeg', 'image/webp', 'image/png', 'image/gif'].includes(r.type)
          ? r.type
          : 'application/octet-stream',
      )
      .send(r.bytes);
  });
  app.post(base + '/media', guard, async (req, reply) => {
    const file = await req.file({ limits: { fileSize: maxBytes, files: 1 } });
    if (!file) throw ApiProblem.invalid('请选择图片');
    const bytes = await file.toBuffer();
    if (file.file.truncated) throw ApiProblem.payloadTooLarge('图片最大为 8 MiB');
    const r = await callAgent(req.auth!.owner.id, 'POST', 'media', bytes);
    return sendData(
      reply,
      req,
      z.object({ image: chatImage }).parse(JSON.parse(r.bytes.toString())),
      201,
    );
  });
  app.get(base + '/media/:image', guard, async (req, reply) => {
    const { image } = parseInput(z.object({ image: chatImage }), req.params);
    const r = await callAgent(req.auth!.owner.id, 'GET', 'media/' + image);
    if (!['image/jpeg', 'image/webp', 'image/png', 'image/gif'].includes(r.type))
      throw ApiProblem.unavailable();
    return reply.header('cache-control', 'private, no-store').type(r.type).send(r.bytes);
  });
}
