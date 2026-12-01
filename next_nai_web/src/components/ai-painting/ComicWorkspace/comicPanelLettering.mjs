import { createClientId } from '../../../utils/browserCapabilities.mjs';
import { clipToBounds } from './comicDocument.mjs';
import { buildComicLetteringElements } from './comicLettering.mjs';

function panelTextState(page, target) {
  const unit = page.projectDrawing?.units[target.unitKey];
  if (!unit?.originalImage || unit.status !== 'completed' || unit.taskId !== target.taskId) {
    throw new Error('分镜的生成原图已变更，请重新打开本格校字。 / The panel source changed. Reopen its text review.');
  }
  const saved = page.aiWorkflow.sections[target.unitKey];
  return { status: 'completed', ...(saved?.taskId === unit.taskId && saved), taskId: unit.taskId, originalImage: unit.originalImage };
}

/**
 * 列出可核对的分区或逐格原图。已有项目按原任务恢复校字，每格仅显示该格对白。
 * @param {object} page 当前漫画页。
 * @returns {Array<object>} 分区、可选分镜编号、对白和校字状态。
 */
export function comicTextReviewTargets(page) {
  const workflow = page.aiWorkflow;
  if (!workflow) return [];
  return workflow.plan.sections.flatMap(section => {
    if (page.projectDrawing?.mode !== 'panels') {
      const state = workflow.sections[section.id];
      return state ? [{ id: section.id, dialogues: section.dialogues, state }] : [];
    }
    return section.panels.flatMap(panel => {
      const unitKey = `s${section.id}/${panel.id}`;
      const unit = page.projectDrawing.units[unitKey];
      if (!unit?.originalImage || unit.status !== 'completed') return [];
      const target = { id: section.id, panelId: panel.id, number: panel.number, unitKey, taskId: unit.taskId };
      return [{ ...target, dialogues: section.dialogues.filter(line => line.panelId === panel.id), state: panelTextState(page, target) }];
    });
  });
}

/**
 * 保存识别、勘误选择和去字结果。逐格原图和收费收据仍由该格原任务持有。
 * @param {object} page 接收更新的漫画页。
 * @param {object} target 分区或分镜标识及关联任务号。
 * @param {Function} update 根据最新校字状态生成新状态。
 * @returns {object} 已更新的漫画页。
 */
export function updateComicTextReview(page, target, update) {
  const workflow = page.aiWorkflow;
  const key = target.unitKey ?? target.id;
  let state = update(target.unitKey ? panelTextState(page, target) : workflow.sections[key]);
  if (target.unitKey) {
    const { originalImage, ...review } = state;
    state = review;
  }
  return { ...page, aiWorkflow: { ...workflow, sections: { ...workflow.sections, [key]: state } } };
}

/**
 * 将核对结果写回原格底图及可编辑文字，按当前裁切、旋转和多边形边界映射原图坐标。
 * @param {object} page 当前页，包含原始画框及其显示位置。
 * @param {object} target 正在核对的分镜和原任务。
 * @param {object} image 待显示的清理底图。
 * @param {object|null} result 带原图像素坐标的勘误结果。
 * @returns {object} 保留原图、收据、手绘及其他分镜的漫画页。
 */
export function applyComicPanelLettering(page, target, image, result) {
  const { originalImage } = panelTextState(page, target);
  const { taskId, panelId } = target;
  // 已有手绘框可能直接收图；有旧图的框和自由规划格使用独立的生成画框。
  const frame = page.panels.find(p => p.comicAITaskId === taskId && p.comicAIRole === 'panel-image')
    || page.panels.find(p => p.id === panelId && p.section === target.id);
  const placement = frame?.image;
  if (!placement || (placement.dataUrl !== originalImage.dataUrl && placement.comicTextTaskId !== taskId)) {
    throw new Error('原图对应的画框已被移除或换图，已保留校字结果。 / Its frame was removed or replaced. The text review was saved.');
  }
  if (page.layers.find(layer => layer.id === frame.layerId)?.locked) {
    throw new Error('请先解锁分镜图层，再应用校字。 / Unlock the panel layer to apply the text changes.');
  }
  const rotation = placement.rotation || 0;
  const angle = rotation * Math.PI / 180, cos = Math.cos(angle), sin = Math.sin(angle);
  const cx = placement.x + placement.width * placement.scale / 2, cy = placement.y + placement.height * placement.scale / 2;
  // 先撤销底图旋转，再把画框裁到文字矩形内，斜切格外的原图文字不会出现在相邻格。
  const unrotatedFrame = frame.points.map(({ x, y }) => ({ x: cx + (x-cx)*cos + (y-cy)*sin, y: cy - (x-cx)*sin + (y-cy)*cos }));
  const ownText = item => item.comicAITaskId === taskId && item.comicAIRole === 'panel-text';
  const prior = new Map(page.elements.filter(ownText).map(item => [item.comicTextBlockId,item]));
  const layer = page.layers.find(ownText) || { id: createClientId(), kind: 'custom', name: 'AI 分镜文字', visible: true,
    locked: false, comicAIRole: 'panel-text', comicAITaskId: taskId };
  if (layer.locked) throw new Error('请先解锁分镜文字图层。 / Unlock the panel text layer first.');
  const letters = (result ? buildComicLetteringElements(page, target.id, image, result, placement) : []).flatMap(item => {
    const clipped = clipToBounds(unrotatedFrame, item);
    if (clipped.length < 3) return [];
    const dx = item.x + item.width/2 - cx, dy = item.y + item.height/2 - cy;
    const mask = clipped.map(({x,y}) => ({ x:(x-item.x)/item.width, y:(y-item.y)/item.height }));
    const previous = prior.get(item.comicTextBlockId);
    if (previous) {
      // 再核对同格其他行时，只改新选的对白；用户已拖动、调字或改样式的文字仍可编辑。
      return [{ ...previous, ...(previous.comicReviewText !== item.text && { text: item.text, name: item.text }),
        ...(previous.comicReviewDirection !== item.writingMode && { writingMode: item.writingMode }),
        comicReviewText: item.text, comicReviewDirection: item.writingMode }];
    }
    return [{ ...item, x:cx + dx*cos - dy*sin - item.width/2, y:cy + dx*sin + dy*cos - item.height/2,
      rotation, mask, layerId:layer.id, comicAITaskId:taskId, comicAIRole:'panel-text',
      comicReviewText:item.text, comicReviewDirection:item.writingMode }];
  });
  return { ...page, projectEdited: true, layers: letters.length && !page.layers.some(entry => entry.id === layer.id) ? [...page.layers,layer] : page.layers,
    panels: page.panels.map(p => p === frame ? { ...p, image: { ...placement, dataUrl:image.dataUrl, comicTextTaskId:taskId } } : p),
    elements: [...page.elements.filter(item => !ownText(item)), ...letters] };
}
