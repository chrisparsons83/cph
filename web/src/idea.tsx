import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { useEffect, useState } from 'react';

import { MAX_IDEA_BODY_BYTES, MAX_IMAGE_BYTES, MAX_VIDEO_BYTES } from '../../src/idea-limits.ts';
import { boardQuery, createIdea, projectsQuery, type PageIdeaResult } from './api.ts';
import { Button, buttonVariants } from './components/ui/button.tsx';
import { Input } from './components/ui/input.tsx';
import { NativeSelect } from './components/ui/native-select.tsx';
import { Textarea } from './components/ui/textarea.tsx';
import { repoParams } from './display.ts';
import { useInvalidateAfterAction } from './invalidate.ts';
import { cn } from './lib/utils.ts';

declare module '@tanstack/react-router' {
  interface HistoryState {
    /** The issue the New idea page just made, for the board it returns to. */
    created?: PageIdeaResult;
  }
}

interface NewIdea {
  /** The `owner/repo` of the Project to file it in. */
  into: string;
  title: string;
  description: string;
  files: File[];
}

/**
 * The New idea page: writes up an idea, with any images or video, as a `needs-triage` issue in the
 * Project chosen, which starts as the one the page's URL names.
 */
export function IdeaPage({ repo }: { repo: string }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const invalidate = useInvalidateAfterAction();
  const [into, setInto] = useState(repo);
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const { attached, refused, add, remove } = useAttachments();
  const create = useMutation({
    mutationFn: async ({ into, title, description, files }: NewIdea) =>
      createIdea({
        repo: into,
        title,
        description,
        attachments: await Promise.all(files.map(async (file) => ({ name: file.name, data: await base64(file) }))),
      }),
    onSuccess: async (_created, { into }) => {
      // A read still on its way was asked for before the issue existed, so it must not land after it.
      await queryClient.cancelQueries({ queryKey: boardQuery(into).queryKey });
      invalidate();
    },
  });

  return (
    <section className="max-w-2xl space-y-3">
      <Link to="/projects/$owner/$repo" params={repoParams(repo)} className="text-sm">
        ← {repo}
      </Link>
      <h2 className="text-lg">New idea</h2>
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (title.trim() === '' || create.isPending) return;
          create.mutate(
            { into, title, description, files: attached.map(({ file }) => file) },
            // Only while the page is still open, so a late answer never pulls the human back.
            { onSuccess: (created) => void navigate({ to: '/projects/$owner/$repo', params: repoParams(into), state: { created } }) },
          );
        }}
      >
        <ProjectSelect value={into} onChange={setInto} />
        <Input aria-label="Title" placeholder="Title" required className="sm:w-full" value={title} onChange={(event) => setTitle(event.target.value)} />
        <Textarea
          aria-label="Description"
          placeholder="Description (optional)"
          rows={8}
          value={description}
          onChange={(event) => setDescription(event.target.value)}
        />
        {/* The input's own "No file chosen" would contradict the thumbnails, so a button stands in. */}
        <label className={cn(buttonVariants({ variant: 'outline', size: 'sm' }), 'cursor-pointer focus-within:border-ring focus-within:ring-2 focus-within:ring-ring/50')}>
          Add images or video
          <input
            type="file"
            aria-label="Attachments"
            accept="image/*,video/*"
            multiple
            className="sr-only"
            onChange={(event) => {
              add([...(event.target.files ?? [])]);
              // Cleared, so a removed file can be picked again.
              event.target.value = '';
            }}
          />
        </label>
        {attached.length > 0 && (
          <ul aria-label="Attached files" className="flex flex-wrap gap-2">
            {attached.map(({ id, file }) => (
              <Thumbnail key={id} file={file} onRemove={() => remove(id)} />
            ))}
          </ul>
        )}
        {refused.map((reason, index) => (
          <p key={index} className="danger text-sm">
            {reason}
          </p>
        ))}
        <Button type="submit" size="sm" aria-label="Create issue" className="flex" disabled={title.trim() === '' || create.isPending}>
          {create.isPending ? 'Creating…' : 'Create issue'}
        </Button>
        {create.error && <p className="danger text-sm">{create.error.message}</p>}
      </form>
    </section>
  );
}

