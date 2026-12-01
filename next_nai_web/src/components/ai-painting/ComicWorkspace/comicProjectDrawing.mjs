import { sha256 } from '../utils/cryptoUtils.js';
import { createClientId } from '../../../utils/browserCapabilities.mjs';
import { applyComicAIImage, buildComicAIParams, buildComicAISections, comicAISectionFingerprint, positionComicAIControls, validateComicAIPlan } from './comicAI.mjs';
import { comicContentBounds, fitPanelImage, panelBounds } from './comicDocument.mjs';
import { buildDirectorReferenceParams, getModelForPreciseReferences, isNovelAIDirectorReferenceModel } from '../utils/novelAIReferenceParams.mjs';

const activePages = new Set();
const clamp = (value) => Math.max(0, Math.min(1, value));

/**
 * 跨页和破框页需要一次画完整图，逐格裁切会截掉越过框线的前景。
 * @param {object} page 制作中的画布。
 * @param {object} plan 对应的编排稿。
 * @returns {boolean} 是否必须整页生成。
 */
export function requiresWholeComicPage(page, plan = page?.aiWorkflow?.plan) {
  return Boolean(page?.projectSpread || plan?.sections.some((section) => section.frameEffect));
}

/**
 * 判断画布里是否已有 AI 画出的成稿，重新编排时据此决定是否另存新稿保留旧图。
 * @param {object|null} page 画布。
 * @returns {boolean} 已有整页或逐格生成图时为 true。
 */
export function hasComicArtwork(page) {
  return Object.values(page?.projectDrawing?.units || {}).some((unit) => unit.status === 'completed')
    || Object.values(page?.aiWorkflow?.sections || {}).some((state) => state?.originalImage);
}

/**
 * 按画布内容给项目页标状态：有成稿为 generated，有分镜稿为 scripted，否则为 drafted（已有画布待编排）。
 * @param {object} page 指定给项目页的画布。
 * @returns {'generated'|'scripted'|'drafted'} 项目页状态。
 */
export function comicCanvasStatus(page) {
  return hasComicArtwork(page) ? 'generated' : page.aiWorkflow?.plan ? 'scripted' : 'drafted';
}

/**
 * 把项目页变成实际绘图请求，报价与连续制作共用。逐格时用格内坐标和独立镜头描述。
 * @param {object} options 当前页、编排、whole 或 panels 模式、模型和已按 V5 规格处理的参考图。
 * @returns {Array<object>} 按阅读顺序排列的任务，每项有 id、sectionId、panelId、params 和目标画框。
 */
