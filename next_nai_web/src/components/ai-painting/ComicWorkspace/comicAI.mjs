import { createClientId } from '../../../utils/browserCapabilities.mjs';
import { COMIC_LAYOUTS, clipToBounds, comicContentBounds, panelBounds, sectionBounds } from './comicDocument.mjs';
import { comicElementMatrix } from './comicElements.mjs';
import { ensureComicLayers } from './comicLayers.mjs';
import { buildNovelAIV5CharacterControl, NOVELAI_V5_DEFAULT_PARAMS, NOVELAI_V5_MEDIUM_DEFAULT_PARAMS, NOVELAI_V5_MEDIUM_MODEL_ID } from '../utils/novelAIV5Params.mjs';

/**
 * 把页面上的点限制在画框轮廓内：框外的点移到最近的边上再稍向框内收拢，不会落在相邻画框的边线上。
 * AI 制作和手动编排的角色圆点共用，拖到哪个位置都只会停在自己的画框里。
 * @param {Array<{x:number,y:number}>} points 画框轮廓顶点。
 * @param {{x:number,y:number}} point 页面坐标。
 * @returns {{x:number,y:number}} 画框内的页面坐标；本来就在框内时原样返回。
 */
export function clampPointToComicFrame(points, point) {
  let inside = false;
  let nearest = null;
  let distance = Infinity;
  for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
    const a = points[j], b = points[i];
    if ((a.y > point.y) !== (b.y > point.y) && point.x < (b.x - a.x) * (point.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
    const dx = b.x - a.x, dy = b.y - a.y;
    const t = Math.max(0, Math.min(1, ((point.x - a.x) * dx + (point.y - a.y) * dy) / (dx * dx + dy * dy)));
    const projected = { x: a.x + t * dx, y: a.y + t * dy };
    const candidate = Math.hypot(projected.x - point.x, projected.y - point.y);
    if (candidate < distance) { distance = candidate; nearest = projected; }
  }
  if (inside) return point;
  const center = points.reduce((sum, p) => ({ x: sum.x + p.x / points.length, y: sum.y + p.y / points.length }), { x: 0, y: 0 });
  return { x: nearest.x * 0.97 + center.x * 0.03, y: nearest.y * 0.97 + center.y * 0.03 };
}

/**
 * 将角色的整页归一化坐标约束在所属画框内，供画布预览、拖动和生图共同使用。
 * @param {object} page 当前漫画页。
 * @param {object} section 单区编排。
 * @param {object} instance 角色出场及其归一化坐标。
 * @returns {object} 画框、画布坐标与实际提交给模型的 center。
 */
export function comicAIControlPosition(page, section, instance) {
  const bounds = comicContentBounds(page, section.id);
  // 续画时上一格的整张成图可能在画框列表中，只用真实版式框约束下一格人物。
  const frames = page.panels.filter((panel) => panel.section === section.id && panel.type !== 'overlay'
    && (!panel.comicAIRole || (panel.comicAIRole === 'image' && !page.aiWorkflow?.projectArtwork)));
  const plannedPanel = section.panels.find((panel) => panel.id === instance.panelId);
  const frame = frames.find((panel) => panel.id === instance.panelId)
    || (frames.length === 1 ? frames[0] : frames[(plannedPanel?.number || 1) - 1]);
  let point = { x: bounds.x + Math.min(1, Math.max(0, instance.center.x)) * bounds.width,
    y: bounds.y + Math.min(1, Math.max(0, instance.center.y)) * bounds.height };
  if (plannedPanel?.points?.length >= 3 && !frames.some((panel) => panel.id === instance.panelId)) {
    const polygon = plannedPanel.points.map((p) => ({ x: bounds.x + p.x * bounds.width, y: bounds.y + p.y * bounds.height }));
    point = clampPointToComicFrame(polygon, point);
  } else if (frame) point = clampPointToComicFrame(frame.points, point);
  return { frame, point, center: { x: (point.x - bounds.x) / bounds.width, y: (point.y - bounds.y) / bounds.height } };
}

/**
 * 将预览时修正过的画框坐标写入计划，确保预览与实际生图使用同一份数据。
 * @param {object} page 当前漫画页。
 * @param {object} plan 完整编排。
 * @returns {object} 带规范坐标的编排副本。
 */
export function positionComicAIControls(page, plan) {
  return { ...plan, sections: plan.sections.map((section) => ({ ...section,
    useCoords: section.instances.length ? true : section.useCoords,
    instances: section.instances.map((instance) => ({ ...instance, center: comicAIControlPosition(page, section, instance).center })),
  })) };
}

function comicTextContent(section, model) {
  const content = [...section.dialogues].sort((left, right) => left.order - right.order).map((dialogue) => dialogue.text).join('\n\n');
  // 官方文字上限包括空格和换行；按 Unicode 字符计数，不把表情误算成两个 UTF-16 单元。
  const limit = model === 'nai-diffusion-5-curated' ? 374 : 750;
  if (Array.from(content).length > limit) throw new Error(`第 ${section.id + 1} 页文字超过 ${limit} 字符（含空格与换行），请缩短对白。 / Page ${section.id + 1} text exceeds ${limit} characters, including spaces and newlines.`);
  return content;
}

/**
 * 让对白只保存在 dialogues 中，接收计划和构建请求时都清理明确的重复文字。
 * @param {object} section 已通过结构校验的单区编排。
 * @returns {object} 保留其他提示词与权重的编排副本，不修改传入对象。
 */
function cleanComicAIVisualPrompts(section) {
  const textBlock = /(?:^|\n)[\t ]*Text[\t ]*:[\t ]*([\s\S]*)$/i;
  const knownText = new Set(section.dialogues.map((dialogue) => dialogue.text).filter(Boolean));
  for (const prompt of [section.globalPrompt, ...section.panels.map((panel) => panel.summary), ...section.instances.map((instance) => instance.prompt)]) {
    const previous = prompt.match(textBlock);
    if (previous) for (const line of previous[1].split(/\n[\t ]*\n/)) if (line.trim()) knownText.add(line.trim());
  }
  const cleanVisualPrompt = (prompt) => {
    let visual = prompt.replace(textBlock, '').trim();
    for (const line of knownText) {
      visual = visual.replaceAll(JSON.stringify(line), '');
      for (const [open, close] of [['"', '"'], ['“', '”'], ['「', '」'], ['『', '』']]) visual = visual.replaceAll(`${open}${line}${close}`, '');
    }
    return visual.replace(/,\s*,/g, ',').replace(/^[,\s]+|[,\s]+$/g, '');
  };
  return { ...section, globalPrompt: cleanVisualPrompt(section.globalPrompt),
    panels: section.panels.map((panel) => ({ ...panel, summary: cleanVisualPrompt(panel.summary) })),
    instances: section.instances.map((instance) => ({ ...instance, prompt: cleanVisualPrompt(instance.prompt) })) };
}

/**
 * 将现有漫画页整理为故事编排输入，多格只提供参考位置，不作为生成后的裁切模板。
 * @param {object} page 当前漫画页。
 * @param {'ltr'|'rtl'} readingDirection 同一行分镜的阅读方向，默认从左到右。
 * @param {object} options respectSingleFrame 表示用户明确要求沿用已有单格。
 * @returns {Array<object>} 每区固定请求尺寸及归一化参考分镜；单框页允许模型自由编排。
 */
export function buildComicAISections(page, readingDirection = 'ltr', { respectSingleFrame = false } = {}) {
  const ready = ensureComicLayers(page);
  const visibleLayers = new Set(ready.layers.filter((layer) => layer.visible).map((layer) => layer.id));
  return Array.from({ length: COMIC_LAYOUTS[page.layout].sections }, (_, id) => {
    const bounds = comicContentBounds(page, id);
    const panels = ready.panels.filter((panel) => panel.type !== 'overlay' && !panel.comicAIRole && panel.section === id && visibleLayers.has(panel.layerId))
      .flatMap((panel) => {
        const points = clipToBounds(panel.points, bounds);
        if (points.length < 3) return [];
        return [{ panel, points, bounds: panelBounds(points) }];
      }).filter(({ bounds: box }) => box.width > 0 && box.height > 0);
    // 同一水平带内按阅读方向排序，避免有意错开一点高度的画框被误排到下一行。
    panels.sort((left, right) => {
      const overlap = Math.min(left.bounds.y + left.bounds.height, right.bounds.y + right.bounds.height) - Math.max(left.bounds.y, right.bounds.y);
      if (overlap > Math.min(left.bounds.height, right.bounds.height) / 2) return (left.bounds.x - right.bounds.x) * (readingDirection === 'rtl' ? -1 : 1);
      return left.bounds.y - right.bounds.y || left.bounds.x - right.bounds.x;
    });
    const portrait = page.layout === 'portrait' || (page.layout === 'spreadPortrait' && page.layoutVersion !== 2);
    return {
      id, width: portrait ? 832 : 1216, height: portrait ? 1216 : 832,
      referencePanels: panels.length > 1 || respectSingleFrame ? panels.map(({ panel, points, bounds: box }, index) => ({
        id: panel.id, number: index + 1,
        center: { x: (box.x + box.width / 2 - bounds.x) / bounds.width, y: (box.y + box.height / 2 - bounds.y) / bounds.height },
        width: box.width / bounds.width, height: box.height / bounds.height,
        points: points.map(({x,y}) => ({ x: Math.min(1,Math.max(0,(x - bounds.x) / bounds.width)), y: Math.min(1,Math.max(0,(y - bounds.y) / bounds.height)) })),
      })) : [],
    };
  });
}

/**
 * 检查编排能否被编辑器和生成流程读取，不把剧情、台词或角色完整度作为生成门槛。
 * @param {object} plan version 1 的完整漫画编排。
 * @param {object} options model 默认 V5 Full；forGeneration 默认 true，导入编辑草稿时设为 false，仅检查结构。
 * @returns {object} 生成时返回已清理重复对白的编排副本；仅校验导入时保留原对象。结构不完整时抛出错误。
 */
export function validateComicAIPlan(plan, { model = 'nai-diffusion-5-full', forGeneration = true, drawDialogues = true } = {}) {
  const identified = (items) => Array.isArray(items) && items.every((item) => item && typeof item.id === 'string' && item.id.length > 0) && new Set(items.map((item) => item.id)).size === items.length;
  const coordinate = (value) => typeof value === 'number' && Number.isFinite(value);
  if (!plan || plan.version !== 1 || typeof plan.summary !== 'string' || !identified(plan.characters) || !Array.isArray(plan.sections) || !plan.sections.length || plan.sections.length > 2) throw new Error('Invalid comic AI plan.');
  if (plan.storyDraft !== undefined && typeof plan.storyDraft !== 'string') throw new Error('Invalid comic AI story draft.');
  if (plan.visualStyle !== undefined && typeof plan.visualStyle !== 'string') throw new Error('Invalid comic AI visual style.');
  if (plan.planningModels !== undefined && (!plan.planningModels || typeof plan.planningModels.story !== 'string' || typeof plan.planningModels.format !== 'string'
    || (plan.planningModels.extract !== undefined && typeof plan.planningModels.extract !== 'string'))) throw new Error('Invalid comic AI planning models.');
  if (plan.characters.some((character) => typeof character.name !== 'string' || typeof character.appearance !== 'string')) throw new Error('Invalid comic AI character.');
  const sectionIds = new Set();
  for (const section of plan.sections) {
    if (!Number.isInteger(section.id) || section.id < 0 || section.id > 1 || sectionIds.has(section.id)
      || !((section.width === 832 && section.height === 1216) || (section.width === 1216 && section.height === 832))
      || typeof section.globalPrompt !== 'string' || typeof section.negativePrompt !== 'string'
      || !identified(section.panels)
      || !identified(section.instances) || section.instances.length > 22 || !identified(section.dialogues)) throw new Error('Invalid comic AI section.');
    sectionIds.add(section.id);
    if (section.panels.some((panel) => !Number.isInteger(panel.number) || typeof panel.summary !== 'string')) throw new Error('Invalid comic AI panel.');
    if (section.panels.some((panel) => panel.bounds !== undefined && (!['x', 'y', 'width', 'height'].every((key) => coordinate(panel.bounds?.[key]))
      || panel.bounds.width <= 0 || panel.bounds.height <= 0))) throw new Error('Invalid comic AI panel bounds.');
    if (section.panels.some((panel) => panel.points !== undefined && (!Array.isArray(panel.points) || panel.points.length < 3
      || panel.points.some((point) => !coordinate(point?.x) || !coordinate(point?.y))))) throw new Error('Invalid comic frame outline.');
    if (section.instances.some((instance) => typeof instance.panelId !== 'string' || (instance.characterId !== null && typeof instance.characterId !== 'string')
      || typeof instance.prompt !== 'string' || typeof instance.negativePrompt !== 'string' || !coordinate(instance.center?.x) || !coordinate(instance.center?.y))) throw new Error('Invalid comic AI instance.');
    if (section.dialogues.some((dialogue) => typeof dialogue.panelId !== 'string' || (dialogue.speakerId !== null && typeof dialogue.speakerId !== 'string')
      || typeof dialogue.text !== 'string' || !['speech', 'narration', 'sfx'].includes(dialogue.type) || !['horizontal', 'vertical'].includes(dialogue.direction)
      || !Number.isInteger(dialogue.order))) throw new Error('Invalid comic AI dialogue.');
    // 缺少对白、人物记录或重复排序不影响请求执行；这里只检查每张图的真实文字容量。
    if (forGeneration && drawDialogues) comicTextContent(section, model);
  }
  // 首次收到计划即移除画面提示里的重复对白，随后编辑 dialogues 不会把旧台词带回请求。
  return forGeneration ? { ...plan, sections: plan.sections.map(cleanComicAIVisualPrompts) } : plan;
}

/**
 * 将一页编排变成现有图像生成服务可直接执行的 V5 参数。
 * @param {object} section 已校验的单区编排，包含角色实例与对白。
 * @param {object} options characters 为人物固定外观；另含模型、质量提示后缀与种子，质量词放在 Text 清单之前。
 * @returns {object} 带精确角色坐标的普通生成参数，一次只请求一张图。
 */
export function buildComicAIParams(section, { characters = [], model = 'nai-diffusion-5-full', qualitySuffix = 'best quality, amazing quality, very aesthetic, highres', seed = '', drawDialogues = true, singleFrame = false } = {}) {
  section = cleanComicAIVisualPrompts(section);
  const dialogues = drawDialogues ? [...section.dialogues].sort((left, right) => left.order - right.order) : [];
  const text = drawDialogues ? comicTextContent(section, model) : '';
  const panelLocations = new Map(section.panels.map((panel) => {
    let location = `Panel ${panel.number}`;
    if (panel.bounds) {
      const x = panel.bounds.x + panel.bounds.width / 2, y = panel.bounds.y + panel.bounds.height / 2;
      location += `, ${y < 1 / 3 ? 'upper' : y > 2 / 3 ? 'lower' : 'middle'} ${x < 1 / 3 ? 'left' : x > 2 / 3 ? 'right' : 'center'} area`;
    }
    return [panel.id, location];
  }));
  // 空镜没有人物实例，仍需把每格可绘制的镜头描述传给生图模型。
  const panelShots = singleFrame ? [] : section.panels.filter((panel) => panel.summary).map((panel) => `${panelLocations.get(panel.id)}: ${panel.summary}`);
  const speakers = new Map(dialogues.filter((dialogue) => dialogue.type === 'speech' && dialogue.speakerId !== null).map((dialogue) => [dialogue.id,
    section.instances.find((instance) => instance.panelId === dialogue.panelId && instance.characterId === dialogue.speakerId)?.id]));
  const characterTabs = section.instances.map((instance) => {
    // 新计划的出场提示已经包含当时的完整外观，避免把人物表里的旧服装重新加回去。
    const appearance = section.characterPromptsComplete === true ? '' : characters.find((character) => character.id === instance.characterId)?.appearance;
    const lines = dialogues.filter((dialogue) => speakers.get(dialogue.id) === instance.id);
    const spoken = lines.map((dialogue) => {
      const vertical = dialogue.direction === 'vertical';
      // 生图时就引导文字方向和容器比例，避免后续把横排文字塞进模型生成的细长竖气泡。
      const shape = vertical ? 'tall' : 'wide';
      return `speaking, ${shape} speech bubble with tail pointing to this character, ${vertical ? 'vertical text' : 'horizontal text'}, ${JSON.stringify(dialogue.text)}`;
    });
    return {
      id: instance.id, name: instance.characterId || '场景', prompt: [appearance, instance.prompt, ...spoken].filter(Boolean).join(', '),
      uc: instance.negativePrompt, center: { ...instance.center }, isTemporarilyDisabled: false,
    };
  });
  const unboundText = dialogues.filter((dialogue) => !speakers.get(dialogue.id)).map((dialogue) => {
    const vertical = dialogue.direction === 'vertical';
    const shape = vertical ? 'tall' : 'wide';
    // 画外音、旁白和拟声词属于画面提示，不借用入镜人物的角色槽。
    const container = dialogue.type === 'narration' ? `${shape} narrator box` : dialogue.type === 'sfx' ? 'sound effect'
      : `off-screen voice, ${shape} speech bubble coming from outside the panel frame`;
    const location = singleFrame ? '' : `${panelLocations.get(dialogue.panelId)}: `;
    return `${location}${container}, ${vertical ? 'vertical text' : 'horizontal text'}, ${JSON.stringify(dialogue.text)}`;
  });
  const global = [section.globalPrompt, qualitySuffix.trim(), ...panelShots, ...unboundText].filter(Boolean).join(', ');
  return {
    ...NOVELAI_V5_DEFAULT_PARAMS,
    ...(model === NOVELAI_V5_MEDIUM_MODEL_ID ? NOVELAI_V5_MEDIUM_DEFAULT_PARAMS : {}),
    model, width: section.width, height: section.height, seed, batchSize: 1,
    positivePrompt: dialogues.length ? `${global}\nText: ${text}` : global,
    negativePrompt: [section.negativePrompt, !drawDialogues && 'text, watermark, lettering, speech bubble'].filter(Boolean).join(', '),
    characterPositionMode: section.useCoords === false ? 'auto' : 'custom',
    characterControl: buildNovelAIV5CharacterControl(characterTabs, section.useCoords !== false),
  };
}

/**
 * 将整张生成图完整放入分区内容区，旧尺寸页面也不会裁掉边缘剧情。
 * @param {object} page 接收图片的漫画页。
 * @param {number} sectionId 分区编号。
 * @param {{width:number,height:number}} image 原始图片尺寸。
 * @returns {{x:number,y:number,width:number,height:number,scale:number}} 页面坐标中的图片放置参数，width/height 保留原图尺寸。
 */
export function comicAIImagePlacement(page, sectionId, image) {
  const effect = page.aiWorkflow?.plan?.sections.find((section) => section.id === sectionId)?.frameEffect;
  const edge = effect?.kind === 'bleed' ? effect.edge : null;
  const bounds = edge ? sectionBounds(page, sectionId) : comicContentBounds(page, sectionId);
  const scale = Math.min(bounds.width / image.width, bounds.height / image.height);
  const dx = bounds.width - image.width * scale, dy = bounds.height - image.height * scale;
  // 自定义画布与原图比例不同时，出血一侧必须贴到纸边，另一侧保留完整图像。
  return { x: bounds.x + dx * (edge === 'left' ? 0 : edge === 'right' ? 1 : 0.5),
    y: bounds.y + dy * (edge === 'top' ? 0 : edge === 'bottom' ? 1 : 0.5), width: image.width, height: image.height, scale };
}

/**
 * 记录会影响指定分区结果的编辑内容，忽略工作流状态与保存时间。
 * @param {object} page 当前漫画页。
 * @param {number} sectionId 需要检测修改的分区编号。
 * @param {object} options portable 表示项目副本，页编号变化不算修改画作。
 * @returns {string} 可与任务发起时比较的稳定内容快照。
 */
export function comicAISectionFingerprint(page, sectionId, { portable = false } = {}) {
  const ready = ensureComicLayers(page);
  const bounds = sectionBounds(page, sectionId);
  const overlaps = (box) => box.x < bounds.x + bounds.width && box.x + box.width > bounds.x && box.y < bounds.y + bounds.height && box.y + box.height > bounds.y;
  // 模板编号是目录引用，导入副本时会重新分配，不属于待应用图片的画面内容。
  const panels = ready.panels.filter((panel) => panel.section === sectionId || (panel.type === 'overlay' && overlaps(panelBounds(panel))))
    .map((panel) => {
      if (!panel.sourceTemplateId) return panel;
      const { sourceTemplateId, ...appearance } = panel;
      return appearance;
    });
  const strokes = ready.strokes.filter((stroke) => {
    const box = panelBounds(stroke.points);
    return overlaps({ x: box.x - stroke.width / 2, y: box.y - stroke.width / 2, width: box.width + stroke.width, height: box.height + stroke.width });
  });
  const elements = ready.elements.filter((element) => {
    const matrix = comicElementMatrix(element);
    return overlaps(panelBounds([[0, 0], [element.width, 0], [element.width, element.height], [0, element.height]].map(([x, y]) => ({ x: matrix[0] * x + matrix[2] * y + matrix[4], y: matrix[1] * x + matrix[3] * y + matrix[5] }))));
  });
  const layerIds = new Set([...panels, ...strokes, ...elements].map((item) => item.layerId));
  return JSON.stringify({ id: portable ? undefined : page.id, layout: page.layout, layoutVersion: page.layoutVersion, width: page.width, height: page.height,
    layers: ready.layers.filter((layer) => layerIds.has(layer.id)), panels, strokes, elements, fonts: ready.fonts });
}

/**
 * 用完整整页图替换目标区的旧排版，保留新生成原图并让清理后的底图、文字可分别编辑。
 * @param {object} page 原漫画页，不会被原地修改。
 * @param {number} sectionId 目标分区编号。
 * @param {{dataUrl:string,width:number,height:number}} image 显示底图，可以是原图或去字后的图。
 * @param {object} options originalImage 为可选原图；taskId 关联同次生成；textElements 为页面坐标的文字元素。
 * @returns {object} 替换后的新页面；同一任务重建不会累积隐藏原图或文字。
 */
export function applyComicAIImage(page, sectionId, image, { originalImage, taskId = null, textElements = [] } = {}) {
  const ready = ensureComicLayers(page);
  const bounds = sectionBounds(page, sectionId);
  const overlaps = (box) => box.x < bounds.x + bounds.width && box.x + box.width > bounds.x && box.y < bounds.y + bounds.height && box.y + box.height > bounds.y;
  const previousOriginal = ready.panels.find((panel) => panel.comicAISectionId === sectionId && panel.comicAIRole === 'original' && panel.comicAITaskId === taskId);
  const source = originalImage || previousOriginal?.image || image;
  // 项目页校字只换本次生成的图层；既有手绘框、台词和其他版本可继续编辑。
  const preserveArtwork = Boolean(page.aiWorkflow?.projectArtwork);
  const replacedLayerIds = new Set(ready.layers.filter((layer) => layer.comicAISectionId === sectionId).map((layer) => layer.id));
  const sameTask = (item) => item.comicAISectionId === sectionId && item.comicAITaskId === taskId;
  const originalLayer = { id: createClientId(), kind: 'custom', name: 'AI 生成原图', visible: false, locked: true, comicAISectionId: sectionId, comicAIRole: 'original', comicAITaskId: taskId };
  const imageLayer = { ...originalLayer, id: createClientId(), name: 'AI 漫画底图', visible: true, locked: false, comicAIRole: 'image' };
  const textLayer = { ...imageLayer, id: createClientId(), name: 'AI 可编辑文字', comicAIRole: 'text' };
  if (preserveArtwork) {
    for (const layer of [originalLayer, imageLayer, textLayer]) {
      const previous = ready.layers.find((entry) => sameTask(entry) && entry.comicAIRole === layer.comicAIRole);
      if (previous) layer.id = previous.id;
    }
  }
  const panels = ready.panels.filter((panel) => preserveArtwork ? !sameTask(panel)
    : !replacedLayerIds.has(panel.layerId) && panel.section !== sectionId && !(panel.type === 'overlay' && overlaps(panelBounds(panel))));
  for (const [asset, layer] of [[source, originalLayer], [image, imageLayer]]) {
    const placement = comicAIImagePlacement(page, sectionId, asset);
    const { x, y, scale, width, height } = placement;
    panels.push({ id: createClientId(), type: 'regular', section: sectionId, layerId: layer.id, order: 0, borderWidth: 0, task: null,
      comicAISectionId: sectionId, comicAIRole: layer.comicAIRole, comicAITaskId: taskId,
      points: [{ x, y }, { x: x + width * scale, y }, { x: x + width * scale, y: y + height * scale }, { x, y: y + height * scale }],
      image: { dataUrl: asset.dataUrl, ...placement, rotation: 0 } });
  }
  const elements = ready.elements.filter((element) => {
    if (preserveArtwork) return !sameTask(element);
    if (replacedLayerIds.has(element.layerId)) return false;
    const matrix = comicElementMatrix(element);
    return !overlaps(panelBounds([[0, 0], [element.width, 0], [element.width, element.height], [0, element.height]].map(([x, y]) => ({ x: matrix[0] * x + matrix[2] * y + matrix[4], y: matrix[1] * x + matrix[3] * y + matrix[5] }))));
  });
  const strokes = ready.strokes.filter((stroke) => {
    if (preserveArtwork) return true;
    if (replacedLayerIds.has(stroke.layerId)) return false;
    const box = panelBounds(stroke.points);
    return !overlaps({ x: box.x - stroke.width / 2, y: box.y - stroke.width / 2, width: box.width + stroke.width, height: box.height + stroke.width });
  });
  const layers = ready.layers.filter((layer) => preserveArtwork || !replacedLayerIds.has(layer.id));
  // 手绘笔迹、气泡层继续叠在项目成图上。既有画框和图片仍留在其原层。
  const insert = preserveArtwork ? layers.findIndex((layer) => layer.kind === 'overlays' || layer.kind === 'dialogue') : -1;
  const newArt = [originalLayer, imageLayer].filter((layer) => !layers.some((existing) => existing.id === layer.id));
  layers.splice(insert < 0 ? layers.length : insert, 0, ...newArt);
  if (textElements.length && !layers.some((layer) => layer.id === textLayer.id)) layers.push(textLayer);
  return { ...ready, updatedAt: Date.now(), panels, strokes, layers,
    elements: [...elements, ...textElements.map((element, order) => ({ ...element, layerId: textLayer.id, order, comicAISectionId: sectionId, comicAIRole: 'text', comicAITaskId: taskId }))] };
}
