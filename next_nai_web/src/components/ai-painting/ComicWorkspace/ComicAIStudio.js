'use client';

import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Accordion, AccordionDetails, AccordionSummary, Alert, Box, Button, Chip, LinearProgress, MenuItem, Stack, TextField, Typography } from '@mui/material';
import { ExpandMore, PlayArrow, Replay, Stop } from '@mui/icons-material';
import apiClient from '@/utils/ApiClient';
import { createClientId } from '../../../utils/browserCapabilities.mjs';
import { fetchUrlAsBlob } from '@/utils/mediaAssets';
import { useGeneration } from '../Generation/GenerationContext';
import ComicAIPlanEditor from './ComicAIPlanEditor';
import { buildComicAIParams, comicAISectionFingerprint, positionComicAIControls, validateComicAIPlan } from './comicAI.mjs';
import { replaceNativeComicText } from './comicNativeLettering.mjs';
import ComicTextReview from './ComicTextReview';
import { comicTextEdits, sameComicTextBounds } from './comicTextEdits.mjs';
import { applyComicPanelLettering, comicTextReviewTargets, updateComicTextReview } from './comicPanelLettering.mjs';

const terminal = new Set(['completed', 'failed', 'cancelled']);

/** 将生成或本地处理的图片永久嵌入漫画项目，避免刷新后临时地址失效。 */
async function readAIImage(source) {
  const blob = source instanceof Blob ? source : await fetchUrlAsBlob(source);
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result); reader.onerror = () => reject(reader.error); reader.readAsDataURL(blob);
  });
  const image = new Image(); image.src = dataUrl; await image.decode();
  return { dataUrl, width: image.naturalWidth, height: image.naturalHeight };
}

/**
 * 当前画布页的 AI 生图：编辑分镜参数、逐区生图，并在用户核对后替换识别到的文字。
 * 分镜由漫画项目助手写入；编排、重新编排和绘制入口在侧栏顶部的当前页操作栏。
 */
