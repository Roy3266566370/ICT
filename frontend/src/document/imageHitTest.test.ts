import assert from 'node:assert/strict';
import {test} from 'node:test';
import {hitLayer, opaquePixel, imagePixel} from './imageHitTest.ts';

test('a transparent image passes the click to the layer below it',()=>{
  const mask={width:2,height:1,data:new Uint8ClampedArray([0,0,0,11,0,0,0,12])};
  const image={id:'picture',z:5,locked:false};
  const text={id:'text',z:2,locked:false};
  const layers=[text,image];
  const hit=(u:number)=>hitLayer(layers,layer=>layer!==image||opaquePixel(mask,u,.5));
  assert.deepEqual(hit(.25),{editable:text,locked:undefined});
  assert.deepEqual(hit(.75),{editable:image,locked:undefined});
  assert.equal(opaquePixel(undefined,.25,.5),true);
});

test('a locked hit is available when the only editable layer is transparent',()=>{
  const background={id:'background',z:0,locked:true};
  const transparent={id:'picture',z:5,locked:false};
  assert.deepEqual(hitLayer([background,transparent],layer=>layer!==transparent),
    {editable:undefined,locked:background});
});

test('the midpoint of a rotated cropped image samples the corresponding source position',()=>{
  const image={x:10,y:20,width:100,height:80,rotation:90,crop:{left:.2,right:.1,top:.3,bottom:.2}};
  const pixel=imagePixel(image,{x:80,y:35});
  assert.ok(Math.abs(pixel.u-.375)<1e-8);
  assert.ok(Math.abs(pixel.v-.425)<1e-8);
});
