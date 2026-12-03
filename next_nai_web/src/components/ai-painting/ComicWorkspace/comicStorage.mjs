import { createClientId } from '../../../utils/browserCapabilities.mjs';
import { ensureComicLayers, getComicRenderItems } from './comicLayers.mjs';
import { comicElementMatrix, comicElementSvg, loadComicFonts } from './comicElements.mjs';
import { portableComicPage } from './comicProject.mjs';
import { readStoredComicProject } from './comicProjectPlanner.mjs';

let databasePromise;

function openComicDatabase() {
  if (!databasePromise) {
    databasePromise = new Promise((resolve, reject) => {
      // 第 2 版新增漫画项目；已有页面、模板和草稿原样保留。
      const request = indexedDB.open('novelai-comic-workspace', 2);
      request.onupgradeneeded = () => {
        for (const name of ['pages', 'templates', 'drafts', 'projects']) {
          if (!request.result.objectStoreNames.contains(name)) request.result.createObjectStore(name, { keyPath: 'id' });
        }
      };
      request.onsuccess = () => {
        request.result.onversionchange = () => {
          request.result.close();
          databasePromise = undefined;
        };
        resolve(request.result);
      };
      request.onerror = () => {
        databasePromise = undefined;
        reject(request.error);
      };
      request.onblocked = () => {
        databasePromise = undefined;
        reject(new Error('Close other comic editor tabs to update the comic library.'));
      };
    });
  }
  return databasePromise;
}

// 等事务真正提交后才显示保存成功，避免浏览器配额不足时误报。
async function writeRecord(storeName, operation, value) {
  const database = await openComicDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(storeName, 'readwrite');
    transaction.objectStore(storeName)[operation](value);
    transaction.oncomplete = () => resolve(value);
    transaction.onabort = () => reject(transaction.error || new Error('Comic library transaction aborted.'));
    transaction.onerror = () => reject(transaction.error);
  });
}

/**
 * 读取当前浏览器的漫画库，已保存页面按手动顺序排列，项目按最近修改排列。
 * @returns {Promise<{pages:Array,templates:Array,projects:Array,draft:object|null,draftSaved:boolean,canvasDefaults:object|null}>} 漫画页、自定义模板、漫画项目、上次草稿和新建画布的默认单页尺寸。
 */
export async function loadComicLibrary() {
  const database = await openComicDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(['pages', 'templates', 'drafts', 'projects'], 'readonly');
    const pages = transaction.objectStore('pages').getAll();
    const templates = transaction.objectStore('templates').getAll();
    const projects = transaction.objectStore('projects').getAll();
    const drafts = transaction.objectStore('drafts');
    const draft = drafts.get('current');
    const canvasDefaults = drafts.get('canvas-defaults');
    let oldProjectDraft;
    draft.onsuccess = () => {
      if (draft.result) return;
      // 旧版按项目编号保存草稿；只有尚未使用新版草稿位时才恢复上次编辑的那份。
      const active = drafts.get('active-project');
      active.onsuccess = () => { if (active.result) oldProjectDraft = drafts.get(active.result.projectId); };
    };
    transaction.oncomplete = () => {
      try {
        for (const page of pages.result) if (page.projectBeatId && !page.projectPageId) page.projectPageId = page.projectBeatId;
        const canvases = new Map(pages.result.map((page) => [page.id, page]));
        let current = draft.result?.page ?? oldProjectDraft?.result?.page;
        const saved = canvases.get(current?.id);
        if (saved && (draft.result?.savedWithLibrary || (oldProjectDraft && (saved.storageRevision || 0) > (current.storageRevision || 0)))) current = saved;
        if (current?.projectBeatId && !current.projectPageId) current.projectPageId = current.projectBeatId;
        if (current) canvases.set(current.id, current);
        const works = projects.result.map((project) => readStoredComicProject(project, canvases)).sort((a, b) => b.updatedAt - a.updatedAt);
        // 早期画布可能仅在项目页或历史版本中记录归属，按确切的页面编号恢复。
        const projectIds = new Set(works.map((work) => work.id));
        const linked = new Map();
        for (const work of works) for (const entry of work.pages) {
          for (const id of [entry.comicPageId, ...(entry.versions || [])]) if (id) linked.set(id, work.id);
        }
        const withOwner = (sheet) => {
          const owner = [sheet.projectId, linked.get(sheet.id), sheet.frameTarget?.projectId].find((id) => projectIds.has(id));
          if (owner) return ensureComicLayers({ ...sheet, projectId: owner });
          if (sheet.projectId || sheet.frameTarget) return ensureComicLayers({ ...sheet, projectId: null, frameTarget: null, projectPageId: null });
          return ensureComicLayers(sheet);
        };
        resolve({
          pages: pages.result.sort((a, b) => a.order - b.order || a.createdAt - b.createdAt).map(withOwner),
          templates: templates.result.sort((a, b) => a.createdAt - b.createdAt),
          projects: works,
          draft: current ? withOwner(current) : null, draftSaved: Boolean(draft.result?.savedWithLibrary),
          canvasDefaults: canvasDefaults.result?.size ?? null,
        });
      } catch (error) { reject(error); }
    };
    transaction.onabort = () => reject(transaction.error || new Error('Comic library transaction aborted.'));
    transaction.onerror = () => reject(transaction.error);
  });
}

