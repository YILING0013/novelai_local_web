"use client";

import { createClientId } from '@/utils/browserCapabilities.mjs';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Box, Button, ButtonBase, Checkbox, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, InputAdornment, LinearProgress, Menu, MenuItem, Snackbar, Stack, TextField, Tooltip, Typography, useMediaQuery, useTheme } from '@mui/material';
import { AddPhotoAlternateOutlined, CheckBoxOutlined, Close, CreateNewFolderOutlined, DeleteOutline, DeleteForeverOutlined, ArrowBack, DescriptionOutlined, DriveFileMoveOutlined, ImageOutlined, PaletteOutlined, Refresh, RestoreFromTrashOutlined, Search, FilterAltOutlined, History, BookmarkAddOutlined, ExpandMore, MoreVert, SettingsOutlined } from '@mui/icons-material';
import apiClient from '@/utils/ApiClient';
import { useI18n } from '@/i18n/I18nProvider';
import GalleryDetailDialog from './GalleryDetailDialog';
import { downloadBlobToFile } from '@/utils/mediaAssets';
import { exportGalleryArchive, importGalleryArchive } from './galleryArchive.mjs';
import GalleryMetadataDialog from './GalleryMetadataDialog';
import GalleryVersionsDialog from './GalleryVersionsDialog';

const PAGE_SIZE = 60;
const EMPTY_FILTERS = { model: '', orientation: '', tags: '', negative_tags: '', sort: 'newest', similar_to: '', min_similarity: 0, collection_id: '' };

/**
 * 参考图库与生成目录共用分页瀑布流，文件操作由本地后端完成。
 * @param {object} props source 为 references 或 outputs；onSourceChange 切换来源，onBusyChange 让外部导航等当前操作结束。分组不移动原图。
 * @returns {React.ReactElement} 图片浏览、分组、批量操作和详情工作区。
 */
