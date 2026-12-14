import { test } from 'node:test';
import assert from 'node:assert/strict';

const editor = '../web/basalt-editor.js';
const { maskPoint, modelChoices, referenceList, validDimensions } = await import(editor);

test('Basalt mask maps a zoomed, scrolled portrait to the oriented pixel grid', () => {
  const rect = { left: -300, top: -180, width: 900, height: 1200 };
  assert.deepEqual(maskPoint({ clientX: 150, clientY: 420 }, rect, 768, 1024), [384, 512]);
  assert.deepEqual(maskPoint({ clientX: -300, clientY: -180 }, rect, 768, 1024), [0, 0]);
});

test('Basalt editor retains ordered references including the saved character', () => {
  const character = { method: 'reference', refs: [23, 24], sheetId: 25 };
  assert.deepEqual(referenceList([2], character), [2, 23]);
  assert.deepEqual(referenceList([23], character), [23]);
  assert.deepEqual(referenceList([2, 3], character), [2, 3, 23]);
  assert.deepEqual(referenceList([], { ...character, refs: [] }), [25]);
  assert.deepEqual(referenceList([], { ...character, method: 'words' }), []);
});

test('Basalt model choices require every requested role', () => {
  const models = [{ id: 'text' }, { id: 'edit', edit: true }, { id: 'ref', references: true }, { id: 'basalt-klein', edit: true, references: true }];
  assert.deepEqual(modelChoices(models, true, true), [models[3]]);
  assert.deepEqual(modelChoices(models, true, false), [models[1], models[3]]);
  assert.deepEqual(modelChoices(models, false, false), models);
});

test('Basalt custom dimensions reject unsupported aspect ratios, area, and step sizes', () => {
  for (const pair of [
    [256, 256],
    [1536, 1024],
    [512, 1024],
  ])
    assert.equal(validDimensions(...pair), true);
  for (const pair of [
    [256, 576],
    [1536, 1088],
    [513, 512],
    [0, 0],
  ])
    assert.equal(validDimensions(...pair), false);
});