/**
 * 暂存正在编辑的完整页面，刷新后可继续编辑。
 * @param {object|null} page 当前页面，null 表示清除草稿。
 * @param {boolean} savedWithLibrary 切到已保存的页面时，刷新后沿用页面库的最新版本。
 * @returns {Promise<void>} 草稿事务提交后完成。
 */
export async function saveComicDraft(page, savedWithLibrary = false) {
  await writeRecord('drafts', 'put', { id: 'current', page: page ? ensureComicLayers(page) : null, savedWithLibrary });
}

/**
 * 独立保存用户确认的默认单页尺寸，打开旧页面或更新草稿不会覆盖它。
 * @param {{width:number,height:number}} size 单页短边和长边；拆分奇数双页时可含半像素。
 * @returns {Promise<void>} 默认尺寸事务提交后完成。
 */
export async function saveComicCanvasDefaults(size) {
  await writeRecord('drafts', 'put', { id: 'canvas-defaults', size });
}

// 只比较派单状态，避免每次保存都复制或比较整幅原图。
function drawingState(drawing) {
  if (!drawing) return '';
  return JSON.stringify([drawing.revision, drawing.mode, Object.entries(drawing.units).map(([key, unit]) =>
    [key, unit.taskId, unit.status, unit.receipt?.jobId])]);
}

/**
 * 保存漫画页，新页面放到列表末尾；传入 order 可调整已有页顺序。
 * @param {object} page 页面及可选的 order 顺序号。
 * @param {object} options 可在同一事务关联项目或当前草稿。绘图时传入开始修改前的状态，识别其他标签已受理的订单。
 * @returns {Promise<object>} 含最终顺序号和保存时间的页面。
 */
export async function saveComicPage(page, { project, draft = false, baseDrawing = page.projectDrawing, resultTaskId, update } = {}) {
  const database = await openComicDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(['pages', ...(project ? ['projects'] : []), ...(draft ? ['drafts'] : [])], 'readwrite');
    const store = transaction.objectStore('pages');
    const request = store.get(page.id);
    let saved;
    request.onsuccess = () => {
      const existing = request.result;
      if (existing && drawingState(existing.projectDrawing) !== drawingState(baseDrawing)) {
        // 晚到的原图只允许并回原任务；过时的编辑页和重复派单不能覆盖较新的回执。
        if (resultTaskId && update && Object.values(existing.projectDrawing?.units || {}).some((unit) => unit.taskId === resultTaskId)) {
          page = update(existing);
        } else {
          transaction.abort();
          reject(new Error('另一页面已更新绘图进度，请刷新后继续。 / Drawing progress changed in another tab. Reload to continue.'));
          return;
        }
      }
      const writePage = (order) => {
        saved = { ...ensureComicLayers(page), order, updatedAt: Date.now() };
        store.put(saved);
        if (project) transaction.objectStore('projects').put(project);
        if (draft) transaction.objectStore('drafts').put({ id: 'current', page: saved, savedWithLibrary: true });
      };
      const order = page.order ?? existing?.order;
      if (order != null) { writePage(order); return; }
      // 新建画布才需要查找最后一页。逐条读取，避免把所有历史原图同时复制进内存。
      let lastOrder = -1;
      const cursor = store.openCursor();
      cursor.onsuccess = () => {
        const row = cursor.result;
        if (!row) { writePage(lastOrder + 1); return; }
        lastOrder = Math.max(lastOrder, row.value.order);
        row.continue();
      };
    };
    transaction.oncomplete = () => resolve(saved);
    transaction.onabort = () => reject(transaction.error || new Error('Comic page save aborted.'));
    transaction.onerror = () => reject(transaction.error);
  });
}

