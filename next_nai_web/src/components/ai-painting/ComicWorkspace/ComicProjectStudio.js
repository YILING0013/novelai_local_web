'use client';

import { createClientId } from '../../../utils/browserCapabilities.mjs';
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Alert, Box, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, LinearProgress, MenuItem, Stack, TextField, Tooltip, Typography } from '@mui/material';
import { AutoAwesome, BrushOutlined, ChevronLeft, ChevronRight, Close, PlayArrow, Send, Stop } from '@mui/icons-material';
import { useGeneration } from '../Generation/GenerationContext';
import { comicCanvasStatus, getComicDrawingUnits, hasComicArtwork, materializeComicFrames, requiresWholeComicPage, runComicProjectPage } from './comicProjectDrawing.mjs';
import { ComicPromptText } from './ComicPrompt';
import ComicProjectBoard from './ComicProjectBoard';
import { buildComicAISections, positionComicAIControls } from './comicAI.mjs';
import { addComicProjectMessage, chatWithComicProject, comicProjectProgress, createComicProject, planComicChapterPages, planNewComicProject, scriptComicProjectPage } from './comicProjectPlanner.mjs';

/** 画面引用的角色参考由逐格派单按实际可见主体筛选。
 * @param {object} project 当前作品，带角色卡和参考开关。
 * @returns {Array} 已启用的角色参考。
 */
function enabledReferences(project) {
  return project.characters.filter((card) => card.reference?.enabled)
    .map((card) => ({ characterId: card.id, type: 'character', data: card.reference.src.split(',')[1] }));
}

/**
 * 漫画项目助手：用对话立项、修改设定和规划，并把单页分镜写入画布页。
 * 项目看板通过 boardContainer 显示在画布区域；当前页操作栏通过 pageBarContainer 显示在侧栏标签上方，切到「本页」也能看到。
 * 所有文字模型任务都在这里排队执行，同一时间只运行一个，可随时停止。
 * @param {object} props 项目列表与保存回调、当前页及切换回调、文字模型客户端、画布页读写回调及两个显示容器。
 * @returns {React.ReactElement} 助手面板、当前页操作栏与项目看板。
 */
