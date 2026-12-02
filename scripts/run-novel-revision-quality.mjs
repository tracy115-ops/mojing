import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { desktopSession, delay } from './lib/desktop-session.mjs';
import { samples } from './fixtures/novel-revision-quality.mjs';
import { textFingerprint } from '../src/services/novel/writing-context.ts';

// Use a closed MoJing test WebView2 profile with the real review provider configured.
// node scripts/run-novel-revision-quality.mjs --profile=PATH --origin=URL [--case=ID] [--baseline=REPORT] [--archive]
const option = name => process.argv.find(arg => arg.startsWith('--' + name + '='))?.split('=').slice(1).join('=');
const source = option('profile');
assert.ok(source && option('origin'), 'Supply a configured test profile and the model service origin.');
const executable = resolve(option('exe') || 'src-tauri/target/release/mojing.exe');
const output = resolve('artifacts', 'novel-revision-quality-' + new Date().toISOString().replace(/[:.]/g, '-'));
await mkdir(output, { recursive: true });
const profile = await mkdtemp(join(tmpdir(), 'mojing-revision-quality-'));
const storage = join('EBWebView', 'Default', 'Local Storage');
await cp(join(source, storage), join(profile, storage), { recursive: true });
const start = () => desktopSession({ executable, profile, allowedOrigins: [new URL(option('origin')).origin], softwareRendering: false });
const baseline = option('baseline') && JSON.parse(await readFile(option('baseline'), 'utf8'));
const report = { status: 'running', executableSHA256: createHash('sha256').update(await readFile(executable)).digest('hex'), cases: [] };
const save = () => writeFile(join(output, 'report.json'), JSON.stringify(report, null, 2));
const visible = selector => '!!document.querySelector(' + JSON.stringify(selector) + ')?.getClientRects().length';
const get = key => 'JSON.parse(localStorage.getItem(' + JSON.stringify(key) + '))';
const panel = '[data-testid=manuscript-review-panel]';
const modal = '[data-testid=manuscript-revision]';
const patchSelector = '[data-testid=manuscript-revision-patch]';
const patchList = modal + ' .ant-list:has(' + patchSelector + ')';
const projectKey = 'mojing-projects';
const enableArchive = process.argv.includes('--archive');
let app;

function fixedProject(sample) {
  const chapters = sample.excerpts.map((content, order) => ({
    id: sample.id + '-' + order, title: '第' + (order + 1) + '章', order,
    nodeType: 'chapter', parentId: null, outline: '', content, status: 'drafting', wordCount: content.length,
  }));
  return { id: 'quality-' + sample.id, type: 'novel', title: sample.title, description: '', status: 'draft',
    createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(), metadata: { chapters, storyNodes: chapters, volumes: [] } };
}

function manuscript(project) {
  return project.metadata.storyNodes.filter(node => node.nodeType === 'chapter')
    .sort((a, b) => a.order - b.order).map((node, order) => ({
      chapterId: node.id, order, title: node.title, volumeId: node.parentId, content: node.content ?? '',
    }));
}

function fixtureReport(sample, project) {
  const chapters = manuscript(project);
  const meta = project.metadata;
  const titles = new Map(meta.storyNodes.map(node => [node.id, node.title]));
  const fingerprint = textFingerprint(JSON.stringify([project.title, [project.description, meta.genre, meta.style, meta.language].filter(Boolean).join('\n'),
    project.status === 'completed' && chapters.every(chapter => chapter.content.trim()),
    chapters.map(chapter => [chapter.chapterId, chapter.order, chapter.title, titles.get(chapter.volumeId ?? ''), textFingerprint(chapter.content)])]));
  const evidence = sample.evidence.map(order => {
    const { content, volumeId, ...chapter } = chapters[order];
    const needle = sample.quotes?.[order];
    const quote = needle ?? content;
    const start = content.indexOf(quote);
    assert.ok(start >= 0 && quote);
    return { ...chapter, start, quote };
  });
  const finding = { priority: 'important', topic: sample.topic, problem: sample.problem, suggestion: sample.suggestion, evidence };
  return { fingerprint, chapterCount: chapters.filter(chapter => chapter.content.trim()).length,
    reading: [], comparisons: [], audits: [{ findings: [finding], covered: [], merged: 0 }],
    finishedAt: new Date(0).toISOString() };
}

async function waitForResult(expression) {
  const deadline = Date.now() + 20 * 60000;
  while (Date.now() < deadline) {
    const result = await app.evaluate(expression);
    if (result) return result;
    const error = await app.evaluate(`document.querySelector('${modal} .ant-alert-error')?.innerText`);
    if (error) throw new Error(error);
    await delay(500);
  }
  throw new Error('Timed out waiting for the configured model.');
}