/**
 * 交换两个相邻画布的顺序，一起提交，保留其他标签刚保存的画布内容。
 * @param {string} id 要移动的画布编号。
 * @param {string} neighborId 同一页面库中的相邻画布编号。
 * @param {string|null} projectId 当前画布已确认的项目归属，旧画布可能只在项目记录里保存此信息。
 * @returns {Promise<Array>} 两张画布交换后的存储记录。
 */
export async function swapComicPageOrder(id, neighborId, projectId) {
  const database = await openComicDatabase();
  return new Promise((resolve, reject) => {
    const tx = database.transaction('pages', 'readwrite');
    const store = tx.objectStore('pages');
    const left = store.get(id), right = store.get(neighborId);
    let moved;
    right.onsuccess = () => {
      if (!left.result || !right.result) { tx.abort(); return; }
      moved = [{ ...left.result, projectId, order: right.result.order }, { ...right.result, projectId, order: left.result.order }];
      moved.forEach((sheet) => store.put(sheet));
    };
    tx.oncomplete = () => resolve(moved);
    tx.onabort = tx.onerror = () => reject(tx.error || new Error('Comic page reorder aborted.'));
  });
}

/**
 * 从当前浏览器漫画库移除一个已保存页面。
 * @param {string} id 要删除的页面编号。
 * @returns {Promise<void>} 删除事务提交后完成。
 */
export async function deleteComicPage(id) {
  const database = await openComicDatabase();
  await new Promise((resolve, reject) => {
    const transaction = database.transaction(['pages', 'drafts'], 'readwrite');
    transaction.objectStore('pages').delete(id);
    const drafts = transaction.objectStore('drafts');
    const current = drafts.get('current');
    // 用空草稿覆盖旧页，刷新时也不会重新载入旧版的项目草稿位。
    current.onsuccess = () => { if (current.result?.page?.id === id) drafts.put({ id: 'current', page: null }); };
    transaction.oncomplete = resolve;
    transaction.onabort = () => reject(transaction.error || new Error('Comic page deletion aborted.'));
    transaction.onerror = () => reject(transaction.error);
  });
}

/**
 * 保存漫画项目（故事设定、角色卡、章节、页面节拍与对话记录）。
 * @param {object} project 完整项目。
 * @returns {Promise<object>} 已保存的项目。
 */
export async function saveComicProject(project) {
  return writeRecord('projects', 'put', project);
}

/**
 * 删除漫画项目本身；属于该项目的画布页保留在页面库中。
 * @param {string} id 项目编号。
 * @returns {Promise<void>} 删除事务提交后完成。
 */
export async function deleteComicProject(id) {
  const database = await openComicDatabase();
  await new Promise((resolve, reject) => {
    const tx = database.transaction(['projects', 'pages', 'drafts', 'templates'], 'readwrite');
    tx.objectStore('projects').delete(id);
    for (const name of ['pages', 'drafts', 'templates']) {
      const request = tx.objectStore(name).openCursor();
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        const record = cursor.value;
        const sheet = name === 'drafts' ? record.page : record;
        if (sheet?.projectId === id) {
          const independent = { ...sheet, projectId: null };
          if (name !== 'templates') { independent.projectPageId = null; independent.frameTarget = null; }
          cursor.update(name === 'drafts' ? { ...record, page: independent } : independent);
        }
        cursor.continue();
      };
    }
    tx.oncomplete = resolve;
    tx.onabort = tx.onerror = () => reject(tx.error || new Error('Comic project deletion aborted.'));
  });
}

/**
 * 保存只有画框形状的自定义模板，供单页或跨页套用。
 * @param {object} template createComicTemplate 创建的模板。
 * @returns {Promise<object>} 已保存的模板。
 */
export async function saveComicTemplate(template) {
  return writeRecord('templates', 'put', template);
}

/**
 * 从当前浏览器移除一个自定义模板。
 * @param {string} id 要删除的模板编号。
 * @returns {Promise<void>} 删除事务提交后完成。
 */
export async function deleteComicTemplate(id) {
  await writeRecord('templates', 'delete', id);
}

