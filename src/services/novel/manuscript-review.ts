import { providerRouter } from '@/services/providers';
import type { CreativeProject, NovelChapter, NovelMetadata } from '@/types';
import { editorialParagraphs } from './editorial-review';
import { NarrativeRepository } from './narrative-repository';
import { generatePlanningResponse } from './planning-generation';
import { findPriorChapterEvidence, type EvidenceHints } from './prior-chapter-evidence';
import { getNovelChapters, textFingerprint } from './writing-context';

export const MANUSCRIPT_REVIEW_KEY = 'manuscript-review';
export const MANUSCRIPT_REVISIONS_KEY = 'manuscript-revisions';
export const chapterImpactKey = (chapterId: string) => 'chapter-impact:' + chapterId;

interface ManuscriptChapter extends NovelChapter {
  volumeTitle?: string;
}

export interface Manuscript {
  title: string;
  brief: string;
  finished: boolean;
  chapters: ManuscriptChapter[];
}

export interface ManuscriptExcerpt {
  chapterId: string;
  order: number;
  title: string;
  start: number;
  quote: string;
}

interface Passage extends ManuscriptExcerpt {
  id: string;
  volumeTitle?: string;
}

interface ReadingNote {
  passage: Passage;
  fact: string;
}

export const MANUSCRIPT_TOPICS = ['character', 'continuity', 'foreshadowing', 'pacing'] as const;
const FINDING_PRIORITIES = ['important', 'optional', 'uncertain'] as const;
export interface ManuscriptFinding {
  topic: typeof MANUSCRIPT_TOPICS[number];
  problem: string;
  suggestion: string;
  evidence: ManuscriptExcerpt[];
  priority?: typeof FINDING_PRIORITIES[number];
}

interface FindingAudit {
  findings: ManuscriptFinding[];
  covered: ManuscriptFinding[];
  merged: number;
}

interface ReadingBatch {
  findings: ManuscriptFinding[];
  notes: ReadingNote[];
}

export interface ManuscriptReview {
  fingerprint: string;
  chapterCount: number;
  reading: ReadingBatch[];
  comparisons: ManuscriptFinding[][];
  auditHints?: EvidenceHints;
  audits?: FindingAudit[];
  finishedAt?: string;
}

interface ManuscriptConcern {
  target: ManuscriptExcerpt;
  reason: string;
}

export interface ManuscriptRevision {
  finding: ManuscriptFinding;
  fingerprint: string;
  patches: Array<ManuscriptConcern & { replacement: string | null; applied?: boolean }>;
  kept?: ManuscriptConcern[];
  recheck?: { fingerprint: string; concerns: ManuscriptConcern[]; needsRecheck?: boolean };
}

export const sameManuscriptExcerpt = (left: ManuscriptExcerpt, right: ManuscriptExcerpt) =>
  left.chapterId === right.chapterId && left.start === right.start && left.quote === right.quote;

export const manuscriptFindingId = (finding: ManuscriptFinding) => textFingerprint(JSON.stringify([
  finding.topic, finding.problem, finding.evidence.map(({ chapterId, start, quote }) => [chapterId, start, quote]),
]));

export function currentManuscriptFindingEvidence(input: Manuscript, finding: ManuscriptFinding): ManuscriptExcerpt[] | undefined {
  if (!finding.evidence.length) return;
  const evidence: ManuscriptExcerpt[] = [];
  for (const excerpt of finding.evidence) {
    const chapter = input.chapters.find(item => item.id === excerpt.chapterId);
    if (!chapter || !excerpt.quote) return;
    let start = excerpt.start;
    if (chapter.content.slice(start, start + excerpt.quote.length) !== excerpt.quote) {
      start = chapter.content.indexOf(excerpt.quote);
      if (start < 0 || chapter.content.indexOf(excerpt.quote, start + 1) !== -1) return;
    }
    evidence.push({ ...excerpt, start, order: chapter.order, title: chapter.title });
  }
  return evidence;
}

export interface ChapterImpact {
  prior: ManuscriptExcerpt | null;
  changed: ManuscriptExcerpt | null;
  target: ManuscriptExcerpt;
  problem: string;
  replacement: string | null;
  decision?: 'applied' | 'kept' | 'outdated';
}

export interface ChapterImpactReport {
  sourceId: string;
  fingerprint: string;
  checkedChapters: number;
  findings: ChapterImpact[];
  finishedAt: string;
  recheck?: {
    fingerprint: string;
    results: Array<{
      index: number;
      status: 'resolved' | 'needs-review';
      reason: string;
      evidence: ManuscriptExcerpt[];
    }>;
  };
}

export type ManuscriptProgress = { phase: 'reading' | 'comparison' | 'audit' | 'impact' | 'revision' | 'recheck'; done: number; total: number };
interface RunOptions {
  current: () => Manuscript | undefined;
  signal: AbortSignal;
  onProgress: (progress: ManuscriptProgress) => void;
}

export function readManuscript(project: CreativeProject | undefined): Manuscript | undefined {
  if (project?.type !== 'novel') return;
  const metadata = project.metadata as NovelMetadata;
  const titles = new Map(metadata.storyNodes?.map(node => [node.id, node.title]));
  const chapters = getNovelChapters(metadata);
  return {
    title: project.title,
    brief: [project.description, metadata.genre, metadata.style, metadata.language].filter(Boolean).join('\n'),
    finished: project.status === 'completed' && chapters.every(chapter => chapter.content.trim()),
    chapters: chapters.map(chapter => ({
      ...chapter, volumeTitle: titles.get(chapter.volumeId ?? ''),
    })),
  };
}

export function manuscriptFingerprint(manuscript: Manuscript): string {
  return textFingerprint(JSON.stringify([manuscript.title, manuscript.brief, manuscript.finished,
    manuscript.chapters.map(({ id, order, title, volumeTitle, content }) => [id, order, title, volumeTitle, textFingerprint(content)]),
  ]));
}