async function evaluateSample(sample, project) {
  const review = fixtureReport(sample, project);
  const before = manuscript(project);
  const state = get('mojing-narrative:' + project.id + ':manuscript-revisions');
  const plan = 'Object.values(' + state + '||{})[0]';
  const nodes = get(projectKey) + '.state.projects.find(p=>p.id===' + JSON.stringify(project.id) + ').metadata.storyNodes';
  const current = async () => manuscript({ metadata: { storyNodes: await app.evaluate(nodes) } });
  const projectCard = '[data-project-id=' + JSON.stringify(project.id) + ']';
  if (!await app.evaluate(visible(projectCard))) await app.nativeClick('button[aria-label="小说引擎"]');
  await app.waitFor(visible(projectCard), 'fixture project card mounted');
  await app.click(projectCard);
  await app.waitFor(`document.querySelector('[data-testid=novel-workbench-toggle]')?.getClientRects().length`, 'novel selected');
  const toggle = '[data-testid=novel-workbench-toggle]';
  if (!await app.evaluate(visible('#novel-narrative-pane'))) await app.nativeClick(toggle);
  await app.nativeClick('[data-workbench-category=quality]');
  await app.nativeClick('[role=tab][id$="-tab-manuscriptReview"]');
  await app.nativeTextButton('处理这条意见', panel);
  await app.nativeTextButton('生成修订建议', modal);
  const revision = await waitForResult(plan);
  assert.deepEqual(await current(), before, 'preview leaves the actual manuscript unchanged');
  const expected = new Map(sample.expected.map(item => [item.order, item]));
  const oldText = spec => spec.anchors ?? [spec.forbidden];
  const stale = (spec, text) => oldText(spec).some(needle => text.includes(needle));
  const relevant = (target, body) => {
    const spec = expected.get(target.order);
    return spec && stale(spec, target.quote) && stale(spec, body[target.order].content);
  };
  const detected = new Set(revision.patches.filter(patch => relevant(patch.target, before)).map(patch => patch.target.order));
  const outsideLabels = revision.patches.filter(patch => !relevant(patch.target, before));
  const falsePositives = sample.quotes ? [] : outsideLabels.map(patch => patch.target);
  const entry = { id: sample.id, chapters: review.chapterCount, model: report.model,
    fixture: createHash('sha256').update(JSON.stringify([before, review.audits[0].findings, sample.expected])).digest('hex'),
    missed: [...expected.keys()].filter(order => !detected.has(order)), falsePositives,
    unlabelled: sample.quotes ? outsideLabels : [], applied: [], rechecks: [] };
  report.cases.push(entry);
  await save();
  const selected = revision.patches.flatMap((patch, index) => {
    const spec = relevant(patch.target, before) && expected.get(patch.target.order);
    return spec && patch.replacement?.includes(spec.required) && !stale(spec, patch.replacement) ? [index] : [];
  });
  const expectedBody = before.map(chapter => chapter.content);
  for (const index of selected) {
    const active = (await app.evaluate(plan)).patches[index];
    const { target, replacement } = active;
    const page = Math.floor(index / 6) + 1;
    if (revision.patches.length > 6) await app.nativeClick(patchList + ' .ant-pagination-item-' + page);
    const card = patchList + ' .ant-list-item:nth-child(' + (index % 6 + 1) + ') ' + patchSelector;
    await app.nativeTextButton('采纳此处修订', card);
    await app.waitFor(plan + '.patches[' + index + '].applied', 'saved approval');
    const chapter = expectedBody[target.order];
    assert.equal(chapter.slice(target.start, target.start + target.quote.length), target.quote);
    expectedBody[target.order] = chapter.slice(0, target.start) + replacement + chapter.slice(target.start + target.quote.length);
    entry.applied.push({ order: target.order, before: target.quote, after: replacement });
    const after = await current();
    assert.deepEqual(after.map(chapter => chapter.content), expectedBody, 'only the selected span is changed');
    if (index !== selected[0] && index !== selected.at(-1)) continue;
    await app.nativeTextButton('复查本条意见', modal);
    const checked = await waitForResult('(() => { const result = ' + plan + '?.recheck; return result && !result.needsRecheck && result; })()');
    assert.deepEqual(await current(), after, 'rechecking does not change chapters');
    for (const { target } of checked.concerns) {
      assert.equal(after[target.order].content.slice(target.start, target.start + target.quote.length), target.quote);
    }
    const unresolved = [...expected.values()].filter(spec => stale(spec, after[spec.order].content)).map(spec => spec.order);
    const located = new Set(checked.concerns.filter(item => relevant(item.target, after)).map(item => item.target.order));
    const outsideLabels = checked.concerns.filter(item => !relevant(item.target, after));
    entry.rechecks.push({ unresolved, missed: unresolved.filter(order => !located.has(order)),
      unexpected: sample.quotes ? [] : outsideLabels, unlabelled: sample.quotes ? outsideLabels : [], concerns: checked.concerns });
    await save();
  }
  entry.unfixed = [...expected.values()].filter(spec => stale(spec, expectedBody[spec.order])).map(spec => spec.order);
  const old = baseline?.cases.find(item => item.id === sample.id && item.fixture === entry.fixture && item.model === entry.model);
  if (old) entry.diff = { missed: entry.missed.length - old.missed.length, falsePositives: entry.falsePositives.length - old.falsePositives.length,
    unfixed: entry.unfixed.length - old.unfixed.length,
    recheckMissed: entry.rechecks.reduce((sum, check) => sum + check.missed.length, 0) - old.rechecks.reduce((sum, check) => sum + check.missed.length, 0),
    recheckUnexpected: entry.rechecks.reduce((sum, check) => sum + check.unexpected.length, 0) - old.rechecks.reduce((sum, check) => sum + check.unexpected.length, 0) };
  await app.screenshot(join(output, sample.id + '.png'));
  await app.nativeClick('.ant-modal:has(' + modal + ') .ant-modal-close');
  await app.waitFor('!(' + visible(modal) + ')', 'revision dialog closed');
  await save();
}