/**
 * 将已验证的项目作为新副本一次性导入，保留原漫画库和导入前尚未保存的页面。
 * @param {{pages:Array,templates:Array,projects?:Array,activePageId:string}} project 完整项目编辑数据，可含漫画项目。
 * @param {object|null} currentPage 导入前需要保留的当前草稿。
 * @param {string|null} targetProjectId 仅导入独立画布包时，新副本归入当前打开的项目。
 * @returns {Promise<{pages:Array,templates:Array,projects:Array,draft:object}>} 事务提交后的漫画库、新导入的漫画项目及打开的导入页面。
 */
export async function importComicProject(project, currentPage = null, targetProjectId = null) {
  const database = await openComicDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(['pages', 'templates', 'drafts', 'projects'], 'readwrite');
    const pageStore = transaction.objectStore('pages');
    const templateStore = transaction.objectStore('templates');
    // 页面和漫画项目都换成新编号，项目里的页面关联随之改写，重复导入不会互相覆盖。
    const projectIds = new Map((project.projects || []).map((item) => [item.id, createClientId()]));
    const linkedOwners = new Map();
    for (const work of project.projects || []) for (const entry of work.pages) {
      for (const id of [entry.comicPageId, ...(entry.versions || [])]) if (id) linkedOwners.set(id, work.id);
    }
    const pageIds = new Map(project.pages.map((page) => [page.id, createClientId()]));
    const templateIds = new Map(project.templates.map((item) => [item.id, createClientId()]));
    const existingPages = pageStore.getAll();
    const existingTemplates = templateStore.getAll();
    let result;
    existingTemplates.onsuccess = () => {
      const pages = existingPages.result.sort((a, b) => a.order - b.order);
      let nextOrder = Math.max(-1, ...pages.map((page) => page.order)) + 1;
      if (currentPage) {
        const index = pages.findIndex((page) => page.id === currentPage.id);
        const saved = { ...ensureComicLayers(currentPage), order: index < 0 ? nextOrder++ : pages[index].order, updatedAt: Date.now() };
        if (index < 0) pages.push(saved); else pages[index] = saved;
        pageStore.put(saved);
      }
      let draft;
      for (const page of project.pages) {
        // 新页面编号避免重复导入覆盖原作，也不会接收旧页面尚未结束的生成结果。
        const copy = { ...portableComicPage(page, pageIds.get(page.id)), order: nextOrder++, updatedAt: Date.now() };
        const owner = projectIds.get(page.projectId) || projectIds.get(linkedOwners.get(page.id)) || projectIds.get(page.frameTarget?.projectId);
        for (const sheet of [copy, copy.aiWorkflow?.referenceSnapshot].filter(Boolean)) {
          sheet.projectId = owner || (projectIds.size ? null : targetProjectId);
          if (sheet.frameTarget) sheet.frameTarget = sheet.projectId ? { ...sheet.frameTarget, projectId: sheet.projectId } : null;
          sheet.panels = sheet.panels.map((frame) => frame.sourceTemplateId && templateIds.has(frame.sourceTemplateId)
            ? { ...frame, sourceTemplateId: templateIds.get(frame.sourceTemplateId) } : frame);
        }
        pages.push(copy); pageStore.add(copy);
        if (page.id === project.activePageId) draft = copy;
      }
      const templates = [...existingTemplates.result];
      for (const template of project.templates) {
        const copy = { ...template, id: templateIds.get(template.id), ...(template.projectId && { projectId: projectIds.get(template.projectId) ?? null }) };
        templates.push(copy); templateStore.add(copy);
      }
      const projects = (project.projects || []).map((item) => ({ ...item, id: projectIds.get(item.id), updatedAt: Date.now(),
        pages: item.pages.map((entry) => ({ ...entry, comicPageId: pageIds.get(entry.comicPageId) ?? null, versions: (entry.versions || []).map((id) => pageIds.get(id)).filter(Boolean) })) }));
      for (const item of projects) transaction.objectStore('projects').add(item);
      if (draft) transaction.objectStore('drafts').put({ id: 'current', page: draft, savedWithLibrary: true });
      result = { pages, templates, projects, draft };
    };
    transaction.oncomplete = () => resolve(result);
    transaction.onabort = () => reject(transaction.error || new Error('Comic project import aborted.'));
    transaction.onerror = () => reject(transaction.error);
  });
}

function tracePanel(context, points) {
  context.beginPath();
  context.moveTo(points[0].x, points[0].y);
  for (const point of points.slice(1)) context.lineTo(point.x, point.y);
  context.closePath();
}