function impactManuscript(manuscript: Manuscript, sourceId: string): Manuscript {
  const order = manuscript.chapters.find(chapter => chapter.id === sourceId)?.order;
  return { ...manuscript, chapters: order === undefined ? [] : manuscript.chapters.filter(chapter =>
    chapter.id === sourceId || (chapter.order > order && chapter.content.trim())) };
}

export function chapterImpactFingerprint(manuscript: Manuscript, sourceId: string, before: string): string {
  return manuscriptFingerprint(impactManuscript(manuscript, sourceId)) + ':' + textFingerprint(before);
}

const INPUT_LIMIT = 18_000;
const PASSAGE_LIMIT = 360;

function passages(chapters: ManuscriptChapter[], prefix = 'P'): Passage[] {
  let nextId = 1;
  return chapters.flatMap(chapter => {
    let offset = 0;
    return editorialParagraphs(chapter.content).flatMap(paragraph => {
      const start = chapter.content.indexOf(paragraph, offset);
      offset = start + paragraph.length;
      const pieces: Passage[] = [];
      for (let index = 0; index < paragraph.length;) {
        let end = Math.min(index + PASSAGE_LIMIT, paragraph.length);
        if (end < paragraph.length) {
          const window = paragraph.slice(index, end);
          const boundary = [...window.matchAll(/[。！？.!?\n]/g)].pop()?.index ?? -1;
          if (boundary >= PASSAGE_LIMIT / 2) end = index + boundary + 1;
        }
        // Keep astral characters intact when splitting a very long paragraph.
        const code = paragraph.charCodeAt(end - 1);
        if (end < paragraph.length && code >= 0xd800 && code <= 0xdbff) end--;
        pieces.push({
          id: prefix + nextId++, chapterId: chapter.id, order: chapter.order, title: chapter.title,
          start: start + index, quote: paragraph.slice(index, end), volumeTitle: chapter.volumeTitle,
        });
        index = end;
      }
      return pieces;
    });
  });
}

function batches<T>(items: T[], format: (item: T) => string, limit: number, maxItems: number, chapterId: (item: T) => string, maxChapters = 8): T[][] {
  const result: T[][] = [];
  let batch: T[] = [];
  let length = 0;
  let chapters = new Set<string>();
  for (const item of items) {
    const size = format(item).length + 2;
    const id = chapterId(item);
    if (batch.length && (length + size > limit || batch.length === maxItems || (chapters.size >= maxChapters && !chapters.has(id)))) {
      result.push(batch);
      batch = [];
      length = 0;
      chapters = new Set<string>();
    }
    batch.push(item);
    chapters.add(id);
    length += size;
  }
  if (batch.length) result.push(batch);
  return result;
}

const formatPassage = (passage: Passage) =>
  `[${passage.id}] ${passage.volumeTitle ? passage.volumeTitle + ' ' : ''}第${passage.order + 1}章 ${passage.title}\n${passage.quote}`;
const formatNote = (note: ReadingNote) => `${formatPassage(note.passage)}\n该段记录：${note.fact}`;

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('审读结果缺少结构化记录。');
  return value as Record<string, unknown>;
}

function list(value: unknown, field: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`审读结果缺少 ${field} 数组。`);
  return value;
}

function text(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('审读结果缺少有效文字。');
  return value.trim();
}

function cite(id: unknown, sources: Passage[]): Passage {
  const source = sources.find(item => item.id === id);
  if (!source) throw new Error(`段落编号 ${JSON.stringify(id) ?? '缺失'} 无法定位。请从对照资料中选择实际存在的编号。`);
  return source;
}

function parseFindings(value: unknown, sources: Passage[], compare = false): ManuscriptFinding[] {
  return list(value, 'findings').map(item => {
    const finding = object(item);
    const topic = MANUSCRIPT_TOPICS.find(topic => topic === finding.topic);
    const evidence = list(finding.evidence, 'evidence').map(ref => cite(ref, sources));
    if (!topic || !evidence.length || (compare && new Set(evidence.map(ref => ref.chapterId)).size < 2)) {
      throw new Error('问题须有有效分类和可定位的原文。跨章意见须引用不同章节。');
    }
    return { topic, evidence, problem: text(finding.problem), suggestion: text(finding.suggestion) };
  });
}

function parseReading(value: Record<string, unknown>, batch: Passage[], context: Passage[]): ReadingBatch {
  const chapterIds = new Set(batch.map(item => item.chapterId));
  const grouped = new Map<string, ReadingNote[]>();
  for (const [index, item] of list(value.notes, 'notes').entries()) {
    const note = object(item);
    const passage = cite(note.id, batch);
    const notes = grouped.get(passage.chapterId) ?? [];
    if (notes.length < 5) notes.push({ passage: { ...passage, id: passage.id + '.' + (index + 1) }, fact: text(note.fact).slice(0, 360) });
    grouped.set(passage.chapterId, notes);
  }
  if (grouped.size !== chapterIds.size) {
    throw new Error('本批的每个章节都须有至少一条带段落编号的笔记。');
  }
  return { notes: [...grouped.values()].flat(), findings: parseFindings(value.findings, [...context, ...batch]) };
}

function draftFindings(report: ManuscriptReview): ManuscriptFinding[] {
  const unique = new Map<string, ManuscriptFinding>();
  for (const finding of [...report.comparisons.flat(), ...report.reading.flatMap(batch => batch.findings)]) {
    const key = JSON.stringify([finding.topic, finding.evidence.map(ref => [ref.chapterId, ref.start]).sort()]);
    if (!unique.has(key)) unique.set(key, finding);
  }
  return [...unique.values()];
}

export function collectManuscriptFindings(report: ManuscriptReview): ManuscriptFinding[] {
  if (!report.audits) return draftFindings(report);
  return report.audits.flatMap(audit => audit.findings).sort((a, b) =>
    FINDING_PRIORITIES.indexOf(a.priority ?? 'uncertain') - FINDING_PRIORITIES.indexOf(b.priority ?? 'uncertain')
    || a.evidence[0].order - b.evidence[0].order || a.evidence[0].start - b.evidence[0].start);
}

const uniquePassages = (items: Passage[]) => [...new Map(items.map(item => [item.id, item])).values()];
const excerptMatches = sameManuscriptExcerpt;

