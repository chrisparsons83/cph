import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname } from 'node:path';
import { test } from 'node:test';

import { createTestEnv, type TestEnv } from './helpers/harness.js';

function createCalls(env: TestEnv): string[][] {
  return env.logs('gh').filter((call) => call.argv[0] === 'issue' && call.argv[1] === 'create').map((call) => call.argv);
}

async function postIdea(env: TestEnv, body: unknown, stubs: Record<string, string> = {}) {
  const ui = await env.startUi({ env: stubs });
  const result = await ui.postJson('api/idea', body);
  await ui.stop();
  return result;
}

test('a New idea creates a needs-triage issue, and nothing else', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const result = await postIdea(env, { repo: 'acme/widgets', title: ' Lids ', description: 'Widgets need lids.' });

  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body, { number: 77, url: 'https://github.com/acme/widgets/issues/77', failed: [] });
  assert.deepEqual(createCalls(env), [
    ['issue', 'create', '--repo', 'acme/widgets', '--title', 'Lids', '--body', 'Widgets need lids.', '--label', 'needs-triage'],
  ]);
  assert.deepEqual(env.logs('orca-ide'), [], 'no Planning session is started');
  assert.deepEqual(env.events(), [], 'creating an issue is not a cph event');
});

test('the needs-triage label is created, and a repo that already has it is no problem', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const result = await postIdea(env, { repo: 'acme/widgets', title: 'Lids' }, { STUB_GH_LABELS_EXIST: '1' });

  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(env.logs('gh').map((call) => call.argv.slice(0, 3)), [
    ['label', 'create', 'needs-triage'],
    ['issue', 'create', '--repo'],
  ]);
});

test('a New idea the server can\'t file as asked is refused before gh runs', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const ui = await env.startUi();
  for (const body of [
    { repo: 'acme/widgets' },
    { repo: 'acme/widgets', title: '   ' },
    { repo: 'acme/widgets', title: 7 },
    { repo: 'nope', title: 'Lids' },
    { repo: 'acme/widgets', title: 'Lids', description: 7 },
    { repo: 'acme/widgets', title: 'Lids', attachments: 'a.png' },
    { repo: 'acme/widgets', title: 'Lids', attachments: [{ name: 'a.png' }] },
    { repo: 'acme/widgets', title: 'Lids', attachments: [{ name: '..', data: 'aGk=' }] },
  ]) {
    const result = await ui.postJson('api/idea', body);
    assert.equal(result.status, 400, JSON.stringify(body));
  }
  await ui.stop();
  assert.deepEqual(env.logs('gh'), []);
});

const base64 = (text: string): string => Buffer.from(text).toString('base64');

/** What each `gh issue create` was given to attach, as it stood while gh ran. */
function attached(env: TestEnv): Array<Array<{ path: string; data: string }>> {
  return env.logs('gh-attached') as unknown as Array<Array<{ path: string; data: string }>>;
}

test('attachments reach gh as files under their own names, and are deleted afterwards', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const result = await postIdea(env, {
    repo: 'acme/widgets',
    title: 'Lids',
    attachments: [
      { name: 'image.png', data: base64('first') },
      // Pasted screenshots share a name, and neither may overwrite the other.
      { name: 'image.png', data: base64('second') },
      { name: '../../clip.mov', data: base64('third') },
    ],
  });

  assert.equal(result.status, 200, JSON.stringify(result.body));
  const [files = []] = attached(env);
  assert.deepEqual(files.map((file) => [basename(file.path), Buffer.from(file.data, 'base64').toString()]), [
    ['image.png', 'first'],
    ['image.png', 'second'],
    ['clip.mov', 'third'],
  ]);
  const [argv = []] = createCalls(env);
  assert.deepEqual(argv.slice(-6), files.flatMap((file) => ['--attach', file.path]));
  for (const file of files) {
    assert.ok(file.path.startsWith(tmpdir()), `${file.path} is in the temp dir`);
    assert.ok(!existsSync(dirname(dirname(file.path))), 'the temp files are gone');
  }
});

const THREE = [
  { name: 'a.png', data: 'aGk=' },
  { name: 'clip.mov', data: 'aGk=' },
  { name: 'c.png', data: 'aGk=' },
];

test('an attachment that fails to upload leaves the issue created, naming each file it lacks', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const result = await postIdea(env, { repo: 'acme/widgets', title: 'Lids', attachments: THREE }, { STUB_GH_ATTACH_FAIL: 'clip.mov' });

  // gh stops at the first failure, so the file after it never uploaded either.
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body, { number: 77, url: 'https://github.com/acme/widgets/issues/77', failed: ['clip.mov', 'c.png'] });
});

test('when gh opens no issue the page is told why, by file name', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());

  const upload = await postIdea(env, { repo: 'acme/widgets', title: 'Lids', attachments: THREE }, { STUB_GH_ATTACH_FAIL: 'a.png' });
  const create = await postIdea(env, { repo: 'acme/widgets', title: 'Lids', description: 'Long text' }, { STUB_GH_CREATE_FAIL: 'GraphQL: Resource not accessible' });

  assert.deepEqual(upload, { status: 502, body: { error: 'gh could not create the issue: could not upload a.png: Validation Failed' } });
  assert.deepEqual(create, { status: 502, body: { error: 'gh could not create the issue: GraphQL: Resource not accessible' } });
});

test('a gh too old to attach files is named plainly, and text alone still goes through', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const old = { STUB_GH_VERSION: '2.98.1' };

  const refused = await postIdea(env, { repo: 'acme/widgets', title: 'Lids', attachments: THREE }, old);
  assert.deepEqual(refused, {
    status: 502,
    body: { error: 'attaching files needs gh 2.99 or newer, and this machine has gh 2.98.1; upgrade gh, or remove the attachments' },
  });
  assert.deepEqual(createCalls(env), []);

  const text = await postIdea(env, { repo: 'acme/widgets', title: 'Lids' }, old);
  assert.equal(text.status, 200, JSON.stringify(text.body));
});

test('a New idea may be far bigger than any other action', async (t) => {
  const env = createTestEnv();
  t.after(() => env.cleanup());
  const data = Buffer.alloc(5 * 1024 * 1024, 7).toString('base64');

  const ui = await env.startUi();
  const idea = await ui.postJson('api/idea', { repo: 'acme/widgets', title: 'Lids', attachments: [{ name: 'big.mp4', data }] });
  const mark = await ui.postJson('api/mark', { attempt: 'att_1', note: data });
  await ui.stop();

  assert.equal(idea.status, 200, JSON.stringify(idea.body));
  assert.equal(attached(env)[0]?.[0]?.data, data);
  assert.deepEqual(mark, { status: 400, body: { error: 'the action is not valid JSON: the action is too large' } });
});
