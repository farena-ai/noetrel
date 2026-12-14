// Decorative technical drawings. Every coordinate comes from the local design bank.
const repeat = (n, draw) => Array.from({length:n}, (_,i) => draw(i)).join('');
const circle = (x,y,r) => '<circle cx="'+x+'" cy="'+y+'" r="'+r+'"/>';
const path = d => '<path d="'+d+'"/>';
const rect = (x,y,w,h,r=6) => '<rect x="'+x+'" y="'+y+'" width="'+w+'" height="'+h+'" rx="'+r+'"/>';
const rotate = (degrees, body) => '<g transform="rotate('+degrees+')">'+body+'</g>';
const move = (x,y,body) => '<g transform="translate('+x+' '+y+')">'+body+'</g>';
const rack = n => repeat(n, i => move(0, (i-(n-1)/2)*39, rect(-108,-16,216,32)+circle(-89,0,4)+circle(-75,0,2)+repeat(9,j=>path('M'+(10+j*10)+' -6v12'))));
const traces = n => repeat(n,i=>move(0,(i-n/2)*15,path('M-180 0h'+(64+i*7)+'l48 -48h110')+circle(47+i*7,-48,4)));
const chip = n => rect(-85,-85,170,170,15)+rect(-59,-59,118,118,10)+repeat(4,k=>rotate(k*90,repeat(n,i=>path('M'+(i-(n-1)/2)*12+' -85v-27'))));
const emblem = path('M-43 49V-49H-23L23 14V-49H43V49H23L-23 -14V49Z');
const lattice = n => repeat(n, i=>rotate(360*i/n, path('M0 -20L55 -84H88L124 -48')+circle(124,-48,6)+circle(55,-84,4)));
const waves = n => repeat(n,i=>path('M-186 '+(i*8-54)+'C-75 -200 -62 '+(235-i*19)+' 0 0S128 '+(185-i*23)+' 186 '+(45-i*9)));
const orbit = n => circle(0,0,16)+repeat(n,i=>rotate(i*180/n,'<ellipse rx="150" ry="47"/>'+circle(150,0,5)));
const cube = path('M0 -54L52 -26V26L0 54L-52 26V-26ZM-52 -26L0 2L52 -26M0 2V54');
const drawings = [
  i=>rack(3+i),
  i=>chip(5+i)+emblem,
  i=>rotate(i*15,traces(5+i)+rotate(180,traces(5+i))),
  i=>lattice(i+4),
  i=>rotate(i*12,waves(8+i)),
  i=>orbit(3+i),
  i=>repeat(i+2,k=>move((k%3-1)*107,Math.floor(k/3)*113-95,cube)),
  i=>emblem+repeat(i+3,k=>{
    const r = 86 + 8*k;
    return rotate(k*23,path('M-'+r+' 0a'+r+' '+r+' 0 0 1 '+r+' -'+r)+circle(0,-r,4));
  }),
];
export const count = drawings.length * 7;
export function drawing(id) {
  const i = Math.floor(id/drawings.length);
  const mark = drawings[id%drawings.length](i);
  const satellites = repeat(5,k=>rotate(72*k+i*13, path('M0 -198v-16h18')+circle(22,-214,4)));
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="-250 -250 500 500" fill="none" stroke="#8792a6" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"><g opacity=".11">'+mark+satellites+'</g></svg>';
}

let current, last = -1;
export function paintChat(node, id) {
  if (!node || (current === id && last >= 0)) return;
  current = id;
  let pick = Math.floor(Math.random() * (last < 0 ? count : count - 1));
  if (last >= 0 && pick >= last) pick++;
  last = pick;
  node.style.setProperty('--chat-drawing', 'url("data:image/svg+xml,' + encodeURIComponent(drawing(pick)) + '")');
}
