'use strict';

const PLACEHOLDER='aurora-logo.png';
const PALETTES={
  '#bba9ff': ['Lavendel','#e3ca95','#5f429f'],
  '#ffa8c5': ['Rosé','#c9a8df','#9b3561'],
  '#8bd9e7': ['Eisblau','#a4b8ee','#206578'],
  '#b8d990': ['Salbei','#e4c88f','#44642c'],
  '#ffca8e': ['Aprikose','#e3aa9d','#864611'],
  '#a7baff': ['Perlblau','#aaa0d3','#414d9a'],
  '#f4a28d': ['Terrakotta','#dbacbe','#9c412e'],
  '#d7b8ff': ['Flieder','#9dcbd0','#754397'],
};
Object.assign(PALETTES, {
  '#7366c6':['Dunkelviolett','#a599df','#f7f5ff'],
  '#3e84b1':['Ozeanblau','#6ab6e2','#f5fbff'],
  '#a45775':['Beere','#ca8aa4','#fff5f8'],
  '#e72c77':['Neonpink','#ff8dbb','#fff6fa'],
  '#11d4c4':['Neontürkis','#91f9e9','#031d1c'],
  '#ff5e30':['Koralle kräftig','#ffad67','#241510'],
  '#8b5cf6':['Violett kräftig','#ceb8ff','#fbf8ff'],
  '#2cbd59':['Signalgrün','#9be1a5','#06180d']
});
const DEFAULT_ACCENT='#2cbd59';
const ICONS={
  close:'<path d="m6 6 12 12M18 6 6 18"/>',
  back:'<path d="m15 18-6-6 6-6"/>',
  forward:'<path d="m9 18 6-6-6-6"/>',
  refresh:'<path d="M20 7v5h-5M19.6 12a7.6 7.6 0 1 0-1.7 5.2"/>',
  account:'<circle cx="12" cy="8" r="3"/><path d="M5 20v-1a7 7 0 0 1 14 0v1"/>',
  play:'<path d="m8 5 12 7-12 7Z" fill="currentColor" stroke="none"/>',
  pause:'<path d="M9 6v12m6-12v12" stroke-width="3"/>',
  more:'<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  loading:'<path d="M6 12h.01m5.99 0h.01m5.99 0h.01" stroke-width="3"/>',
  previous:'<path d="M5 6v12"/><path d="m18 5-11 7 11 7Z" fill="currentColor" stroke="none"/>',
  next:'<path d="M19 6v12"/><path d="m6 5 11 7-11 7Z" fill="currentColor" stroke="none"/>',
  shuffle:'<path d="M3 6h2c5 0 6 12 12 12h4m-4-4 4 4-4 4M3 18h2c1.2 0 2.2-.8 3.2-2m4.8-8.2C14.1 6.7 15.2 6 17 6h4m-4-4 4 4-4 4"/>',
  repeat:'<path d="m17 2 4 4-4 4m4-4H7a4 4 0 0 0-4 4m4 12-4-4 4-4m-4 4h14a4 4 0 0 0 4-4"/>',
  repeatOne:'<path d="m17 2 4 4-4 4m4-4H7a4 4 0 0 0-4 4m4 12-4-4 4-4m-4 4h14a4 4 0 0 0 4-4m-11-3 2-1v5"/>',
  volume:'<path d="M3 9h4l5-4v14l-5-4H3zM16 9a4 4 0 0 1 0 6m2-8a7 7 0 0 1 0 10"/>',
  muted:'<path d="M3 9h4l5-4v14l-5-4H3zM16 10l5 5m0-5-5 5"/>',
  lyrics:'<rect x="4" y="5" width="16" height="14" rx="3"/><path d="M8 10h8m-8 4h5"/>',
  queue:'<path d="M4 6h16M4 12h16M4 18h9"/>',
  plus:'<path d="M12 5v14m-7-7h14"/>',
  settings:'<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-2 2-.1-.1a1.7 1.7 0 0 0-1.9-.3 1.7 1.7 0 0 0-1 1.6V21h-2.9v-.2a1.7 1.7 0 0 0-1-1.6 1.7 1.7 0 0 0-1.9.3l-.1.1-2-2 .1-.1a1.7 1.7 0 0 0 .3-1.9 1.7 1.7 0 0 0-1.6-1H5v-3h.2a1.7 1.7 0 0 0 1.6-1 1.7 1.7 0 0 0-.3-1.9l-.1-.1 2-2 .1.1a1.7 1.7 0 0 0 1.9.3 1.7 1.7 0 0 0 1-1.6V5h2.9v.2a1.7 1.7 0 0 0 1 1.6 1.7 1.7 0 0 0 1.9-.3l.1-.1 2 2-.1.1a1.7 1.7 0 0 0-.3 1.9 1.7 1.7 0 0 0 1.6 1h.2v3h-.2a1.7 1.7 0 0 0-1.6 1Z"/>',
  audio:'<path d="M3 10v4m4-7v10m4-14v18m4-15v12m4-8v4"/>',
  sidebar:'<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16"/>',
  chevronUp:'<path d="m6 15 6-6 6 6"/>',
  chevronDown:'<path d="m6 9 6 6 6-6"/>',
  thumbsDown:'<path d="M17 14V3M9 18.5 6 21a1.8 1.8 0 0 1-2.9-2l2.4-5H2a2 2 0 0 1-1.9-2.6l2.2-7A2 2 0 0 1 4.2 3H17a3 3 0 0 1 3 3v5a3 3 0 0 1-3 3h-6Z"/>',
  heart:'<path d="M12 20S3 14.5 3 9a4.5 4.5 0 0 1 9-1 4.5 4.5 0 0 1 9 1c0 5.5-9 11-9 11Z"/>',
};
function icon(name){
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${ICONS[name]}</svg>`;
}
function setIcon(button,name,label){
  if(button.dataset.icon!==name){
    button.dataset.icon=name;
    button.classList.add('icon-button');
    button.innerHTML=icon(name);
  }
  if(label){button.title=label;button.setAttribute('aria-label',label)}
}
function coverUrl(url,size=480){
  try{
    const parsed=new URL(url);
    if(parsed.protocol!=='https:')return PLACEHOLDER;
    const host=parsed.hostname.toLowerCase();
    // Google music artwork often embeds its *only* size in the URL instead of
    // providing multiple thumbnails. Ask the image CDN for the desired size.
    if(host==='googleusercontent.com'||host.endsWith('.googleusercontent.com')||
       host==='ggpht.com'||host.endsWith('.ggpht.com')){
      const pixels=Math.min(1200,Math.max(120,Math.round(size)));
      const original=parsed.pathname;
      let upgraded=original.replace(/=w\d+(?:-h\d+)?(?=-|$)/i,`=w${pixels}-h${pixels}`);
      if(upgraded===original)upgraded=original.replace(/=s\d+(?=-|$)/i,`=s${pixels}`);
      parsed.pathname=upgraded;
    }
    return parsed.href;
  }catch(_){return PLACEHOLDER}
}
document.addEventListener('error',event=>{
  const image=event.target;
  if(image instanceof HTMLImageElement&&image.getAttribute('src')!==PLACEHOLDER)image.src=PLACEHOLDER;
},true);