export default function ComicAIStudio({ open, actionContainer, page, language, compact = false, plannerBusy, isCurrentVersion, imageModels, selectedControl, generationBusy, getPage, onUpdatePage, onApplyResult, onBusyChange, onOpenResults, onProduce }) {
  const projectManaged = Boolean(page.projectPageId);
  const { generate, isGenerating } = useGeneration();
  const [input, setInput] = useState({});
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const flight = useRef(null);
  const pageId = page.id;
  const workflow = page.aiWorkflow;
  const w = (zh, en) => language === 'zh' ? zh : en;
  const busy = Boolean(progress);
  const actionsBusy = busy || generationBusy || isGenerating || plannerBusy;
  const imageModel = imageModels.find(({ value }) => value === input.imageModel)?.value || imageModels[0]?.value || '';
  const availableSections = workflow?.plan?.sections.filter(({ id }) => !workflow.sections[id]?.originalImage) || [];
  const resultsRef = useRef(null);
  const [showResults, setShowResults] = useState(false);

  useEffect(() => {
    if (!showResults || !open) return;
    resultsRef.current?.scrollIntoView({ block: 'start' });
    setShowResults(false);
  }, [open, showResults]);

  useEffect(() => {
    setInput(getPage(pageId)?.aiDraft || {});
    setError('');
  }, [getPage, pageId]);

  useEffect(() => () => flight.current?.cancel.abort(), []);

  function editInput(changes) {
    const next = { ...input, ...changes };
    setInput(next);
    void onUpdatePage(pageId, (current) => ({ ...current, aiDraft: next }), { draftOnly: true })
      .catch(() => setError(w('无法保存图像模型选择。', 'Could not save the image model choice.')));
  }

  async function run(mode, sectionId, panelTarget) {
    if (flight.current || actionsBusy) return;
    const startingPage = getPage(pageId);
    if (!startingPage) return;
    const cancel = new AbortController();
    flight.current = { cancel };
    // 三个开源端共用原生推理 API；组件卸载或用户停止时取消本次 OCR。
    async function runLocal(body) {
      const path = '/local/inference/jobs';
      let task = await apiClient.request(path, { method: 'POST', body: { model_id: 'comic-lettering', device: 'cpu', ...body } });
      while (!terminal.has(task.status)) {
        if (cancel.signal.aborted) {
          await apiClient.request(path + '/' + task.id + '/cancel', { method: 'POST' });
          cancel.signal.throwIfAborted();
        }
        await new Promise(resolve => setTimeout(resolve, 800));
        task = await apiClient.request(path + '/' + task.id);
      }
      if (task.status !== 'completed') throw new Error(task.error?.message || task.error?.code || task.status);
      return task.result;
    }
    onBusyChange(true); setError('');
    let generatingSection = null;
    const sectionState = (id, update) => onUpdatePage(pageId, current => updateComicTextReview(current, panelTarget || { id }, update));
    try {
      const workflow = startingPage.aiWorkflow;
      const plan = positionComicAIControls(startingPage, validateComicAIPlan(workflow.plan,
        { model: imageModel, forGeneration: false }));
      const sections = plan.sections.filter((section) => sectionId === undefined || section.id === sectionId)
        .sort((left, right) => left.id - right.id);
      for (const section of sections) {
        if (cancel.signal.aborted) break;
        setProgress(w(`正在处理第 ${section.id + 1} 区…`, `Preparing section ${section.id + 1}…`));
        const dialogues = panelTarget ? section.dialogues.filter(line => line.panelId === panelTarget.panelId) : section.dialogues;
        let state = panelTarget?.state || workflow.sections[section.id];
        if (mode === 'generate' && (state?.originalImage || state?.generationFailedWithoutImage || state?.status === 'generating')) continue;
        const generating = mode === 'generate' || mode === 'regenerate';
        if (generating) {
          generatingSection = section.id;
          if (!imageModel) throw new Error(w('当前账号无法使用 V5 漫画生图。', 'V5 comic generation is unavailable for this account.'));
          const params = buildComicAIParams(section, { characters: plan.characters, model: imageModel });
          const fingerprint = comicAISectionFingerprint(startingPage, section.id);
          const taskId = createClientId();
          await sectionState(section.id, (previous) => ({ ...previous, status: 'generating', error: null }));
          if (cancel.signal.aborted) {
            await sectionState(section.id, () => ({ ...state, status: state?.status || 'cancelled' }));
            break;
          }
          const generated = await generate(params, { comicProjectId: startingPage.projectId });
          if (!generated) throw new Error(w('生图未返回图片，请检查生成记录。', 'No image was returned. Check generation results.'));
          const blob = generated.cachedBlob || await fetchUrlAsBlob(generated.downloadSrc || generated.originalSrc || generated.src);
          const originalImage = await readAIImage(blob);
          // 停止按钮不会丢弃已受理的生成结果。先落盘，用户稍后仍可应用。
          state = { params, taskId, fingerprint, originalImage,
            pending: true, status: 'pending' };
          await sectionState(section.id, () => state);
        }
        if (cancel.signal.aborted) break;
        const image = state.originalImage;
        const options = { action: 'comic-lettering', image: image.dataUrl,
          reading_direction: workflow.sourceInput.readingDirection, language: workflow.sourceInput.language };
        if (mode === 'ocr' || generating) {
          setProgress(w('正在准备本机 OCR…', 'Preparing local OCR…'));
          let ocr = state.ocr;
          let ocrError = '';
          try {
            const detected = await runLocal({ ...options, dialogues: [], assignments: {} });
            ocr = { backend: 'native', lines: detected.blocks.map(({ id, ocrText, bounds, direction, confidence }) =>
              ({ id, text: ocrText, bounds, direction, confidence })) };
          } catch (cause) {
            if (cancel.signal.aborted) break;
            ocrError = cause.message;
          }
          if (ocr && !ocrError) {
            const previousEdits = comicTextEdits(state, dialogues);
            const assignments = Object.fromEntries(ocr.lines.flatMap(({ id, bounds }) => {
              const previous = previousEdits.find(({ line }) => sameComicTextBounds(line.bounds, bounds));
              return previous?.selected !== undefined ? [[id, previous.selected]] : [];
            }));
            state = { ...state, assignments };
          }
          state = { ...state, ocr, ocrError };
          await sectionState(section.id, () => state);
          if (mode === 'ocr') continue;
        }
        if (cancel.signal.aborted) break;
        if (mode === 'replace') {
          setProgress(w('正在替换核对过的文字…', 'Replacing reviewed text…'));
          const lettering = await replaceNativeComicText(state, dialogues, options, runLocal, readAIImage, cancel.signal);
          if (cancel.signal.aborted) break;
          if (!state.pending && !state.result?.blocks.some((block) => block.applied)
            && !lettering.result.blocks.some((block) => block.applied)) {
            await sectionState(section.id, () => ({ ...state, ...lettering }));
            continue;
          }
          state = { ...state, ...lettering, pending: true, status: 'pending' };
          await sectionState(section.id, () => state);
        }
        const result = state.result?.ocrReplacement ? state.result : null;
        if (panelTarget) {
          await onUpdatePage(pageId, current => {
            const next = applyComicPanelLettering(current, panelTarget, result ? state.cleanedImage : image, result);
            return updateComicTextReview(next, panelTarget, previous => ({ ...previous, error: null, pending: false, status: 'completed' }));
          }, { record: true });
          continue;
        }
        const applied = await onApplyResult({ pageId, sectionId: section.id, image: result ? state.cleanedImage : image,
          originalImage: image, result, taskId: state.taskId,
          expectedFingerprint: state.appliedFingerprint || state.fingerprint, force: mode === 'apply' });
        await sectionState(section.id, (previous) => ({ ...previous, error: null, pending: !applied.applied,
          status: applied.applied ? 'completed' : 'pending', appliedFingerprint: applied.fingerprint || previous.appliedFingerprint }));
      }
    } catch (cause) {
      if (cancel.signal.aborted && mode === 'replace') return;
      if (!cancel.signal.aborted || generatingSection !== null) setError(cause.message);
      if (generatingSection !== null) {
        try {
          await sectionState(generatingSection, (state) => ({ ...state, status: 'failed',
            generationFailedWithoutImage: state?.status === 'generating' && !state.originalImage }));
        } catch {
          setError(w('无法保存漫画任务。请在生成记录中查看已返回图片。', 'Could not save the comic task. Check generation results for images.'));
        }
      }
    } finally {
      flight.current = null; setProgress(''); onBusyChange(false);
    }
  }

  function editReplacement(target, id, choice) {
    void onUpdatePage(pageId, (current) => {
      const next = updateComicTextReview(current, target, state => ({ ...state, assignments: { ...state.assignments, [id]: choice } }));
      return projectManaged ? { ...next, projectEdited: true } : next;
    }).catch(() => setError(w('无法保存文字修改。', 'Could not save the text edit.')));
  }

  function savePlan(plan) {
    void onUpdatePage(pageId, (current) => ({
      ...current, ...(projectManaged && { projectEdited: true, projectPlanRevision: (current.projectPlanRevision || current.projectDrawing?.revision || 1) + 1 }), aiWorkflow: { ...current.aiWorkflow, plan: positionComicAIControls(current, plan) },
    })).catch(() => setError(w('无法保存分镜。', 'Could not save the plan.')));
  }

  const statusText = { generating: w('生图中', 'Generating'), completed: w('已完成', 'Complete'), pending: w('待应用', 'Pending'), failed: w('失败，可重试', 'Failed; retry available'), cancelled: w('已停止', 'Stopped') };
  const generatedSections = workflow?.plan?.sections.filter(({ id }) => workflow.sections[id]?.originalImage) || [];
  const reviewTargets = comicTextReviewTargets(page);
  const failedSections = availableSections.filter(({ id }) => workflow.sections[id]?.generationFailedWithoutImage || workflow.sections[id]?.status === 'generating');
  const newSections = availableSections.filter((section) => !failedSections.includes(section));
  const canvasActions = actionContainer && createPortal(<>
    {busy && <Button size="small" startIcon={<Stop />} color="warning" onClick={() => {
      flight.current?.cancel.abort();
      setProgress(w('正在停止后续步骤…', 'Stopping subsequent steps…'));
    }}>{w('停止后续步骤', 'Stop subsequent steps')}</Button>}
    {projectManaged && isCurrentVersion && workflow?.plan && <Button size="small" variant="contained" startIcon={<PlayArrow />} disabled={actionsBusy || !imageModel}
      onClick={() => onProduce(page.projectId, page.projectPageId, imageModel)}>{w('绘制漫画', 'Draw comic')}</Button>}
    {!projectManaged && newSections.length > 0 && !busy && <Button size="small" variant="contained" startIcon={<PlayArrow />}
      disabled={actionsBusy || !imageModel} onClick={() => run('generate')}>
      {newSections.length > 1 ? w('按顺序生成全部', 'Generate all in order') : w('生成漫画', 'Generate comic')}
    </Button>}
    {!projectManaged && !busy && [...generatedSections, ...failedSections].map(({ id }) => {
      const generated = Boolean(workflow.sections[id].originalImage);
      const multiple = workflow.plan.sections.length > 1;
      return <Button key={id} size="small" variant={newSections.length ? 'text' : 'outlined'} startIcon={<Replay />}
        title={w('生图会消耗额度', 'Image generation uses credits')} disabled={actionsBusy || !imageModel}
        onClick={() => run('regenerate', id)}>
        {generated ? (multiple ? w(`重新生成第 ${id + 1} 区`, `Regenerate section ${id + 1}`) : w('重新生成', 'Regenerate'))
          : (multiple ? w(`重试第 ${id + 1} 区`, `Retry section ${id + 1}`) : w('重试生成', 'Retry generation'))}
      </Button>;
    })}
    {reviewTargets.some(target => target.state.originalImage) && <Button size="small" onClick={() => { onOpenResults(); setShowResults(true); }}>{w('核对文字', 'Review text')}</Button>}
  </>, actionContainer);

  // 收起侧栏时保留正在运行的工作流，卸载自动伸缩的输入框。
  return <>{canvasActions}{open && <Box data-testid="comic-ai-dock" sx={{ p: compact ? 0 : 1.5, display: compact ? 'flex' : 'block', flexDirection: 'column', height: compact ? '100%' : 'auto', minHeight: 0 }}>
      <Stack spacing={1.5} sx={{ flex: compact ? 1 : undefined, minHeight: 0, overflowY: compact ? 'auto' : 'visible', p: compact ? 1 : 0 }}>
        {error && <Alert severity="error" onClose={() => setError('')}>{error}</Alert>}
        {busy && <Box role="status"><Typography variant="body2">{progress}</Typography><LinearProgress sx={{ mt: 0.75 }} /></Box>}
        <Typography variant="body2" fontWeight={700} noWrap>{page.title || w('当前画布页', 'Current canvas page')}</Typography>
        {!workflow?.plan && <Typography variant="body2" color="text.secondary">{page.projectId
          ? w('本页还没有分镜，用上方的当前页操作开始编排。', 'This page has no script yet. Use the page actions above to start.')
          : w('独立画布没有分镜。新建漫画项目后可由助手编排。', 'Independent canvases have no script. Create a comic project to plan with the assistant.')}</Typography>}
        {workflow?.plan && <TextField select size="small" fullWidth label={w('图像模型', 'Image model')} value={imageModel} disabled={actionsBusy || !imageModels.length}
          onChange={(event) => editInput({ imageModel: event.target.value })}>
          {imageModels.length ? imageModels.map(({ value, label }) => <MenuItem key={value} value={value}>{label}</MenuItem>)
            : <MenuItem value="">{w('当前账号无可用模型', 'No models available for this account')}</MenuItem>}
        </TextField>}
        {workflow?.plan && selectedControl && <ComicAIPlanEditor plan={workflow.plan} selectedControl={selectedControl} selectedOnly language={language} disabled={actionsBusy}
          onChange={savePlan} />}
        {reviewTargets.length > 0 && <Stack ref={resultsRef} spacing={1.25}>
        {reviewTargets.map(target => {
          const { state } = target;
          const panelTarget = target.unitKey ? target : undefined;
          const title = panelTarget ? w(`第 ${target.id + 1} 区 · 分镜 ${target.number}`, `Section ${target.id + 1} · Panel ${target.number}`)
            : w(`第 ${target.id + 1} 区`, `Section ${target.id + 1}`);
          const interrupted = !busy && state.status === 'generating';
          return <Box key={target.unitKey ?? target.id} sx={{ pt: 1.25, borderTop: 1, borderColor: 'divider', minWidth: 0 }}>
            <Stack spacing={1.5}>
              <Stack direction="row" gap={1} alignItems="center"><Typography fontWeight={600}>{title}</Typography><Chip size="small" label={interrupted ? w('上次任务中断', 'Previous task interrupted') : statusText[state.status] || state.status} /></Stack>
              {interrupted && <Alert severity="warning">{w('刷新中断了任务。请先检查画廊是否已有结果；重新生图会再次消耗额度。', 'The task was interrupted by a reload. Check the gallery before regenerating, which incurs another generation charge.')}</Alert>}
              {state.generationFailedWithoutImage && <Alert severity="warning">{state.originalImage
                ? w('本次原图未返回，原有结果已保留。请先检查画廊是否已有新结果；重试会重新生图并消耗额度。', 'The new original image was not returned; the previous result is retained. Check the gallery for a new result first; retrying generates again and uses credits.')
                : w('本次原图未返回。请先检查画廊是否已有结果；重试会重新生图并消耗额度。', 'The original image for this request was not returned. Check the gallery for a result first; retrying starts a new generation and uses credits.')}</Alert>}
              {state.originalImage && <ComicTextReview state={state} dialogues={target.dialogues} language={language} disabled={actionsBusy}
                onEdit={(id, choice) => editReplacement(target, id, choice)}
                onRecognize={() => run('ocr', target.id, panelTarget)} onApply={() => run('replace', target.id, panelTarget)}
                onApplyPending={() => run('apply', target.id, panelTarget)} />}
            </Stack>
          </Box>;
        })}</Stack>}
        {workflow?.plan && <Accordion disableGutters elevation={0} sx={{ bgcolor: 'transparent', borderTop: 1, borderColor: 'divider', '&:before': { display: 'none' } }}>
          <AccordionSummary expandIcon={<ExpandMore />} sx={{ px: 0 }}><Typography variant="body2" fontWeight={700}>{w('分镜参数', 'Panel parameters')}</Typography></AccordionSummary>
          <AccordionDetails sx={{ px: 0 }}><ComicAIPlanEditor plan={workflow.plan} onChange={savePlan} referenceSections={workflow.sourceInput.sections} language={language} disabled={actionsBusy} /></AccordionDetails>
        </Accordion>}
      </Stack>
  </Box>}</>;
}
