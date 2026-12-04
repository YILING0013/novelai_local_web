import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { applyAutomaticWatermark } from '../ImageProcessing/quickImageAdjustments';
import useImageGeneration from './useImageGeneration';
import { Alert, Snackbar } from '@mui/material';
import { useI18n } from '@/i18n/I18nProvider';
import { restoreImageHistory, writeImageHistory } from './localImageHistory';
import { useCommittedHistory, useStoredHistoryImage } from './HistoryImage';
import { revokeObjectUrl } from '@/utils/mediaAssets';

const GenerationContext = createContext();

const revokeGeneratedItemUrls = (item) => {
  if (!item) return;
  new Set([
    item.objectUrlToRevoke,
    item.src,
    item.originalSrc,
    item.downloadSrc,
  ].filter(Boolean)).forEach(revokeObjectUrl);
};

export const GenerationProvider = ({ children, demoImages = null, owner, directory = '', active = true }) => {
  const {
    isGenerating,
    generationStatus,
    startGeneration,
    resetGeneration,
    batchStatus,
    startBatchGeneration,
    cancelBatchGeneration,
  } = useImageGeneration(applyAutomaticWatermark);
  const [history, setHistory] = useState(() => ({
    items: demoImages ?? [], selectedId: demoImages?.[0]?.id ?? null, selectedByGeneration: false,
  }));
  const { items: generatedItems, selectedId, selectedByGeneration } = history;
  const independent = useMemo(() => generatedItems.filter(item => !item.comicProjectId), [generatedItems]);
  const selected = useMemo(() => independent.find(item => item.id === selectedId), [independent, selectedId]);
  const media = useStoredHistoryImage(active && !selected?.src ? selected?.readHistoryBlob : null);
  const currentItem = useMemo(() => selected?.readHistoryBlob && !selected.src
    ? (media?.url ? { ...selected, src: media.url, originalSrc: media.url, downloadSrc: media.url, cachedBlob: media.blob } : null)
    : selected ?? null, [selected, media]);
  const onStored = useCommittedHistory(setHistory);
  const generatedItemsRef = useRef([]);
  const writes = useRef(Promise.resolve());
  const removed = useRef(new Set());
  const [historyError, setHistoryError] = useState(false);
  const { locale } = useI18n();
  useEffect(() => { if (media?.error) setHistoryError(true); }, [media]);
  useEffect(() => {
    if (!owner) return;
    let active = true;
    restoreImageHistory(owner, directory).then(items => {
      if (!active) return;
      const selection = sessionStorage.getItem('nai-local-selected-image');
      setHistory(previous => {
        const existing = new Set(previous.items.map(item => item.id));
        const restored = items.filter(item => !removed.current.has(item.id) && !existing.has(item.id));
        const selected = restored.find(item => !item.comicProjectId && item.id === selection) || restored.findLast(item => !item.comicProjectId);
        return { ...previous, items: [...restored, ...previous.items], selectedId: previous.selectedId ?? selected?.id ?? null };
      });
    }).catch(() => { if (active) setHistoryError(true); });
    return () => { active = false; };
  }, [owner, directory]);
  const persist = useCallback((item, remove = false) => {
    if (!owner || item.type !== 'image') return;
    writes.current = writes.current.then(() => writeImageHistory(owner, directory, item, remove))
      .then(readers => { if (readers) onStored(item.id, readers); })
      .catch(() => setHistoryError(true));
  }, [owner, directory, onStored]);

  useEffect(() => {
    const retained = new Map(generatedItems.map(item => [item.id, item]));
    for (const item of generatedItemsRef.current) {
      if (item.src && !retained.get(item.id)?.src) revokeGeneratedItemUrls(item);
    }
    generatedItemsRef.current = generatedItems;
  }, [generatedItems]);

  useEffect(() => () => {
    generatedItemsRef.current.forEach(revokeGeneratedItemUrls);
  }, []);

  /** 将一批结果按输入顺序保存，只更新一次历史列表，选中最后一张普通绘图。 */
  const appendGeneratedItems = useCallback((items) => {
    const added = [];
    for (const item of items) {
      const normalizedItem = {
        type: 'image',
        ...item,
        id: item.id || `${item.type || 'image'}-${Date.now()}-${Math.random()}`,
      };

      persist(normalizedItem);
      added.push(normalizedItem);
    }
    if (!added.length) return added;
    const selected = added.findLast(item => !item.comicProjectId);
    setHistory((previous) => ({
      items: [...previous.items, ...added],
      selectedId: selected ? selected.id : previous.selectedId,
      selectedByGeneration: selected ? selected.isGenerationResult === true : previous.selectedByGeneration,
    }));
    return added;
  }, [persist]);

  const appendGeneratedItem = useCallback((item) => (
    item ? appendGeneratedItems([item])[0] ?? null : null
  ), [appendGeneratedItems]);

  const updateGeneratedItem = useCallback((itemId, updates) => {
    if (!itemId || !updates) return;
    setHistory(previous => ({ ...previous, items: previous.items.map(item => item.id === itemId ? { ...item, ...updates } : item) }));
  }, []);

  const generate = useCallback(async (params, { comicProjectId, acceptedTask, onImageReady } = {}) => {
    // 直连官方的生成没有可查询的服务单号，导入旧回执也不能据此再次提交。
    if (acceptedTask?.jobId) throw new Error('本地版无法领取服务版任务 / A service job cannot be resumed locally');
    resetGeneration();
    const imageResult = await startGeneration(comicProjectId ? { ...params, comicProjectId } : params);
    if (!imageResult) return null;
    const item = appendGeneratedItem({ ...imageResult, comicProjectId, type: 'image', isGenerationResult: true });
    if (onImageReady) await onImageReady(item);
    return item;
  }, [appendGeneratedItem, resetGeneration, startGeneration]);

  const generatePreview = useCallback(async (params) => {
    resetGeneration();
    const imageResult = await startGeneration(params, { previewOnly: true });
    return imageResult ? { ...imageResult, type: 'image' } : null;
  }, [resetGeneration, startGeneration]);

  const generateBatchImages = useCallback(async (params, onImageCallback, onErrorNotify) => {
    resetGeneration();
    return startBatchGeneration(
      params,
      (newImage) => {
        const newItem = appendGeneratedItem({ ...newImage, type: 'image', isGenerationResult: true });
        if (typeof onImageCallback === 'function') onImageCallback(newItem);
      },
      onErrorNotify,
    );
  }, [appendGeneratedItem, resetGeneration, startBatchGeneration]);

  const selectItem = useCallback((itemId) => {
    setHistory(previous => previous.items.some(item => !item.comicProjectId && item.id === itemId)
      ? { ...previous, selectedId: itemId, selectedByGeneration: false } : previous);
    if (owner) sessionStorage.setItem('nai-local-selected-image', itemId);
  }, [owner]);

  const deleteItem = useCallback(itemId => {
    const item = generatedItemsRef.current.find(entry => entry.id === itemId);
    if (item) {
      removed.current.add(itemId);
      persist(item, true);
    }
    setHistory(previous => {
      const items = previous.items.filter(item => item.id !== itemId);
      if (previous.selectedId !== itemId) return { ...previous, items };
      return { items, selectedId: items.findLast(item => !item.comicProjectId)?.id ?? null, selectedByGeneration: false };
    });
  }, [persist]);

  const contextValue = {
    isGenerating,
    generationStatus,
    generatedItems: independent,
    allGeneratedItems: generatedItems,
    currentItem, selectedId, selectedByGeneration,
    batchStatus,
    generate,
    generatePreview,
    appendGeneratedItem, appendGeneratedItems,
    updateGeneratedItem,
    resetGeneration,
    selectItem,
    deleteItem,
    generateBatchImages,
    cancelBatchGeneration,
  };

  return (
    <GenerationContext.Provider value={contextValue}>
      {children}
      <Snackbar open={historyError} onClose={() => setHistoryError(false)}>
        <Alert severity="warning" onClose={() => setHistoryError(false)}>{locale === 'zh-CN' ? '无法读写本机生成历史。' : 'Could not read or write local image history.'}</Alert>
      </Snackbar>
    </GenerationContext.Provider>
  );
};

export const useGeneration = () => {
  const context = useContext(GenerationContext);
  if (!context) throw new Error('useGeneration must be used within GenerationProvider');
  return context;
};
