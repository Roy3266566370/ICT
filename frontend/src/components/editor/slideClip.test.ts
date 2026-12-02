import assert from 'node:assert/strict';
import {test} from 'node:test';
import {slideClipPath} from './slideClip.ts';

test('objects fully inside the slide need no clip path', () => {
  assert.equal(slideClipPath({x:10,y:10,width:20,height:10,rotation:0},100,100),undefined);
  assert.equal(slideClipPath({x:40,y:40,width:20,height:10,rotation:30},100,100),undefined);
});

test('an axis-aligned object is clipped to the slide in local coordinates', () => {
  assert.equal(
    slideClipPath({x:90,y:0,width:20,height:10,rotation:0},100,100),
    'polygon(0px 0px, 10px 0px, 10px 10px, 0px 10px)',
  );
  assert.equal(
    slideClipPath({x:95,y:-5,width:20,height:10,rotation:0},100,100),
    'polygon(0px 5px, 5px 5px, 5px 10px, 0px 10px)',
  );
});

test('fully outside objects are hidden and rotated objects still receive a polygon', () => {
  assert.equal(slideClipPath({x:200,y:0,width:20,height:10,rotation:0},100,100),'inset(50% 50% 50% 50%)');
  const clipped=slideClipPath({x:90,y:0,width:20,height:20,rotation:45},100,100);
  assert.match(clipped ?? '',/^polygon\(/);
});
