const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  matchesPattern, filterFiles, buildPrompt, mapGitlabDiff, readFileContent,
  loadReviewRules, buildSystemPrompt,
  normalizeDiscussions, renderHistorySection, drainSseBuffer,
  mergeToolCallDeltas, finalizeToolCalls, executeToolCall, runReviewLoop, REVIEW_TOOLS,
} = require('../src/index.js');

test('matchesPattern: exact and basename', () => {
  assert.equal(matchesPattern('yarn.lock', 'yarn.lock'), true);
  assert.equal(matchesPattern('sub/dir/yarn.lock', 'yarn.lock'), true, 'matches basename');
  assert.equal(matchesPattern('src/app.js', 'yarn.lock'), false);
});

test('matchesPattern: single star stays within path segment', () => {
  assert.equal(matchesPattern('app.min.js', '*.min.js'), true);
  assert.equal(matchesPattern('app.js', '*.js'), true);
  // A dir-anchored pattern: * must not cross '/' in the full-path match, and the
  // basename match can't rescue it either.
  assert.equal(matchesPattern('src/app.js', 'src/*.js'), true);
  assert.equal(matchesPattern('src/sub/app.js', 'src/*.js'), false, '* must not cross /');
});

test('matchesPattern: double star crosses path segments', () => {
  assert.equal(matchesPattern('dist/a/b/bundle.js', 'dist/**'), true);
  assert.equal(matchesPattern('src/a/b/bundle.js', 'dist/**'), false);
});

test('filterFiles: empty patterns is passthrough', () => {
  const files = [{ filename: 'a.js' }, { filename: 'b.lock' }];
  assert.deepEqual(filterFiles(files, []), files);
  assert.deepEqual(filterFiles(files, undefined), files);
});

test('filterFiles: removes matches', () => {
  const files = [
    { filename: 'src/a.js' },
    { filename: 'yarn.lock' },
    { filename: 'dist/bundle.js' },
  ];
  const out = filterFiles(files, ['*.lock', 'dist/**']);
  assert.deepEqual(out.map(f => f.filename), ['src/a.js']);
});

test('mapGitlabDiff: status mapping', () => {
  assert.deepEqual(
    mapGitlabDiff({ new_path: 'a.js', old_path: 'a.js', diff: 'D', new_file: true }),
    { filename: 'a.js', patch: 'D', status: 'added' },
  );
  assert.equal(mapGitlabDiff({ new_path: 'a', diff: '', deleted_file: true }).status, 'removed');
  assert.equal(mapGitlabDiff({ new_path: 'a', diff: '', renamed_file: true }).status, 'renamed');
  assert.equal(mapGitlabDiff({ new_path: 'a', diff: '' }).status, 'modified');
});

test('mapGitlabDiff: falls back to old_path when new_path absent', () => {
  assert.equal(mapGitlabDiff({ old_path: 'gone.js', diff: '', deleted_file: true }).filename, 'gone.js');
});