const ComicProjectStudio = forwardRef(function ComicProjectStudio({ open, language, client, llmSettings, providerHint, providerIssue, onProviderSettings, imageModels, projects, activeProjectId, creating, onCancelCreate,
  boardContainer, pageBarContainer, focusedPageId, onFocusPage, onDrawFrames, onShowCanvas, onAssignCanvas, currentEditorPage, savedPages, updateEditorPage, generationBusy,
  onSelectProject, onSaveProject, getEditorPage, createEditorPage, saveEditorPage, onOpenEditorPage, onBusyChange }, ref) {
  const w = (zh, en) => language === 'zh' ? zh : en;
  // 新建项目时助手暂时脱离当前项目，输入框直接用于立项；当前画布不受影响。
  const project = creating ? null : projects.find((item) => item.id === activeProjectId) || null;
  const { generate } = useGeneration();
  const [production, setProduction] = useState(null);
  const [drafts, setDrafts] = useState({});
  const draftKey = project?.id || '';
  const draft = drafts[draftKey] || '';
  const setDraft = (value) => setDrafts((previous) => ({ ...previous, [draftKey]: value }));
  const [progress, setProgress] = useState('');
  const [error, setError] = useState('');
  const flight = useRef(null);
  const messagesEnd = useRef(null);
  const input = useRef(null);
  const running = Boolean(progress);
  const disabled = running || generationBusy;
  const status = project ? comicProjectProgress(project) : null;

  useEffect(() => () => flight.current?.abort(), []);
  useEffect(() => { messagesEnd.current?.scrollIntoView({ block: 'end' }); }, [project?.messages.length, progress, open]);
  useEffect(() => { if (creating && open) input.current?.focus(); }, [creating, open]);

  async function run(label, task) {
    if (flight.current || generationBusy) return;
    const cancel = new AbortController();
    flight.current = cancel;
    setProgress(label); setError(''); onBusyChange(true);
    try {
      if (project && navigator.locks) {
        await navigator.locks.request('comic-story:' + project.id, { ifAvailable: true }, (lock) => {
          if (!lock) throw new Error(w('另一个标签页正在制作这个项目。', 'This project is active in another tab.'));
          return task(cancel.signal);
        });
      } else await task(cancel.signal);
    } catch (cause) {
      if (!cancel.signal.aborted) setError(cause.message);
    } finally {
      flight.current = null; setProgress(''); onBusyChange(false);
    }
  }

  // 每一步都先保存再继续，停止或出错时已经完成的规划不会丢失。
  async function save(next) {
    await onSaveProject(next);
    return next;
  }

  async function scriptPage(current, pageId, { canvasId, instruction = '', openCanvas = true }, signal) {
    const page = comicProjectProgress(current).pages.find((item) => item.id === pageId);
    if (!page) throw new Error(w('页面不存在', 'Page not found'));
    setProgress(w(`正在编排第 ${page.number} 页分镜…`, `Scripting page ${page.number}…`));
    const previousPage = getEditorPage(page.comicPageId);
    const prior = previousPage?.projectId === current.id ? previousPage : null;
    const chosen = canvasId && getEditorPage(canvasId);
    if (canvasId && chosen?.projectId !== current.id) throw new Error(w('请从当前项目选择画布。', 'Choose a canvas from this project.'));
    const spread = page.layout === 'spread';
    if (spread && chosen && chosen.layout !== 'landscape') throw new Error(w('跨页通景需要横向单画布。', 'A spread needs one landscape canvas.'));
    const sheet = chosen || prior || createEditorPage(spread ? 'landscape' : 'portrait');
    const { aiWorkflow, aiDraft, projectDrawing, storageRevision, order, frameTarget, ...original } = sheet;
    // 重编排保留成稿及后来加的手绘图层，编排输入中剥离 AI 生成的图层及占用画框的旧图。
    const layers = original.layers.filter((layer) => !layer.comicAIRole && !layer.comicAITaskId);
    const layerIds = new Set(layers.map((layer) => layer.id));
    const manual = (item) => !item.comicAIRole && layerIds.has(item.layerId);
    const priorImages = new Set(Object.values(projectDrawing?.units || {}).map((unit) => unit.originalImage?.dataUrl).filter(Boolean));
    const previousFrame = (id) => aiWorkflow?.referenceSnapshot?.panels.find((item) => item.id === id);
    const reference = { ...original, layers, panels: original.panels.filter(manual).map((panel) => priorImages.has(panel.image?.dataUrl) || panel.image?.comicTextTaskId
      ? { ...panel, image: previousFrame(panel.id)?.image || null } : panel), strokes: original.strokes.filter(manual), elements: original.elements.filter(manual) };
    if (!reference.panels.length && aiWorkflow?.referenceSnapshot) reference.panels = aiWorkflow.referenceSnapshot.panels;
    // 同一页重编排可重新设计自由版式；保留用户已绑定的画框和后来修改的实际几何。
    if (prior && !chosen && !prior.projectFixedFrame && aiWorkflow?.referenceSnapshot) {
      const oldLayout = materializeComicFrames(aiWorkflow.referenceSnapshot, aiWorkflow.plan, aiWorkflow.sourceInput.sections);
      if (oldLayout.panels.length === reference.panels.length && oldLayout.panels.every((before, index) =>
        before.id === reference.panels[index].id && JSON.stringify(before.points) === JSON.stringify(reference.panels[index].points))) {
        reference.panels = aiWorkflow.referenceSnapshot.panels;
      }
    }
    const fixed = Boolean(chosen || sheet.projectFixedFrame || page.layout === 'splash' || spread);
    const sections = buildComicAISections(reference, current.readingDirection, { respectSingleFrame: fixed });
    const imageModel = imageModels.find(({ value }) => value === current.imageModel)?.value || imageModels[0]?.value || 'nai-diffusion-5-full';
    const { plan, summary } = await scriptComicProjectPage(client, current, pageId, sections, { imageModel, instruction, signal });
    signal.throwIfAborted();
    // 本页自己的画布（或尚未指定页面的画布）直接在原画布上编排；已有成稿或属于其他页的画布才另存新稿，旧稿仍可打开。
    const ownCanvas = !sheet.projectPageId || sheet.projectPageId === pageId;
    const copy = hasComicArtwork(sheet) || !ownCanvas;
    const id = copy ? createClientId() : sheet.id;
    const framed = materializeComicFrames(reference, plan, sections);
    const nextPage = { ...framed, id, projectSpread: spread, projectFixedFrame: fixed, title: page.title || chosen?.title || prior?.title || `${current.title} · P${page.number}`,
      projectId: current.id, projectPageId: pageId, projectPlanRevision: 1, readingDirection: current.readingDirection,
      aiDraft: { ...aiDraft, imageModel }, aiWorkflow: { version: 1, id: createClientId(), referenceSnapshot: reference,
        plan: positionComicAIControls(framed, plan), sections: {}, sourceInput: { inputType: current.inputType, text: current.source,
          characters: '', style: current.visualStyle, language: current.language, readingDirection: current.readingDirection, sections } } };
    const next = { ...current, updatedAt: Date.now(), currentPageId: pageId, pages: current.pages.map((entry) => entry.id === pageId
      ? { ...entry, comicPageId: id, versions: prior && prior.id !== id ? [...(entry.versions || []), prior.id] : entry.versions || [],
        scriptedFramePreference: page.framePreference || 'auto', scriptSummary: summary, printedLines: plan.sections.flatMap((section) => section.dialogues.map((line) => line.text)), status: 'scripted' } : entry) };
    await saveEditorPage(nextPage, next, openCanvas);
    return next;
  }

  function chooseProduction(projectId, pageId, model) {
    const target = projects.find((item) => item.id === projectId);
    if (!target) return;
    const entry = target.pages.find((item) => item.id === pageId);
    if (!entry) return;
    onSelectProject(projectId);
    const sheet = getEditorPage(entry.comicPageId);
    const drawing = sheet?.projectDrawing;
    setProduction({ projectId, pageId, model: model || target.imageModel || imageModels[0]?.value,
      scope: 'page', mode: requiresWholeComicPage(sheet) ? 'whole' : drawing?.mode || (sheet?.projectFixedFrame && entry.layout === 'standard' ? 'panels' : target.drawingMode || 'whole') });
  }

  async function drawPages(options, signal) {
    let current = projects.find((item) => item.id === options.projectId);
    const start = current.pages.find((item) => item.id === options.pageId);
    const chapters = current.chapters.slice(current.chapters.findIndex((item) => item.id === start.chapterId));
    for (const chapter of options.scope === 'book' ? chapters : chapters.slice(0, 1)) {
      if (!current.pages.some((page) => page.chapterId === chapter.id)) current = await save(await planComicChapterPages(client, current, chapter.id, { signal }));
      const list = comicProjectProgress(current).pages.filter((entry) => entry.chapterId === chapter.id);
      const pending = chapter.id === start.chapterId ? list.slice(list.findIndex((entry) => entry.id === start.id)) : list;
      for (const entry of options.scope === 'page' ? pending.slice(0, 1) : pending) {
        signal.throwIfAborted();
        if (entry.status === 'generated' && options.scope !== 'page') continue;
        if (!getEditorPage(entry.comicPageId)?.aiWorkflow?.plan) {
          if (!llmSettings) throw new Error(w('请先在 Provider 设置中配置并解锁编排服务。', 'Configure and unlock a planning Provider first.'));
          current = await scriptPage(current, entry.id, { openCanvas: false }, signal);
        }
        const linked = current.pages.find((item) => item.id === entry.id);
        const sheet = getEditorPage(linked.comicPageId);
        const refs = enabledReferences(current);
        const args = { page: sheet, plan: sheet.aiWorkflow.plan, mode: options.mode, imageModel: options.model, referenceImages: refs };
        const units = getComicDrawingUnits({ ...args, savedOnly: options.apply || options.recover });
        if (!options.apply && !options.recover && units.some((unit) => !imageModels.some((choice) => choice.value === unit.params.model))) throw new Error(w('当前账号不能使用此绘图模型。', 'This image model is unavailable.'));
        const result = await runComicProjectPage({ ...args, pageId: sheet.id, revision: (options.apply || options.recover ? sheet.projectDrawing?.revision : sheet.projectPlanRevision) ?? sheet.projectDrawing?.revision ?? 1,
          allowRedraw: options.redraw === true, applyPending: options.apply === true, recoverOnly: options.recover === true, generate, getPage: getEditorPage, onUpdatePage: updateEditorPage, signal,
          readingDirection: current.readingDirection, language: current.language,
          onProgress: ({ completed, total }) => setProgress(w(`绘制第 ${entry.number} 页 · ${completed}/${total}`, `Drawing page ${entry.number} · ${completed}/${total}`)) });
        if (result.status !== 'completed') {
          if (!signal.aborted) throw new Error(w('该页有待核对的原单或原图，请在绘制窗口继续处理。', 'Review the pending request or saved image in the drawing dialog.'));
          return;
        }
        current = await save({ ...current, currentPageId: entry.id, drawingMode: options.mode, pages: current.pages.map((item) => item.id === entry.id ? { ...item, status: 'generated' } : item) });
        if (options.scope === 'page' && currentEditorPage.id !== sheet.id) onOpenEditorPage(sheet.id);
      }
    }
  }

  // 画布底部的「绘制漫画」按钮从这里打开绘制窗口。
  useImperativeHandle(ref, () => ({ chooseProduction }));

  async function send() {
    const message = draft.trim();
    if (!message || disabled || !llmSettings) return;
    setDraft('');
    if (!project) {
      await run(w('正在立项…', 'Setting up the project…'), async (signal) => {
        const current = addComicProjectMessage({ ...createComicProject({ source: message, writingLanguage: language }), imageModel: imageModels[0]?.value || '' }, 'user', message);
        await save(current);
        if (!await onSelectProject(current.id)) return;
        const next = { setup: w('正在建立角色卡与设定卡…', 'Writing character and world cards…'), cast: w('正在规划大纲与章节…', 'Outlining chapters…'), outline: w('正在拆分第 1 章的页面…', 'Planning pages for chapter 1…'), pages: '' };
        const planned = await planNewComicProject(client, current, { signal, onStep: async (step, name) => { await save(step); if (next[name]) setProgress(next[name]); } });
        // 规划完成后停在第一页，当前页操作栏直接给出「AI 编排本页 / 手绘分镜」。
        if (planned.pages[0]) await onFocusPage(planned.pages[0].id);
      });
      return;
    }
    await run(w('正在理解你的意见…', 'Reading your request…'), async (signal) => {
      let current = await save(addComicProjectMessage(project, 'user', message));
      const availableCanvases = [currentEditorPage, ...savedPages.filter((sheet) => sheet.id !== currentEditorPage.id)]
        .map((sheet) => ({ id: sheet.id, title: sheet.title, layout: sheet.layout, isCurrent: sheet.id === currentEditorPage.id }));
      const { project: changed, reply, followUps } = await chatWithComicProject(client, current, message, { signal, availableCanvases });
      current = await save(addComicProjectMessage(changed, 'assistant', reply));
      for (const followUp of followUps) {
        if (signal.aborted) return;
        if (followUp.kind === 'replan') {
          const chapter = comicProjectProgress(current).chapters.find((item) => item.id === followUp.chapterId);
          setProgress(w(`正在重新规划第 ${chapter.number} 章…`, `Replanning chapter ${chapter.number}…`));
          current = await save(await planComicChapterPages(client, current, followUp.chapterId, { fromPage: followUp.fromPage, instruction: followUp.instruction, signal }));
        } else {
          current = await scriptPage(current, followUp.pageId, followUp, signal);
        }
      }
    });
  }

  function makePage(pageId, canvasId) {
    void run(w('正在编排分镜…', 'Scripting…'), (signal) => scriptPage(project, pageId, { canvasId }, signal));
  }

  function planChapter(chapterId) {
    const chapter = comicProjectProgress(project).chapters.find((item) => item.id === chapterId);
    void run(w(`正在规划第 ${chapter.number} 章的页面…`, `Planning pages for chapter ${chapter.number}…`),
      async (signal) => { await save(await planComicChapterPages(client, project, chapterId, { signal })); });
  }

  // 正在查看的旧稿设为这一页的当前稿，原当前稿退为旧稿。
  function promoteDraft(entry) {
    const sheet = currentEditorPage;
    void onSaveProject({ ...project, updatedAt: Date.now(), pages: project.pages.map((item) => item.id === entry.id ? { ...item, comicPageId: sheet.id,
      versions: [...(item.versions || []).filter((id) => id !== sheet.id), item.comicPageId].filter(Boolean), status: comicCanvasStatus(sheet) } : item) })
      .catch(() => setError(w('无法保存项目。', 'Could not save the project.')));
  }

  const productionPage = production && getEditorPage(project?.pages.find((item) => item.id === production.pageId)?.comicPageId);
  let quote;
  if (productionPage?.aiWorkflow?.plan && production.model) {
    try {
      const references = enabledReferences(project);
      const units = getComicDrawingUnits({ page: productionPage, plan: productionPage.aiWorkflow.plan, mode: production.mode, imageModel: production.model, referenceImages: references });
      const referenceCount = units.reduce((sum, unit) => sum + (unit.params.director_reference_images_cached?.length || 0), 0);
      quote = { text: w(`当前页 ${units.length} 张图 · 共使用 ${referenceCount} 张参考图`, `Current page: ${units.length} images · ${referenceCount} references`) };
    } catch (cause) { quote = { error: cause.message }; }
  }
  const noProvider = !llmSettings;
  const planTip = noProvider ? w('请先在 Provider 设置中配置编排服务', 'Configure a planning Provider first') : '';
  const chapterAction = status && !status.nextPage && status.nextChapter;

  // 当前页：右侧页面栏、看板树和画布切换都会改变它；页面操作集中在这里。
  const pages = status?.pages || [];
  const focusIndex = pages.findIndex((entry) => entry.id === focusedPageId);
  const focused = pages[focusIndex] || null;
  const focusedCanvas = focused?.comicPageId ? getEditorPage(focused.comicPageId) : null;
  const viewingDraft = focused && currentEditorPage.id !== focused.comicPageId && focused.versions?.includes(currentEditorPage.id);
  const unassigned = project && !focused && currentEditorPage.projectId === project.id && savedPages.some((sheet) => sheet.id === currentEditorPage.id) ? currentEditorPage : null;
  const statusLabel = { planned: w('待制作', 'Planned'), drafted: w('已有画布', 'Has canvas'), scripted: w('已编排', 'Scripted'), generated: w('已出图', 'Generated') };
  const statusColor = { planned: 'default', drafted: 'warning', scripted: 'info', generated: 'success' };
  let pageActions = null;
  if (focused) {
    const plan = focusedCanvas?.aiWorkflow?.plan;
    // 本页画布上已经切出或套用了分镜（不是新建时那一个空白框）。
    const drawnFrames = focusedCanvas?.panels.some((panel) => !panel.comicAIRole && !panel.initialPoints);
    const planButton = (label, onClick, variant = 'contained') => <Tooltip key={label} title={planTip}><span>
      <Button size="small" variant={variant} startIcon={<AutoAwesome />} disabled={disabled || noProvider} onClick={onClick}>{label}</Button></span></Tooltip>;
    pageActions = plan ? [
      <Button key="draw" size="small" variant="contained" startIcon={<PlayArrow />} disabled={disabled} onClick={() => chooseProduction(project.id, focused.id)}>
        {focused.status === 'generated' ? w('重新绘制', 'Redraw') : w('绘制漫画', 'Draw comic')}</Button>,
      planButton(w('重新编排', 'Rescript'), () => makePage(focused.id), 'outlined'),
      <Button key="canvas" size="small" startIcon={<BrushOutlined />} onClick={onShowCanvas}>{w('调整分镜', 'Edit frames')}</Button>,
    ] : drawnFrames ? [
      planButton(w('按画好的分镜编排', 'Script my frames'), () => makePage(focused.id, focusedCanvas.id)),
      <Button key="canvas" size="small" startIcon={<BrushOutlined />} onClick={onShowCanvas}>{w('继续手绘', 'Keep drawing')}</Button>,
    ] : [
      planButton(w('AI 编排本页', 'Script with AI'), () => makePage(focused.id)),
      <Tooltip key="frames" title={w('在本页画布上切格或套用模板，再按你的分镜编排', 'Cut frames or apply a template on this page, then script your frames')}>
        <Button size="small" variant="outlined" startIcon={<BrushOutlined />} disabled={disabled} onClick={() => onDrawFrames(focused.id)}>{w('手绘分镜', 'Draw frames')}</Button></Tooltip>,
    ];
  }
  const pageBar = pageBarContainer && project && createPortal(<Box data-testid="comic-page-bar" sx={{ px: 1.25, py: 1, borderBottom: 1, borderColor: 'divider', bgcolor: 'background.paper' }}>
    {focused && <>
      <Stack direction="row" alignItems="center" gap={0.25}>
        <IconButton size="small" aria-label={w('上一页', 'Previous page')} disabled={focusIndex < 1} onClick={() => onFocusPage(pages[focusIndex - 1].id)}><ChevronLeft fontSize="small" /></IconButton>
        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Typography variant="body2" fontWeight={700} noWrap>{w(`第 ${focused.number} 页`, `Page ${focused.number}`)}
            <Typography component="span" variant="caption" color="text.secondary">{w(` · 第 ${focused.chapterNumber} 章 ${focused.pageInChapter}/${focused.chapterPages} · 共约 ${status.estimatedPages} 页`, ` · Ch. ${focused.chapterNumber} ${focused.pageInChapter}/${focused.chapterPages} · ~${status.estimatedPages} pages`)}</Typography></Typography>
        </Box>
        <Chip size="small" color={statusColor[focused.status]} label={statusLabel[focused.status]} />
        <IconButton size="small" aria-label={w('下一页', 'Next page')} disabled={focusIndex < 0 || focusIndex >= pages.length - 1} onClick={() => onFocusPage(pages[focusIndex + 1].id)}><ChevronRight fontSize="small" /></IconButton>
      </Stack>
      <Typography variant="caption" color="text.secondary" component="div" sx={{ px: 0.5, display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
        {focused.beat || w('这一页还没有节拍，可在看板填写或让助手规划。', 'No beat yet. Fill it in on the board or ask the assistant.')}</Typography>
      {viewingDraft && <Alert severity="info" icon={false} sx={{ mt: 1, py: 0, '& .MuiAlert-action': { pt: 0 } }} action={<Stack direction="row">
        <Button size="small" onClick={() => promoteDraft(focused)} disabled={disabled}>{w('设为当前稿', 'Use this draft')}</Button>
        <Button size="small" onClick={() => onOpenEditorPage(focused.comicPageId)}>{w('回到当前稿', 'Back')}</Button></Stack>}>{w('正在查看旧稿', 'Viewing an earlier draft')}</Alert>}
      <Stack direction="row" gap={0.75} flexWrap="wrap" alignItems="center" sx={{ mt: 1 }}>
        {!viewingDraft && pageActions}
        {!!focused.versions?.length && <TextField select size="small" value="" sx={{ minWidth: 92 }} slotProps={{ select: { displayEmpty: true, inputProps: { 'aria-label': w('旧稿', 'Earlier drafts') } } }}
          onChange={(event) => onOpenEditorPage(event.target.value)}>
          <MenuItem disabled value="">{w(`旧稿 ${focused.versions.length}`, `Drafts ${focused.versions.length}`)}</MenuItem>
          {focused.versions.map((id, index) => <MenuItem key={id} value={id}>{w(`旧稿 ${index + 1}`, `Draft ${index + 1}`)}</MenuItem>)}
        </TextField>}
      </Stack>
    </>}
    {unassigned && <Stack spacing={1}>
      <Typography variant="body2" fontWeight={700} noWrap>{w('未分配画布', 'Unassigned canvas')}<Typography component="span" variant="caption" color="text.secondary"> · {unassigned.title || w('未命名', 'Untitled')}</Typography></Typography>
      <TextField select size="small" fullWidth label={w('指定为项目页面', 'Use as project page')} value="" disabled={disabled} onChange={(event) => onAssignCanvas(unassigned.id, event.target.value)}>
        {pages.filter((entry) => !entry.comicPageId && (entry.layout !== 'spread' || unassigned.layout === 'landscape')).map((entry) =>
          <MenuItem key={entry.id} value={entry.id}>{w(`第 ${entry.number} 页`, `Page ${entry.number}`)} · {entry.beat || w('空白页', 'Blank page')}</MenuItem>)}
        <MenuItem value="new">{w('作为新的一页', 'As a new page')}</MenuItem>
      </TextField>
    </Stack>}
    {!focused && !unassigned && <Stack direction="row" alignItems="center" gap={1}>
      <Typography variant="body2" color="text.secondary" sx={{ flex: 1 }}>{pages.length ? w('在右侧页面栏或看板中选择一页。', 'Choose a page on the right or on the board.') : w('这个项目还没有页面。', 'This project has no pages yet.')}</Typography>
      {chapterAction && <Tooltip title={planTip}><span><Button size="small" variant="contained" startIcon={<AutoAwesome />} disabled={disabled || noProvider} onClick={() => planChapter(chapterAction.id)}>
        {w(`规划第 ${chapterAction.number} 章`, `Plan chapter ${chapterAction.number}`)}</Button></span></Tooltip>}
    </Stack>}
  </Box>, pageBarContainer);

  const board = boardContainer && createPortal(project
    ? <ComicProjectBoard project={project} language={language} busy={disabled} planningDisabled={noProvider} imageModels={imageModels} focusedPageId={focusedPageId}
      onFocusPage={onFocusPage} onPlanChapter={planChapter} onChange={(next) => { onSaveProject(next).catch(() => setError(w('无法保存项目。', 'Could not save the project.'))); }} />
    : <Stack data-testid="comic-project-board" alignItems="center" justifyContent="center" spacing={1} sx={{ height: '100%', p: 3, textAlign: 'center' }}>
      <Typography variant="h6" sx={{ fontSize: 17 }}>{w('新建漫画项目', 'New comic project')}</Typography>
      <Typography variant="body2" color="text.secondary">{w('在左侧助手里输入剧情或 NovelAI 提示词。', 'Type a story or NovelAI prompt in the assistant on the left.')}</Typography>
    </Stack>, boardContainer);

  // 矮屏（手机上方的半高侧栏）时对话区至少保留 160px，整栏滚动，输入框不会把对话挤没。
  return <>{board}{pageBar}{open && <Box data-testid="comic-assistant" sx={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, overflowY: 'auto' }}>
    {!project && <Stack direction="row" alignItems="center" gap={0.5} sx={{ px: 1.5, py: 1, borderBottom: 1, borderColor: 'divider' }}>
      <Typography variant="body2" fontWeight={700} sx={{ flex: 1 }}>{w('新建漫画项目', 'New comic project')}</Typography>
      {creating && <IconButton size="small" aria-label={w('取消新建', 'Cancel')} disabled={running} onClick={onCancelCreate}><Close fontSize="small" /></IconButton>}
    </Stack>}
    <Box role="log" aria-live="polite" sx={{ flex: '1 0 160px', minHeight: 160, overflowY: 'auto', px: 1.25, py: 1.5, display: 'flex', flexDirection: 'column', gap: 1.25 }}>
      {project?.messages.map((message) => message.role === 'user'
        ? <Box key={message.id} sx={{ alignSelf: 'flex-end', maxWidth: '88%', px: 1.25, py: 0.9, borderRadius: 2, bgcolor: 'primary.main', color: 'primary.contrastText' }}>
          <Typography component="div" variant="body2" sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>{project.inputType === 'prompt' && message.text === project.source ? <ComicPromptText text={message.text} /> : message.text}</Typography>
        </Box>
        : <Typography key={message.id} variant="body2" sx={{ maxWidth: '94%', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', pl: 1, borderLeft: 2, borderColor: 'divider' }}>{message.text}</Typography>)}
      {running && <Box role="status"><Typography variant="body2" color="text.secondary">{progress}</Typography><LinearProgress sx={{ mt: 0.75 }} /></Box>}
      <div ref={messagesEnd} />
    </Box>
    {error && <Alert severity="error" onClose={() => setError('')} sx={{ borderRadius: 0 }}>{error}</Alert>}
    <Box sx={{ p: 1, borderTop: 1, borderColor: 'divider' }}>
      {chapterAction && focused && !running && <Box sx={{ mb: 1 }}>
        <Chip size="small" color="primary" variant="outlined" icon={<AutoAwesome />} disabled={disabled || noProvider} onClick={() => planChapter(chapterAction.id)}
          label={w(`规划第 ${chapterAction.number} 章`, `Plan chapter ${chapterAction.number}`)} />
      </Box>}
      <TextField fullWidth multiline minRows={2} maxRows={8} value={draft} disabled={running} inputRef={input}
        placeholder={providerHint || (project ? w('提出修改意见，或让我继续制作…', 'Ask for changes, or tell me what to make next…') : w('输入一段剧情，或粘贴 NovelAI 提示词，开始一个漫画项目', 'Type a story or paste a NovelAI prompt to start a comic project'))}
        sx={providerHint ? { '& .MuiOutlinedInput-root': { flexDirection: 'column', alignItems: 'stretch', gap: 0.5, bgcolor: 'action.hover',
          '& fieldset': { borderColor: 'warning.main' } }, '& textarea::placeholder': { color: 'text.primary', opacity: 1 } } : undefined}
        slotProps={{ input: { endAdornment: providerHint && <Stack alignItems="flex-start" role="status">
          {draft && <Typography variant="caption" color="text.primary">{providerHint}</Typography>}
          {providerIssue !== 'loading' && <Button size="small" onClick={onProviderSettings}>
            {providerIssue === 'locked' ? w('解锁 Provider', 'Unlock Provider') : w('配置 Provider', 'Configure Provider')}</Button>}
        </Stack> }, htmlInput: { maxLength: 20000, 'aria-label': w('发给助手的消息', 'Message to the assistant') } }}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => { if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void send(); } }} />
      <Stack direction="row" justifyContent="flex-end" sx={{ mt: 1 }}>
        {running
          ? <Button size="small" color="warning" startIcon={<Stop />} onClick={() => { flight.current?.abort(); setProgress(w('正在停止…', 'Stopping…')); }}>{w('停止', 'Stop')}</Button>
          : <Tooltip title={noProvider ? w('请先在 Provider 设置中选择编排服务', 'Select a planning provider in Provider settings') : 'Ctrl+Enter'}>
            <span><Button size="small" variant="contained" endIcon={<Send />} disabled={disabled || noProvider || !draft.trim()} onClick={() => void send()}>{project ? w('发送', 'Send') : w('创建项目', 'Create project')}</Button></span>
          </Tooltip>}
      </Stack>
    </Box>
  </Box>}    <Dialog open={Boolean(production)} onClose={() => setProduction(null)} fullWidth maxWidth="xs">
      <DialogTitle>{w('绘制漫画', 'Draw comic')}</DialogTitle>
      {production && <><DialogContent><Stack spacing={2} sx={{ pt: 1 }}>
        <TextField select size="small" label={w('制作范围', 'Pages to draw')} value={production.scope} onChange={(e) => setProduction({ ...production, scope: e.target.value })}>
          {[['page', w('当前页', 'Current page')], ['chapter', w('至本章末', 'Through this chapter')], ['book', w('至全书末', 'Through the book')]].map(([key, label]) => <MenuItem key={key} value={key}>{label}</MenuItem>)}
        </TextField>
        <TextField select size="small" disabled={production.scope === 'page' && requiresWholeComicPage(productionPage)} helperText={requiresWholeComicPage(productionPage) ? w('跨页或越框画面整页绘制，可保留跨过边线的内容。', 'Spreads and border effects are drawn as one image to preserve the overlap.') : undefined} label={w('绘制方式', 'Drawing mode')} value={production.mode} onChange={(e) => setProduction({ ...production, mode: e.target.value })}>
          <MenuItem value="whole">{w('整页生成', 'Whole page')}</MenuItem><MenuItem value="panels">{w('逐格填入画框', 'Draw into each frame')}</MenuItem>
        </TextField>
        {quote && <Typography variant="body2" color={quote.error ? 'error' : 'text.primary'}>{quote.error || quote.text}</Typography>}
        <Typography variant="caption">{w('每张图使用一次生成额度；启用的角色参考按实际入镜计费。跨页通景生成一张横图。', 'Each image uses a generation. Enabled references are charged per appearance in each image. A spread uses one landscape image.')}</Typography>
      </Stack></DialogContent><DialogActions sx={{ flexWrap: 'wrap' }}>
        <Button onClick={() => setProduction(null)}>{w('取消', 'Cancel')}</Button>
        {production.scope === 'page' && getEditorPage(project?.pages.find((entry) => entry.id === production.pageId)?.comicPageId)?.projectDrawing &&
          <><Button onClick={() => { setProduction(null); void run(w('取回原单', 'Retrieving existing requests'), (signal) => drawPages({ ...production, recover: true }, signal)); }}>{w('仅取回原单', 'Retrieve existing requests')}</Button>
            <Button onClick={() => { setProduction(null); void run(w('应用原图', 'Applying saved images'), (signal) => drawPages({ ...production, apply: true }, signal)); }}>{w('应用已存原图', 'Apply saved images')}</Button>
            <Button color="warning" onClick={() => { setProduction(null); void run(w('重新绘制', 'Redrawing'), (signal) => drawPages({ ...production, redraw: true }, signal)); }}>{w('重新请求绘制', 'Request redraw')}</Button></>}
        <Button variant="contained" disabled={!production.model || Boolean(quote?.error)} onClick={() => { setProduction(null); void run(w('开始制作', 'Preparing pages'), (signal) => drawPages(production, signal)); }}>{w('开始或继续', 'Start or resume')}</Button>
      </DialogActions></>}
    </Dialog>
</>;
});

export default ComicProjectStudio;
