import { useEffect, useMemo, useRef, useState } from 'react';
import { Alert, Button, Card, Collapse, Empty, List, Modal, Progress, Select, Space, Tag, Typography } from 'antd';
import { useTranslation } from '@/i18n';
import { useProjectStore } from '@/stores/projectStore';
import { useProviderStore } from '@/stores/providerStore';
import { NarrativeRepository } from '@/services/novel/narrative-repository';
import {
  chapterImpactFingerprint, chapterImpactKey, collectManuscriptFindings, currentManuscriptFindingEvidence, manuscriptFingerprint, MANUSCRIPT_REVIEW_KEY,
  manuscriptFindingId, MANUSCRIPT_REVISIONS_KEY, ManuscriptReviewer, readManuscript, sameManuscriptExcerpt, type ChapterImpactReport,
  type ManuscriptExcerpt, type ManuscriptFinding, type ManuscriptProgress, type ManuscriptReview, type ManuscriptRevision,
} from '@/services/novel/manuscript-review';

const { Text } = Typography;
interface PanelProps {
  novelId: string;
  onLocate: (excerpt: ManuscriptExcerpt) => void;
}

function useEditorialTask(novelId: string) {
  const project = useProjectStore(s => s.projects.find(item => item.id === novelId));
  const manuscript = useMemo(() => readManuscript(project), [project]);
  const repo = useMemo(() => new NarrativeRepository(novelId), [novelId]);
  const reviewer = useMemo(() => new ManuscriptReviewer(novelId), [novelId]);
  const hasEndpoint = useProviderStore(s => !!s.getActiveEndpoint('llm'));
  const [progress, setProgress] = useState<ManuscriptProgress | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState('');
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);
  const current = () => readManuscript(useProjectStore.getState().projects.find(item => item.id === novelId));
  const run = async (task: (signal: AbortSignal, update: (progress: ManuscriptProgress) => void) => Promise<unknown>) => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setError('');
    setRunning(true);
    try {
      await task(controller.signal, next => {
        if (!controller.signal.aborted) setProgress(next);
      });
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : String(reason));
    } finally {
      if (active.current === controller && !controller.signal.aborted) {
        active.current = null;
        setRunning(false);
        setProgress(null);
      }
    }
  };
  const stop = () => {
    active.current?.abort();
    active.current = null;
    setRunning(false);
    setProgress(null);
  };
  return { manuscript, repo, reviewer, hasEndpoint, running, progress, error, setError, current, run, stop };
}

function useSavedReport<T>(repo: NarrativeRepository, key?: string) {
  const [, refresh] = useState(0);
  useEffect(() => {
    if (key) return repo.subscribe([key], () => refresh(value => value + 1));
  }, [repo, key]);
  return key ? repo.loadCustomData<T | null>(key, null) : null;
}

function ReviewProgress({ progress }: { progress: ManuscriptProgress | null }) {
  const { t } = useTranslation();
  if (!progress) return <Text role="status">{t('manuscriptReview.starting')}</Text>;
  const done = Math.min(progress.done + 1, progress.total);
  return <div role="status" className="manuscript-review__progress">
    <Text>{t('manuscriptReview.progress.' + progress.phase, { done, total: progress.total })}</Text>
    <Progress size="small" percent={Math.floor(progress.done * 100 / progress.total)} showInfo={false} />
  </div>;
}

function Evidence({ excerpt, onLocate }: { excerpt: ManuscriptExcerpt; onLocate?: PanelProps['onLocate'] }) {
  const { t } = useTranslation();
  const label = t('novel.chapterOrder', { order: excerpt.order + 1 }) + ' · ' + excerpt.title;
  return <div className="manuscript-review__evidence">
    {onLocate
      ? <Button type="link" size="small" className="manuscript-review__locate"
        aria-label={t('manuscriptReview.locate', { chapter: label })} onClick={() => onLocate(excerpt)}>{label}</Button>
      : <Text type="secondary">{label}</Text>}
    <blockquote className="manuscript-review__quote">{excerpt.quote}</blockquote>
  </div>;
}