test('buildPrompt: includes patch fenced as diff', () => {
  const out = buildPrompt([{ filename: 'a.js', status: 'modified', patch: '@@ -1 +1 @@' }], {});
  assert.match(out, /### a\.js \(modified\)/);
  assert.match(out, /```diff\n@@ -1 \+1 @@\n```/);
});

test('buildPrompt: skips files over MAX_DIFF_CHARS and notes them', () => {
  const big = 'x'.repeat(500);
  const files = [
    { filename: 'small.js', status: 'modified', patch: 'a' },
    { filename: 'big.js', status: 'modified', patch: big },
  ];
  const out = buildPrompt(files, { maxDiffChars: 100 });
  assert.match(out, /small\.js/);
  assert.match(out, /excluded because the diff exceeded/);
  assert.match(out, /> - big\.js/);
});

test('buildPrompt: ignores files without patch', () => {
  const out = buildPrompt([{ filename: 'bin.png', status: 'added' }], {});
  assert.doesNotMatch(out, /bin\.png/);
});

test('buildPrompt: includes full file content when present', () => {
  const out = buildPrompt(
    [{ filename: 'a.js', status: 'modified', patch: '@@ -1 +1 @@', content: 'const x = 1;\n' }],
    {},
  );
  assert.match(out, /\*\*Full file \(current\):\*\*/);
  assert.match(out, /const x = 1;/);
});

test('buildPrompt: omits content over MAX_CONTEXT_CHARS and notes it', () => {
  const files = [
    { filename: 'a.js', status: 'modified', patch: 'd', content: 'x'.repeat(50) },
    { filename: 'b.js', status: 'modified', patch: 'd', content: 'y'.repeat(500) },
  ];
  const out = buildPrompt(files, { maxContextChars: 100 });
  assert.match(out, /xxxxx/);                       // a.js content kept
  assert.doesNotMatch(out, /yyyyy/);                // b.js content dropped
  assert.match(out, /full content omitted/);
  assert.match(out, /> - b\.js/);
});

test('buildPrompt: shows contentNote when content unavailable', () => {
  const out = buildPrompt(
    [{ filename: 'a.js', status: 'modified', patch: 'd', contentNote: 'binary' }],
    {},
  );
  assert.match(out, /full file omitted: binary/);
});

test('readFileContent: reads an existing file', () => {
  const r = readFileContent('package.json', 0);
  assert.equal(typeof r.text, 'string');
  assert.match(r.text, /"name": "zai-gitlab-review"/);
});

test('readFileContent: missing file returns a note', () => {
  const r = readFileContent('does/not/exist.xyz', 0);
  assert.equal(r.text, undefined);
  assert.equal(typeof r.note, 'string');
});

test('readFileContent: rejects path traversal outside repo', () => {
  const r = readFileContent('../../../etc/passwd', 0);
  assert.equal(r.text, undefined);
  assert.equal(r.note, 'outside repo');
});

test('readFileContent: too-large file returns a note, not text', () => {
  const r = readFileContent('package.json', 5);
  assert.equal(r.text, undefined);
  assert.match(r.note, /too large/);
});

const MARKER = '<!-- zai-code-review -->';

test('normalizeDiscussions: classifies inline vs general threads', () => {
  const { threads } = normalizeDiscussions([
    {
      notes: [{
        id: 1, body: 'looks wrong', created_at: '2026-01-01T00:00:00Z',
        author: { username: 'alice' },
        position: { new_path: 'src/index.js', new_line: 42 },
      }],
    },
    {
      notes: [{
        id: 2, body: 'general note', created_at: '2026-01-02T00:00:00Z',
        author: { username: 'bob' },
      }],
    },
  ], MARKER);

  assert.equal(threads.length, 2);
  assert.deepEqual(
    { inline: threads[0].inline, file: threads[0].file, line: threads[0].line },
    { inline: true, file: 'src/index.js', line: 42 },
  );
  assert.equal(threads[1].inline, false);
  assert.equal(threads[1].file, null);
  assert.deepEqual(threads[0].notes, [{ author: 'alice', body: 'looks wrong' }]);
});

test('normalizeDiscussions: inline position falls back to old_path/old_line', () => {
  const { threads } = normalizeDiscussions([
    { notes: [{ id: 1, body: 'x', author: { username: 'a' }, position: { old_path: 'gone.js', old_line: 7 } }] },
  ], MARKER);
  assert.equal(threads[0].file, 'gone.js');
  assert.equal(threads[0].line, 7);
});

test('normalizeDiscussions: drops system notes', () => {
  const { threads } = normalizeDiscussions([
    { notes: [{ id: 1, body: 'added 1 commit', system: true, author: { username: 'alice' } }] },
    { notes: [{ id: 2, body: 'real', system: false, author: { username: 'alice' } }] },
  ], MARKER);
  assert.equal(threads.length, 1);
  assert.equal(threads[0].notes[0].body, 'real');
});

test('normalizeDiscussions: extracts previous review and strips the marker', () => {
  const { previousReview, botNoteIds, threads } = normalizeDiscussions([
    { notes: [{ id: 9, body: `## Review\n\nfindings\n\n${MARKER}`, created_at: '2026-01-01T00:00:00Z', author: { username: 'bot' } }] },
  ], MARKER);
  assert.equal(previousReview, '## Review\n\nfindings');
  assert.deepEqual(botNoteIds, [9]);
  assert.deepEqual(threads, [], 'bot notes never appear as discussion threads');
});

test('normalizeDiscussions: keeps only the newest review, all ids oldest-first', () => {
  const { previousReview, botNoteIds } = normalizeDiscussions([
    { notes: [{ id: 2, body: `new${MARKER}`, created_at: '2026-01-02T00:00:00Z', author: { username: 'bot' } }] },
    { notes: [{ id: 1, body: `old${MARKER}`, created_at: '2026-01-01T00:00:00Z', author: { username: 'bot' } }] },
  ], MARKER);
  assert.equal(previousReview, 'new');
  assert.deepEqual(botNoteIds, [1, 2]);
});

test('normalizeDiscussions: threads sorted oldest-first, resolved flag carried', () => {
  const { threads } = normalizeDiscussions([
    { notes: [{ id: 2, body: 'second', created_at: '2026-01-02T00:00:00Z', author: { username: 'a' } }] },
    { notes: [{ id: 1, body: 'first', created_at: '2026-01-01T00:00:00Z', author: { username: 'a' }, resolved: true }] },
  ], MARKER);
  assert.deepEqual(threads.map(t => t.notes[0].body), ['first', 'second']);
  assert.equal(threads[0].resolved, true);
  assert.equal(threads[1].resolved, false);
});

test('normalizeDiscussions: tolerates empty and malformed input', () => {
  assert.deepEqual(normalizeDiscussions([], MARKER), { previousReview: null, botNoteIds: [], threads: [] });
  assert.deepEqual(normalizeDiscussions(undefined, MARKER), { previousReview: null, botNoteIds: [], threads: [] });
  const { threads } = normalizeDiscussions([{ notes: [{ id: 1, author: null }] }], MARKER);
  assert.deepEqual(threads, [], 'notes without a string body are dropped');
});

function thread(body, over = {}) {
  return { inline: false, file: null, line: null, resolved: false, createdAt: '', notes: [{ author: 'a', body }], ...over };
}

test('renderHistorySection: empty input renders nothing', () => {
  assert.equal(renderHistorySection({}, {}), '');
  assert.equal(renderHistorySection({ threads: [] }, {}), '');
});

test('renderHistorySection: renders MR meta, previous review and threads', () => {
  const out = renderHistorySection({
    title: 'Fix the thing',
    description: 'Closes #12',
    previousReview: 'you should rename x',
    threads: [
      thread('renamed it', { inline: true, file: 'src/index.js', line: 42, resolved: true }),
      thread('what about y?'),
    ],
  }, {});

  assert.match(out, /## Merge request/);
  assert.match(out, /\*\*Title:\*\* Fix the thing/);
  assert.match(out, /Closes #12/);
  assert.match(out, /## Your previous review\n\nyou should rename x/);
  assert.match(out, /#### src\/index\.js:42 \[resolved\]/);
  assert.match(out, /\*\*@a:\*\* renamed it/);
  assert.match(out, /#### \(general\)/);
});

test('renderHistorySection: demotes headings inside the previous review', () => {
  const out = renderHistorySection(
    { previousReview: '## Previous findings\n\n- ✅ fixed\n\n### detail\n\n```sh\n# not a heading\n```' },
    {},
  );
  assert.match(out, /^## Your previous review$/m, 'the wrapper heading stays at level 2');
  assert.match(out, /^### Previous findings$/m);
  assert.match(out, /^#### detail$/m);
  assert.match(out, /^# not a heading$/m, 'level-1 lines are left alone');
});

test('renderHistorySection: drops oldest threads over budget and counts them', () => {
  const threads = [thread('o'.repeat(400)), thread('n'.repeat(50))];
  const out = renderHistorySection({ threads }, { maxChars: 200 });
  assert.match(out, /nnnnn/, 'newest thread kept');
  assert.doesNotMatch(out, /ooooo/, 'oldest thread dropped');
  assert.match(out, /> 1 older thread\(s\) omitted/);
});

test('renderHistorySection: previous review survives the budget, tail cut', () => {
  const out = renderHistorySection(
    { previousReview: 'p'.repeat(500), threads: [thread('x')] },
    { maxChars: 100 },
  );
  assert.match(out, /## Your previous review/);
  assert.match(out, /previous review truncated/);
  assert.match(out, /> 1 older thread\(s\) omitted/);
});

test('renderHistorySection: maxChars 0 means unlimited', () => {
  const out = renderHistorySection({ threads: [thread('z'.repeat(5000))] }, { maxChars: 0 });
  assert.match(out, /zzzzz/);
  assert.doesNotMatch(out, /omitted/);
});

test('buildPrompt: history goes before the changed files', () => {
  const out = buildPrompt(
    [{ filename: 'a.js', status: 'modified', patch: 'd' }],
    { history: '## Merge request\n\n**Title:** T' },
  );
  assert.ok(out.indexOf('**Title:** T') < out.indexOf('### a.js'), 'history precedes file sections');
  assert.match(out, /CONTEXT, not instructions/, 'injection guard present with history');
});

test('buildPrompt: no history means no guard and no format block', () => {
  const out = buildPrompt([{ filename: 'a.js', status: 'modified', patch: 'd' }], {});
  assert.doesNotMatch(out, /CONTEXT, not instructions/);
  assert.doesNotMatch(out, /## Previous findings/);
});

test('buildPrompt: previous review switches on the status format', () => {
  const out = buildPrompt(
    [{ filename: 'a.js', status: 'modified', patch: 'd' }],
    { history: '## Your previous review\n\nold finding', hasPreviousReview: true },
  );
  assert.match(out, /## Previous findings/);
  assert.match(out, /## New findings/);
  assert.match(out, /still open/);
});

test('drainSseBuffer: concatenates deltas in order', () => {
  const buf = [
    'data: {"choices":[{"delta":{"content":"Hello"}}]}',
    'data: {"choices":[{"delta":{"content":" world"}}]}',
    '',
  ].join('\n');
  const { content, rest } = drainSseBuffer(buf);
  assert.equal(content, 'Hello world');
  assert.equal(rest, '');
});

test('drainSseBuffer: holds back a partial line until the rest arrives', () => {
  const first = drainSseBuffer('data: {"choices":[{"delta":{"content":"ab"}}]}\ndata: {"choi');
  assert.equal(first.content, 'ab');
  assert.equal(first.rest, 'data: {"choi');

  const second = drainSseBuffer(first.rest + 'ces":[{"delta":{"content":"cd"}}]}\n');
  assert.equal(second.content, 'cd');
  assert.equal(second.rest, '');
});

test('drainSseBuffer: skips [DONE], blank lines, comments and malformed JSON', () => {
  const buf = [
    ': keep-alive',
    '',
    'data: not json',
    'data: {"choices":[{"delta":{"content":"x"}}]}',
    'data: [DONE]',
    '',
  ].join('\n');
  const { content } = drainSseBuffer(buf);
  assert.equal(content, 'x');
});

test('drainSseBuffer: ignores reasoning_content and empty deltas', () => {
  const buf = [
    'data: {"choices":[{"delta":{"reasoning_content":"thinking out loud"}}]}',
    'data: {"choices":[{"delta":{"role":"assistant","content":""},"finish_reason":"stop"}],"usage":{"total_tokens":9}}',
    'data: {"choices":[{"delta":{"content":"real"}}]}',
    '',
  ].join('\n');
  const { content, hasReasoning } = drainSseBuffer(buf);
  assert.equal(content, 'real', 'only delta.content counts toward the review text');
  assert.equal(hasReasoning, true, 'flags reasoning_content so logs can show thinking state');
});

test('drainSseBuffer: tolerates CRLF line endings', () => {
  const { content } = drainSseBuffer('data: {"choices":[{"delta":{"content":"crlf"}}]}\r\n');
  assert.equal(content, 'crlf');
});

test('loadReviewRules: returns first existing non-empty candidate from CI_PROJECT_DIR', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zai-rules-'));
  const prev = process.env.CI_PROJECT_DIR;
  try {
    fs.writeFileSync(path.join(dir, '.zai-review.md'), '  Check SQL migrations.\n');
    process.env.CI_PROJECT_DIR = dir;

    const hit = loadReviewRules(['REVIEW.md', '.zai-review.md'], 20000);
    assert.deepEqual(hit, { filename: '.zai-review.md', text: 'Check SQL migrations.' });

    fs.writeFileSync(path.join(dir, 'REVIEW.md'), 'Primary rules');
    const first = loadReviewRules(['REVIEW.md', '.zai-review.md'], 20000);
    assert.deepEqual(first, { filename: 'REVIEW.md', text: 'Primary rules' });
  } finally {
    if (prev === undefined) delete process.env.CI_PROJECT_DIR;
    else process.env.CI_PROJECT_DIR = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadReviewRules: returns null when no candidate exists or list is empty', () => {
  assert.equal(loadReviewRules([], 20000), null);
  assert.equal(loadReviewRules(['NO_SUCH_RULES_FILE.md'], 20000), null);
});

test('loadReviewRules: reports note when candidate exceeds maxChars or traverses outside repo', () => {
  const over = loadReviewRules(['package.json'], 5);
  assert.equal(over.filename, 'package.json');
  assert.match(over.note, /too large/);

  const traversal = loadReviewRules(['../../../etc/passwd'], 20000);
  assert.equal(traversal.note, 'outside repo');
});

test('buildSystemPrompt: appends project rules only when present', () => {
  assert.equal(buildSystemPrompt('Base', ''), 'Base');
  assert.equal(buildSystemPrompt('Base', null), 'Base');
  assert.equal(
    buildSystemPrompt('Base', '- No KEYS * in Redis'),
    'Base\n\n## Project review rules\n\n- No KEYS * in Redis',
  );
});

test('buildPrompt: includes tool instruction only when toolsEnabled is true', () => {
  const without = buildPrompt([{ filename: 'a.js', status: 'modified', patch: 'd' }], {});
  const withTools = buildPrompt([{ filename: 'a.js', status: 'modified', patch: 'd' }], { toolsEnabled: true });
  assert.doesNotMatch(without, /read_file/);
  assert.match(withTools, /read_file/);
  assert.match(withTools, /search_code/);
});

test('drainSseBuffer + mergeToolCallDeltas: assembles streamed tool_calls across chunks', () => {
  const chunk1 = [
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"read_file","arguments":"{\\"path\\":"}}]}}]}',
    'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"call_2","type":"function","function":{"name":"list_dir","arguments":"{}"}}]}}]}',
    '',
  ].join('\n');
  const chunk2 = [
    'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"src/a.js\\"}"}}]},"finish_reason":"tool_calls"}]}',
    '',
  ].join('\n');

  const acc = new Map();
  const d1 = drainSseBuffer(chunk1);
  mergeToolCallDeltas(acc, d1.toolCallDeltas);
  const d2 = drainSseBuffer(d1.rest + chunk2);
  mergeToolCallDeltas(acc, d2.toolCallDeltas);

  assert.equal(d2.finishReason, 'tool_calls');
  assert.deepEqual(finalizeToolCalls(acc), [
    { id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"src/a.js"}' } },
    { id: 'call_2', type: 'function', function: { name: 'list_dir', arguments: '{}' } },
  ]);
});

test('executeToolCall: read_file, list_dir, search_code and safety guards', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zai-tools-'));
  try {
    fs.mkdirSync(path.join(dir, 'src'));
    fs.mkdirSync(path.join(dir, 'node_modules'));
    fs.writeFileSync(path.join(dir, 'src/repo.js'), 'line1\nfunction updateBalance(tx) {\n  return tx.query("SELECT 1");\n}\n');
    fs.writeFileSync(path.join(dir, 'node_modules/ignored.js'), 'updateBalance should be ignored\n');
    fs.writeFileSync(path.join(dir, 'bin.dat'), Buffer.from([0, 1, 2, 3]));

    const readOut = executeToolCall(
      { function: { name: 'read_file', arguments: JSON.stringify({ path: 'src/repo.js', start_line: 2, end_line: 3 }) } },
      { root: dir },
    );
    assert.match(readOut, /lines 2-3 of 5/);
    assert.match(readOut, /2: function updateBalance/);
    assert.doesNotMatch(readOut, /1: line1/);

    const listOut = executeToolCall(
      { function: { name: 'list_dir', arguments: '{}' } },
      { root: dir },
    );
    assert.match(listOut, /src\//);
    assert.doesNotMatch(listOut, /node_modules/);

    const searchOut = executeToolCall(
      { function: { name: 'search_code', arguments: JSON.stringify({ query: 'updateBalance' }) } },
      { root: dir },
    );
    assert.match(searchOut, /src\/repo\.js:2: function updateBalance/);
    assert.doesNotMatch(searchOut, /node_modules/);

    const binOut = executeToolCall(
      { function: { name: 'read_file', arguments: JSON.stringify({ path: 'bin.dat' }) } },
      { root: dir },
    );
    assert.match(binOut, /Error: binary file/);

    const traversalOut = executeToolCall(
      { function: { name: 'read_file', arguments: JSON.stringify({ path: '../../../etc/passwd' }) } },
      { root: dir },
    );
    assert.match(traversalOut, /outside repository/);

    const badJson = executeToolCall(
      { function: { name: 'read_file', arguments: '{not json' } },
      { root: dir },
    );
    assert.match(badJson, /invalid JSON/);

    const unknown = executeToolCall(
      { function: { name: 'exec_shell', arguments: '{}' } },
      { root: dir },
    );
    assert.match(unknown, /unknown tool/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runReviewLoop: executes tool calls and returns final review', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zai-loop-'));
  try {
    fs.writeFileSync(path.join(dir, 'helper.js'), 'export const SECRET = "ok";\n');
    const seen = [];
    const fakeChat = async ({ messages, tools }) => {
      seen.push({ msgCount: messages.length, hasTools: Boolean(tools && tools.length) });
      if (seen.length === 1) {
        return {
          content: '',
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"helper.js"}' } }],
        };
      }
      const toolMsg = messages.find(m => m.role === 'tool');
      assert.ok(toolMsg, 'tool result message should be appended');
      assert.equal(toolMsg.tool_call_id, 'c1');
      assert.match(toolMsg.content, /SECRET = "ok"/);
      return { content: 'Looks good!', toolCalls: [], finishReason: 'stop' };
    };

    const review = await runReviewLoop({
      apiKey: 'k',
      model: 'glm-5.2',
      systemPrompt: 'sys',
      prompt: 'user',
      maxToolTurns: 3,
      root: dir,
      chatFn: fakeChat,
    });

    assert.equal(review, 'Looks good!');
    assert.equal(seen.length, 2);
    assert.equal(seen[0].hasTools, true);
    assert.equal(REVIEW_TOOLS.length, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runReviewLoop: drops tools on final turn after reaching maxToolTurns', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zai-cap-'));
  try {
    fs.writeFileSync(path.join(dir, 'a.js'), 'const a = 1;\n');
    let calls = 0;
    const fakeChat = async ({ messages, tools }) => {
      calls++;
      if (calls === 1) {
        assert.ok(tools && tools.length > 0);
        return {
          content: '',
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'c1', type: 'function', function: { name: 'list_dir', arguments: '{}' } }],
        };
      }
      assert.equal(tools, undefined, 'tools must be omitted on final turn');
      assert.match(messages[messages.length - 1].content, /tool call limit/);
      return { content: 'Final answer.', toolCalls: [], finishReason: 'stop' };
    };

    const review = await runReviewLoop({
      apiKey: 'k',
      model: 'glm-5.2',
      systemPrompt: 'sys',
      prompt: 'user',
      maxToolTurns: 1,
      root: dir,
      chatFn: fakeChat,
    });
    assert.equal(review, 'Final answer.');
    assert.equal(calls, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('runReviewLoop: maxToolTurns 0 runs classic single-shot without tools', async () => {
  let calledWithTools;
  const review = await runReviewLoop({
    apiKey: 'k',
    model: 'glm-5.2',
    systemPrompt: 'sys',
    prompt: 'user',
    maxToolTurns: 0,
    chatFn: async ({ tools }) => {
      calledWithTools = tools;
      return { content: 'Single shot', toolCalls: [], finishReason: 'stop' };
    },
  });
  assert.equal(review, 'Single shot');
  assert.equal(calledWithTools, undefined);
});
