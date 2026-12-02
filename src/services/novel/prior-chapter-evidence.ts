import type { NovelChapter } from '@/types';
import type { BibleCharacter, BibleTimelineNote, Foreshadowing, TimelineAnchor } from '@/types/narrative';
import type { Prop, PropEvent } from './prop-manager';

export interface EvidenceHints {
  characters?: Pick<BibleCharacter, 'name' | 'aliases'>[];
  props?: Pick<Prop, 'id' | 'name' | 'aliases'>[];
  propEvents?: PropEvent[];
  timelineNotes?: BibleTimelineNote[];
  timelineAnchors?: TimelineAnchor[];
  foreshadowing?: Foreshadowing[];
}

const normalize = (text: string) => text.normalize('NFKC').toLowerCase();

// Chinese prose needs matches within words, whereas alphabetic prose benefits
// from matching complete words. Frequent short matches carry less weight.
function terms(text: string): Set<string> {
  const result = new Set<string>();
  for (const word of normalize(text).match(/\d{1,2}:\d{2}|\p{Script=Han}+|[a-z0-9]{3,}/gu) ?? []) {
    if (!/^\p{Script=Han}/u.test(word)) {
      result.add(word);
      continue;
    }
    for (const width of [2, 3, 4]) {
      for (let start = 0; start + width <= word.length; start++) result.add(word.slice(start, start + width));
    }
  }
  return result;
}

export function findPriorChapterEvidence(chapters: NovelChapter[], focus: string, alreadyShown: string[], hints: EvidenceHints = {}) {
  const normalized = normalize(focus.slice(0, 6000));
  const query = terms(normalized);
  if (!query.size) return [];
  const names = (item: { name: string; aliases?: string[] }) =>
    [item.name, ...(item.aliases ?? [])].map(normalize).filter(name => name.length >= 2);
  const aliases = [...(hints.characters ?? []), ...(hints.props ?? [])].map(names)
    .filter(group => group.some(name => normalized.includes(name))).flat();
  const propIds = new Set((hints.props ?? []).filter(prop => names(prop).some(name => normalized.includes(name))).map(prop => prop.id));
  const chapterHints = new Map<number, Set<string>>();
  const add = (chapter: number, text: string, related = false) => {
    const keys = terms(text);
    const overlap = [...keys].filter(term => query.has(term));
    if (!related && !overlap.some(term => term.length >= 3) && overlap.length < 3) return;
    chapterHints.set(chapter, new Set([...(chapterHints.get(chapter) ?? []), ...keys]));
  };
  for (const item of hints.timelineNotes ?? []) {
    if (item.id !== 'plot-outline') add(item.chapter, [item.timestamp, item.event].filter(Boolean).join(' '));
  }
  for (const item of hints.timelineAnchors ?? []) add(item.chapter, [item.inStoryTime, ...item.events].join(' '));
  for (const item of hints.propEvents ?? []) add(item.chapterNumber, item.description, propIds.has(item.propId));
  for (const item of hints.foreshadowing ?? []) {
    add(item.plantedInChapter, item.description);
    if (item.resolvedInChapter !== undefined) add(item.resolvedInChapter, item.description);
  }
  const candidates: Array<{ chapter: NovelChapter; offset: number; quote: string; matches: string[]; hintScore: number }> = [];
  const frequency = new Map<string, number>();
  for (const chapter of chapters) {
    for (const match of chapter.content.matchAll(/[^。！？!?\n]+[。！？!?]?/g)) {
      const line = match[0].trim();
      const leading = match[0].indexOf(line);
      for (let start = 0; start < line.length; start += 320) {
        const slice = line.slice(start, start + 400);
        const quote = slice.trim();
        if (quote.length < 8) continue;
        const words = [...terms(quote)];
        const matches = words.filter(term => query.has(term));
        const reference = chapterHints.get(chapter.order);
        const corroboration = reference ? words.filter(term => reference.has(term)) : [];
        const aliasMatch = aliases.some(alias => normalize(quote).includes(alias));
        const hintScore = (aliasMatch ? 4 : 0) + (corroboration.length >= 3 ? Math.min(5, corroboration.length) : 0);
        if (!matches.length && !hintScore) continue;
        candidates.push({ chapter, offset: (match.index ?? 0) + leading + start + slice.indexOf(quote), quote, matches, hintScore });
        for (const term of matches) frequency.set(term, (frequency.get(term) ?? 0) + 1);
      }
    }
  }
  const ranked = candidates.map(candidate => ({
    ...candidate,
    score: candidate.matches.reduce((score, term) => score + (term.length - 1) / Math.sqrt(frequency.get(term)!), candidate.hintScore),
  })).sort((a, b) => b.score - a.score || a.chapter.order - b.chapter.order || a.offset - b.offset);
  const selected: typeof ranked = [];
  for (const candidate of ranked) {
    if (candidate.score < 2 || selected.length === 6) break;
    if (alreadyShown.some(text => text.includes(candidate.quote))) continue;
    if (selected.some(other => other.quote === candidate.quote ||
      (other.chapter.id === candidate.chapter.id && Math.abs(other.offset - candidate.offset) < 400))) continue;
    selected.push(candidate);
  }
  return selected.sort((a, b) => a.chapter.order - b.chapter.order || a.offset - b.offset);
}