const pagination = (count: number) => count > 6 ? { pageSize: 6, size: 'small' as const, showSizeChanger: false } : false;

export function ManuscriptReviewPanel({ novelId, onLocate }: PanelProps) {
  const { t } = useTranslation();
  const task = useEditorialTask(novelId);
  const { manuscript, repo, reviewer, running, hasEndpoint } = task;
  const report = useSavedReport<ManuscriptReview>(repo, MANUSCRIPT_REVIEW_KEY);
  const revisions = useSavedReport<Record<string, ManuscriptRevision>>(repo, MANUSCRIPT_REVISIONS_KEY);
  const [selectedFinding, setSelectedFinding] = useState<ManuscriptFinding>();
  const revision = selectedFinding && revisions?.[manuscriptFindingId(selectedFinding)];
  const fingerprint = manuscript && manuscriptFingerprint(manuscript);
  const revisionCurrent = !!revision && revision.fingerprint === fingerprint;
  const recheck = revision?.recheck?.fingerprint === fingerprint ? revision?.recheck : undefined;
  const isKept = (target: ManuscriptExcerpt) => revision?.kept?.some(item => sameManuscriptExcerpt(item.target, target));
  const remaining = recheck?.concerns.filter(item => !isKept(item.target)).length ?? 0;
  const kept = (recheck?.concerns.length ?? 0) - remaining;
  const approved = revision?.patches.filter(patch => patch.applied).length ?? 0;
  const chapterCount = manuscript?.chapters.filter(chapter => chapter.content.trim()).length ?? 0;
  const current = !!report && report.fingerprint === fingerprint;
  const canRegenerate = !!(revision && !revisionCurrent && manuscript && selectedFinding
    && currentManuscriptFindingEvidence(manuscript, selectedFinding));
  const resumable = current && !report?.finishedAt;
  const legacy = current && !!report?.finishedAt && !report.audits;
  const findings = useMemo(() => report ? collectManuscriptFindings(report) : [], [report]);
  const covered = report?.audits?.flatMap(audit => audit.covered) ?? [];
  const merged = report?.audits?.reduce((sum, audit) => sum + audit.merged, 0) ?? 0;
  const run = () => {
    const input = task.current();
    if (input) void task.run((signal, onProgress) => reviewer.review(input, { current: task.current, signal, onProgress }));
  };
  const revise = (recheck = false) => {
    const input = task.current();
    if (input && selectedFinding) void task.run((signal, onProgress) =>
      reviewer.reviseFinding(input, selectedFinding, { current: task.current, signal, onProgress }, recheck));
  };
  const apply = (index: number) => {
    const input = task.current();
    if (!input || !revision) return;
    task.setError('');
    try {
      reviewer.applyFindingPatch(input, revision, index, (chapterId, content) => {
        const store = useProjectStore.getState();
        const changes = { content, wordCount: content.length, status: 'revising' as const };
        if (store.getStoryNodes(novelId).some(node => node.id === chapterId)) {
          store.updateStoryNode(novelId, chapterId, changes);
        } else {
          store.updateChapter(novelId, chapterId, changes);
        }
      });
    } catch (reason) {
      task.setError(reason instanceof Error ? reason.message : String(reason));
    }
  };
  const chooseFinding = (finding: ManuscriptFinding) => {
    task.setError('');
    setSelectedFinding(finding);
  };
  const setKept = (target: ManuscriptExcerpt, keep: boolean) => {
    const input = task.current();
    if (!input || !revision) return;
    task.setError('');
    try {
      reviewer.setConcernKept(input, revision, target, keep);
    } catch (reason) {
      task.setError(reason instanceof Error ? reason.message : String(reason));
    }
  };

  return <section className="manuscript-review" data-testid="manuscript-review-panel">
    <div className="manuscript-review__actions">
      {running
        ? <Button size="small" onClick={task.stop}>{t('novel.stopGeneration')}</Button>
        : <Button type="primary" size="small" disabled={!chapterCount || !hasEndpoint} onClick={run}>
          {t(legacy ? 'manuscriptReview.auditSaved' : resumable ? 'manuscriptReview.resume' : current ? 'manuscriptReview.again' : 'manuscriptReview.run')}
        </Button>}
      <Text type="secondary">{t('manuscriptReview.scope', { count: chapterCount })}</Text>
      {!!Object.keys(revisions ?? {}).length && <Select value={selectedFinding && manuscriptFindingId(selectedFinding)}
        aria-label={t('manuscriptRevision.history')} placeholder={t('manuscriptRevision.history')}
        disabled={running} popupMatchSelectWidth={false}
        options={Object.entries(revisions ?? {}).map(([id, entry]) => ({ value: id, label: entry.finding.problem }))}
        onChange={id => { const entry = revisions?.[id]; if (entry) chooseFinding(entry.finding); }} />}
    </div>
    {running && <ReviewProgress progress={task.progress} />}
    {task.error && <Alert type="error" showIcon message={task.error} />}
    {!hasEndpoint && <Alert type="info" showIcon message={t('manuscriptReview.noEndpoint')} />}
    {report && !current && <Alert showIcon type="warning" message={t('manuscriptReview.stale')} />}
    {report && current && <Text type="secondary">{t(legacy ? 'manuscriptReview.awaitingAudit' : report.finishedAt ? 'manuscriptReview.complete' : 'manuscriptReview.partial', {
      count: report.finishedAt ? report.chapterCount : report.reading.length,
    })}</Text>}
    {current && report?.audits && (merged > 0 || covered.length > 0) &&
      <Text type="secondary" data-testid="manuscript-audit-summary">{t('manuscriptReview.auditSummary', { merged, covered: covered.length })}</Text>}
    {findings.length ? <List itemLayout="vertical" dataSource={findings} pagination={pagination(findings.length)}
      renderItem={finding => <List.Item>
        <Card size="small" data-testid="manuscript-finding">
          <div className="manuscript-review__card">
            <div>
              {finding.priority && <Tag color={finding.priority === 'important' ? 'orange' : undefined}>
                {t('manuscriptReview.priority.' + finding.priority)}
              </Tag>}
              <Tag>{t('manuscriptReview.topic.' + finding.topic)}</Tag>
            </div>
            <Text strong>{finding.problem}</Text>
            {finding.evidence.map((excerpt, index) => <Evidence key={index} excerpt={excerpt} onLocate={current ? onLocate : undefined} />)}
            <Text>{finding.suggestion}</Text>
            {(revisions?.[manuscriptFindingId(finding)] || (current && report?.finishedAt && finding.priority !== 'uncertain')) &&
              <div><Button size="small" disabled={running} onClick={() => chooseFinding(finding)}>
                {t(revisions?.[manuscriptFindingId(finding)] ? 'manuscriptRevision.open' : 'manuscriptRevision.action')}
              </Button></div>}
          </div>
        </Card>
      </List.Item>} />
      : !running && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
        description={t(report?.finishedAt ? 'manuscriptReview.clear' : chapterCount ? 'manuscriptReview.empty' : 'reader.noContent')} />}
    {covered.length > 0 && <Collapse size="small" data-testid="manuscript-covered-findings" items={[{
      key: 'covered', label: t('manuscriptReview.covered', { count: covered.length }),
      children: <List itemLayout="vertical" dataSource={covered} pagination={pagination(covered.length)}
        renderItem={finding => <List.Item>
          <div className="manuscript-review__card">
            <Text strong>{finding.problem}</Text>
            <Text>{finding.suggestion}</Text>
            {finding.evidence.map((excerpt, index) => <Evidence key={index} excerpt={excerpt} onLocate={current ? onLocate : undefined} />)}
          </div>
        </List.Item>} />,
    }]} />}
    <Modal open={!!selectedFinding} title={t('manuscriptRevision.title')} width={850} footer={null}
      closable={!running} maskClosable={!running} keyboard={!running}
      onCancel={() => { setSelectedFinding(undefined); task.setError(''); }}>
      <div className="manuscript-review" data-testid="manuscript-revision">
        <Text strong>{selectedFinding?.problem}</Text>
        <div className="manuscript-review__actions">
          {running ? <Button size="small" onClick={task.stop}>{t('novel.stopGeneration')}</Button> : <>
            {((current && !revision) || canRegenerate || remaining > 0) &&
              <Button size="small" type="primary" disabled={!hasEndpoint} onClick={() => revise()}>
                {t(remaining ? 'manuscriptRevision.followUp' : canRegenerate ? 'manuscriptRevision.regenerate' : 'manuscriptRevision.generate')}
              </Button>}
            {approved > 0 && <Button size="small" type="primary" disabled={!hasEndpoint} onClick={() => revise(true)}>
              {t('manuscriptRevision.recheck')}
            </Button>}
          </>}
        </div>
        {running && <ReviewProgress progress={task.progress} />}
        {task.error && <Alert type="error" showIcon message={task.error} />}
        {revision && !revisionCurrent && <Alert type="warning" showIcon
          message={t(canRegenerate || approved ? 'manuscriptRevision.stale' : 'manuscriptRevision.evidenceChanged')} />}
        {recheck && <>
          <Alert data-testid="manuscript-revision-result" showIcon
            type={remaining ? 'warning' : recheck.needsRecheck ? 'info' : 'success'}
            message={t(kept ? 'manuscriptRevision.reviewState' : remaining ? 'manuscriptRevision.remaining'
              : recheck.needsRecheck ? 'manuscriptRevision.savedAwaitingRecheck' : 'manuscriptRevision.clear', { count: remaining, kept })} />
          {!!recheck.concerns.length && <List dataSource={recheck.concerns} pagination={pagination(recheck.concerns.length)}
            rowKey={item => item.target.chapterId + ':' + item.target.start}
            renderItem={({ target, reason }) => <List.Item>
              <Card size="small" className="manuscript-review__patch" data-testid="manuscript-revision-concern">
                <div className="manuscript-review__card">
                  {isKept(target) && <div><Tag>{t('manuscriptRevision.kept')}</Tag></div>}
                  <Text>{reason}</Text>
                  <Evidence excerpt={target} onLocate={running ? undefined : excerpt => { setSelectedFinding(undefined); onLocate(excerpt); }} />
                  <div><Button size="small" disabled={running} onClick={() => setKept(target, !isKept(target))}>
                    {t(isKept(target) ? 'manuscriptRevision.reopen' : 'chapterImpact.keep')}
                  </Button></div>
                </div>
              </Card>
            </List.Item>} />}
        </>}
        {revision && (revision.patches.length ? <List dataSource={revision.patches.map((patch, index) => ({ patch, index }))}
          pagination={pagination(revision.patches.length)} rowKey="index"
          renderItem={({ patch, index }) => <List.Item>
            <Card size="small" data-testid="manuscript-revision-patch" className="manuscript-review__patch">
              <div className="manuscript-review__card">
                <Text>{patch.reason}</Text>
                <div className="story-plan__comparison">
                  <div><Text type="secondary">{t('chapterImpact.affected')}</Text><Evidence excerpt={patch.target} /></div>
                  <div><Text type="secondary">{t('chapterImpact.proposed')}</Text>
                    <div className="manuscript-review__quote">{patch.replacement ?? t('chapterImpact.manual')}</div></div>
                </div>
                <div>{patch.applied ? <Tag color="success">{t('chapterImpact.decision.applied')}</Tag>
                  : isKept(patch.target) ? <Tag>{t('manuscriptRevision.kept')}</Tag>
                  : revisionCurrent && patch.replacement && <Button size="small" disabled={running}
                    onClick={() => apply(index)}>{t('chapterImpact.apply')}</Button>}</div>
              </div>
            </Card>
          </List.Item>} /> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t('manuscriptRevision.noPatches')} />)}
      </div>
    </Modal>
  </section>;
}