function relatedPassages(chapters: ManuscriptChapter[], sources: Passage[], focus: string, hints: EvidenceHints): Passage[] {
  return findPriorChapterEvidence(chapters, focus, [], hints).flatMap(({ chapter, offset, quote }) => {
    const found = sources.find(passage => passage.chapterId === chapter.id &&
      passage.start < offset + quote.length && passage.start + passage.quote.length > offset);
    return found ? [found] : [];
  });
}

interface FindingCase {
  id: string;
  finding: ManuscriptFinding;
  last: ManuscriptExcerpt;
  cited: Passage[];
  sources: Passage[];
}

function auditCases(report: ManuscriptReview, written: ManuscriptChapter[], passagesByChapter: Map<string, Passage[]>, hints: EvidenceHints) {
  return draftFindings(report).map((finding, index) => {
    const byPosition = [...finding.evidence].sort((a, b) => a.order - b.order || a.start - b.start);
    const last = byPosition[byPosition.length - 1];
    const cited = byPosition.map(excerpt => {
      const actual = passagesByChapter.get(excerpt.chapterId)?.find(passage => excerptMatches(passage, excerpt));
      if (!actual) throw new Error('原审读意见的引文已无法定位。请重新审读正文。');
      return actual;
    });
    const later = written.filter(chapter => chapter.order >= last.order);
    const after = later.flatMap(chapter => passagesByChapter.get(chapter.id) ?? [])
      .filter(passage => passage.order > last.order || passage.start > last.start);
    const next = later.filter(chapter => chapter.order > last.order).slice(0, 2)
      .flatMap(chapter => (passagesByChapter.get(chapter.id) ?? []).slice(0, 6));
    const focus = finding.problem + '\n' + cited.map(quote => quote.quote).join('\n');
    return { id: 'F' + (index + 1), finding, last, cited,
      sources: uniquePassages([...cited, ...next, ...relatedPassages(later, after, focus, hints)]) };
  }).sort((a, b) => a.last.order - b.last.order || a.last.start - b.last.start);
}

function decisionsById(value: unknown, ids: string[], tolerateInvalid = false) {
  const entries = new Map<string, Record<string, unknown>>();
  for (const item of list(value, 'decisions')) {
    const entry = object(item);
    const id = text(entry.id);
    if (!ids.includes(id) || entries.has(id)) {
      if (tolerateInvalid) continue;
      throw new Error('决定必须引用一项实际存在的意见，且每项只出现一次。');
    }
    entries.set(id, entry);
  }
  if (!tolerateInvalid && entries.size !== ids.length) throw new Error('请为每条待核对意见提供一项决定。');
  return entries;
}

function parseAudit(value: Record<string, unknown>, cases: FindingCase[], sources: Passage[], finalAttempt: boolean): FindingAudit {
  const decisions = decisionsById(value.decisions, cases.map(item => item.id), finalAttempt);
  const kept = new Map<string, ManuscriptFinding>();
  const covered: ManuscriptFinding[] = [];
  const keepUncertain = (item: FindingCase) => kept.set(item.id, { ...item.finding, priority: 'uncertain' });
  for (const item of cases) {
    const decision = decisions.get(item.id);
    if (decision?.action === 'merge') continue;
    try {
      if (decision?.action === 'covered') {
        const evidence = list(decision.evidence, 'evidence').map(id => cite(id, sources));
        if (!evidence.some(ref => ref.order > item.last.order || (ref.order === item.last.order && ref.start > item.last.start))) {
          throw new Error('标为后文已交代的意见需要引用晚于原问题的正文。');
        }
        covered.push({ ...item.finding, suggestion: text(decision.reason), evidence });
      } else {
        const priority = FINDING_PRIORITIES.find(item => item === decision?.priority);
        if (decision?.action !== 'keep' || !priority) throw new Error('保留的意见须提供有效优先级。');
        kept.set(item.id, { ...item.finding, priority, suggestion: text(decision.reason) });
      }
    } catch (error) {
      if (!finalAttempt) throw error;
      keepUncertain(item);
    }
  }
  let merged = 0;
  for (const item of cases) {
    const decision = decisions.get(item.id);
    if (decision?.action !== 'merge') continue;
    const into = typeof decision.into === 'string' ? decision.into : '';
    const target = decisions.get(into)?.action === 'keep' ? kept.get(into) : undefined;
    if (!target) {
      if (!finalAttempt) throw new Error('重复意见须合并到本批保留的同一问题。');
      keepUncertain(item);
      continue;
    }
    for (const excerpt of item.finding.evidence) {
      if (target.evidence.length >= 4) break;
      if (!target.evidence.some(ref => ref.chapterId === excerpt.chapterId && ref.start === excerpt.start)) {
        target.evidence = [...target.evidence, excerpt];
      }
    }
    merged++;
  }
  return { findings: [...kept.values()], covered, merged };
}

const EDITOR_BRIEF = '你是通读小说的责编。沿人物目标、选择、代价与后果核对因果，留意同一选择的重复解释、重复办理过程和章末节奏。核对同一人、物、事件的时间、归属、信息来源和行为阶段。区别正文事实、转述、猜测、作者方案。并列时间段、叙事视角转换、人物纠正误会和有变化的母题可成立。未完稿允许悬念，只有已有正文从承诺跳到不相容的结论或明确进入收束仍漏掉关键兑现时才指出。用作品的语言回答。';
const FINDING_FORMAT = '{"findings":[{"topic":"character|continuity|foreshadowing|pacing","problem":"具体阅读问题","suggestion":"保留哪些进展以及如何改善","evidence":["P1"]}]}';

function assertCurrent(expected: string, current: () => string | undefined, signal: AbortSignal) {
  signal.throwIfAborted();
  if (current() !== expected) throw new Error('正文或审读范围已改变，请重新运行。');
}

function describe(manuscript: Manuscript) {
  return `《${manuscript.title}》\n${manuscript.brief}\n${manuscript.finished ? '作者已标记完成。' : '正在创作。'}`;
}

