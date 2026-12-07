'use strict';
// The render plan numbers images by PSD, then artwork, then scene. Pack order is independent.
function createCounts(slots,artworks){
  if(!Number.isSafeInteger(artworks)||artworks<1||!slots.length||
      slots.some(n=>!Number.isInteger(n)||n<1||n>9))throw Error('本批图位无效');
  const total=artworks*slots.reduce((n,s)=>n+s,0);
  const membership=new Uint32Array(total), seen=new Uint8Array(Math.ceil(total/8));
  const perSet=new Uint8Array(slots.length*artworks);
  let image=0,set=0;
  for(const width of slots)for(let art=0;art<artworks;art++){
    membership.fill(set++,image,image+width);image+=width;
  }
  let confirmed=0,completeSets=0,partialSets=0;
  return {total,confirm(number){
    if(!Number.isSafeInteger(number)||number<1||number>total)throw Error('图片编号超出本批范围');
    const i=number-1,byte=i>>>3,mask=1<<(i&7);
    if(seen[byte]&mask)return false;
    seen[byte]|=mask;
    const set=membership[i],width=slots[Math.floor(set/artworks)];
    if(!perSet[set])partialSets++;
    if(++perSet[set]===width){completeSets++;partialSets--;}
    confirmed++;return true;
  },snapshot:()=>({confirmed,completeSets,partialSets})};
}
module.exports={createCounts};
