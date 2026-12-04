"use client";

import { useCallback, useEffect, useRef, useState } from 'react';
import { Box } from '@mui/material';
import { useI18n } from '@/i18n/I18nProvider';

const waiting = new Set();
let reading = 0;

function loadThumbnails() {
  while (reading < 4 && waiting.size) {
    const load = waiting.values().next().value;
    waiting.delete(load);
    reading++;
    load().finally(() => { reading--; loadThumbnails(); });
  }
}

/**
 * 在预览使用期间持有图片，选中图直接读取，离屏缩略图取消排队。
 * @param {Function} reader 已绑定资料库和图片的读文件函数，空值表示无需读取。
 * @param {boolean} thumbnail 是否优先读取缩略图。
 * @returns {object|null} 成功时包含 URL 和 Blob，失败时包含 error。
 */
export function useStoredHistoryImage(reader, thumbnail = false) {
  const [media, setMedia] = useState(null);
  useEffect(() => {
    setMedia(null);
    if (!reader) return;
    let active = true;
    let url;
    const load = async () => {
      try {
        const blob = await reader(thumbnail);
        if (!active) return;
        url = URL.createObjectURL(blob);
        setMedia({ reader, blob, url });
      } catch (error) { if (active) setMedia({ reader, error }); }
    };
    if (thumbnail) { waiting.add(load); loadThumbnails(); }
    else void load();
    return () => {
      active = false;
      waiting.delete(load);
      if (url) URL.revokeObjectURL(url);
    };
  }, [reader, thumbnail]);
  return media?.reader === reader ? media : null;
}

/**
 * 合并一批落盘通知。保留选中图和最近四个结果，其余成功落盘的图片可以按需重读。
 * @param {Function} setHistory 生成工作区的状态更新函数。
 * @returns {Function} 保存成功后登记原图和参数的读取方式。
 */
export function useCommittedHistory(setHistory) {
  const pending = useRef(new Map());
  const timer = useRef(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; clearTimeout(timer.current); timer.current = null; };
  }, []);
  return useCallback((id, readers) => {
    if (!mounted.current) return;
    pending.current.set(id, readers);
    if (timer.current !== null) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      const saved = pending.current;
      pending.current = new Map();
      setHistory(previous => ({
        ...previous,
        items: previous.items.map((item, index) => {
          const readers = saved.get(item.id);
          const next = readers ? { ...item, ...readers } : item;
          if (next.readHistoryBlob && next.src && next.id !== previous.selectedId && index < previous.items.length - 4) {
            const cold = { ...next };
            for (const field of ['src', 'originalSrc', 'downloadSrc', 'objectUrlToRevoke', 'cachedBlob', 'galleryParameters', 'metadata', 'metadataStatus', 'metadataSource']) delete cold[field];
            return cold;
          }
          return next;
        }),
      }));
    }, 80);
  }, [setHistory]);
}

/**
 * 历史条、素材选择器共用的图片。只有接近视口的索引才领取文件，隐藏后释放。
 * @param {object} props item 为历史记录，其余属性传给 img。
 * @returns {React.ReactElement} 保留原有拖拽、隐私遮罩定位和替代文字的图片。
 */
export default function HistoryImage({ item, src = item.src, alt, ...props }) {
  const { t } = useI18n();
  const image = useRef(null);
  const [nearby, setNearby] = useState(false);
  const reader = src ? null : item.readHistoryBlob;
  useEffect(() => {
    if (!reader) return;
    const observer = new IntersectionObserver(([entry]) => setNearby(entry.isIntersecting), {
      rootMargin: '160px', scrollMargin: '160px',
    });
    observer.observe(image.current);
    return () => observer.disconnect();
  }, [reader]);
  const media = useStoredHistoryImage(nearby ? reader : null, true);
  return <Box component="img" {...props} ref={image} src={reader ? media?.url : src}
    loading="lazy" decoding="async" alt={media?.error ? t('gallery.errors.missingImage') : alt} />;
}