export default function GalleryWorkspace({ active = true, androidLayout = false, source = 'outputs', onSourceChange, onBusyChange, workContext, onWorkContextChange }) {
  const { t, locale } = useI18n();
  const theme = useTheme();
  const tablet = useMediaQuery(theme.breakpoints.up('sm'));
  const desktop = useMediaQuery(theme.breakpoints.up('md'));
  const compactAndroid = androidLayout && !desktop;
  const wide = useMediaQuery(theme.breakpoints.up('xl'));
  const columns = wide ? 5 : desktop ? 4 : tablet ? 3 : 2;
  const [items, setItems] = useState([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [groups, setGroups] = useState([]);
  const [group, setGroup] = useState('');
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [trash, setTrash] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreFailed, setLoadMoreFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [revision, setRevision] = useState(0);
  const [selecting, setSelecting] = useState(false);
  const [selected, setSelected] = useState(() => new Set());
  const [detailId, setDetailId] = useState(null);
  const [dragging, setDragging] = useState(false);
  const [groupMenu, setGroupMenu] = useState(null);
  const [newGroupOpen, setNewGroupOpen] = useState(false);
  const [newGroupName, setNewGroupName] = useState('');
  const [trashIds, setTrashIds] = useState(null);
  const [deleteIds, setDeleteIds] = useState(null);
  const [metadataTarget, setMetadataTarget] = useState(null);
  const [versionTarget, setVersionTarget] = useState(null);
  const [showFilters, setShowFilters] = useState(false);
  const [filters, setFilters] = useState(EMPTY_FILTERS);
  const [filterDraft, setFilterDraft] = useState(EMPTY_FILTERS);
  const [collections, setCollections] = useState([]);
  const [collectionName, setCollectionName] = useState('');
  const [collectionDialog, setCollectionDialog] = useState(false);
  const [deleteCollection, setDeleteCollection] = useState(null);
  const [sourceMenu, setSourceMenu] = useState(null);
  const [actionsMenu, setActionsMenu] = useState(null);
  const archiveInput = useRef(null);
  const fileInputRef = useRef(null);
  const scrollRef = useRef(null);
  const moreRef = useRef(null);
  const requestVersionRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const dragDepthRef = useRef(0);
  const currentSource = useRef(source);
  currentSource.current = source;
  const sourceLocked = busy || Boolean(detailId || versionTarget || metadataTarget || trashIds || deleteIds || newGroupOpen || collectionDialog || deleteCollection);
  const keepLoaded = active || sourceLocked;
  const scrollTop = useRef(0);
  const refreshOnReturn = useRef(false);
  const sourceTitle = t(source === 'references' ? 'gallery.referencesTitle' : 'gallery.outputsTitle');

  useEffect(() => { onBusyChange?.(sourceLocked); }, [onBusyChange, sourceLocked]);
  useEffect(() => () => onBusyChange?.(false), [onBusyChange]);

  useEffect(() => {
    scrollTop.current = 0;
    // 切换来源时清空选中项、筛选和弹窗，保留后端文件与分组。
    setItems([]); setGroups([]); setTotal(0); setLoading(true); setHasMore(false);
    setError(''); setNotice(''); setSelecting(false); setSelected(new Set());
    setGroupMenu(null); setNewGroupOpen(false); setNewGroupName(''); setTrashIds(null); setDeleteIds(null);
    setMetadataTarget(null); setCollectionDialog(false); setDeleteCollection(null); setSourceMenu(null); setActionsMenu(null);
    setShowFilters(false); setDragging(false); dragDepthRef.current = 0;
    setFilters(EMPTY_FILTERS); setFilterDraft(EMPTY_FILTERS); setGroup(''); setQuery(''); setSearch(''); setTrash(false); setDetailId(null); setVersionTarget(null); setCollections([]);
  }, [source]);

  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(query.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    if (source !== 'outputs') return undefined;
    const refresh = () => {
      if (keepLoaded) setRevision(value => value + 1);
      else refreshOnReturn.current = true;
    };
    if (keepLoaded && refreshOnReturn.current) { refreshOnReturn.current = false; refresh(); }
    window.addEventListener('novelai:gallery-updated', refresh);
    return () => window.removeEventListener('novelai:gallery-updated', refresh);
  }, [source, keepLoaded]);

  useEffect(() => {
    const version = ++requestVersionRef.current;
    setLoading(true);
    setLoadingMore(false);
    setLoadMoreFailed(false);
    loadingMoreRef.current = false;
    setItems([]);
    setHasMore(false);
    setSelected(new Set());
    Promise.all([
      apiClient.getGallery({ source, offset: 0, limit: PAGE_SIZE, group, q: search, trash, ...filters }),
      apiClient.getGalleryGroups(source),
      apiClient.getGalleryCollections(source),
    ]).then(([result, groupResult, collectionResult]) => {
      if (requestVersionRef.current !== version || currentSource.current !== source) return;
      setItems(result.items);
      setTotal(result.total);
      setHasMore(result.has_more);
      setGroups(groupResult.groups);
      setCollections(collectionResult.collections);
      if (result.errors?.length) setError(t('gallery.scanErrors', { count: result.errors.length }));
    }).catch((requestError) => {
      if (requestVersionRef.current === version && currentSource.current === source) setError(requestError.data?.error || requestError.message);
    }).finally(() => { if (requestVersionRef.current === version && currentSource.current === source) setLoading(false); });
    return () => { requestVersionRef.current += 1; };
  }, [source, group, search, trash, revision, t, filters]);

  useEffect(() => {
    if (keepLoaded && scrollRef.current) scrollRef.current.scrollTop = scrollTop.current;
  }, [keepLoaded]);

  const loadMore = useCallback(async () => {
    if (loading || loadingMoreRef.current || !hasMore) return;
    const version = requestVersionRef.current;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    setLoadMoreFailed(false);
    try {
      const result = await apiClient.getGallery({ source, offset: items.length, limit: PAGE_SIZE, group, q: search, trash, ...filters });
      if (version !== requestVersionRef.current || currentSource.current !== source) return;
      setItems((current) => [...current, ...result.items]);
      setTotal(result.total);
      setHasMore(result.has_more);
    } catch (requestError) {
      if (version === requestVersionRef.current && currentSource.current === source) {
        setError(requestError.data?.error || requestError.message);
        // 同一页请求失败后保留手动重试，避免滚动观察器连续重复失败请求。
        setLoadMoreFailed(true);
      }
    }
    finally {
      if (version === requestVersionRef.current && currentSource.current === source) { setLoadingMore(false); loadingMoreRef.current = false; }
    }
  }, [group, hasMore, items.length, loading, search, source, trash, filters]);

  useEffect(() => {
    if (!keepLoaded || !hasMore || loading || loadingMore || loadMoreFailed || !moreRef.current) return undefined;
    const observer = new IntersectionObserver(([entry]) => { if (entry.isIntersecting) void loadMore(); }, { root: scrollRef.current, rootMargin: '300px' });
    observer.observe(moreRef.current);
    return () => observer.disconnect();
  }, [keepLoaded, hasMore, loadMore, loadMoreFailed, loading, loadingMore]);

  const importImages = async (files) => {
    if (!files.length || busy) return;
    setBusy(true);
    setError('');
    const result = { items: [], errors: [] };
    try {
      // 每批至多 30 张、约 60 MiB，为后端 80 MiB 请求限制预留表单空间。
      for (let offset = 0; offset < files.length;) {
        const body = new FormData();
        let batchSize = 0;
        let batchCount = 0;
        while (offset < files.length && batchCount < 30) {
          const file = files[offset];
          if (batchCount > 0 && batchSize + file.size > 60 * 1024 * 1024) break;
          body.append('files', file);
          batchSize += file.size;
          batchCount += 1;
          offset += 1;
        }
        if (group && group !== '__ungrouped') body.append('group_id', group);
        const page = await apiClient.importGalleryImages(body);
        result.items.push(...page.items);
        result.errors.push(...page.errors);
      }
      const count = result.items.length;
      setNotice(t('gallery.imported', { count }));
      if (result.errors.length) setError(t('gallery.operationErrors', { count: result.errors.length }) + '\n' + result.errors.map((item) => item.error).join('\n'));
    } catch (requestError) { setError(requestError.data?.error || requestError.message); }
    finally { if (result.items.length) setRevision((value) => value + 1); setBusy(false); }
  };

  const toggleSelected = (id) => setSelected((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const batch = async (action, ids, options = {}) => {
    setBusy(true);
    setError('');
    const result = { items: [], succeeded: [], errors: [] };
    try {
      for (let offset = 0; offset < ids.length; offset += 200) {
        const page = await apiClient.batchGallery({ source, ids: ids.slice(offset, offset + 200), action, ...options });
        result.items.push(...page.items);
        result.succeeded.push(...page.succeeded);
        result.errors.push(...page.errors);
      }
      if (action === 'export' && result.items.some((item) => item.file_url)) {
        try {
          let saved;
          if (result.items.length === 1) {
            saved = await window.novelaiSaveFile(result.items[0].file_url, result.items[0].filename);
          } else {
            const { default: JSZip } = await import('jszip');
            const zip = new JSZip();
            for (const item of result.items) {
              const response = await fetch(item.file_url);
              if (!response.ok) throw new Error(t('gallery.operationErrors', { count: 1 }));
              zip.file(item.filename, await response.blob());
            }
            saved = await window.novelaiSaveFile(await zip.generateAsync({ type: 'blob' }), 'metadata-copies.zip');
          }
          if (!saved) return null;
        } finally {
          await Promise.allSettled(result.items.map((item) => fetch(item.file_url, { method: 'DELETE' })));
        }
      }
      if (result.errors.length) setError(t('gallery.operationErrors', { count: result.errors.length }) + '\n' + result.errors.map((item) => item.error).join('\n'));
      const message = action === 'delete' ? 'gallery.deleted' : action === 'export' ? 'gallery.copiesSaved' : action === 'trash' ? 'gallery.trashed' : action === 'restore' ? 'gallery.restored' : 'gallery.moved';
      setNotice(t(message, { count: result.succeeded.length }));
      if ((['trash', 'restore', 'delete'].includes(action)) && result.succeeded.includes(detailId)) setDetailId(null);
      return result;
    } catch (requestError) { setError(requestError.data?.error || requestError.message); return null; }
    finally { if (result.succeeded.length) setRevision((value) => value + 1); setBusy(false); }
  };

  const apply = (entry, mode) => {
    try {
      if (mode === 'imageProcessing') {
        sessionStorage.setItem('novelai:pending-image-processing', JSON.stringify({ id: createClientId(), entryId: entry.id }));
        window.dispatchEvent(new Event('novelai:image-processing'));
        window.dispatchEvent(new CustomEvent('novelai:open-page', { detail: 'ai-painting' }));
        setDetailId(null);
        return;
      }
      if (mode === 'style') {
        window.localStorage.setItem('novelai:pending-artist-prompt', entry.style_prompt);
        window.dispatchEvent(new CustomEvent('novelai:artist-prompt', { detail: entry.style_prompt }));
      } else {
        const parameters = mode === 'positivePrompt' ? { positivePrompt: entry.prompt || '' }
          : mode === 'negativePrompt' ? { negativePrompt: entry.negative_prompt || '' }
            : { ...(mode === 'parameters' ? { ...entry.parameters, characterTabs: entry.parameters.characterTabs || [] } : {}), positivePrompt: entry.prompt || '', negativePrompt: entry.negative_prompt || '' };
        window.localStorage.setItem('novelai:pending-reference-parameters', JSON.stringify(parameters));
        window.dispatchEvent(new CustomEvent('novelai:reference-parameters', { detail: parameters }));
      }
      setDetailId(null);
      window.dispatchEvent(new CustomEvent('novelai:open-page', { detail: 'ai-painting' }));
    } catch { setError(t('gallery.applyFailed')); }
  };

  const createGroup = async () => {
    setBusy(true);
    setError('');
    try {
      await apiClient.createGalleryGroup({ source, name: newGroupName.trim() });
      setNewGroupOpen(false);
      setNewGroupName('');
      setRevision((value) => value + 1);
      setNotice(t('gallery.groupCreated'));
    } catch (requestError) { setError(requestError.data?.error || requestError.message); }
    finally { setBusy(false); }
  };

  const updateFilterDraft = (key, value) => {
    setFilterDraft((current) => ({ ...current, [key]: value, collection_id: '' }));
    // 编辑后使用当前控件值，不能再让已保存的收藏补回用户清空的字段。
    if (filters.collection_id) setFilters({ ...filters, collection_id: '' });
  };

  const detailIndex = items.findIndex((item) => item.id === detailId);
  const archive = async (file) => {
    setBusy(true); setError('');
    try {
      if (file) {
        const result = await importGalleryArchive(file, source);
        setNotice(t('gallery.importProgress', { ...result, total: result.imported + result.skipped }));
        setRevision(value => value + 1);
      } else {
        const blob = await exportGalleryArchive(source, selecting ? [...selected] : null);
        await downloadBlobToFile(blob, 'novelai-' + source + '-' + new Date().toISOString().slice(0, 10) + '.zip');
      }
    } catch (failure) { setError(t(failure.message)); }
    finally { setBusy(false); }
  };
  const selectedIds = [...selected];
  const actionButtonSx = { minHeight: 34, px: 1.25, whiteSpace: 'nowrap', '& .MuiButton-startIcon': { mr: 0.5 }, '& .MuiButton-startIcon .MuiSvgIcon-root': { fontSize: 18 } };

  const openVersion = (version, work, applyOnly = false) => {
    try {
      const context = { work_id: work.id, parent_version_id: version?.id || null, apply_only: applyOnly };
      window.localStorage.setItem('novelai:pending-version', JSON.stringify(context));
      window.dispatchEvent(new CustomEvent('novelai:continue-version', { detail: context }));
      setVersionTarget(null); setDetailId(null);
      window.dispatchEvent(new CustomEvent('novelai:open-page', { detail: 'ai-painting' }));
    } catch { setError(t('gallery.applyFailed')); }
  };

  if (!keepLoaded) return null;
  return <Box ref={scrollRef} onScroll={event => { scrollTop.current = event.currentTarget.scrollTop; }} sx={{ height: '100%', minHeight: 0, overflowY: 'auto', p: { xs: 1, md: 2 }, position: 'relative' }}
    onDragEnter={(event) => {
      if (source !== 'references' || trash || !event.dataTransfer.types.includes('Files')) return;
      event.preventDefault(); dragDepthRef.current += 1; setDragging(true);
    }}
    onDragOver={(event) => { if (source === 'references' && !trash && event.dataTransfer.types.includes('Files')) { event.preventDefault(); event.dataTransfer.dropEffect = 'copy'; } }}
    onDragLeave={() => { dragDepthRef.current = Math.max(0, dragDepthRef.current - 1); if (!dragDepthRef.current) setDragging(false); }}
    onDrop={(event) => {
      if (source !== 'references' || trash) return;
      event.preventDefault(); dragDepthRef.current = 0; setDragging(false); void importImages(Array.from(event.dataTransfer.files));
    }}>
    <Stack spacing={1.5} sx={{ mb: 2 }}>
      <Stack data-gallery-toolbar direction="row" alignItems="center" gap={.5}>
      <Typography component="h1" variant="h5" sx={{ fontSize: { xs: 20, sm: 24 }, minWidth: 0, flex: 1 }}>
        <Button id="gallery-source-button" color="inherit" disabled={sourceLocked} endIcon={<ExpandMore />}
          aria-label={t('gallery.switchSource', { title: sourceTitle })} aria-haspopup="menu"
          aria-controls={sourceMenu ? 'gallery-source-menu' : undefined} aria-expanded={Boolean(sourceMenu)}
          onClick={(event) => setSourceMenu(event.currentTarget)}
          sx={{ font: 'inherit', textTransform: 'none', minWidth: 0, maxWidth: '100%', px: 0.5, justifyContent: 'flex-start' }}>
          <Box component="span" sx={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{sourceTitle}</Box>
        </Button>
      </Typography>
      {compactAndroid && <Stack direction="row" gap={.25} sx={{ flexShrink: 0 }}>
        <IconButton aria-label={t('gallery.version.title')} disabled={busy} onClick={() => setVersionTarget({ imageIds: [] })}><History /></IconButton>
        {source === 'references' && !trash && <Button size="small" variant="contained" aria-label={t('gallery.import')}
          sx={{ minWidth: 40, height: 44, px: 1 }} disabled={busy} onClick={() => fileInputRef.current.click()}><AddPhotoAlternateOutlined /></Button>}
        <IconButton aria-label={locale === 'zh-CN' ? '更多操作' : 'More actions'} aria-haspopup="menu" aria-expanded={Boolean(actionsMenu)}
          onClick={(event) => setActionsMenu(event.currentTarget)}><MoreVert /></IconButton>
      </Stack>}
      </Stack>
      <input ref={archiveInput} hidden type="file" accept=".zip,application/zip" onChange={event => {
        const file = event.target.files[0]; event.target.value = ''; if (file) void archive(file);
      }} />
      <Menu anchorEl={actionsMenu} open={Boolean(actionsMenu)} onClose={() => setActionsMenu(null)}>
        <MenuItem disabled={busy} onClick={() => { setActionsMenu(null); archiveInput.current.click(); }}>{t('gallery.importArchive')}</MenuItem>
        <MenuItem disabled={busy || (selecting && !selected.size)} onClick={() => { setActionsMenu(null); void archive(); }}>{t(selecting ? 'gallery.exportSelected' : 'gallery.exportArchive')}</MenuItem>
        <MenuItem onClick={() => { setActionsMenu(null); setShowFilters(!showFilters); }}><FilterAltOutlined sx={{ mr: 1.5 }} />{t('gallery.smart.filters')}</MenuItem>
        <MenuItem onClick={() => { setActionsMenu(null); window.dispatchEvent(new CustomEvent('novelai:open-page', { detail: { pageId: 'settings', section: 'gallery' } })); }}>
          <SettingsOutlined sx={{ mr: 1.5 }} />{t('settings.sections.gallery.title')}
        </MenuItem>
      </Menu>
      <Box sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1 }}>
        <TextField size="small" value={query} placeholder={t('gallery.search')} onChange={(event) => { setQuery(event.target.value); if (filters.collection_id) setFilters({ ...filters, collection_id: '' }); }}
          inputProps={{ 'aria-label': t('gallery.search') }} sx={{ flex: compactAndroid ? '1 1 100%' : '1 1 230px', maxWidth: compactAndroid ? undefined : { sm: 400 }, minWidth: 0, '& .MuiInputBase-root': { height: 36 } }}
          InputProps={{ startAdornment: <InputAdornment position="start"><Search sx={{ fontSize: 19 }} /></InputAdornment> }} />
        <TextField select size="small" value={group} onChange={(event) => { setGroup(event.target.value); if (filters.collection_id) setFilters({ ...filters, collection_id: '' }); }}
          SelectProps={{ displayEmpty: true, inputProps: { 'aria-label': t('gallery.group') } }}
          sx={{ flex: compactAndroid ? 1 : { xs: '1 1 145px', sm: '0 1 190px' }, minWidth: compactAndroid ? 0 : 130, '& .MuiInputBase-root': { height: 36 } }}>
          <MenuItem value="">{t('gallery.allGroups')}</MenuItem><MenuItem value="__ungrouped">{t('gallery.ungrouped')}</MenuItem>
          {groups.map((item) => <MenuItem key={item.id} value={item.id}>{item.name} ({item.count})</MenuItem>)}
        </TextField>
        <Box sx={{ display: 'flex', flexWrap: compactAndroid ? 'nowrap' : 'wrap', alignItems: 'center', gap: compactAndroid ? 0 : 0.5, ml: { md: 'auto' }, flexShrink: compactAndroid ? 0 : undefined }}>
          {!compactAndroid && <>
          <Button size="small" sx={actionButtonSx} startIcon={<History />} disabled={busy} onClick={() => setVersionTarget({ imageIds: [] })}>{t('gallery.version.title')}</Button>
          <Button size="small" sx={actionButtonSx} disabled={busy} onClick={() => archiveInput.current.click()}>{t('gallery.importArchive')}</Button>
          <Tooltip title={t('settings.sections.gallery.title')}><IconButton size="small" aria-label={t('settings.sections.gallery.title')}
            onClick={() => window.dispatchEvent(new CustomEvent('novelai:open-page', { detail: { pageId: 'settings', section: 'gallery' } }))}>
            <SettingsOutlined />
          </IconButton></Tooltip>
          <Button size="small" sx={actionButtonSx} disabled={busy || (selecting && !selected.size)} onClick={() => void archive()}>{t(selecting ? 'gallery.exportSelected' : 'gallery.exportArchive')}</Button>
          <Button size="small" sx={actionButtonSx} startIcon={<FilterAltOutlined />} variant={showFilters ? 'outlined' : 'text'} onClick={() => setShowFilters(!showFilters)}>{t('gallery.smart.filters')}</Button>
          {source === 'references' && !trash && <Button size="small" variant="contained" sx={actionButtonSx} startIcon={<AddPhotoAlternateOutlined />} disabled={busy} onClick={() => fileInputRef.current.click()}>{t('gallery.import')}</Button>}
          </>}
          <Tooltip title={t('gallery.newGroup')}><IconButton size="small" aria-label={t('gallery.newGroup')} disabled={busy || trash} onClick={() => { setError(''); setNewGroupOpen(true); }}><CreateNewFolderOutlined fontSize="small" /></IconButton></Tooltip>
          {compactAndroid ? <IconButton aria-label={t(selecting ? 'gallery.doneSelecting' : 'gallery.select')} color={selecting ? 'primary' : 'default'}
            onClick={() => { setSelecting(!selecting); setSelected(new Set()); }}>{selecting ? <Close /> : <CheckBoxOutlined />}</IconButton>
            : <Button size="small" sx={actionButtonSx} variant={selecting ? 'outlined' : 'text'} startIcon={selecting ? <Close /> : <CheckBoxOutlined />} onClick={() => { setSelecting(!selecting); setSelected(new Set()); }}>{t(selecting ? 'gallery.doneSelecting' : 'gallery.select')}</Button>}
          <Tooltip title={t('gallery.refresh')}><IconButton size="small" aria-label={t('gallery.refresh')} disabled={loading || busy} onClick={() => { setError(''); setRevision((value) => value + 1); }}><Refresh fontSize="small" /></IconButton></Tooltip>
          <Tooltip title={t(trash ? 'gallery.returnToGallery' : 'gallery.recycleBin')}><IconButton size="small" aria-label={t(trash ? 'gallery.returnToGallery' : 'gallery.recycleBin')} color={trash ? 'primary' : 'default'} onClick={() => { setTrash(!trash); setError(''); if (filters.collection_id) setFilters({ ...filters, collection_id: '' }); }} >{trash ? <ArrowBack fontSize="small" /> : <DeleteOutline fontSize="small" />}</IconButton></Tooltip>
        </Box>
      </Box>
      {showFilters && <Box sx={{ p: 1.5, border: 1, borderColor: 'divider', borderRadius: 2, bgcolor: 'background.paper' }}><Stack spacing={1.5}>
        <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, minmax(0, 1fr))', lg: 'repeat(4, minmax(0, 1fr))' }, gap: 1.5 }}>
          <TextField size="small" label={t('gallery.model')} value={filterDraft.model} onChange={(event) => updateFilterDraft('model', event.target.value)} />
          <TextField select size="small" label={t('gallery.smart.orientation')} value={filterDraft.orientation} onChange={(event) => updateFilterDraft('orientation', event.target.value)}><MenuItem value="">{t('gallery.smart.any')}</MenuItem>{['portrait', 'landscape', 'square'].map((value) => <MenuItem key={value} value={value}>{t(`gallery.smart.${value}`)}</MenuItem>)}</TextField>
          <TextField size="small" label={t('gallery.smart.tags')} helperText={t('gallery.smart.tagsHint')} value={filterDraft.tags} onChange={(event) => updateFilterDraft('tags', event.target.value)} />
          <TextField size="small" label={t('gallery.smart.excludeTags')} helperText={t('gallery.smart.excludeHint')} value={filterDraft.negative_tags} onChange={(event) => updateFilterDraft('negative_tags', event.target.value)} />
          <TextField select size="small" label={t('gallery.smart.sort')} value={filterDraft.sort} onChange={(event) => updateFilterDraft('sort', event.target.value)}>{['newest', 'oldest', 'similarity'].map((value) => <MenuItem key={value} value={value} disabled={value === 'similarity' && !filterDraft.similar_to}>{t(`gallery.smart.${value}`)}</MenuItem>)}</TextField>
          {filterDraft.similar_to && <TextField type="number" size="small" label={t('gallery.smart.minSimilarity')} value={filterDraft.min_similarity} inputProps={{ min: 0, max: 1, step: 0.05 }} onChange={(event) => updateFilterDraft('min_similarity', event.target.value)} />}
        </Box>
        <Stack direction="row" gap={1} flexWrap="wrap"><Button variant="contained" size="small" onClick={() => setFilters({ ...filterDraft, model: filterDraft.model.trim(), min_similarity: Math.min(1, Math.max(0, Number(filterDraft.min_similarity) || 0)), collection_id: '' })}>{t('gallery.smart.apply')}</Button><Button size="small" onClick={() => { setFilters(EMPTY_FILTERS); setFilterDraft(EMPTY_FILTERS); setQuery(''); setGroup(''); }}>{t('gallery.smart.clear')}</Button><Button size="small" startIcon={<BookmarkAddOutlined />} onClick={() => { setCollectionName(''); setCollectionDialog(true); }}>{t('gallery.smart.saveCollection')}</Button></Stack>
        <Stack direction="row" spacing={1} alignItems="center"><TextField select fullWidth size="small" label={t('gallery.smart.collections')} value={filters.collection_id} onChange={(event) => {
          const collection = collections.find((item) => item.id === event.target.value);
          const next = collection ? { ...Object.fromEntries(Object.keys(EMPTY_FILTERS).map((key) => [key, collection.filters[key] ?? EMPTY_FILTERS[key]])), collection_id: collection.id } : EMPTY_FILTERS;
          setFilters(next); setFilterDraft(next); setQuery(collection?.filters.q || ''); setGroup(collection?.filters.group || ''); setTrash(Boolean(collection?.filters.trash));
        }}><MenuItem value="">{t('gallery.smart.noCollection')}</MenuItem>{collections.map((item) => <MenuItem key={item.id} value={item.id}>{item.name}</MenuItem>)}</TextField>{filters.collection_id && <IconButton aria-label={t('gallery.smart.deleteCollection')} onClick={() => setDeleteCollection(collections.find((item) => item.id === filters.collection_id))}><DeleteOutline /></IconButton>}</Stack>
        <Typography variant="caption" color="text.secondary">{t('gallery.smart.collectionHint')}</Typography>
      </Stack></Box>}
      {filters.similar_to && <Alert severity="info" onClose={() => { const next = { ...filters, similar_to: '', min_similarity: 0, sort: 'newest', collection_id: '' }; setFilters(next); setFilterDraft(next); }}>{t('gallery.smart.similarHint')}</Alert>}
      {trash && <Alert severity="info" action={<Button startIcon={<ArrowBack />} onClick={() => { setTrash(false); if (filters.collection_id) setFilters({ ...filters, collection_id: '' }); }}>{t('gallery.returnToGallery')}</Button>}>{t('gallery.trashHint')}</Alert>}
      {selecting && <Stack direction="row" flexWrap="wrap" alignItems="center" gap={0.75} sx={{ px: 1, py: 0.5, bgcolor: 'action.hover', borderRadius: 1 }}>
        <Checkbox size="small" checked={items.length > 0 && selected.size === items.length} indeterminate={selected.size > 0 && selected.size < items.length}
          inputProps={{ 'aria-label': t('gallery.selectLoaded') }} onChange={(_, checked) => setSelected(new Set(checked ? items.map((item) => item.id) : []))} />
        <Typography variant="body2" sx={{ mr: 'auto' }}>{t('gallery.selectedCount', { count: selected.size })}</Typography>
        {trash ? <>
          <Button size="small" sx={actionButtonSx} startIcon={<RestoreFromTrashOutlined />} disabled={!selected.size || busy} onClick={() => batch('restore', selectedIds)}>{t('gallery.restore')}</Button>
          <Button size="small" sx={actionButtonSx} color="error" startIcon={<DeleteForeverOutlined />} disabled={!selected.size || busy} onClick={() => { setError(''); setDeleteIds(selectedIds); }}>{t('gallery.deleteForever')}</Button>
        </> : <>
          <Button size="small" sx={actionButtonSx} startIcon={<DriveFileMoveOutlined />} disabled={!selected.size || busy} onClick={(event) => setGroupMenu(event.currentTarget)}>{t('gallery.moveGroup')}</Button>
          <Button size="small" sx={actionButtonSx} startIcon={<DescriptionOutlined />} disabled={!selected.size || busy} onClick={() => { setError(''); setMetadataTarget({ ids: selectedIds, parameters: {}, templates: items.filter((item) => selected.has(item.id)) }); }}>{t('gallery.metadata')}</Button>
          <Button size="small" sx={actionButtonSx} startIcon={<History />} disabled={!selected.size || busy} onClick={() => setVersionTarget({ imageIds: selectedIds })}>{t('gallery.version.addImages')}</Button>
          <Button size="small" sx={actionButtonSx} color="error" startIcon={<DeleteOutline />} disabled={!selected.size || busy} onClick={() => { setError(''); setTrashIds(selectedIds); }}>{t('gallery.trash')}</Button>
        </>}
      </Stack>}
      {error && !newGroupOpen && !metadataTarget && !trashIds && !deleteIds && <Alert severity="error" onClose={() => setError('')} sx={{ whiteSpace: 'pre-wrap' }}>{error}</Alert>}
      {busy && <LinearProgress />}
    </Stack>
    <input hidden ref={fileInputRef} type="file" accept="image/png,image/jpeg,image/webp,image/bmp" multiple onChange={(event) => { void importImages(Array.from(event.target.files)); event.target.value = ''; }} />
    {loading ? <Box sx={{ display: 'grid', placeItems: 'center', minHeight: 260 }}><CircularProgress size={28} /></Box> : <>
      <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mb: 1 }}>{t('gallery.imageCount', { count: total })}</Typography>
      {!items.length ? <Box sx={{ minHeight: 240, display: 'flex', alignItems: 'center', justifyContent: 'center', flexDirection: 'column', border: '1px dashed', borderColor: 'divider', borderRadius: 2, px: 3, textAlign: 'center' }}>
        <ImageOutlined sx={{ color: 'text.disabled', fontSize: 38, mb: 1 }} /><Typography color="text.secondary">{t(trash ? 'gallery.emptyTrash' : source === 'references' ? 'gallery.emptyReferences' : 'gallery.emptyOutputs')}</Typography>
      </Box> : <Box aria-label={t('gallery.waterfall')} sx={{ display: 'grid', gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`, gap: { xs: 1, md: 1.5 }, alignItems: 'start' }}>
        {Array.from({ length: columns }, (_, column) => <Stack key={column} spacing={{ xs: 1, md: 1.5 }} sx={{ minWidth: 0 }}>
          {items.filter((_, index) => index % columns === column).map((item) => {
            const title = item.title || item.filename || t('gallery.untitled');
            return <Box key={item.id} sx={{ position: 'relative', minWidth: 0, borderRadius: 1.5, overflow: 'hidden', bgcolor: 'background.paper', outline: selected.has(item.id) ? '2px solid' : '1px solid', outlineColor: selected.has(item.id) ? 'primary.main' : 'divider' }}>
              <ButtonBase aria-label={t(selecting ? 'gallery.selectImage' : 'gallery.viewImage', { title })} onClick={() => { if (selecting) toggleSelected(item.id); else { setError(''); setDetailId(item.id); } }}
                sx={{ display: 'block', width: '100%', textAlign: 'left', '&.Mui-focusVisible': { outline: '3px solid', outlineColor: 'primary.main', outlineOffset: -3 } }}>
                {item.thumbnail_url ? <Box component="img" src={item.thumbnail_url} alt={title} loading="lazy" decoding="async"
                  data-share-image-url={item.url} data-share-image-name={item.filename}
                  sx={{ display: 'block', width: '100%', height: 'auto', aspectRatio: item.width && item.height ? `${item.width} / ${item.height}` : undefined, objectFit: 'cover', bgcolor: 'action.hover' }} /> : <Box sx={{ height: 150, display: 'grid', placeItems: 'center', bgcolor: 'action.hover' }}><ImageOutlined color="disabled" /></Box>}
                <Box sx={{ px: 1, py: 0.75 }}><Typography variant="body2" noWrap sx={{ fontSize: 12, fontWeight: 500 }}>{title}</Typography>
                  <Stack direction="row" alignItems="center" justifyContent="space-between" gap={0.5}><Typography variant="caption" color="text.secondary">{item.width && item.height ? `${item.width} × ${item.height}` : ''}{item.similarity !== undefined ? ` · ${Math.round(item.similarity * 100)}%` : ''}</Typography>{item.style_prompt && <PaletteOutlined sx={{ fontSize: 14, color: 'primary.main' }} />}</Stack></Box>
              </ButtonBase>
              {selecting && <Checkbox size="small" checked={selected.has(item.id)} onChange={() => toggleSelected(item.id)} inputProps={{ 'aria-label': t('gallery.selectImage', { title }) }} sx={{ position: 'absolute', top: 4, left: 4, p: 0.25, bgcolor: 'background.paper', borderRadius: 0.75, '&:hover': { bgcolor: 'background.paper' } }} />}
            </Box>;
          })}
        </Stack>)}
      </Box>}
      {hasMore && <Box ref={moreRef} sx={{ display: 'flex', justifyContent: 'center', py: 3 }}><Button size="small" disabled={loadingMore} onClick={loadMore} startIcon={loadingMore ? <CircularProgress size={15} /> : null}>{t(loadingMore ? 'gallery.loading' : 'gallery.loadMore')}</Button></Box>}
    </>}
    {dragging && <Box sx={{ position: 'sticky', bottom: 12, p: 4, textAlign: 'center', bgcolor: 'background.paper', border: '2px dashed', borderColor: 'primary.main', borderRadius: 2, pointerEvents: 'none', boxShadow: 3, zIndex: 10 }}><Typography color="primary">{t('gallery.dropImages')}</Typography></Box>}
    <Menu id="gallery-source-menu" anchorEl={sourceMenu} open={Boolean(sourceMenu)} onClose={() => setSourceMenu(null)}
      MenuListProps={{ 'aria-labelledby': 'gallery-source-button' }}>
      {['outputs', 'references'].map((value) => <MenuItem key={value} selected={source === value} disabled={sourceLocked}
        onClick={() => {
          if (sourceLocked) return;
          setSourceMenu(null);
          if (value !== source) onSourceChange(value);
        }}>{t(value === 'references' ? 'gallery.referencesTitle' : 'gallery.outputsTitle')}</MenuItem>)}
    </Menu>
    <Menu anchorEl={groupMenu} open={Boolean(groupMenu)} onClose={() => setGroupMenu(null)}>
      <MenuItem onClick={() => { setGroupMenu(null); void batch('group', selectedIds, { group_id: '' }); }}>{t('gallery.ungrouped')}</MenuItem>
      {groups.map((item) => <MenuItem key={item.id} onClick={() => { setGroupMenu(null); void batch('group', selectedIds, { group_id: item.id }); }}>{item.name}</MenuItem>)}
    </Menu>
    <Dialog open={newGroupOpen} onClose={() => !busy && setNewGroupOpen(false)} fullWidth maxWidth="xs"><DialogTitle>{t('gallery.newGroup')}</DialogTitle>
      <DialogContent sx={{ pt: '8px !important' }}>{error && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}<TextField autoFocus fullWidth size="small" label={t('gallery.groupName')} value={newGroupName} inputProps={{ maxLength: 100 }} onChange={(event) => setNewGroupName(event.target.value)} />
        <Typography variant="caption" color="text.secondary" sx={{ mt: 1, display: 'block' }}>{t('gallery.virtualGroupHint')}</Typography></DialogContent>
      <DialogActions><Button disabled={busy} onClick={() => setNewGroupOpen(false)}>{t('gallery.cancel')}</Button><Button variant="contained" disabled={busy || !newGroupName.trim()} onClick={createGroup}>{t('gallery.create')}</Button></DialogActions></Dialog>
    <Dialog open={Boolean(trashIds)} onClose={() => !busy && setTrashIds(null)} fullWidth maxWidth="xs"><DialogTitle>{t('gallery.trashConfirm', { count: trashIds?.length || 0 })}</DialogTitle>
      <DialogContent>{error && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}<Typography variant="body2">{t('gallery.trashConfirmHint')}</Typography></DialogContent>
      <DialogActions><Button disabled={busy} onClick={() => setTrashIds(null)}>{t('gallery.cancel')}</Button><Button variant="contained" color="error" disabled={busy} onClick={async () => { const result = await batch('trash', trashIds); if (result) setTrashIds(null); }}>{t('gallery.trash')}</Button></DialogActions></Dialog>
    {detailId && <GalleryDetailDialog key={detailId} androidLayout={androidLayout} entryId={detailId} groups={groups} operationError={error} operationBusy={busy} onClose={() => setDetailId(null)} onChanged={() => setRevision((value) => value + 1)}
      onVersions={(entry) => setVersionTarget({ imageIds: [entry.id], imageEntry: entry })}
      onSimilar={(entry) => { setDetailId(null); setQuery(''); setGroup(''); const next = { ...EMPTY_FILTERS, similar_to: entry.id, sort: 'similarity' }; setFilters(next); setFilterDraft(next); setShowFilters(true); }}
      onDelete={(entry) => { setError(''); setDeleteIds([entry.id]); }}
      onApply={apply} onTrash={(entry) => { setError(''); setTrashIds([entry.id]); }} onRestore={(entry) => batch('restore', [entry.id])}
      onMetadata={(entry) => { setError(''); setMetadataTarget({ ids: [entry.id], parameters: { ...entry.parameters, positivePrompt: entry.prompt || '', negativePrompt: entry.negative_prompt || '' }, document: entry.metadata_document, sharedPaths: entry.metadata_shared_paths }); }}
      onPrevious={detailIndex > 0 ? () => setDetailId(items[detailIndex - 1].id) : null}
      onNext={detailIndex >= 0 && detailIndex < items.length - 1 ? () => setDetailId(items[detailIndex + 1].id) : null} />}
    <Dialog open={Boolean(deleteIds)} onClose={() => !busy && setDeleteIds(null)} fullWidth maxWidth="xs" aria-labelledby="gallery-delete-title">
      <DialogTitle id="gallery-delete-title">{t('gallery.deleteConfirm', { count: deleteIds?.length || 0 })}</DialogTitle>
      <DialogContent>{error && <Alert severity="error" sx={{ mb: 2, whiteSpace: 'pre-wrap' }}>{error}</Alert>}<Typography>{t('gallery.deleteConfirmHint')}</Typography></DialogContent>
      <DialogActions><Button disabled={busy} onClick={() => setDeleteIds(null)}>{t('gallery.cancel')}</Button>
        <Button color="error" disabled={busy} onClick={async () => {
          const result = await batch('delete', deleteIds);
          if (result && !result.errors.length) setDeleteIds(null);
          else if (result) setDeleteIds(result.errors.map((item) => item.id));
        }}>{t('gallery.deleteForever')}</Button></DialogActions>
    </Dialog>
    {metadataTarget && <GalleryMetadataDialog count={metadataTarget.ids.length} initialParameters={metadataTarget.parameters} initialDocument={metadataTarget.document} metadataSharedPaths={metadataTarget.sharedPaths} templateEntries={metadataTarget.templates} busy={busy} error={error} onClose={() => setMetadataTarget(null)}
      onSubmit={async (options) => { const result = await batch('export', metadataTarget.ids, options); if (result && !result.errors.length) setMetadataTarget(null); else if (result) setMetadataTarget({ ...metadataTarget, ids: result.errors.map((item) => item.id) }); }} />}
    <Snackbar open={Boolean(notice)} autoHideDuration={3500} onClose={() => setNotice('')} message={notice} />
    {versionTarget && <GalleryVersionsDialog open {...versionTarget} activeContext={workContext} onContextChange={onWorkContextChange}
      onClose={() => setVersionTarget(null)} onContinue={(version, work) => openVersion(version, work)}
      onApply={(version, work) => openVersion(version, work, true)} onStartWork={(work) => openVersion(null, work)} />}
    <Dialog open={collectionDialog} onClose={() => !busy && setCollectionDialog(false)} fullWidth maxWidth="xs"><DialogTitle>{t('gallery.smart.saveCollection')}</DialogTitle><DialogContent sx={{ pt: '8px !important' }}>{error && <Alert severity="error" sx={{ mb: 1 }}>{error}</Alert>}<TextField fullWidth size="small" label={t('gallery.smart.collectionName')} value={collectionName} inputProps={{ maxLength: 80 }} onChange={(event) => setCollectionName(event.target.value)} /><Typography variant="caption" sx={{ display: 'block', mt: 1 }}>{t('gallery.smart.saveAppliedHint')}</Typography></DialogContent><DialogActions><Button disabled={busy} onClick={() => setCollectionDialog(false)}>{t('gallery.cancel')}</Button><Button disabled={busy || !collectionName.trim()} onClick={async () => {
      setBusy(true); setError(''); try { const { collection_id: ignored, ...savedFilters } = filters; await apiClient.createGalleryCollection({ source, name: collectionName.trim(), filters: { ...savedFilters, q: search, group, trash } }); setCollectionDialog(false); setRevision((value) => value + 1); setNotice(t('gallery.saved')); } catch (requestError) { setError(requestError.data?.error || requestError.message); } finally { setBusy(false); }
    }}>{t('gallery.create')}</Button></DialogActions></Dialog>
    <Dialog open={Boolean(deleteCollection)} onClose={() => !busy && setDeleteCollection(null)} fullWidth maxWidth="xs"><DialogTitle>{t('gallery.smart.deleteCollection')}</DialogTitle><DialogContent>{error && <Alert severity="error">{error}</Alert>}<Typography>{t('gallery.smart.deleteCollectionHint', { name: deleteCollection?.name })}</Typography></DialogContent><DialogActions><Button disabled={busy} onClick={() => setDeleteCollection(null)}>{t('gallery.cancel')}</Button><Button color="error" disabled={busy} onClick={async () => {
      setBusy(true); setError(''); try { await apiClient.deleteGalleryCollection(deleteCollection.id); setDeleteCollection(null); setFilters({ ...filters, collection_id: '' }); setFilterDraft({ ...filterDraft, collection_id: '' }); setRevision((value) => value + 1); } catch (requestError) { setError(requestError.data?.error || requestError.message); } finally { setBusy(false); }
    }}>{t('gallery.smart.deleteCollection')}</Button></DialogActions></Dialog>
  </Box>;
}