export class ManuscriptReviewer {
  private repo: NarrativeRepository;
  private outputBudget = 12_288;
  constructor(novelId: string) { this.repo = new NarrativeRepository(novelId); }

  private evidenceHints(): EvidenceHints {
    const { characters, timelineNotes } = this.repo.loadBible();
    return { characters, timelineNotes, timelineAnchors: this.repo.loadTimelineAnchors(),
      props: this.repo.loadCustomData('props', []), propEvents: this.repo.loadCustomData('prop-events', []),
      foreshadowing: this.repo.loadForeshadowing() };
  }

  private async ask<T>(instruction: string, userPrompt: string, parse: (value: Record<string, unknown>, finalAttempt: boolean) => T, signal: AbortSignal): Promise<T> {
    let correction = '';
    for (let attempt = 0; ; attempt++) {
      const response = await generatePlanningResponse(async maxTokens => {
        const result = await providerRouter.generate({
          taskType: 'review', responseFormat: 'json', thinking: false, temperature: 0.2, maxTokens, timeoutMs: 180_000,
          systemPrompt: EDITOR_BRIEF + '\n只输出严格 JSON。引用填写提供的真实段落编号，系统会直接提取原文。' + instruction,
          userPrompt: userPrompt + correction,
        }, signal);
        signal.throwIfAborted();
        this.outputBudget = maxTokens;
        return result;
      }, this.outputBudget, signal);
      try {
        return parse(object(JSON.parse(response.content)), attempt === 1);
      } catch (error) {
        if (attempt === 1) throw error;
        correction = '\n\n上次输出无法采用。' + (error instanceof Error ? error.message : String(error))
          + ' 请核对段落编号并输出完整 JSON。';
      }
    }
  }

  async review(input: Manuscript, options: RunOptions) {
    const { signal, onProgress, current } = options;
    const fingerprint = manuscriptFingerprint(input);
    const check = () => assertCurrent(fingerprint, () => {
      const latest = current();
      return latest && manuscriptFingerprint(latest);
    }, signal);
    check();
    const written = input.chapters.filter(chapter => chapter.content.trim());
    const allPassages = passages(written);
    const segments = batches(allPassages, formatPassage, INPUT_LIMIT, 160, item => item.chapterId);
    const prior = this.repo.loadCustomData<ManuscriptReview | null>(MANUSCRIPT_REVIEW_KEY, null);
    let report: ManuscriptReview = prior?.fingerprint === fingerprint && (!prior.finishedAt || !prior.audits)
      ? { ...prior, finishedAt: undefined } : { fingerprint, chapterCount: written.length, reading: [], comparisons: [] };
    const save = (next: ManuscriptReview) => {
      check();
      if (!this.repo.saveCustomData(MANUSCRIPT_REVIEW_KEY, next)) throw new Error('无法保存整稿审读进度。');
      report = next;
    };
    for (let index = report.reading.length; index < segments.length; index++) {
      onProgress({ phase: 'reading', done: index, total: segments.length });
      const batch = segments[index];
      const priorClose = index > 0 ? segments[index - 1].slice(-2) : [];
      const fresh = await this.ask(
        '【整稿审读·正文】为每个待审章节片段提炼 1～5 条有原文依据的关键笔记，优先关键选择、因果链、时间道具、待兑现线索和收尾。笔记每条只写所引段落支持的一件事。审读提供的正文和衔接，最多报告 8 项具体问题。衔接片段仅作引证。'
          + ' JSON 为 ' + FINDING_FORMAT.slice(0, -1) + ',"notes":[{"id":"P1","fact":"该段支持的一件事"}]}。',
        describe(input) + '\n\n【前批收尾】\n' + priorClose.map(formatPassage).join('\n\n')
          + '\n\n【本批待审正文】\n' + batch.map(formatPassage).join('\n\n'),
        value => parseReading(value, batch, priorClose), signal,
      );
      save({ ...report, reading: [...report.reading, fresh] });
    }

    const allNotes = report.reading.flatMap(batch => batch.notes);
    // Use the full annotated book whenever it fits. For longer books, every
    // window is read alongside chapter records drawn from outside that window.
    const totalSize = allNotes.reduce((sum, note) => sum + formatNote(note).length + 2, 0);
    const windows = totalSize <= 30_000
      ? [allNotes]
      : batches(allNotes, formatNote, INPUT_LIMIT, 150, note => note.passage.chapterId);
    for (let index = report.comparisons.length; index < windows.length && written.length > 1; index++) {
      onProgress({ phase: 'comparison', done: index, total: windows.length });
      const window = windows[index];
      const included = new Set(window.map(note => note.passage));
      const outside = allNotes.filter(note => !included.has(note.passage));
      const byChapter = new Map<number, ReadingNote>();
      for (const note of outside) {
        if (!byChapter.has(note.passage.order)) byChapter.set(note.passage.order, note);
      }
      const outsideChapterNotes = [...byChapter.values()];
      const stride = Math.max(1, Math.ceil(outsideChapterNotes.length / 24));
      const selected = [...outsideChapterNotes.filter((_, ordinal) => ordinal % stride === 0), ...window]
        .sort((a, b) => a.passage.order - b.passage.order || a.passage.start - b.passage.start);
      const findings = await this.ask(
        '【整稿审读·跨章核对】从有出处的章节笔记核对人物弧线、远距离设定和时间矛盾、铺垫与兑现、相似场景和收尾。只提多个章节原文共同支持的阅读问题，每条至少引用不同章节的两处原文。证据不够就省略。最多 8 项。JSON 为 ' + FINDING_FORMAT,
        describe(input) + '\n\n【带原文的章节笔记】\n' + selected.map(formatNote).join('\n\n'),
        value => parseFindings(value.findings, selected.map(note => note.passage), true), signal,
      );
      save({ ...report, comparisons: [...report.comparisons, findings] });
    }
    const passagesByChapter = new Map<string, Passage[]>();
    for (const passage of allPassages) {
      const group = passagesByChapter.get(passage.chapterId) ?? [];
      group.push(passage);
      passagesByChapter.set(passage.chapterId, group);
    }
    if (!report.auditHints) save({ ...report, auditHints: this.evidenceHints(), audits: [] });
    const cases = auditCases(report, written, passagesByChapter, report.auditHints!);
    const groups = batches(cases, item => JSON.stringify(item.finding) + item.sources.map(formatPassage).join('\n'),
      30_000, 16, item => item.last.chapterId);
    for (let index = report.audits?.length ?? 0; index < groups.length; index++) {
      onProgress({ phase: 'audit', done: index, total: groups.length });
      const group = groups[index];
      const sources = uniquePassages(group.flatMap(item => item.sources));
      const audit = await this.ask(
        '【整稿审读·核对意见】复核每条初步意见。先核对所引正文以及后续正文中同一人物、物件、行动与后果。分清打算递交、已递、登记收件、正式受理、退回补签；后文写了该动作或结果，就用 covered，并引用实际交代的后文段号。单个批次在行动前结尾无需强行补结果。有意留到后文的伏笔和资料不足的结论归 uncertain。'
          + ' 同一原因、同一叙事问题只在一条意见保留，用 merge 指向本批保留的意见 F 编号。不同事件即使措辞相似也分别判断。人物动机或因果有实质断裂、关键硬矛盾用 important，局部节奏或措辞用 optional。keep 的 reason 写据正文可执行的修订建议，covered 的 reason 写后文如何交代。每条初始意见都须有一个决定。'
          + ' JSON 为 {"decisions":[{"id":"F1","action":"keep|covered|merge","priority":"important|optional|uncertain","reason":"建议或核对说明","evidence":["P9"],"into":"F2"}]}。keep 需要 priority 和 reason，covered 需要 reason 和后文 evidence，merge 只需要 into。',
        describe(input) + '\n\n【待复核意见】\n' + group.map(item => JSON.stringify({
          id: item.id, topic: item.finding.topic, problem: item.finding.problem, suggestion: item.finding.suggestion,
          cited: item.cited.map(passage => passage.id), related: item.sources.map(passage => passage.id),
        })).join('\n')
          + '\n\n【实际正文，含同章后续及后文章节】\n' + sources.map(formatPassage).join('\n\n'),
        (value, finalAttempt) => parseAudit(value, group, sources, finalAttempt), signal,
      );
      save({ ...report, audits: [...(report.audits ?? []), audit] });
    }
    save({ ...report, audits: report.audits ?? [], finishedAt: new Date().toISOString() });
    return report;
  }