export function getComicDrawingUnits({ page, plan, mode = 'whole', imageModel = 'nai-diffusion-5-full', referenceImages = [], savedOnly = false }) {
  if (requiresWholeComicPage(page, plan)) mode = 'whole';
  if (!['whole', 'panels'].includes(mode)) throw new Error('未知绘制方式 / Unknown drawing mode');
  const checked = positionComicAIControls(page, validateComicAIPlan(plan, { forGeneration: false }));
  if (page.projectSpread && (checked.sections.length !== 1 || checked.sections[0].width <= checked.sections[0].height)) {
    throw new Error('跨页通景需要单一横向画布 / A spread requires one landscape image');
  }
  const units = [];
  for (const section of checked.sections) {
    const content = comicContentBounds(page, section.id);
    for (const panel of mode === 'panels' ? section.panels : [null]) {
      const id = panel ? `s${section.id}/${panel.id}` : `s${section.id}`;
      const saved = page.projectDrawing?.units[id];
      if (savedOnly && !saved?.receipt?.jobId && !saved?.originalImage) {
        units.push({ id, sectionId: section.id, panelId: panel?.id ?? null });
        continue;
      }
      let target = section;
      let points = null;
      const panorama = page.projectSpread && section.panels.length === 1;
      if (panorama) {
        target = { ...section, globalPrompt: [section.globalPrompt, 'one continuous panoramic scene across both facing pages', section.panels[0].summary].filter(Boolean).join(', '),
          instances: section.instances.map((instance) => ({ ...instance, prompt: instance.prompt.replace(/^panel\s+\d+\s*,?\s*/i, '') })) };
      }
      if (panel) {
        points = page.panels.find((frame) => frame.section === section.id && frame.id === panel.id)?.points;
        if (!points) {
          const box = panel.bounds;
          if (!box || ![box.x, box.y, box.width, box.height].every(Number.isFinite)
            || box.x < 0 || box.y < 0 || box.width <= 0 || box.height <= 0 || box.x + box.width > 1.001 || box.y + box.height > 1.001) {
            throw new Error('逐格绘制需要有效的画框位置 / Panel drawing requires a valid frame');
          }
          const x = content.x + box.x * content.width, y = content.y + box.y * content.height;
          const right = Math.min(content.x + content.width, x + box.width * content.width);
          const bottom = Math.min(content.y + content.height, y + box.height * content.height);
          points = panel.points?.length >= 3
            ? panel.points.map((point) => ({ x: content.x + point.x * content.width, y: content.y + point.y * content.height }))
            : [{ x, y }, { x: right, y }, { x: right, y: bottom }, { x, y: bottom }];
        }
        const box = panelBounds(points);
        const portrait = box.height > box.width;
        target = { ...section, width: portrait ? 832 : 1216, height: portrait ? 1216 : 832,
          globalPrompt: [checked.visualStyle, panel.imagePrompt || panel.summary].filter(Boolean).join(', '),
          panels: [panel], dialogues: section.dialogues.filter((line) => line.panelId === panel.id),
          instances: section.instances.filter((instance) => instance.panelId === panel.id).map((instance) => ({
            ...instance, prompt: instance.prompt.replace(/(?:^|,\s*)(?:in )?panel \d+(?:\s*\([^)]*\))?\s*,?\s*/i, (match) => match.startsWith(',') ? ', ' : '').replace(/,\s*$/, ''),
            center: { x: clamp((content.x + instance.center.x * content.width - box.x) / box.width),
              y: clamp((content.y + instance.center.y * content.height - box.y) / box.height) },
          })) };
      }
      if (savedOnly) {
        // 取图只需要原单的模型与尺寸，无需还是当前可用模型或重新设置参考图。
        units.push({ id, sectionId: section.id, panelId: panel?.id ?? null, points,
          params: { model: saved.model || imageModel, width: saved.width || target.width, height: saved.height || target.height, seed: saved.receipt?.usedSeed } });
        continue;
      }
      const cast = new Set(target.instances.map((instance) => instance.characterId));
      const refs = referenceImages.filter((image) => image.data && !image.disabled && (!image.characterId || cast.has(image.characterId)));
      if (refs.length > 12) throw new Error('单张图片最多使用 12 张参考图 / At most 12 references per image');
      const model = getModelForPreciseReferences(imageModel, refs.length, false);
      if (refs.length && !isNovelAIDirectorReferenceModel(model)) throw new Error('所选模型不支持参考图 / The model does not support references');
      const params = buildComicAIParams(target, { characters: checked.characters, model, singleFrame: Boolean(panel) || panorama });
      Object.assign(params, buildDirectorReferenceParams(refs, true));
      units.push({ id, sectionId: section.id, panelId: panel?.id ?? null, params, points });
    }
  }
  return units;
}

/**
 * 将自由编排得到的版面写成可编辑的实际画框。已有手绘画框直接沿用。
 * @param {object} page 新画布或已有画布。
 * @param {object} plan 含归一化格框的分镜稿。
 * @param {Array} sections 发给编排模型的参考分区。
 * @returns {object} 带实际多边形分镜的画布。
 */
export function materializeComicFrames(page, plan, sections) {
  const panels = [...page.panels];
  for (const section of plan.sections) {
    if (sections.find((area) => area.id === section.id)?.referencePanels.length) continue;
    const blank = panels.find((frame) => frame.section === section.id && !frame.comicAIRole && frame.type !== 'overlay');
    if (!blank || !section.panels.every((panel) => panel.bounds)) continue;
    const content = comicContentBounds(page, section.id);
    const frames = section.panels.map((panel, index) => {
      const { x, y, width, height } = panel.bounds;
      const polygon = panel.points?.length ? panel.points : [{ x, y }, { x: x + width, y }, { x: x + width, y: y + height }, { x, y: y + height }];
      const points = polygon.map((point) => ({ x: content.x + point.x * content.width, y: content.y + point.y * content.height }));
      return { ...blank, initialPoints: undefined, id: panel.id, order: index, image: null, points };
    });
    panels.splice(panels.indexOf(blank), 1, ...frames);
  }
  return { ...page, panels };
}

function applyPanelImage(page, unit, image, taskId) {
  const frame = page.panels.find((item) => item.section === unit.sectionId && item.id === unit.panelId);
  const owner = frame && page.layers.find((layer) => layer.id === frame.layerId);
  if (frame && !frame.image && owner?.visible && !owner.locked) {
    // 首次填入空框，保留用户画的多边形、边框、图层和格号。
    return { ...page, panels: page.panels.map((item) => item === frame ? { ...frame, image: fitPanelImage(frame, image, 'contain') } : item) };
  }
  const layerId = createClientId();
  const layer = { id: layerId, kind: 'custom', name: 'AI 分镜', visible: true, locked: false, comicAITaskId: taskId };
  const frameArt = { id: createClientId(), type: 'regular', section: unit.sectionId, layerId, order: 0,
    comicAIRole: 'panel-image', comicAITaskId: taskId, points: unit.points,
    borderWidth: frame?.borderWidth ?? 2, task: null };
  frameArt.image = fitPanelImage(frameArt, image, 'contain');
  const layers = [...page.layers];
  const above = layers.findIndex((entry) => entry.kind === 'overlays' || entry.kind === 'dialogue');
  layers.splice(above < 0 ? layers.length : above, 0, layer);
  return { ...page, layers, panels: [...page.panels, frameArt] };
}

