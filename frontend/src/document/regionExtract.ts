type Size={width:number;height:number};
type Rect=Size&{x:number;y:number};
type RGB=[number,number,number];
type Fill={color:RGB}|{top:RGB;bottom:RGB};

export function regionPixels(region:Rect,page:Size,capture:Size):Rect{
  const dx=capture.width/page.width,dy=capture.height/page.height;
  const x=Math.max(0,Math.min(capture.width,Math.floor(region.x*dx)));
  const y=Math.max(0,Math.min(capture.height,Math.floor(region.y*dy)));
  const right=Math.max(x,Math.min(capture.width,Math.ceil((region.x+region.width)*dx)));
  const bottom=Math.max(y,Math.min(capture.height,Math.ceil((region.y+region.height)*dy)));
  return {x,y,width:right-x,height:bottom-y};
}

function medianColor(pixels:RGB[]):RGB{
  const middle=Math.floor(pixels.length/2);
  return [0,1,2].map(i=>pixels.map(pixel=>pixel[i]!).sort((a,b)=>a-b)[middle]!) as RGB;
}

export function sampleRegionFill(image:Pick<ImageData,'width'|'height'|'data'>,box:Rect,border=3):Fill|undefined{
  const top:RGB[]=[],bottom:RGB[]=[],sides:RGB[]=[];
  const read=(x:number,y:number,target:RGB[])=>{
    if(x<0||x>=image.width||y<0||y>=image.height)return;
    const offset=(image.width*y+x)*4;
    if(image.data[offset+3]!>=250)target.push([image.data[offset]!,image.data[offset+1]!,image.data[offset+2]!]);
  };
  const right=box.x+box.width,end=box.y+box.height;
  for(let offset=1;offset<=border;offset++){
    for(let x=box.x;x<right;x++){
      read(x,box.y-offset,top);
      read(x,end+offset-1,bottom);
    }
    for(let y=box.y;y<end;y++){
      read(box.x-offset,y,sides);
      read(right+offset-1,y,sides);
    }
  }
  const upper=top.length?medianColor(top):undefined;
  const lower=bottom.length?medianColor(bottom):undefined;
  if(upper&&lower&&Math.max(...upper.map((channel,i)=>Math.abs(channel-lower[i]!)))>=16){
    return {top:upper,bottom:lower};
  }
  const all=[...top,...bottom,...sides];
  return all.length?{color:medianColor(all)}:undefined;
}

function pngForSave(canvas:HTMLCanvasElement){
  // The slide image validator accepts at most 4 MiB before base64 encoding.
  const maxLength=5_500_000;
  let data=canvas.toDataURL('image/png');
  if(data.length<=maxLength)return data;
  const scaled=canvas.ownerDocument.createElement('canvas');
  let scale=1;
  while(data.length>maxLength){
    scale*=Math.min(.95,Math.sqrt(maxLength/data.length));
    scaled.width=Math.max(1,Math.floor(canvas.width*scale));
    scaled.height=Math.max(1,Math.floor(canvas.height*scale));
    scaled.getContext('2d')!.drawImage(canvas,0,0,scaled.width,scaled.height);
    data=scaled.toDataURL('image/png');
  }
  return data;
}

export async function captureRegion(scene:HTMLElement,page:Size,region:Rect,extract:boolean){
  const pixelRatio=Math.min(2,1920/Math.max(page.width,page.height));
  const {toCanvas}=await import('html-to-image');
  let capture:HTMLCanvasElement|undefined;
  let fill:Fill|undefined;
  let box:Rect|undefined;
  try{
    capture=await toCanvas(scene,{
      ...page,pixelRatio,preferredFontFormat:'woff2',
      style:{transform:'none',position:'relative',left:'0',top:'0'},
      filter:element=>!(element as Element).hasAttribute?.('data-region-ui'),
    });
    box=regionPixels(region,page,capture);
    const pixels=capture.getContext('2d')!.getImageData(0,0,capture.width,capture.height);
    fill=sampleRegionFill(pixels,box,Math.max(1,Math.round(3*pixelRatio)));
  }catch(error){
    if(extract)throw error;
  }
  const output=scene.ownerDocument.createElement('canvas');
  output.width=Math.max(1,box?.width??Math.round(region.width*pixelRatio));
  output.height=Math.max(1,box?.height??Math.round(region.height*pixelRatio));
  const context=output.getContext('2d')!;
  let image:string|undefined;
  if(extract&&capture&&box){
    context.drawImage(capture,box.x,box.y,box.width,box.height,0,0,output.width,output.height);
    image=pngForSave(output);
  }
  const rgb=(color:RGB)=>`rgb(${color.join(',')})`;
  const background=getComputedStyle(scene).backgroundColor;
  context.fillStyle=background==='rgba(0, 0, 0, 0)'?'#fff':background;
  if(fill){
    if('color' in fill)context.fillStyle=rgb(fill.color);
    else{
      const gradient=context.createLinearGradient(0,0,0,output.height);
      gradient.addColorStop(0,rgb(fill.top));
      gradient.addColorStop(1,rgb(fill.bottom));
      context.fillStyle=gradient;
    }
  }
  context.fillRect(0,0,output.width,output.height);
  return {repair:pngForSave(output),image};
}