  async reviseFinding(input: Manuscript, finding: ManuscriptFinding, options: RunOptions, recheck = false) {
    const { signal, current, onProgress } = options;
    const id = manuscriptFindingId(finding);
    const read = () => this.repo.loadCustomData<Record<string, ManuscriptRevision>>(MANUSCRIPT_REVISIONS_KEY, {});
    const previous = read()[id];
    const fingerprint = manuscriptFingerprint(input);
    const check = () => {
      assertCurrent(fingerprint, () => {
        const latest = current();
        return latest && manuscriptFingerprint(latest);
      }, signal);
      if (JSON.stringify(read()[id]) !== JSON.stringify(previous)) throw new Error('这条修订记录已更新，请重新打开。');
    };
    check();
    const activeRecheck = previous?.recheck?.fingerprint === fingerprint ? previous.recheck : undefined;
    const remaining = activeRecheck?.concerns.filter(({ target }) =>
      !previous?.kept?.some(item => sameManuscriptExcerpt(item.target, target)));
    const followUp = !recheck && !!activeRecheck;
    if (followUp && !remaining?.length) throw new Error('当前没有待处理的复查意见。');
    const evidence = currentManuscriptFindingEvidence(input, finding);
    if (recheck ? !previous?.patches.some(patch => patch.applied) : !followUp && !evidence) {
      throw new Error('请核对当前正文和审读意见后再运行。');
    }
    const sources = passages(input.chapters);
    const locate = (excerpt: ManuscriptExcerpt) => {
      const matches = sources.filter(source => source.chapterId === excerpt.chapterId && source.quote === excerpt.quote);
      return matches.find(source => source.start === excerpt.start) ?? (matches.length === 1 ? matches[0] : undefined);
    };
    const relocate = (items: ManuscriptConcern[] = []) => items.flatMap(item => {
      const target = locate(item.target);
      return target ? [{ ...item, target }] : [];
    });
    const kept = relocate(previous?.kept);
    const priorConcerns = relocate(previous?.recheck?.concerns);
    const focus = [finding.problem, finding.suggestion, ...finding.evidence.map(item => item.quote)].join('\n');
    const context = uniquePassages([
      ...sources.filter(passage => evidence?.some(excerpt => excerptMatches(passage, excerpt))),
      ...relatedPassages(input.chapters, sources, focus, this.evidenceHints()),
    ]).slice(0, 10);
    const targets = followUp ? sources.filter(source => remaining?.some(item => excerptMatches(source, item.target))) : sources;
    const groups = batches(targets, formatPassage, INPUT_LIMIT, 160, item => item.chapterId, 30);
    const patches: ManuscriptRevision['patches'] = [];
    for (const [done, group] of groups.entries()) {
      onProgress({ phase: recheck ? 'recheck' : 'revision', done, total: groups.length });
      const found = await this.ask(
        (recheck
          ? '【整稿意见·复查】核对这条原问题是否仍在当前正文出现，及已经采纳的修改是否引入与此问题有关的新矛盾。只报告本批当前正文能证实的残留问题或新增矛盾。已修好的位置与有意悬念不要报为问题。replacement 必须为 null。'
          : '【整稿意见·拟订修订】只处理指定意见，找出本批正文中与它直接相关且需要修改的片段。保留原有情节、口吻和无关细节，replacement 填完整替换该片段的最小改动。作者意图不明确时填 null 并说明待确认的内容。')
        + ' 区分叙述事实、原始记录、目击者原话、转述和未核实推测。只要原文明确是未核实的口述或忠实转记，就保留原话，不为统一设定提出改写；描述不同也可能是线索。记录只说某项已经核对、没有声称具体特征时，不用补写。核实过的同一事物在叙述或正式记录中出现冲突才提出修订。'
        + ' R 编号是只读参考。target 只可填写当前批次允许的 P 编号，且该段原文自身必须含有冲突或待修改的文字。不得把别处的问题归给本批的无关段落。当前批次没有问题就返回 {"patches":[]}。'
        + ' 每条包含 target、reason 和 replacement。',
        describe(input) + '\n\n【待处理意见及已采纳改动】\n' + JSON.stringify({
          problem: finding.problem, suggestion: finding.suggestion, originalEvidence: evidence ?? finding.evidence,
          remaining: followUp ? remaining : undefined,
          keptByAuthor: kept.length ? kept.map(({ target }) => target.quote) : undefined,
          applied: previous?.patches.filter(patch => patch.applied).map(patch => ({
            chapter: patch.target.order + 1, before: patch.target.quote, after: patch.replacement,
          })),
        }) + '\n\n【当前参考上下文】\n' + (groups.length === 1 && !followUp ? '' : context.filter(passage => !group.includes(passage))
          .map((passage, index) => formatPassage({ ...passage, id: 'R' + (index + 1) })).join('\n\n'))
          + '\n\n【本批允许的 target】\n' + group.map(passage => passage.id).join('、')
          + '\n\n【本批当前正文】\n' + group.map(formatPassage).join('\n\n'),
        value => {
          const seen = new Set<string>();
          return list(value.patches, 'patches').map(item => {
            const patch = object(item);
            const target = cite(patch.target, group);
            if (seen.has(target.id)) throw new Error('同一处正文只能有一条修改建议。');
            seen.add(target.id);
            const replacement = recheck || patch.replacement === null ? null : text(patch.replacement);
            if (replacement === target.quote) throw new Error('建议与原文相同，请省略该建议。');
            return { target, reason: text(patch.reason), replacement };
          });
        }, signal,
      );
      patches.push(...found);
      check();
    }
    // A model can omit an unchanged, unapproved passage on a later pass.
    // Keep that exact text visible for the author even when the model omits it.
    if (recheck && previous) {
      const reported = new Set(patches.map(({ target }) => JSON.stringify([target.chapterId, target.start])));
      for (const { target, reason } of [...priorConcerns, ...relocate(previous.patches.filter(patch => !patch.applied && patch.replacement)), ...kept]) {
        const key = JSON.stringify([target.chapterId, target.start]);
        if (reported.has(key)) continue;
        patches.push({ target, reason, replacement: null });
        reported.add(key);
      }
      patches.sort((a, b) => a.target.order - b.target.order || a.target.start - b.target.start);
    }
    const next: ManuscriptRevision = recheck && previous
      ? { ...previous, kept, recheck: { fingerprint, concerns: patches.map(({ target, reason }) => ({ target, reason })) } }
      : {
        finding, fingerprint, kept, patches: [...(previous?.patches.filter(patch => patch.applied) ?? []), ...patches],
        recheck: activeRecheck ?? (previous?.recheck ? { fingerprint, concerns: priorConcerns, needsRecheck: true } : undefined),
      };
    if (!this.repo.saveCustomData(MANUSCRIPT_REVISIONS_KEY, { ...read(), [id]: next })) throw new Error('无法保存整稿修订记录。');
    return next;
  }

