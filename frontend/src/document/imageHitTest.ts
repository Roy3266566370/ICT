import type {SceneNode} from './types';

type Mask = Pick<ImageData,'width'|'height'|'data'>;
type Point = {x:number;y:number};

export function hitLayer<T extends {z:number;locked:boolean}>(layers:readonly T[],opaque:(layer:T)=>boolean){
  let locked:T|undefined;
  for(const layer of [...layers].sort((a,b)=>b.z-a.z)){
    if(!opaque(layer))continue;
    if(!layer.locked)return {editable:layer,locked};
    locked??=layer;
  }
  return {editable:undefined,locked};
}

export function opaquePixel(mask:Mask|undefined,u:number,v:number){
  if(!mask)return true;
  if(u<0||v<0||u>=1||v>=1)return false;
  const index=Math.floor(v*mask.height)*mask.width+Math.floor(u*mask.width);
  return mask.data[index*4+3]!>=12;
}

export function imagePixel(node:Pick<SceneNode,'x'|'y'|'width'|'height'|'rotation'|'crop'|'image_frame'|'image_scale'|'image_size'|'text_rotation_offset'>,point:Point){
  const dx=point.x-node.x-node.width/2,dy=point.y-node.y-node.height/2;
  const angle=(node.rotation+(node.text_rotation_offset??0))*Math.PI/180;
  const x=dx*Math.cos(angle)+dy*Math.sin(angle)+node.width/2;
  const y=dy*Math.cos(angle)-dx*Math.sin(angle)+node.height/2;
  const crop=node.crop;
  if(crop)return {u:crop.left+x/node.width*(1-crop.left-crop.right),v:crop.top+y/node.height*(1-crop.top-crop.bottom)};
  if(node.image_frame&&node.image_size&&node.image_scale&&node.image_scale>0){
    return {u:(x+node.image_frame[0])/node.image_size[0],v:(y+node.image_frame[1])/node.image_size[1]};
  }
  return {u:x/node.width,v:y/node.height};
}

const alphaCache=new WeakMap<HTMLImageElement,{url:string;mask?:Mask}>();

export function isOpaqueImagePoint(image:HTMLImageElement,node:SceneNode,point:Point){
  if(!image.complete||!image.naturalWidth||!image.naturalHeight)return true;
  const url=image.currentSrc||image.src;
  let entry=alphaCache.get(image);
  if(entry?.url!==url){
    entry={url};
    alphaCache.set(image,entry);
    const canvas=image.ownerDocument.createElement('canvas');
    const scale=Math.min(1,256/Math.max(image.naturalWidth,image.naturalHeight));
    canvas.width=Math.max(1,Math.round(image.naturalWidth*scale));
    canvas.height=Math.max(1,Math.round(image.naturalHeight*scale));
    try{
      const context=canvas.getContext('2d',{willReadFrequently:true});
      context?.drawImage(image,0,0,canvas.width,canvas.height);
      entry.mask=context?.getImageData(0,0,canvas.width,canvas.height);
    }catch{
      // A remote image without readable pixels still has its usual rectangular hit area.
    }
  }
  const {u,v}=imagePixel(node,point);
  return opaquePixel(entry.mask,u,v);
}
