import { posix } from 'node:path';

import { createIdea, type Attachment, type CreatedIdea } from './idea.js';
import { BadRequest, objectBody, parseRepo, type Context } from './ui-launch.js';

/** What the New idea page sends: each attachment's bytes travel base64-encoded in the JSON. */
export interface PageIdeaRequest {
  repo: string;
  title: string;
  description?: string;
  attachments?: Array<{ name: string; data: string }>;
}

/** What the page gets back once the issue exists. */
export type PageIdeaResult = CreatedIdea;

/** `POST /api/idea`: creates a `needs-triage` issue from the New idea page. */
export function ideaFromPage(body: unknown, context: Context): PageIdeaResult {
  const value = objectBody(body, 'the New idea');
  const { title, description = '', attachments = [] } = value;
  if (typeof title !== 'string' || title.trim() === '') {
    throw new BadRequest('a New idea needs a title');
  }
  if (typeof description !== 'string') {
    throw new BadRequest('description must be text');
  }
  if (!Array.isArray(attachments)) {
    throw new BadRequest('attachments must be a list');
  }
  const repo = parseRepo(value['repo']);
  try {
    return createIdea({ repo, title: title.trim(), description, attachments: attachments.map(parseAttachment) }, context);
  } finally {
    context.cache.expireIssueList(repo);
  }
}

function parseAttachment(value: unknown): Attachment {
  const { name, data } = objectBody(value, 'an attachment');
  if (typeof name !== 'string' || typeof data !== 'string') {
    throw new BadRequest('an attachment needs a name and its base64 data');
  }
  // Only the last part of the name is kept, so a file can't be written outside its temp dir.
  const file = posix.basename(name.replaceAll('\\', '/'));
  if (['', '.', '..'].includes(file) || file.includes('\0')) {
    throw new BadRequest(`"${name}" is not a file name`);
  }
  return { name: file, data: Buffer.from(data, 'base64') };
}