  setConcernKept(input: Manuscript, revision: ManuscriptRevision, target: ManuscriptExcerpt, keep: boolean) {
    const id = manuscriptFindingId(revision.finding);
    const stored = this.repo.loadCustomData<Record<string, ManuscriptRevision>>(MANUSCRIPT_REVISIONS_KEY, {});
    const concern = revision.recheck?.concerns.find(item => sameManuscriptExcerpt(item.target, target));
    if (!concern || revision.recheck?.fingerprint !== manuscriptFingerprint(input)
      || JSON.stringify(stored[id]) !== JSON.stringify(revision)) throw new Error('正文或复查记录已改变，请重新复查。');
    const kept = (revision.kept ?? []).filter(item => !sameManuscriptExcerpt(item.target, target));
    if (keep) kept.push(concern);
    if (!this.repo.saveCustomData(MANUSCRIPT_REVISIONS_KEY, { ...stored, [id]: { ...revision, kept } })) {
      throw new Error('无法保存原文处理决定。');
    }
  }

  applyFindingPatch(
    input: Manuscript, revision: ManuscriptRevision, index: number,
    saveChapter: (chapterId: string, content: string) => void,
  ) {
    const id = manuscriptFindingId(revision.finding);
    const stored = this.repo.loadCustomData<Record<string, ManuscriptRevision>>(MANUSCRIPT_REVISIONS_KEY, {});
    const patch = revision.patches[index];
    if (!patch?.replacement || patch.applied || revision.kept?.some(item => sameManuscriptExcerpt(item.target, patch.target))
      || revision.fingerprint !== manuscriptFingerprint(input)
      || JSON.stringify(stored[id]) !== JSON.stringify(revision)) throw new Error('正文或修订清单已改变，请重新核对。');
    const { target, replacement } = patch;
    const chapter = input.chapters.find(item => item.id === target.chapterId);
    const end = target.start + target.quote.length;
    if (!chapter || chapter.content.slice(target.start, end) !== target.quote) throw new Error('找不到待修订的原文。');
    const content = chapter.content.slice(0, target.start) + replacement + chapter.content.slice(end);
    const fingerprint = manuscriptFingerprint({ ...input, chapters: input.chapters.map(item => item.id === chapter.id ? { ...item, content } : item) });
    const shift = <T extends ManuscriptConcern>(item: T): T => item.target.chapterId === chapter.id && item.target.start >= end
      ? { ...item, target: { ...item.target, start: item.target.start + replacement.length - target.quote.length } } : item;
    const patches = revision.patches.map((item, at) => at === index ? { ...item, applied: true } : shift(item));
    if (!this.repo.saveChapterRevisionBackup(chapter.id, chapter.content, content)) throw new Error('无法保存修订前的正文。');
    const kept = revision.kept?.map(shift);
    const recheck = revision.recheck?.fingerprint === revision.fingerprint ? {
      fingerprint, needsRecheck: true,
      concerns: revision.recheck.concerns.filter(item => !sameManuscriptExcerpt(item.target, target)).map(shift),
    } : undefined;
    const updated = { ...stored, [id]: { ...revision, fingerprint, patches, kept, recheck } };
    if (!this.repo.saveCustomData(MANUSCRIPT_REVISIONS_KEY, updated)) throw new Error('无法保存整稿修订记录。');
    try {
      saveChapter(chapter.id, content);
    } catch (error) {
      this.repo.saveCustomData(MANUSCRIPT_REVISIONS_KEY, stored);
      throw error;
    }
  }

