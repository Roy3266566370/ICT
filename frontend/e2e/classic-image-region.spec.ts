import {expect, test, type Locator} from '@playwright/test';
import type {SceneDocument,SceneNode} from '../src/document/types';

function centerPixel(node:Locator){
  return node.locator('img').evaluate(async (image:HTMLImageElement)=>{
    await image.decode();
    const sample=document.createElement('canvas');sample.width=sample.height=1;
    const context=sample.getContext('2d')!;
    context.drawImage(image,Math.floor(image.naturalWidth/2),Math.floor(image.naturalHeight/2),1,1,0,0,1,1);
    return [...context.getImageData(0,0,1,1).data];
  });
}

test('canvas select, unlock, erase and extract honor transparency and undo',async ({page})=>{
  const id='mat_image_region_test';
  const base=`/api/v1/materials/${id}`;
  const png=await page.evaluate(()=>{
    const canvas=document.createElement('canvas');canvas.width=400;canvas.height=300;
    const context=canvas.getContext('2d')!;
    context.fillStyle='#ee2233';context.fillRect(200,120,100,70);
    return canvas.toDataURL();
  });
  const node=(id:string,name:string,type:SceneNode['type'],x:number,y:number,width:number,height:number,z:number):SceneNode=>({
    id,name,type,x,y,width,height,z,rotation:0,opacity:1,text:'',style:{},locked:false,hidden:false,deleted:false,
  });
  const document:SceneDocument={schema_version:'1.0',revision:1,title:'图片编辑验收',source_key:'image-region-test',pages:[{
    page_no:1,id:'page1',width:800,height:480,preparation:{status:'ready'},nodes:[
      {...node('background','底色','shape',0,0,800,480,0),locked:true,style:{fill:'#123456'}},
      {...node('text','文字','text',120,125,150,40,1),text:'下面的文字'},
      {...node('figure','插图','image',120,110,400,300,2),image_data:png},
      {...node('cropped','收紧后的插图','image',540,20,140,60,3),image_data:png,
        crop:{left:.5,right:.25,top:.4,bottom:.35}},
    ],
  }]};
  const saves: unknown[][]=[];
  await page.route('**/api/v1/**',route=>{
    const path=new URL(route.request().url()).pathname;
    if(path.startsWith('/api/v1/sessions'))return route.fulfill({json:{data:{
      session_id:'ses_image_region_test',csrf_token:'test-token',expires_at:'2099-01-01T00:00:00Z',
    }}});
    if(path===base)return route.fulfill({json:{data:{
      material:{id,title:document.title,status:'ready',page_count:1},scene_document:document,
      slides:[],objects:[],candidates:[],job:null,
    }}});
    if(path===`${base}/document`){
      if(route.request().method()==='PATCH'){
        saves.push(route.request().postDataJSON().changes);
        return route.fulfill({json:{data:{revision:++document.revision}}});
      }
      return route.fulfill({json:{data:document}});
    }
    return route.fulfill({status:404,json:{error:{code:'NOT_FOUND',message:'Unavailable in fixture'}}});
  });
  await page.goto(`/materials/${id}/work?mode=edit`);
  const canvas=page.getByLabel('可编辑画布第 1 页',{exact:true});
  const region=page.getByRole('button',{name:'区域拆图/抹除',exact:true});
  const repair=canvas.getByRole('button',{name:'选择：区域修补',exact:true});
  const extracted=canvas.getByRole('button',{name:'选择：拆出的图片',exact:true});
  const image=canvas.getByRole('button',{name:'选择：插图',exact:true});
  const background=canvas.getByRole('button',{name:'选择：底色',exact:true});
  await expect(image).toBeVisible();
  await image.locator('img').evaluate((element:HTMLImageElement)=>element.decode());
  const cropped=canvas.getByRole('button',{name:'选择：收紧后的插图',exact:true});
  const rasterRatio=await cropped.locator('img').evaluate(async (element:HTMLImageElement)=>{
    await element.decode();
    return element.getBoundingClientRect().width/element.closest('[data-node-id]')!.getBoundingClientRect().width;
  });
  expect(rasterRatio).toBeCloseTo(4);
  const coords=async (x:number,y:number)=>{
    const bounds=(await canvas.boundingBox())!;
    return {x:bounds.x+x*bounds.width/800,y:bounds.y+y*bounds.height/480};
  };
  const click=async (x:number,y:number,button:'left'|'right'='left')=>{
    const at=await coords(x,y);await page.mouse.click(at.x,at.y,{button});
  };
  const draw=async (reverse=false)=>{
    const topLeft=await coords(314,224),bottomRight=await coords(426,306);
    const [start,end]=reverse?[bottomRight,topLeft]:[topLeft,bottomRight];
    const outline=canvas.locator('[class*="drawBox"]');
    const checkBounds=async ()=>{
      await expect(outline).toBeVisible();
      const bounds=(await outline.boundingBox())!;
      expect(Math.abs(bounds.x-topLeft.x)).toBeLessThan(2);
      expect(Math.abs(bounds.y-topLeft.y)).toBeLessThan(2);
      expect(Math.abs(bounds.x+bounds.width-bottomRight.x)).toBeLessThan(2);
      expect(Math.abs(bounds.y+bounds.height-bottomRight.y)).toBeLessThan(2);
    };
    await page.mouse.move(start.x,start.y);await page.mouse.down();
    await page.mouse.move(end.x,end.y,{steps:7});
    await checkBounds();
    await page.mouse.up();
    await checkBounds();
  };

  await click(170,150);
  await page.keyboard.press('Delete');
  await expect(canvas.getByRole('button',{name:'选择：下面的文字'})).toHaveCount(0);
  await expect(image).toBeVisible();
  await page.keyboard.press('Control+z');
  await click(350,250);
  await page.keyboard.press('Delete');
  await expect(image).toHaveCount(0);
  await page.keyboard.press('Control+z');

  await click(730,385);
  await expect(page.getByRole('alert')).toContainText('已命中锁定图层「底色」');
  await page.getByRole('button',{name:'关闭提示',exact:true}).click();
  await click(730,385,'right');
  await page.getByRole('button',{name:'🔓 解锁图层',exact:true}).click();
  await expect(background).toHaveAttribute('data-locked','false');
  await page.keyboard.press('Control+z');
  await expect(background).toHaveAttribute('data-locked','true');

  await region.click();await draw(true);
  await page.getByRole('button',{name:'抹除该区域',exact:true}).click();
  await expect(repair).toBeVisible();
  expect(await centerPixel(repair)).toEqual([18,52,86,255]);
  await expect(extracted).toHaveCount(0);
  await page.keyboard.press('Control+z');
  await expect(repair).toHaveCount(0);

  if(await region.getAttribute('aria-pressed')!=='true')await region.click();
  await draw();
  await page.getByRole('button',{name:'拆为独立图片',exact:true}).click();
  await expect(repair).toBeVisible();
  await expect(extracted).toHaveAttribute('data-locked','false');
  expect(await centerPixel(extracted)).toEqual([238,34,51,255]);
  await expect(region).toHaveAttribute('aria-pressed','false');
  await expect(canvas.getByRole('button',{name:'缩放手柄 se',exact:true})).toBeVisible();
  await expect.poll(()=>saves.flat()).toEqual(expect.arrayContaining([
    expect.objectContaining({create:expect.objectContaining({type:'image',name:'区域修补',image_data:expect.stringMatching(/^data:image\/png;base64,/)})}),
    expect.objectContaining({create:expect.objectContaining({type:'image',name:'拆出的图片',image_data:expect.stringMatching(/^data:image\/png;base64,/)})}),
  ]));
  await page.keyboard.press('Control+z');
  await expect(extracted).toHaveCount(0);
  await expect(repair).toHaveCount(0);
  await expect(image).toBeVisible();
});
