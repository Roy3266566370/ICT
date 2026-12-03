import assert from 'node:assert/strict';
import {test} from 'node:test';
import {regionPixels, sampleRegionFill} from './regionExtract.ts';

const image=(pixel:(x:number,y:number)=>number[])=>{
  const width=24,height=24;
  const data=new Uint8ClampedArray(width*height*4);
  for(let y=0;y<height;y++)for(let x=0;x<width;x++)data.set([...pixel(x,y),255],(y*width+x)*4);
  return {width,height,data};
};
const box={x:6,y:6,width:12,height:12};

test('background sampling ignores the selected foreground and tolerates a few stray edge pixels',()=>{
  const pixels=image((x,y)=>(x>=6&&x<18&&y>=6&&y<18)||x===5?[220,10,30]:[18,52,86]);
  assert.deepEqual(sampleRegionFill(pixels,box),{color:[18,52,86]});
});

test('substantially different horizontal edges produce a vertical gradient',()=>{
  const pixels=image((_x,y)=>[4*y,5*y,6*y]);
  assert.deepEqual(sampleRegionFill(pixels,box),{top:[16,20,24],bottom:[76,95,114]});
});

test('selection coordinates convert to the capture pixel grid and clip to the page',()=>{
  assert.deepEqual(regionPixels({x:-2,y:4.9,width:45.4,height:76},
    {width:100,height:60},{width:200,height:180}),{x:0,y:14,width:87,height:166});
});