export function ChapterImpactPanel({ novelId, onLocate }: PanelProps) {
  const { t } = useTranslation();
  const task = useEditorialTask(novelId);
  const { manuscript, repo, reviewer, running, hasEndpoint } = task;
  const [sourceId, setSourceId] = useState<string>();
  const [, refreshBaseline] = useState(0);
  const chapters = manuscript?.chapters ?? [];
  const lastWritten = chapters.filter(chapter => chapter.content.trim()).slice(-1)[0]?.order ?? -1;
  const choices = chapters.flatMap(chapter => {
    const baseline = chapter.order < lastWritten && repo.loadChapterEditBaseline(chapter.id, chapter.content);
    return baseline ? [{ chapter, baseline }] : [];
  });
  const selected = choices.find(choice => choice.chapter.id === sourceId) ?? choices[0];
  const selectedId = selected?.chapter.id;
  const report = useSavedReport<ChapterImpactReport>(repo, selectedId && chapterImpactKey(selectedId));
  const current = Boolean(report && manuscript && selected && report.fingerprint === chapterImpactFingerprint(
    manuscript, selected.chapter.id, selected.baseline,
  ));
  const pending = report?.findings.filter(finding => !finding.decision).length ?? 0;
  const applied = report?.findings.filter(finding => finding.decision === 'applied').length ?? 0;
  const recheck = report?.recheck;
  const recheckCurrent = Boolean(recheck && manuscript && recheck.fingerprint === manuscriptFingerprint(manuscript));
  const resolved = recheck?.results.filter(result => result.status === 'resolved').length ?? 0;
  const run = () => {
    const input = task.current();
    if (input && selected) void task.run((signal, onProgress) => reviewer.checkImpact(input, selected.chapter.id, selected.baseline,
      { current: task.current, signal, onProgress }));
  };
  const decide = (index: number, decision: 'kept' | 'applied') => {
    const input = task.current();
    if (!input || !report) return;
    task.setError('');
    try {
      reviewer.decideImpact(input, report, index, decision, (chapterId, content) => {
        useProjectStore.getState().updateStoryNode(novelId, chapterId, { content, wordCount: content.length, status: 'revising' });
      });
    } catch (reason) {
      task.setError(reason instanceof Error ? reason.message : String(reason));
    }
  };
  const runRecheck = () => {
    const input = task.current();
    if (input && report) void task.run((signal, onProgress) => reviewer.recheckImpact(input, report, {
      current: task.current, signal, onProgress,
    }));
  };
  const setBaseline = () => {
    const chapter = task.current()?.chapters.find(item => item.id === selectedId);
    if (!chapter) return;
    if (repo.saveCustomData('chapter-edit-baseline:' + chapter.id, chapter.content)) {
      task.setError('');
      refreshBaseline(value => value + 1);
    } else {
      task.setError(t('chapterImpact.baselineFailed'));
    }
  };

  return <section className="manuscript-review" data-testid="chapter-impact-panel">
    {choices.length ? <>
      <Select aria-label={t('chapterImpact.source')} value={selectedId} disabled={running}
        options={choices.map(({ chapter }) => ({ value: chapter.id, label: t('novel.chapterOrder', { order: chapter.order + 1 }) + ' · ' + chapter.title }))}
        onChange={id => { setSourceId(id); task.setError(''); }} />
      <div className="manuscript-review__actions">
        {running
          ? <Button size="small" onClick={task.stop}>{t('novel.stopGeneration')}</Button>
          : <>
            <Button type={applied ? 'default' : 'primary'} size="small" disabled={!hasEndpoint} onClick={run}>
              {t(report ? 'chapterImpact.again' : 'chapterImpact.run')}
            </Button>
            {applied > 0 && <Button type="primary" size="small" disabled={!hasEndpoint} onClick={runRecheck}>
              {t('chapterImpact.recheck')}
            </Button>}
          </>}
        {current && !running && pending === 0 &&
          <Button size="small" onClick={setBaseline}>{t('chapterImpact.newBaseline')}</Button>}
      </div>
    </> : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t('chapterImpact.empty')} />}
    {running && <ReviewProgress progress={task.progress} />}
    {task.error && <Alert type="error" showIcon message={task.error} />}
    {choices.length > 0 && !hasEndpoint && <Alert type="info" showIcon message={t('manuscriptReview.noEndpoint')} />}
    {report && !current && <Alert type="warning" showIcon message={t('chapterImpact.stale')} />}
    {report && current && <Text type="secondary">{t('chapterImpact.summary', { chapters: report.checkedChapters, pending })}</Text>}
    {recheckCurrent && recheck && <Text data-testid="chapter-impact-recheck-summary">
      {t('chapterImpact.recheckSummary', { resolved, pending: recheck.results.length - resolved })}
    </Text>}
    {report && !report.findings.length && current && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t('chapterImpact.clear')} />}
    {report?.findings.length ? <List itemLayout="vertical" dataSource={report.findings} pagination={pagination(report.findings.length)}
      renderItem={finding => {
        const index = report.findings.indexOf(finding);
        const result = recheckCurrent ? recheck?.results.find(item => item.index === index) : undefined;
        return <List.Item>
        <Card size="small" data-testid="chapter-impact-finding">
          <div className="manuscript-review__card">
            {finding.decision && <div><Tag color={finding.decision === 'applied' ? 'success' : undefined}>
              {t(result ? 'chapterImpact.rechecked.' + result.status : 'chapterImpact.decision.' + finding.decision)}
            </Tag></div>}
            <Text strong>{finding.problem}</Text>
            <div className="story-plan__comparison">
              <div><Text type="secondary">{t('chapterImpact.before')}</Text>
                {finding.prior ? <Evidence excerpt={finding.prior} /> : <p>{t('chapterImpact.added')}</p>}</div>
              <div><Text type="secondary">{t('chapterImpact.after')}</Text>
                {finding.changed ? <Evidence excerpt={finding.changed} onLocate={current ? onLocate : undefined} /> : <p>{t('chapterImpact.removed')}</p>}</div>
            </div>
            <div className="story-plan__comparison">
              <div><Text type="secondary">{t('chapterImpact.affected')}</Text>
                <Evidence excerpt={finding.target} onLocate={current && !finding.decision ? onLocate : undefined} /></div>
              <div><Text type="secondary">{t('chapterImpact.proposed')}</Text>
                <div className="manuscript-review__quote">{finding.replacement ?? t('chapterImpact.manual')}</div></div>
            </div>
            {result && <div className="manuscript-review__card" data-testid="chapter-impact-recheck-result">
              <Text>{result.reason}</Text>
              {result.evidence.map((excerpt, at) => <Evidence key={at} excerpt={excerpt} onLocate={onLocate} />)}
            </div>}
            {current && !finding.decision && <Space wrap>
              {finding.replacement !== null && <Button size="small" type="primary" disabled={running}
                onClick={() => decide(index, 'applied')}>{t('chapterImpact.apply')}</Button>}
              <Button size="small" disabled={running} onClick={() => decide(index, 'kept')}>{t('chapterImpact.keep')}</Button>
            </Space>}
          </div>
        </Card>
      </List.Item>;
      }} /> : null}
  </section>;
}