  async checkImpact(input: Manuscript, sourceId: string, before: string, options: RunOptions) {
    const { signal, onProgress, current } = options;
    const scope = impactManuscript(input, sourceId);
    const [source, ...later] = scope.chapters;
    if (!source || !later.length) throw new Error('请选择有后续正文的章节。');
    const fingerprint = chapterImpactFingerprint(input, sourceId, before);
    const check = () => assertCurrent(fingerprint, () => {
      const latest = current();
      const currentSource = latest?.chapters.find(chapter => chapter.id === sourceId);
      const baseline = currentSource && this.repo.loadChapterEditBaseline(sourceId, currentSource.content);
      return latest && baseline ? chapterImpactFingerprint(latest, sourceId, baseline) : undefined;
    }, signal);
    check();

    const originals = passages([{ ...source, content: before }], 'B');
    const revisions = passages([source], 'N');
    let first = 0;
    while (first < originals.length && originals[first].quote === revisions[first]?.quote) first++;
    let last = 0;
    while (originals.length - last > first && revisions.length - last > first
      && originals[originals.length - last - 1].quote === revisions[revisions.length - last - 1].quote) last++;
    const oldChanges = originals.slice(first, originals.length - last);
    const newChanges = revisions.slice(first, revisions.length - last);
    const changes = oldChanges.flatMap((item, index) => newChanges[index] ? [item, newChanges[index]] : [item])
      .concat(newChanges.slice(oldChanges.length));
    const changeGroups = batches(changes, formatPassage, 12_000, 100, item => item.chapterId);
    const targets = batches(passages(later), formatPassage, INPUT_LIMIT, 160, item => item.chapterId);
    const findings = new Map<string, ChapterImpact>();
    let done = 0;
    for (const change of changeGroups) {
      const old = change.filter(item => item.id.startsWith('B'));
      const revised = change.filter(item => item.id.startsWith('N'));
      for (const laterBatch of targets) {
        onProgress({ phase: 'impact', done, total: changeGroups.length * targets.length });
        const result = await this.ask(
          '【前文改动影响】B 为同一章的改前段落，N 为改后段落，P 为后续正文。对照 B 与 N 的实际变化，找出后文仍依赖旧事实的位置。核对人物、物品和事件是不是同一个，区分转述与事实、知识与推断、同一流程中的不同环节。只有有明确依赖才报告，可确定局部改法时给出完整替换文字，保留后文已成立的选择与事件。还需要作者判断时 replacement 用 null。每条须引用一处可定位的后文，并给出原版和新版引文。新增时 prior 可为 null，删除时 changed 可为 null。引用到一处后文却有几个影响时合并。最多 8 项。'
            + ' JSON 为 {"findings":[{"prior":"B1","changed":"N1","target":"P1","problem":"依赖了前文哪项旧事实","replacement":"完整替换整个 P1 片段的正文，保留该片段中无关的原文和标点"}]}。',
          describe(input) + '\n\n【前文改前】\n' + old.map(formatPassage).join('\n\n') + '\n\n【前文改后】\n'
            + revised.map(formatPassage).join('\n\n') + '\n\n【待检查后续正文】\n' + laterBatch.map(formatPassage).join('\n\n'),
          value => list(value.findings, 'findings').map(item => {
            const finding = object(item);
            const prior = finding.prior === null ? null : cite(finding.prior, old);
            const changed = finding.changed === null ? null : cite(finding.changed, revised);
            if ((!prior && !changed) || (prior && changed && prior.quote === changed.quote)) {
              throw new Error('影响须对应一处真实的前文改动。');
            }
            const target = cite(finding.target, laterBatch);
            const replacement = finding.replacement === null ? null : text(finding.replacement);
            return { prior, changed, target, problem: text(finding.problem),
              replacement: replacement === target.quote ? null : replacement };
          }), signal,
        );
        check();
        for (const finding of result) {
          const key = JSON.stringify([finding.target.chapterId, finding.target.start, finding.target.quote]);
          if (!findings.has(key)) findings.set(key, finding);
        }
        done++;
      }
    }
    const report: ChapterImpactReport = { sourceId, fingerprint, checkedChapters: later.length,
      findings: [...findings.values()].sort((a, b) => a.target.order - b.target.order || a.target.start - b.target.start),
      finishedAt: new Date().toISOString() };
    check();
    if (!this.repo.saveCustomData(chapterImpactKey(sourceId), report)) throw new Error('无法保存跨章修订清单。');
    return report;
  }

