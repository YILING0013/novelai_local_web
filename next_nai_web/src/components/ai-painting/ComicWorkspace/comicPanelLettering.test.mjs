import test from 'node:test';
import assert from 'node:assert/strict';
import { applyComicPanelLettering, comicTextReviewTargets, updateComicTextReview } from './comicPanelLettering.mjs';
import { createComicPage } from './comicDocument.mjs';

test('已保存的逐格原单支持局部校字，斜格裁切与旋转映射，已有手调文字、其他格和收据保留', () => {
  const page = createComicPage();
  const source = { dataUrl:'original', width:100, height:100 };
  const a = { id:'a', section:0, layerId:page.layers[0].id, points:[{x:40,y:80},{x:140,y:80},{x:40,y:180}],
    image:{ ...source, x:40,y:80,scale:1,rotation:90 } };
  const b = { ...a, id:'b' };
  page.panels = [a,b]; page.strokes = [{id:'pencil'}];
  const unit = {taskId:'first',status:'completed',receipt:{jobId:'real-id'},originalImage:source};
  page.projectDrawing = {mode:'panels',units:{'s0/a':unit,'s0/b':{...unit,taskId:'second'}}};
  page.aiWorkflow = {sections:{},plan:{sections:[{id:0,panels:[{id:'a',number:1},{id:'b',number:2}],dialogues:[{id:'d2',panelId:'b'}]}]}};
  const [target, other] = comicTextReviewTargets(page);
  assert.deepEqual(target.dialogues,[]); assert.equal(other.dialogues[0].id,'d2');
  const selected = updateComicTextReview(page,target,s=>({...s,assignments:{0:'custom'}}));
  assert.equal(selected.aiWorkflow.sections['s0/a'].originalImage,undefined);
  assert.equal(comicTextReviewTargets(selected)[0].state.originalImage,source);
  const result = {blocks:[{id:'word',applied:true,text:'修正',bounds:{x:20,y:70,width:20,height:10},direction:'horizontal-tb'},
    {id:'outside',applied:true,text:'另格之外',bounds:{x:89,y:4,width:4,height:4},direction:'horizontal-tb'}]};
  const cleaned = {...source,dataUrl:'clean'};
  const edited = applyComicPanelLettering(selected,target,cleaned,result);
  assert.equal(edited.projectDrawing,page.projectDrawing); assert.deepEqual(edited.strokes,page.strokes);
  assert.equal(edited.panels[1],b); assert.equal(edited.panels[0].points,a.points);
  assert.equal(edited.elements.length,1);
  const letter = edited.elements[0];
  assert.deepEqual([letter.kind,letter.x,letter.y,letter.rotation],['text',55,105,90]);
  assert.ok(letter.mask.every(p=>p.x>=0 && p.x<=1 && p.y>=0 && p.y<=1));
  const nudged = {...edited,elements:[{...letter,x:60,text:'手动修订'}]};
  const again = applyComicPanelLettering(nudged,target,cleaned,result);
  assert.deepEqual([again.elements.length,again.elements[0].id,again.elements[0].x,again.elements[0].text],[1,letter.id,60,'手动修订']);
  assert.throws(()=>applyComicPanelLettering({...edited,panels:[{...a,image:{...a.image,dataUrl:'manual'}},b]},target,cleaned,result),/换图/);
});