async function paintPanel(context, panel) {
  context.save();
  tracePanel(context, panel.points);
  context.clip();
  if (panel.image) {
    const source = panel.image;
    const image = await new Promise((resolve, reject) => {
      const loaded = new Image();
      loaded.onload = () => resolve(loaded);
      loaded.onerror = () => reject(new Error('Unable to load a comic panel image.'));
      loaded.src = source.dataUrl;
    });
    const width = source.width * source.scale, height = source.height * source.scale;
    context.translate(source.x + width / 2, source.y + height / 2);
    context.rotate((source.rotation || 0) * Math.PI / 180);
    context.drawImage(image, -width / 2, -height / 2, width, height);
  }
  context.restore();
  if (panel.borderWidth > 0) {
    tracePanel(context, panel.points);
    context.strokeStyle = '#111111';
    context.lineWidth = panel.borderWidth;
    context.stroke();
  }
}

/**
 * 以编辑器同样的绝对坐标、裁剪和图层顺序绘制漫画页。
 * @param {object} page 漫画页，图像必须是已载入的 data URL。
 * @returns {Promise<HTMLCanvasElement>} 原始页面分辨率的白底画布。
 */
export async function renderComicPage(page) {
  const ready = ensureComicLayers(page);
  await loadComicFonts(ready.fonts);
  const canvas = document.createElement('canvas');
  canvas.width = page.width;
  canvas.height = page.height;
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, page.width, page.height);
  context.lineCap = 'round';
  context.lineJoin = 'round';
  for (const { kind, item } of getComicRenderItems(ready)) {
    if (kind === 'panel') {
      await paintPanel(context, item);
      continue;
    }
    if (kind === 'element') {
      const image = await new Promise((resolve, reject) => {
        const loaded = new Image();
        loaded.onload = () => resolve(loaded);
        loaded.onerror = () => reject(new Error('Unable to load a comic element.'));
        loaded.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(comicElementSvg(item, { fonts: ready.fonts }))}`;
      });
      context.save();
      context.transform(...comicElementMatrix(item));
      context.drawImage(image, 0, 0, item.width, item.height);
      context.restore();
      continue;
    }
    const stroke = item;
    // 橡皮作为可排序的白色笔迹，页面、预览和导出保持相同覆盖结果。
    const color = stroke.kind === 'erase' ? '#ffffff' : stroke.color;
    if (stroke.points.length === 1) {
      context.beginPath();
      context.arc(stroke.points[0].x, stroke.points[0].y, stroke.width / 2, 0, Math.PI * 2);
      context.fillStyle = color;
      context.fill();
    } else {
      context.beginPath();
      context.moveTo(stroke.points[0].x, stroke.points[0].y);
      for (const point of stroke.points.slice(1)) context.lineTo(point.x, point.y);
      context.strokeStyle = color;
      context.lineWidth = stroke.width;
      context.stroke();
    }
  }
  return canvas;
}

/**
 * 将绘制好的整张漫画或拆出的半页按原始分辨率编码为 PNG。
 * @param {HTMLCanvasElement} canvas 已绘制的漫画画布。
 * @returns {Promise<Blob>} 可单独保存或放入压缩包的 PNG 图片。
 */
export function comicCanvasToPng(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error('Unable to export a comic page.')), 'image/png');
  });
}

/**
 * 按传入的漫画页顺序导出 PNG 压缩包，文件名从 001.png 开始。
 * @param {Array} pages 按用户阅读顺序排列的已保存漫画页。
 * @returns {Promise<Blob>} 可通过下载链接保存的 ZIP 文件。
 */
export async function exportComicZip(pages) {
  const { default: JSZip } = await import('jszip');
  const archive = new JSZip();
  let number = 1;
  for (const page of pages) {
    const canvas = await renderComicPage(page);
    const sides = page.projectSpread ? (page.readingDirection === 'rtl' ? ['right', 'left'] : ['left', 'right']) : ['full'];
    for (const side of sides) {
      let output = canvas;
      if (side !== 'full') {
        const split = Math.floor(canvas.width / 2);
        const x = side === 'right' ? split : 0;
        output = document.createElement('canvas');
        output.width = side === 'right' ? canvas.width - split : split;
        output.height = canvas.height;
        output.getContext('2d').drawImage(canvas, x, 0, output.width, output.height, 0, 0, output.width, output.height);
      }
      const blob = await comicCanvasToPng(output);
      archive.file(`${String(number++).padStart(3, '0')}.png`, await blob.arrayBuffer());
    }
  }
  return archive.generateAsync({ type: 'blob', compression: 'STORE' });
}