  async recheckImpact(input: Manuscript, report: ChapterImpactReport, options: RunOptions) {
    const { signal, onProgress, current } = options;
    const key = chapterImpactKey(report.sourceId);
    const fingerprint = manuscriptFingerprint(input);
    const snapshot = JSON.stringify(report);
    const check = () => {
      assertCurrent(fingerprint, () => {
        const latest = current();
        return latest && manuscriptFingerprint(latest);
      }, signal);
      if (JSON.stringify(this.repo.loadCustomData(key, null)) !== snapshot) {
        throw new Error('本轮修订清单已改变，请重新复查。');
      }
    };
    check();
    const scope = impactManuscript(input, report.sourceId);
    const sources = passages(scope.chapters);
    const hints = this.evidenceHints();
    const near = (chapterId: string, start: number) => {
      const parts = sources.filter(passage => passage.chapterId === chapterId);
      const at = parts.findIndex(passage => passage.start + passage.quote.length > start);
      const index = at < 0 ? parts.length - 1 : at;
      return parts.slice(Math.max(0, index - 2), index + 4);
    };
    const results: NonNullable<ChapterImpactReport['recheck']>['results'] = [];
    const cases = report.findings.flatMap((finding, index) => {
      if (finding.decision !== 'applied') return [];
      const chapter = scope.chapters.find(item => item.id === finding.target.chapterId);
      if (!chapter?.content.trim()) {
        results.push({ index, status: 'needs-review', reason: '当前正文已找不到这处修订所属的章节内容。', evidence: [] });
        return [];
      }
      const focus = finding.problem + '\n' + (finding.changed?.quote ?? '') + '\n' + (finding.replacement ?? '');
      const currentText = uniquePassages([
        ...near(report.sourceId, finding.changed?.start ?? 0),
        ...near(chapter.id, finding.target.start),
        ...relatedPassages(scope.chapters, sources, focus, hints),
      ]);
      return [{ id: 'I' + (index + 1), index, chapter, finding, currentText }];
    });
    if (!cases.length && !results.length) throw new Error('请先采纳一处修订。');
    const groups = batches(cases, item => JSON.stringify(item.finding) + item.currentText.map(formatPassage).join('\n'),
      24_000, 10, item => item.chapter.id);
    for (const [done, group] of groups.entries()) {
      onProgress({ phase: 'recheck', done, total: groups.length });
      const excerpts = uniquePassages(group.flatMap(item => item.currentText));
      const checked = await this.ask(
        '【复查本轮修改】逐条复查作者已采纳的修订。改前句子和已采纳文本是历史记录，实际状态以带 P 编号的当前正文为准。核对原来冲突是否解决，所指人物或事物的前文事实、改段及相关后文是否一致。允许作者后来换一种表达。只报告依然影响这处修订的矛盾、错误连带修改或无法核实之处。每项都给明确决定和复查理由。'
          + ' 已解决用 resolved，须引用受影响章节当前的具体正文。仍冲突或找不到足够证据用 needs-review，并说明需要再检查的文字。后文别处仍沿用旧设定时，区分本处已修和另一处尚待修。'
          + ' JSON 为 {"decisions":[{"id":"I1","status":"resolved|needs-review","reason":"核对结果","evidence":["P3"]}]}。',
        describe(input) + '\n\n【本轮采纳记录】\n' + group.map(({ id, chapter, finding, currentText }) => JSON.stringify({
          id, chapter: chapter.order + 1, problem: finding.problem, before: finding.target.quote, accepted: finding.replacement,
          changedEarlier: finding.changed?.quote, relevant: currentText.map(passage => passage.id),
        })).join('\n') + '\n\n【当前保存正文】\n' + excerpts.map(formatPassage).join('\n\n'),
        value => {
          const byId = decisionsById(value.decisions, group.map(item => item.id));
          return group.map<(typeof results)[number]>(item => {
            const verdict = byId.get(item.id)!;
            const status = verdict.status;
            const evidence = list(verdict.evidence, 'evidence').map(id => cite(id, excerpts));
            if (status !== 'needs-review' && (status !== 'resolved' || !evidence.some(ref => ref.chapterId === item.chapter.id))) {
              throw new Error('标为已解决须引用受影响章节的当前正文。');
            }
            return { index: item.index, status, reason: text(verdict.reason), evidence };
          });
        }, signal,
      );
      results.push(...checked);
    }
    const recheck = { fingerprint, results: results.sort((a, b) => a.index - b.index) };
    check();
    if (!this.repo.saveCustomData(key, { ...report, recheck })) throw new Error('无法保存本轮修订的复查结果。');
    return recheck;
  }

  decideImpact(
    input: Manuscript, report: ChapterImpactReport, index: number, decision: 'kept' | 'applied',
    saveChapter: (chapterId: string, content: string) => void,
  ) {
    const key = chapterImpactKey(report.sourceId);
    const stored = this.repo.loadCustomData<ChapterImpactReport | null>(key, null);
    const source = input.chapters.find(chapter => chapter.id === report.sourceId);
    const baseline = source && this.repo.loadChapterEditBaseline(source.id, source.content);
    const finding = report.findings[index];
    if (!baseline || chapterImpactFingerprint(input, report.sourceId, baseline) !== report.fingerprint
      || JSON.stringify(stored) !== JSON.stringify(report) || !finding || finding.decision) {
      throw new Error('正文或跨章修订清单已改变，请重新检查。');
    }

    const findings = report.findings.map((item, at) => at === index ? { ...item, decision } : item);
    let fingerprint = report.fingerprint;
    if (decision === 'applied') {
      const { target, replacement } = finding;
      const chapter = input.chapters.find(chapter => chapter.id === target.chapterId);
      const end = target.start + target.quote.length;
      if (replacement === null || !chapter || chapter.content.slice(target.start, end) !== target.quote) {
        throw new Error('这处原文已改变，请重新检查。');
      }
      const content = chapter.content.slice(0, target.start) + replacement + chapter.content.slice(end);
      if (!this.repo.saveChapterRevisionBackup(chapter.id, chapter.content, content)) throw new Error('无法保存修订前的正文。');
      saveChapter(chapter.id, content);
      for (const [at, item] of findings.entries()) {
        if (at === index || item.target.chapterId !== chapter.id || item.decision === 'outdated') continue;
        const other = item.target;
        if (other.start >= end) {
          findings[at] = { ...item, target: { ...other, start: other.start + replacement.length - target.quote.length } };
        } else if (!item.decision && other.start + other.quote.length > target.start) {
          findings[at] = { ...item, decision: 'outdated' };
        }
      }
      const updated = { ...input, chapters: input.chapters.map(item => item.id === chapter.id ? { ...item, content } : item) };
      fingerprint = chapterImpactFingerprint(updated, report.sourceId, baseline);
    }
    const updated = { ...report, findings, fingerprint, recheck: decision === 'applied' ? undefined : report.recheck };
    if (!this.repo.saveCustomData(key, updated)) throw new Error('无法保存跨章修订记录。');
    return updated;
  }
}