/**
 * 按实际页或分镜逐张绘制并落盘。受理即记录任务号，恢复只取原单，画面修改后保留新图等待应用。
 * @param {object} options 页 ID、编排、该页修订号、绘制方式、模型、参考图、画布读写、统一生图、进度及停止信号。
 * @returns {Promise<object>} 返回 completed、pending 或 stopped 状态及已完成数；生图失败抛出原错误。
 */
export async function runComicProjectPage({ pageId, plan, mode = 'whole', referenceImages = [], imageModel,
  getPage, onUpdatePage, generate, signal, onProgress = () => {}, revision, allowRedraw = false, applyPending = false, recoverOnly = false,
  readingDirection = 'ltr', language = 'zh', isCurrent = () => true }) {
  if (activePages.has(pageId)) throw new Error('该页正在绘制 / This page is already rendering');
  activePages.add(pageId);
  try {
    const page = getPage(pageId);
    if (requiresWholeComicPage(page, plan)) mode = 'whole';
    const savedOnly = applyPending || recoverOnly;
    const units = getComicDrawingUnits({ page, plan, mode, imageModel, referenceImages, savedOnly });
    let completed = 0;
    const outcome = (status) => ({ status, completed, total: units.length });
    const previous = page.projectDrawing;
    const samePlan = previous?.revision === revision && previous?.mode === mode;
    if (previous && !samePlan && (!allowRedraw || savedOnly)) return outcome('pending');
    if (!isCurrent() || signal?.aborted) return outcome('stopped');
    if (!samePlan || previous.expectedUnits !== units.length) {
      if (!previous && savedOnly) return outcome('pending');
      await onUpdatePage(pageId, (current) => {
        const next = { ...current, projectDrawing: { revision, mode, expectedUnits: units.length,
          units: samePlan ? current.projectDrawing.units : {} } };
        if (previous?.mode === 'panels' && !samePlan && current.aiWorkflow) {
          // 改绘制模式或版本后，只保留仍有原图所属分区的校字记录。
          const sections = Object.fromEntries(Object.entries(current.aiWorkflow.sections).filter(([key]) => !key.includes('/')));
          next.aiWorkflow = { ...current.aiWorkflow, sections };
        }
        return next;
      });
    }
    // 整页全部完成后显式重画才重走已完成格。失败或暂停期间的重试只处理未完成格。
    const redrawCompleted = !savedOnly && allowRedraw && samePlan && units.every(({ id }) => previous.units[id]?.status === 'completed');

    for (const unit of units) {
      if (!isCurrent() || signal?.aborted) return outcome('stopped');
      const startingPage = getPage(pageId);
      let state = startingPage.projectDrawing.units[unit.id];
      if (state?.status === 'completed' && !redrawCompleted) { completed++; continue; }
      if (applyPending && !(state?.status === 'pending' && state.originalImage)) continue;
      if (recoverOnly && !state?.originalImage && !state?.receipt?.jobId) continue;
      const interrupted = state && !['completed', 'pending', 'unsent'].includes(state.status);
      if (interrupted && !state.receipt?.jobId && !allowRedraw) return outcome('pending');

      const taskId = (state?.status === 'pending' || (interrupted && state.receipt?.jobId)) ? state.taskId : createClientId();
      const saveUnit = (update, options) => onUpdatePage(pageId, (current) => {
        const drawing = current.projectDrawing;
        if (drawing?.revision !== revision || drawing.mode !== mode) return current;
        const nextUnit = update(drawing.units[unit.id]);
        const next = { ...current, projectDrawing: { ...drawing, units: { ...drawing.units, [unit.id]: nextUnit } } };
        const review = current.aiWorkflow?.sections[unit.id];
        if (unit.panelId !== null && review && review.taskId !== nextUnit.taskId) {
          const { [unit.id]: replaced, ...sections } = current.aiWorkflow.sections;
          next.aiWorkflow = { ...current.aiWorkflow, sections };
        }
        return next;
      }, options);
      const snapshot = comicAISectionFingerprint(startingPage, unit.sectionId, { portable: true });
      const fingerprint = await sha256(snapshot);
      if (signal?.aborted || !isCurrent()) return outcome('stopped');

      if (!state?.originalImage || redrawCompleted) {
        const receipt = state?.status !== 'completed' ? state?.receipt : null;
        if (savedOnly && !receipt?.jobId) continue;
        state = { taskId, status: 'submitting', fingerprint: receipt ? state.fingerprint : fingerprint, receipt,
          model: receipt ? state.model : unit.params.model, width: unit.params.width, height: unit.params.height };
        await saveUnit(() => state, receipt ? { resultTaskId: taskId } : undefined);
        if (!receipt && (signal?.aborted || !isCurrent())) {
          await saveUnit(() => ({ ...state, status: 'unsent' }));
          return outcome('stopped');
        }
        onProgress({ ...outcome(receipt ? 'recovering' : 'generating'), pageId, unitId: unit.id });
        try {
          await generate(receipt ? { ...unit.params, model: state.model } : unit.params, {
            comicProjectId: startingPage.projectId,
            acceptedTask: receipt,
            onAccepted: async (accepted) => {
              state = { ...state, status: 'accepted', receipt: accepted, jobId: accepted.jobId };
              await saveUnit(() => state, { resultTaskId: taskId });
            },
            onImageReady: async (generated) => {
              if (!generated.cachedBlob) throw new Error('未收到生成原图 / No original image was returned');
              const dataUrl = await new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(reader.result);
                reader.onerror = () => reject(reader.error);
                reader.readAsDataURL(generated.cachedBlob);
              });
              const originalImage = { dataUrl, width: generated.width, height: generated.height };
              state = { ...state, status: 'pending', originalImage };
              await saveUnit(() => state, { resultTaskId: taskId });
            },
          });
          if (!state.originalImage) throw new Error('未收到生成原图 / No original image was returned');
        } catch (error) {
          await saveUnit(() => ({ ...state, status: state.originalImage ? 'pending' : error.terminalGenerationFailed ? 'failed' : state.receipt?.jobId ? 'accepted' : 'unknown',
            ...(error.terminalGenerationFailed && { receipt: null }), error: error.code || error.message }), { resultTaskId: taskId });
          throw error;
        }
      }

      // 图片先入库。即使此时用户停止、切页或改稿，也不会再次发出同一收费单。
      if (signal?.aborted || !isCurrent()) return outcome('stopped');
      if (state.fingerprint !== fingerprint && !allowRedraw && !applyPending) return outcome('pending');
      const sourceInput = startingPage.aiWorkflow?.sourceInput || { inputType: 'story', text: plan.summary, characters: '', style: plan.visualStyle || '',
        language, readingDirection, sections: buildComicAISections(startingPage, readingDirection) };
      let applied = false;
      await onUpdatePage(pageId, (current) => {
        applied = false;
        const drawing = current.projectDrawing;
        if (drawing?.units[unit.id]?.taskId !== taskId || drawing.revision !== revision || drawing.mode !== mode
          || !isCurrent() || comicAISectionFingerprint(current, unit.sectionId, { portable: true }) !== snapshot) return current;
        const written = { ...state, status: 'completed' };
        let next;
        if (unit.panelId === null) {
          const old = current.aiWorkflow;
          const { aiWorkflow: previousWorkflow, projectDrawing: previousDrawing, ...referenceSnapshot } = startingPage;
          const workflow = { version: 1, id: old?.id || createClientId(), projectArtwork: true, projectRevision: revision,
            plan, sourceInput, referenceSnapshot: previousWorkflow?.referenceSnapshot || referenceSnapshot,
            sections: old?.projectRevision === revision ? old.sections : {} };
          next = applyComicAIImage({ ...current, aiWorkflow: workflow }, unit.sectionId, state.originalImage, { taskId });
          // OCR 校字继续使用单页核对界面。这里保存的模型参数不包含参考图或缓存密钥。
          const section = { taskId, originalImage: state.originalImage, status: 'completed', pending: false,
            appliedFingerprint: comicAISectionFingerprint(next, unit.sectionId) };
          next.aiWorkflow = { ...workflow, sections: { ...workflow.sections, [unit.sectionId]: section } };
        } else {
          next = applyPanelImage(current, unit, state.originalImage, taskId);
        }
        applied = true;
        return { ...next, projectDrawing: { ...drawing, units: { ...drawing.units, [unit.id]: written } } };
      }, { resultTaskId: taskId });
      if (!applied) return outcome('pending');
      completed++;
      onProgress({ ...outcome('completed'), pageId, unitId: unit.id });
    }
    return outcome(completed === units.length ? 'completed' : 'pending');
  } finally {
    activePages.delete(pageId);
  }
}
