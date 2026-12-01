'use client';

import { useId, useRef } from 'react';
import { Box, FormLabel, FormHelperText } from '@mui/material';
import InlinePromptInput from '../PromptEditor/InlinePromptInput';
import EnhancedPreview from '../PromptEditor/EnhancedPreview';
import usePromptTranslationPreview, { PromptTranslationFeedback } from '../PromptEditor/usePromptTranslationPreview';

/**
 * 漫画参数沿用提示词编辑器的译文、目标语言和释义浮层；失焦时仍由原字段保存原文。
 * @param {object} props 字段标签、原文、行数、编辑事件与只读状态。
 * @returns {React.ReactElement} 带标签的可编辑提示词。
 */
export function ComicPromptField({ label, value, onChange, onBlur, onFocus, minRows = 1, disabled, inputProps, placeholder, helperText }) {
  const id = useId();
  return <Box onFocus={onFocus} onBlur={onBlur} sx={{ minWidth: 0, width: '100%' }}>
    <FormLabel htmlFor={id} sx={{ display: 'block', mb: 0.4, fontSize: 12 }}>{label}</FormLabel>
    <InlinePromptInput value={value || ''} onChange={(event) => { if (!disabled) onChange(event); }} previewEnabled minRows={minRows} placeholder={placeholder}
      inputProps={{ ...inputProps, id, readOnly: Boolean(disabled), 'aria-label': inputProps?.['aria-label'] || label }}
      formatEnabled={false} suggestionsEnabled={false} />
    {helperText && <FormHelperText>{helperText}</FormHelperText>}
  </Box>;
}

/**
 * 在卡片和画布中查看原文，悬停或点击标签显示共用提示词词典里的译文。
 * @param {object} props text 为只读提示词。
 * @returns {React.ReactElement} 可查看释义的原文。
 */
export function ComicPromptText({ text }) {
  const previewRef = useRef(null);
  const preview = usePromptTranslationPreview({ text, previewRef });
  return <>
    <EnhancedPreview text={text} scrollRef={previewRef} tags={preview.tags} translations={preview.translations}
      underline={preview.underline} activeTag={preview.active} previewProps={preview.previewProps}
      textStyle={{ fontSize: 'inherit', lineHeight: 'inherit', p: 0, overflowWrap: 'anywhere' }} />
    <PromptTranslationFeedback preview={preview} />
  </>;
}