try {
  console.log(output);
  app = await start();
  await app.waitFor(visible('button[aria-label="小说引擎"]'), 'MoJing');
  report.model = await app.evaluate(`(() => {const s=${get('mojing-providers')}?.state;return s?.config?.llm?.models?.review || s?.config?.llm?.defaultModel;})()`);
  const projects = await app.evaluate(get(projectKey));
  assert.ok(projects?.state?.projects, 'The profile has MoJing project storage.');
  const cases = samples.map(sample => ({ sample, project: fixedProject(sample) }));
  if (enableArchive) {
    const project = projects.state.projects.find(item => item.title === '末班车之后·全书生成测试');
    assert.ok(project, 'The selected profile contains the 30-chapter manuscript.');
    const sourceChapter = manuscript(project)[1];
    const needle = '她打：“黄色帆布包一个，内有纸质车票一张。”';
    const corrected = '她打：“灰绿色帆布包一个，内有纸质车票一张。”';
    assert.ok(sourceChapter.content.includes(needle) || sourceChapter.content.includes(corrected), 'Known report-draft passage is present.');
    const changed = sourceChapter.content.replace(needle, corrected);
    for (const collection of [project.metadata.storyNodes, project.metadata.chapters]) {
      const chapter = collection.find(item => item.id === sourceChapter.chapterId);
      if (chapter) Object.assign(chapter, { content: changed, wordCount: changed.length });
    }
    const chapters = manuscript(project);
    const quotes = Object.fromEntries([0, 1].map(order => {
      const quote = chapters[order].content.split('\n').find(line => line.includes(order === 0 ? '黄包' : '灰绿色')).trim();
      return [order, quote];
    }));
    cases.push({ project, sample: { id: 'last-bus', topic: 'continuity', quotes, evidence: [0, 1],
      problem: '同一只末班车拾获的帆布包，旧处仍写黄色，第二章改成了灰绿色。',
      suggestion: '以第二章的灰绿色为准，仅统一同一只失物及其相关登记和转述。保留别的包和未核实的来源。',
      expected: [
        { order: 0, required: '灰绿', anchors: ['黄色。卡在横档', '她手里的黄包', '黄色帆布包，肩带有一处断线重缝'] },
        { order: 4, required: '灰绿', forbidden: '黄色帆布包' },
        { order: 16, required: '灰绿', forbidden: '黄色帆布包' },
        { order: 26, required: '灰绿', forbidden: '黄色帆布包' },
      ] } });
  }
  const selectedCases = cases.filter(({ sample }) => !option('case') || sample.id === option('case'));
  assert.ok(selectedCases.length, 'The selected case exists.');
  const ids = new Set(selectedCases.map(({ project }) => project.id));
  projects.state.projects = [...projects.state.projects.filter(item => !ids.has(item.id)), ...selectedCases.map(({ project }) => project)];
  const entries = { [projectKey]: JSON.stringify(projects) };
  for (const { sample, project } of selectedCases) {
    const prefix = 'mojing-narrative:' + project.id + ':';
    entries[prefix + 'manuscript-review'] = JSON.stringify(fixtureReport(sample, project));
    entries[prefix + 'manuscript-revisions'] = '{}';
  }
  await app.evaluate(`for(const [key,value] of Object.entries(${JSON.stringify(entries)})) localStorage.setItem(key,value)`);
  await app.close();
  app = await start();
  await app.waitFor(visible('button[aria-label="小说引擎"]'), 'MoJing with fixtures');
  for (const [index, { sample, project }] of selectedCases.entries()) {
    if (index > 0) {
      await app.close();
      app = await start();
      await app.waitFor(visible('button[aria-label="小说引擎"]'), 'MoJing after restart');
    }
    console.log('RUN ' + sample.id);
    await evaluateSample(sample, project);
  }
  assert.deepEqual(app.errors, []);
  report.status = report.cases.every(entry => !entry.missed.length && !entry.falsePositives.length && !entry.unfixed.length &&
    entry.rechecks.every(check => !check.missed.length && !check.unexpected.length)) ? 'passed' : 'quality-regression';
} catch (error) {
  report.status = 'failed';
  report.error = String(error);
  console.error(error.message);
  await app?.screenshot(join(output, 'failure.png')).catch(() => {});
} finally {
  await save();
  if (app) await app.close();
  console.log(report.status + ' ' + output);
  if (report.status !== 'passed') process.exitCode = 1;
}