/** The Projects the home page lists. The chosen one shows even before, or without, the list. */
function ProjectSelect({ value, onChange }: { value: string; onChange: (repo: string) => void }) {
  const { data, error } = useQuery(projectsQuery);
  const projects = data?.projects ?? [];
  return (
    <>
      <NativeSelect aria-label="File in Project" value={value} onChange={(event) => onChange(event.target.value)}>
        {!projects.some((project) => project.repo === value) && <option value={value}>{value}</option>}
        {projects.map((project) => (
          <option key={project.id} value={project.repo}>
            {project.name}
          </option>
        ))}
      </NativeSelect>
      {error && <p className="danger text-sm">{error.message}</p>}
    </>
  );
}

interface Attached {
  id: number;
  file: File;
}

let lastAttached = 0;

/** The files to send, from the picker or the clipboard, and why any others were turned away. */
function useAttachments() {
  const [{ attached, refused }, setState] = useState<{ attached: Attached[]; refused: string[] }>({ attached: [], refused: [] });
  const add = (files: File[]) => {
    const incoming = files.map((file) => ({ id: ++lastAttached, file }));
    setState((current) => {
      const next = { attached: [...current.attached], refused: [] as string[] };
      for (const entry of incoming) {
        const reason = refusal(entry.file, next.attached);
        if (reason === null) next.attached.push(entry);
        else next.refused.push(reason);
      }
      return next;
    });
  };
  const remove = (id: number) => setState((current) => ({ attached: current.attached.filter((entry) => entry.id !== id), refused: [] }));

  // On the whole document, so a screenshot pastes wherever the focus is.
  useEffect(() => {
    const paste = (event: ClipboardEvent) => {
      const data = event.clipboardData;
      // Copied text that carries a picture of itself, as spreadsheet cells do, stays a text paste.
      if (data === null || data.getData('text/plain') !== '') return;
      const files = [...data.files];
      if (files.length === 0) return;
      event.preventDefault();
      add(files);
    };
    document.addEventListener('paste', paste);
    return () => document.removeEventListener('paste', paste);
  }, []);

  return { attached, refused, add, remove };
}

const MB = 1024 * 1024;

/** The room left for attachments once the title, description and JSON around them have theirs. */
const ATTACHMENT_ROOM = MAX_IDEA_BODY_BYTES - MB;

/** A file's size once base64 has grown it by a third. */
const encodedSize = (file: File): number => Math.ceil(file.size / 3) * 4;

/** Why a file can't join those already attached, or null when it can. */
function refusal(file: File, attached: readonly Attached[]): string | null {
  const video = file.type.startsWith('video/');
  if (!video && !file.type.startsWith('image/')) return `${file.name} is not an image or video`;
  const limit = video ? MAX_VIDEO_BYTES : MAX_IMAGE_BYTES;
  if (file.size > limit) return `${file.name} is over ${limit / MB} MB`;
  const total = attached.reduce((sum, entry) => sum + encodedSize(entry.file), encodedSize(file));
  return total > ATTACHMENT_ROOM ? `${file.name} does not fit: send fewer or smaller attachments` : null;
}

function Thumbnail({ file, onRemove }: { file: File; onRemove: () => void }) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const made = URL.createObjectURL(file);
    setUrl(made);
    return () => URL.revokeObjectURL(made);
  }, [file]);
  const shown = 'size-20 rounded-md border border-border bg-muted object-cover';
  return (
    <li className="relative">
      {file.type.startsWith('video/') ? (
        <video src={url} title={file.name} muted playsInline preload="metadata" className={shown} />
      ) : (
        <img src={url} alt={file.name} title={file.name} className={shown} />
      )}
      <button
        type="button"
        aria-label={`Remove ${file.name}`}
        onClick={onRemove}
        className="absolute -right-1.5 -top-1.5 grid size-6 place-items-center rounded-full border border-border bg-card text-sm leading-none shadow-xs hover:bg-muted"
      >
        ×
      </button>
    </li>
  );
}

/** The file's bytes in base64, which is how they travel in the JSON POST. */
function base64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result);
      // `data:<type>;base64,<data>`, with no comma at all for an empty file in some browsers.
      resolve(url.includes(',') ? url.slice(url.indexOf(',') + 1) : '');
    };
    reader.onerror = () => reject(new Error(`could not read ${file.name}`));
    reader.readAsDataURL(file);
  });
}
