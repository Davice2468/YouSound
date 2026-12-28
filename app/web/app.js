'use strict';
const $=s=>document.querySelector(s), view=$('#view'), audio=$('#audio'), modal=$('#modal'), expanded=$('#expandedPlayer');
const EQ_FREQUENCIES=[31,62,125,250,500,1000,2000,4000,8000,16000];
const state={page:'home',settings:{theme:'auto',accent:DEFAULT_ACCENT,accentMode:'fixed',animations:true,sidebarVisible:true,splitViewArrow:false,equalizer:Array(10).fill(0),equalizerEnabled:true,equalizerPreset:'Neutral',normalization:false,crossfade:0,gapless:true,mono:false,balance:0,playbackRate:1,preservePitch:true,autoQueue:true,surfaceTone:'standard',translucentUI:false,priorityEnabled:false,localPriorities:{},historySync:true,listeningHistory:[],globalShortcuts:false,visualizer:true},authenticated:false,playlists:[],playlist:null,results:[],sections:[],queue:[],index:-1,currentTrack:null,playing:false,loadingStream:false,shuffle:false,repeat:'off',shuffleHistory:[],history:[],historyIndex:-1,lyrics:[],lyricsProvider:'',lyricsLoading:false,playerTab:'queue',suggestions:null,playbackNonce:0,likes:new Set(),ratings:{},likeBusy:false,expanded:false,accountHistory:[],offlineTracks:[]};
let virtualTracks=null, playerTransition=[], playlistMutation=false, libraryGeneration=0;
let discoveryGeneration=0,discoverySeed='',discoveryTracks=[];
let account=null, sessionPresent=false, checkingSession=true;
let streamRetryCount=0;
let playbackTiming=null;
let lastAudioPosition=0, resumeWatchdog=null;
let manualPause=false;
let accountPlaySeconds=0,lastPlaybackClock=0,historyReported=false,historyGeneration=0,offlineGeneration=0;
let rightsAcknowledged=false,downloadBusy=new Set();
let playbackErrorTimer=null;
let audioContext=null,audioSource=null,equalizerFilters=[],normalizerNode=null,monoNode=null,balanceNode=null,analyserNode=null,masterGain=null,sleepTimer=null,queueWriteTimer=null,visualizerFrame=null,crossfadeActive=false,preloadingId='';
function disposeVirtualTracks(){if(virtualTracks){virtualTracks.destroy();virtualTracks=null}}
const pending=new Map();let settingsWrite=Promise.resolve(), authAction=null, authProgress='', authGeneration=0;let taskCounter=0,searchTimer=null,playlistGeneration=0,lastDragAt=-Infinity,searchGeneration=0,lyricsGeneration=0;
const escapeHTML=s=>String(s??'').replace(/[&<>"']/g,ch=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
const niceTime=seconds=>{seconds=Math.floor(Number(seconds)||0);return `${Math.floor(seconds/60)}:${String(seconds%60).padStart(2,'0')}`};
let audioBase='http://127.0.0.1:8765',localAvailable=true;
const browserMode=location.protocol==='http:'||location.protocol==='https:';
document.body.classList.toggle('browser-mode',browserMode);
const browserClient=(()=>{const create=()=>typeof crypto.randomUUID==='function'?crypto.randomUUID():Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join('');try{return sessionStorage.auroraClient||(sessionStorage.auroraClient=create())}catch(_){return create()}})();
async function browserCall(name,args){
 const response=await fetch('/api/call',{method:'POST',headers:{'Content-Type':'application/json','X-Aurora-Client':browserClient},body:JSON.stringify({name,args})});
 const result=await response.json();
 if(!response.ok)throw new Error(result.error||'Lokaler YouSound-Dienst nicht erreichbar.');
 return result.value;
}
const bridgeCall=(name,...args)=>browserMode?browserCall(name,args):window.pywebview?.api?.[name]?.(...args);
const makeRequest=(name,...args)=>new Promise((resolve,reject)=>{const id=++taskCounter;pending.set(id,{resolve,reject,name});const method=browserMode?true:window.pywebview?.api?.[name];if(!browserMode&&typeof method!=='function'){pending.delete(id);reject(new Error('Desktop-Bridge nicht erreichbar: '+name));return}Promise.resolve().then(()=>bridgeCall(name,id,...args)).catch(err=>{pending.delete(id);reject(err)})});
const api=(name,...args)=>bridgeCall(name,...args);
window.auroraReceive=event=>{
 if(event.kind==='hotkey'){
   const action=event.data?.action;
   if(action==='toggle')togglePlay();else if(action==='previous')nextTrack(-1);else if(action==='next')nextTrack(1);
   else if(action==='volumeUp'||action==='volumeDown'){
     const slider=$('#volume'),step=action==='volumeUp'?5:-5;
     slider.value=String(Math.max(0,Math.min(100,Number(slider.value)+step)));audio.volume=Number(slider.value)/100;persistQueue();
   }
   return;
 }
 if(event.kind==='oauth_progress'){
   authProgress=event.data.message||'';
   const status=$('#oauthStatus');
   if(status)status.textContent=authProgress;
   return;
 }
 if(event.kind!=='response')return;
 const r=event.data,p=pending.get(r.id);
 if(!p)return;
 pending.delete(r.id);
 r.ok?p.resolve(r.value):p.reject(new Error(r.error||'Unbekannter Fehler'));
};
if(browserMode)(async function poll(){
 while(true){
  try{const response=await fetch('/api/events',{headers:{'X-Aurora-Client':browserClient}});for(const event of await response.json())window.auroraReceive(event)}
  catch(_){await new Promise(resolve=>setTimeout(resolve,1000))}
 }
})();
// Technical diagnostics belong in a rotating file, never in repeated pop-ups.
const recentDiagnostics=new Map();
function logIssue(context,error,videoId=state.currentTrack?.id||''){
 const detail=String(error?.message||error||'Unbekannter Fehler');
 const key=context+'|'+videoId+'|'+detail;
 const now=Date.now();
 if(now-(recentDiagnostics.get(key)||0)<12000)return;
 recentDiagnostics.set(key,now);
 if(recentDiagnostics.size>160){for(const [k,t] of recentDiagnostics)if(now-t>12000)recentDiagnostics.delete(k)}
 console.warn('[YouSound]',context,detail);
 Promise.resolve(api('log_client_issue',context,detail,videoId)).catch(()=>{});
}
function isTechnicalError(message){
 return /(?:ERROR:|Traceback|\b(?:HTTP|WinError|PermissionError|TypeError|ValueError|KeyError|NetworkError|NotAllowedError|Exception|yt_dlp)\b|requested format|stream.*https?:|status code.*\d{3}|\b(?:403|429|502)\b)/i.test(String(message));
}
function toast(message){
 if(isTechnicalError(message)){logIssue('suppressed-notification',message);return}
 const el=document.createElement('div');el.className='toast';el.textContent=message;$('#toastHost').append(el);
 setTimeout(()=>{el.style.opacity='0';el.style.transform='translateY(10px)';setTimeout(()=>el.remove(),260)},4000);
}

function setupEqualizer(){
 if(audioContext)return;
 const AudioContext=window.AudioContext||window.webkitAudioContext;
 if(!AudioContext)return;
 audio.crossOrigin='anonymous';
 audioContext=new AudioContext();
 audioSource=audioContext.createMediaElementSource(audio);
 equalizerFilters=EQ_FREQUENCIES.map((frequency,index)=>{
   const filter=audioContext.createBiquadFilter();
   filter.type=index===0?'lowshelf':index===EQ_FREQUENCIES.length-1?'highshelf':'peaking';
   filter.frequency.value=frequency;filter.Q.value=1;filter.gain.value=Number(state.settings.equalizer?.[index]||0);return filter;
 });
 normalizerNode=audioContext.createDynamicsCompressor();
 normalizerNode.threshold.value=-22;normalizerNode.knee.value=18;normalizerNode.ratio.value=3;normalizerNode.attack.value=.01;normalizerNode.release.value=.3;
 monoNode=audioContext.createGain();monoNode.channelCount=1;monoNode.channelCountMode='explicit';monoNode.channelInterpretation='speakers';
 balanceNode=audioContext.createStereoPanner();
 analyserNode=audioContext.createAnalyser();analyserNode.fftSize=256;analyserNode.smoothingTimeConstant=.82;
 masterGain=audioContext.createGain();
 connectAudioGraph();applyAudioSettings();drawVisualizer();
}
function connectAudioGraph(){
 if(!audioSource)return;
 for(const node of [audioSource,...equalizerFilters,normalizerNode,monoNode,balanceNode,analyserNode,masterGain])try{node?.disconnect()}catch(_){}
 let current=audioSource;
 if(state.settings.equalizerEnabled!==false)for(const filter of equalizerFilters){current.connect(filter);current=filter}
 if(state.settings.normalization){current.connect(normalizerNode);current=normalizerNode}
 if(state.settings.mono){current.connect(monoNode);current=monoNode}
 current.connect(balanceNode);balanceNode.connect(analyserNode);analyserNode.connect(masterGain);masterGain.connect(audioContext.destination);
}
function applyAudioSettings(){
 if(!audioContext)return;
 equalizerFilters.forEach((filter,index)=>filter.gain.value=Number(state.settings.equalizer?.[index]||0));
 balanceNode.pan.value=Math.max(-1,Math.min(1,Number(state.settings.balance)||0));
 audio.playbackRate=Math.max(.5,Math.min(2,Number(state.settings.playbackRate)||1));
 audio.preservesPitch=state.settings.preservePitch!==false;
 connectAudioGraph();
 if(typeof audio.setSinkId==='function'&&state.settings.audioDevice)audio.setSinkId(state.settings.audioDevice).catch(()=>{});
}
function drawVisualizer(){
 cancelAnimationFrame(visualizerFrame);
 const canvas=$('#spectrum'),context=canvas?.getContext('2d');
 if(!canvas||!context||!analyserNode)return;
 const data=new Uint8Array(analyserNode.frequencyBinCount);
 const frame=()=>{
   visualizerFrame=requestAnimationFrame(frame);context.clearRect(0,0,canvas.width,canvas.height);
   if(state.settings.visualizer===false||audio.paused)return;
   analyserNode.getByteFrequencyData(data);context.fillStyle=getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()||'#bba9ff';
   const count=48,width=canvas.width/count;
   for(let i=0;i<count;i++){const value=data[Math.floor(i*data.length/count)]/255;context.globalAlpha=.08+value*.2;context.fillRect(i*width,canvas.height-value*canvas.height,width-2,value*canvas.height)}
 };
 frame();
}
function setSleepTimer(minutes){
 clearTimeout(sleepTimer);sleepTimer=null;
 if(minutes>0){sleepTimer=setTimeout(()=>{manualPause=true;audio.pause();toast('Sleep-Timer hat die Wiedergabe pausiert.')},minutes*60000);toast(`Sleep-Timer: ${minutes} Minuten`)}
 else toast('Sleep-Timer ausgeschaltet');
}
function persistQueue(){
 clearTimeout(queueWriteTimer);
 queueWriteTimer=setTimeout(()=>{
   state.settings.savedQueue=state.queue.slice(0,500);
   state.settings.savedQueueIndex=state.index;
   state.settings.volume=Number($('#volume').value);
   storeSettings();
 },250);
}
function scheme(){
 const theme=state.settings.theme||'auto';
 const light=theme==='auto'?matchMedia('(prefers-color-scheme: light)').matches:theme==='light';
 document.body.dataset.theme=light?'light':'dark';
 document.body.dataset.tone=['standard','deep','bright'].includes(state.settings.surfaceTone)?state.settings.surfaceTone:'standard';
 document.body.classList.toggle('translucent-ui',state.settings.translucentUI===true);
 const selected=state.settings.accentMode==='random'?state.settings.lastRandomAccent:state.settings.accent;
 const primary=Object.hasOwn(PALETTES,selected)?selected:DEFAULT_ACCENT;
 const [,partner,darkInk]=PALETTES[primary];
 document.documentElement.style.setProperty('--accent',primary);
 document.documentElement.style.setProperty('--accent-pair',partner);
 document.documentElement.style.setProperty('--accent-ink',light?darkInk:primary);
 document.body.classList.toggle('reduce-motion',state.settings.animations===false||matchMedia('(prefers-reduced-motion: reduce)').matches);
 document.body.classList.toggle('lyrics-glow',state.settings.lyricGlow!==false);
}
function chooseRandomAccent(){
 const choices=Object.keys(PALETTES).filter(color=>color!==state.settings.lastRandomAccent);
 state.settings.lastRandomAccent=choices[Math.floor(Math.random()*choices.length)];
}
matchMedia('(prefers-color-scheme: light)').addEventListener('change',scheme);
matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change',scheme);
function loading(){view.innerHTML='<div class="page"><div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div></div>'}
function failure(err,retry=()=>navigate(state.page,true)){logIssue('view-loading',err);view.innerHTML='<div class="page"><h1>Inhalt konnte nicht geladen werden</h1><p class="subtitle">Versuche es erneut. Technische Details stehen im YouSound-Log.</p><button class="cta" id="retry">Erneut versuchen</button></div>';$('#retry').onclick=retry}
const contextMenu=$('#contextMenu');
let contextTrigger=null;
function closeContextMenu(restoreFocus=false){
 if(contextMenu.hidden)return;
 contextMenu.hidden=true;
 const trigger=contextTrigger;
 contextTrigger=null;
 if(trigger?.getAttribute('aria-haspopup')==='menu')trigger.setAttribute('aria-expanded','false');
 if(restoreFocus)trigger?.focus({preventScroll:true});
}
function openContextMenu(event,actions,anchored=false){
 if(!actions.length||modal.open)return;
 event.preventDefault();
 const trigger=event.currentTarget;
 if(anchored&&contextTrigger===trigger){closeContextMenu(true);return}
 closeContextMenu();
 contextTrigger=trigger;
 if(trigger.getAttribute('aria-haspopup')==='menu')trigger.setAttribute('aria-expanded','true');
 contextMenu.replaceChildren(...actions.map(([label,action,danger])=>{
   const item=document.createElement('button');
   item.type='button';
   item.setAttribute('role','menuitem');
   item.textContent=label;
   if(danger)item.classList.add('danger');
   item.onclick=()=>{closeContextMenu(true);action()};
   return item;
 }));
 const rect=trigger.getBoundingClientRect();
 const fromPointer=event.type==='contextmenu'&&(event.clientX||event.clientY);
 contextMenu.hidden=false;
 const height=contextMenu.offsetHeight,width=contextMenu.offsetWidth;
 const x=fromPointer?event.clientX:rect.right-width;
 const down=fromPointer?event.clientY:rect.bottom+6;
 const up=fromPointer?event.clientY-height-6:rect.top-height-6;
 const y=down+height+8<window.innerHeight?down:up;
 contextMenu.style.left=`${Math.max(8,Math.min(x,window.innerWidth-width-8))}px`;
 contextMenu.style.top=`${Math.max(8,Math.min(y,window.innerHeight-height-8))}px`;
 contextMenu.firstElementChild.focus({preventScroll:true});
}
function bindContextMenu(element,actions){
 element.oncontextmenu=event=>openContextMenu(event,actions());
 element.addEventListener('keydown',event=>{
   if(event.target===element&&(event.key==='ContextMenu'||(event.shiftKey&&event.key==='F10'))){
     openContextMenu(event,actions());
   }
 });
}
async function copySongLink(track){
 if(!/^[a-zA-Z0-9_-]{11}$/.test(track?.id||'')){toast('Für diesen Titel ist kein gültiger Link verfügbar.');return}
 const link=`https://music.youtube.com/watch?v=${track.id}`;
 try{
   if(navigator.clipboard?.writeText){await navigator.clipboard.writeText(link)}
   else throw new Error('Clipboard API nicht verfügbar');
 }catch(_){
   const helper=document.createElement('textarea');helper.value=link;helper.readOnly=true;
   helper.style.cssText='position:fixed;top:-1000px;left:-1000px;opacity:0';
   document.body.append(helper);helper.focus();helper.select();
   const copied=document.execCommand('copy');helper.remove();
   if(!copied){toast('Der Link konnte nicht kopiert werden.');return}
 }
 toast('Songlink kopiert');
}
function playNext(track){
 if(!track?.id)return;
 const position=Math.max(0,state.index+1);
 state.queue.splice(position,0,{...track,__auroraNext:true});
 state.shuffleHistory=[];
 preloadingId='';
 persistQueue();
 if(state.page==='queue')renderQueue();
 if(state.expanded&&state.playerTab==='queue')renderPlayerQueue();
 toast(`„${track.title}“ ist als Nächstes vorgemerkt.`);
}
function localPriority(track){
 return Math.max(-2,Math.min(2,Number(state.settings.localPriorities?.[track?.id]||0)));
}
function rankRecommendations(tracks){
 if(state.settings.priorityEnabled!==true || !Array.isArray(tracks))return tracks;
 // Re-rank only, never discard server recommendations or change the local queue.
 const favoriteArtists=new Map();
 const known=[...state.settings.listeningHistory||[],...state.queue];
 for(const item of known){
   const weight=localPriority(item);
   if(!weight||!item?.artist)continue;
   const artists=item.artist.toLocaleLowerCase().split(',').map(a=>a.trim()).filter(Boolean);
   for(const artist of artists)favoriteArtists.set(artist,Math.max(-4,Math.min(4,(favoriteArtists.get(artist)||0)+weight)));
 }
 const score=item=>localPriority(item)*4+String(item?.artist||'').toLocaleLowerCase().split(',').map(a=>favoriteArtists.get(a.trim())||0).reduce((a,b)=>a+b,0);
 return tracks.map((item,index)=>({item,index,weight:score(item)})).sort((a,b)=>b.weight-a.weight||a.index-b.index).map(({item})=>item);
}
function renderPriorities(){
 const area=$('#priorityButtons');if(!area)return;
 const enabled=state.settings.priorityEnabled===true;
 area.hidden=!enabled;
 if(!enabled)return;
 const current=localPriority(state.currentTrack);
 area.innerHTML=[-2,-1,0,1,2].map(level=>`<button type="button" data-priority="${level}" title="Empfehlungspriorität ${level>0?'+':''}${level}" aria-pressed="${current===level}" ${state.currentTrack?'':'disabled'}>${level>0?'+':''}${level}</button>`).join('');
 area.querySelectorAll('button').forEach(button=>button.onclick=e=>{
   e.stopPropagation();
   if(!state.currentTrack)return;
   const priority=Number(button.dataset.priority);
   const local={...(state.settings.localPriorities||{})};
   if(priority===0)delete local[state.currentTrack.id];else local[state.currentTrack.id]=priority;
   state.settings.localPriorities=local;
   storeSettings();renderPriorities();
   if(state.suggestions?.tracks){state.suggestions.tracks=rankRecommendations(state.suggestions.tracks);if(state.expanded&&state.playerTab==='queue')renderPlayerSuggestions()}
   if(state.page==='home'){discoveryTracks=rankRecommendations(discoveryTracks);renderDiscover()}
 });
}
async function setSongRating(track,rating){
 if(!track?.id)return;
 if(!state.authenticated){showAuth();return}
 if(state.likeBusy)return;
 const original=state.ratings[track.id]||'INDIFFERENT';
 const next=rating===original?'INDIFFERENT':rating;
 state.ratings[track.id]=next;
 if(next==='LIKE')state.likes.add(track.id);else state.likes.delete(track.id);
 if(state.currentTrack?.id===track.id)updateLike(next==='LIKE');
 state.likeBusy=true;
 try{await makeRequest('rate_song',track.id,next);toast(next==='INDIFFERENT'?'Bewertung entfernt':next==='LIKE'?'Mit „Gefällt mir“ bewertet':'Mit „Gefällt mir nicht“ bewertet')}
 catch(error){
   state.ratings[track.id]=original;
   if(original==='LIKE')state.likes.add(track.id);else state.likes.delete(track.id);
   if(state.currentTrack?.id===track.id)updateLike(original==='LIKE');
   logIssue('rating-write',error);toast('Bewertung konnte nicht gespeichert werden.');
 }finally{state.likeBusy=false}
}
function permitDownload(){
 if(rightsAcknowledged)return true;
 const allowed=window.confirm('Nur Audio herunterladen, für das du die erforderlichen Nutzungsrechte oder eine entsprechende Erlaubnis besitzt. Fortfahren?');
 if(allowed)rightsAcknowledged=true;
 return allowed;
}
async function offlineSave(track){
 if(!track?.id||downloadBusy.has(track.id)||!permitDownload())return false;
 downloadBusy.add(track.id);toast('Offline-Speicherung gestartet …');
 try{
   const result=await makeRequest('download_song',track);
   toast(`„${track.title}“ wurde in YouSound gespeichert.`);
   if(state.page==='library')loadOfflineLibrary();
   return Boolean(result?.id);
 }catch(error){logIssue('offline-download',error,track.id);toast('Offline-Speicherung fehlgeschlagen.');return false}
 finally{downloadBusy.delete(track.id)}
}
async function fileSave(track){
 if(!track?.id||!permitDownload())return;
 let existing=state.offlineTracks.find(item=>item.id===track.id);
 if(!existing){
   const result=await offlineSave(track);
   if(!result)return;
 }
 try{
   if(browserMode){
     const link=document.createElement('a');link.href=`/api/offline/${encodeURIComponent(track.id)}?save=1`;
     link.download='';document.body.append(link);link.click();link.remove();
   }else{
     const result=await api('export_song',track.id);
     if(result?.path)toast('Datei gespeichert.');
   }
 }catch(err){logIssue('offline-export',err,track.id);toast('Dateiexport fehlgeschlagen.')}
}
function trackMenu(track,playlist=null){
 if(!track?.id)return [];
 const actions=[
   ['Zur Warteschlange hinzufügen',()=>addToQueue(track)],
   ['Zu neuer Warteschlange hinzufügen',()=>{clearQueue();addToQueue(track)}],
   ['Als Nächstes abspielen',()=>playNext(track)],
   [playlist?'Zu anderer Playlist hinzufügen':'Zu Playlist hinzufügen',()=>showAddToPlaylist(track,playlist?.id)],
   ['Link kopieren',()=>copySongLink(track)],
   ['Gefällt mir',()=>setSongRating(track,'LIKE')],
   ['Gefällt mir nicht',()=>setSongRating(track,'DISLIKE')],
   ['Offline in YouSound speichern',()=>offlineSave(track)],
   ['Als Audiodatei speichern',()=>fileSave(track)]
 ];
 if(playlist?.owned&&state.authenticated&&track.setVideoId){
   actions.push(['Aus Playlist entfernen',()=>showRemoveFromPlaylist(track),true]);
 }
 return actions;
}
function playlistMenu(playlist){
 if(!playlist)return [];
 const actions=[['Playlist exportieren',()=>exportPlaylist(playlist)]];
 if(!state.authenticated||!playlist.owned)return actions;
 actions.push(
   ['Playlist bearbeiten',()=>showEditPlaylist(playlist)],
   ['Playlist löschen',()=>showDeletePlaylist(playlist),true]
 );
 return actions;
}
async function exportPlaylist(playlist){
 let full=playlist;
 if(!Array.isArray(full.tracks))try{full=await makeRequest('playlist',playlist.id)}catch(err){logIssue('playlist-export',err);toast('Playlist konnte nicht geladen werden.');return}
 const data={format:'YouSound Playlist',version:1,title:full.title||playlist.title,tracks:(full.tracks||[]).map(({id,title,artist,album,cover,duration})=>({id,title,artist,album,cover,duration}))};
 const blob=new Blob([JSON.stringify(data,null,2)],{type:'application/json'}),link=document.createElement('a');
 link.href=URL.createObjectURL(blob);link.download=`${(data.title||'Playlist').replace(/[\\/:*?"<>|]/g,'_')}.yousound.json`;link.click();setTimeout(()=>URL.revokeObjectURL(link.href),1000);
}
async function importPlaylistFile(file){
 if(!state.authenticated){showAuth();return}
 try{
   const data=JSON.parse(await file.text());
   if(!['YouSound Playlist','Aurora Music Playlist'].includes(data?.format)||!Array.isArray(data.tracks))throw new Error('Keine gültige YouSound-Playlist-Datei.');
   const created=await makeRequest('create_playlist',String(data.title||'Importierte Playlist').slice(0,150));
   let added=0;
   for(const track of data.tracks.slice(0,1000))if(/^[\w-]{11}$/.test(track?.id||'')){await makeRequest('add_playlist_track',created.id,track.id);added++}
   toast(`${added} Titel importiert`);await loadPlaylists();openPlaylist(created.id);
 }catch(err){logIssue('playlist-import',err);toast('Playlist-Import fehlgeschlagen. Bitte die Datei prüfen.')}
}
contextMenu.addEventListener('keydown',event=>{
 const items=[...contextMenu.children];
 const current=items.indexOf(document.activeElement);
 const target={ArrowDown:(current+1)%items.length,ArrowUp:(current+items.length-1)%items.length,Home:0,End:items.length-1}[event.key];
 if(target!==undefined){event.preventDefault();items[target].focus()}
 if(event.key==='Escape'){event.preventDefault();event.stopPropagation();closeContextMenu(true)}
 if(event.key==='Tab')closeContextMenu(true);
});
document.addEventListener('pointerdown',event=>{
 if(!contextMenu.contains(event.target)&&!contextTrigger?.contains(event.target))closeContextMenu();
});
document.addEventListener('focusin',event=>{
 if(!contextMenu.contains(event.target)&&event.target!==contextTrigger)closeContextMenu();
});
window.addEventListener('resize',()=>closeContextMenu());
window.addEventListener('scroll',event=>{
 if(!(event.target instanceof Node)||!contextMenu.contains(event.target))closeContextMenu();
},true);
function trackHtml(t,i,draggable=false,inPlaylist=false){
 const title=escapeHTML(t.title);
 return `<div class="track" ${draggable?'draggable="true"':''} data-idx="${i}">
 <span class="num">${i+1}</span><img src="${escapeHTML(coverUrl(t.cover))}" loading="lazy" draggable="false" alt="">
 <div><strong>${title}</strong><small>${escapeHTML(t.artist)}</small></div><div class="album">${escapeHTML(t.album||'')}</div><span class="duration">${niceTime(t.duration)}</span>
 <div class="track-actions">
 <button class="queue-add icon-button" title="Zur Warteschlange hinzufügen" aria-label="${title} zur Warteschlange hinzufügen">＋</button>
 ${state.authenticated?`<button class="track-save icon-button" title="${inPlaylist?'Zu anderer Playlist hinzufügen':'Zu Playlist hinzufügen'}" aria-label="${title} ${inPlaylist?'zu anderer Playlist hinzufügen':'zu Playlist hinzufügen'}">♫＋</button>`:''}
 </div></div>`;
}
function bindTrackList(list,tracks,draggable=false,playlist=null){
 let activeDrop=null,dragIndex=-1;
 const rows=list.querySelectorAll('.track, .player-row');
 function clear(){if(activeDrop){activeDrop.classList.remove('drop-before','drop-after');activeDrop=null}}
 rows.forEach(el=>{
   const track=()=>tracks[Number(el.dataset.idx)];
   for(const [selector,action] of [['.queue-add',addToQueue],['.track-save',item=>showAddToPlaylist(item,playlist?.id)]]){
     const button=el.querySelector(selector);
     if(button)button.onclick=e=>{e.stopPropagation();action(track())};
   }
   el.addEventListener('click',()=>{if(performance.now()-lastDragAt>280)playTrack(tracks,Number(el.dataset.idx))});
   el.tabIndex=0;
   bindContextMenu(el,()=>trackMenu(track(),playlist));
   if(el.tagName!=='BUTTON')el.addEventListener('keydown',event=>{
     if(event.target===el&&event.key==='Enter'){event.preventDefault();el.click()}
   });
   if(!draggable)return;
   if(el.tagName!=='BUTTON')el.setAttribute('role','listitem');el.setAttribute('aria-label',`Titel ${Number(el.dataset.idx)+1}: ${tracks[Number(el.dataset.idx)]?.title||''}. Alt+Pfeiltaste zum Sortieren`);
   el.addEventListener('keydown',e=>{if(e.target===el&&e.altKey&&(e.key==='ArrowUp'||e.key==='ArrowDown')){e.preventDefault();const from=Number(el.dataset.idx),target=from+(e.key==='ArrowUp'?-1:1);if(target<0||target>=tracks.length)return;moveItem(list,tracks,from,target>from?target+1:target);el.focus({preventScroll:true});el.scrollIntoView({block:'nearest'})}});
   el.addEventListener('dragstart',e=>{dragIndex=Number(el.dataset.idx);e.dataTransfer.effectAllowed='move';e.dataTransfer.setData('text/plain',String(dragIndex));el.classList.add('dragging')});
   el.addEventListener('dragend',()=>{el.classList.remove('dragging');clear();lastDragAt=performance.now()});
   el.addEventListener('dragover',e=>{e.preventDefault();e.dataTransfer.dropEffect='move';const r=el.getBoundingClientRect(),side=e.clientY<r.top+r.height/2?'drop-before':'drop-after';if(activeDrop!==el){clear();activeDrop=el}el.classList.toggle('drop-before',side==='drop-before');el.classList.toggle('drop-after',side==='drop-after')});
   el.addEventListener('drop',e=>{e.preventDefault();const from=dragIndex,at=Number(el.dataset.idx)+(el.classList.contains('drop-after')?1:0);lastDragAt=performance.now();clear();moveItem(list,tracks,from,at)})
 });
}
function moveItem(root,tracks,from,insertAt){
 if(!Number.isInteger(from)||from<0||from>=tracks.length||!Number.isInteger(insertAt)||insertAt<0||insertAt>tracks.length)return;
 let to=insertAt;if(to>from)to--;if(to===from)return;
 const playlist=state.playlist?.tracks===tracks?state.playlist:null;
 if(playlist&&(!playlist.owned||playlistMutation))return;
 if(playlist&&(!tracks[from].setVideoId||(tracks[insertAt]&&!tracks[insertAt].setVideoId))){
   toast('Dieser Titel kann nicht mit YouTube Music synchronisiert werden.');return;
 }
 const virtual=virtualTracks&&virtualTracks.container===root?virtualTracks:null;
 // Only capture visible rows: layout measuring 1000+ rows for each drop causes
 // very noticeable hitches in Chromium even when no server call is involved.
 const oldPositions=new Map();
 const viewport=(root.id==='playerQueueList'?$('#playerQueuePanel'):view).getBoundingClientRect();
 if(root && !virtual && root.children.length && state.settings.animations!==false && !matchMedia('(prefers-reduced-motion: reduce)').matches){
   // Estimate the viewport indices from one row; avoid a layout read per hidden row.
   const first=root.firstElementChild.getBoundingClientRect();
   const rootBox=root.getBoundingClientRect();
   const stride=Math.max(1,first.height+3);
   const begin=Math.max(0,Math.floor((viewport.top-rootBox.top)/stride)-4);
   const end=Math.min(root.children.length,Math.ceil((viewport.bottom-rootBox.top)/stride)+4);
   for(let i=begin;i<end;i++){
     const row=root.children[i];
     const box=row.getBoundingClientRect();
     if(box.bottom>=viewport.top-110&&box.top<=viewport.bottom+110)oldPositions.set(row,box.top);
   }
 }
 const [item]=tracks.splice(from,1);tracks.splice(to,0,item);
 if(state.queue===tracks){
   if(state.index===from)state.index=to;
   else if(from<state.index&&to>=state.index)state.index--;
   else if(from>state.index&&to<=state.index)state.index++;
   state.shuffleHistory=[];
   persistQueue();
 }
 if(virtual){
   virtual.refresh();
 }else if(root){
   const moving=root.children[from];
   const anchor=to>from?root.children[to+1]:root.children[to];
   root.insertBefore(moving,anchor||null);
   // Update the text in a single pass without recreating images or event listeners.
   for(let i=0;i<root.children.length;i++){
     const row=root.children[i];
     row.dataset.idx=String(i);
     const number=row.querySelector('.num');
     if(number)number.textContent=String(i+1);
   }
   for(const [el,previousTop] of oldPositions){
     const dy=previousTop-el.getBoundingClientRect().top;
     if(Math.abs(dy)>0.5)el.animate([{transform:`translateY(${dy}px)`},{transform:'translateY(0)'}],{duration:350,easing:'cubic-bezier(.2,0,0,1)'})
   }
 }
 if(state.queue===tracks&&state.page==='queue'&&root.id==='playerQueueList')renderQueue();
 if(playlist){
   const p=playlist,successor=tracks[to+1]?.setVideoId||null;
   // One server writer serializes edits; only reload after all pending writes settle.
   // A transient old response must not erase more recent user interactions.
   p.pendingWrites=(p.pendingWrites||0)+1;
   makeRequest('reorder',p.id,item.setVideoId,successor).catch(err=>{
     p.syncFailed=true;
     logIssue('playlist-reorder',err);toast('Die Playlist konnte nicht synchronisiert werden.')
   }).finally(()=>{
     p.pendingWrites=Math.max(0,p.pendingWrites-1);
     if(!p.pendingWrites&&p.syncFailed&&!playlistMutation&&state.page==='playlist'&&state.playlist===p){
       toast('Die Playlist wird mit dem Server abgeglichen.');openPlaylist(p.id,false)
     }
   });
 }
}
function renderDiscover(){
 const container=$('#discoverSection');
 if(!container)return;
 const tracks=discoveryTracks;
 container.innerHTML=`<div class="section-heading"><div><div class="eyebrow">FÜR DICH AUSGESUCHT</div><h2>Mehr entdecken</h2><p class="subtitle">Neue Titel passend zu deiner Musik, direkt zum Anhören.</p></div></div>${tracks.length?`<div class="cards">${tracks.map((item,i)=>`<button class="music-card" data-discover-idx="${i}"><img class="art" src="${escapeHTML(coverUrl(item.cover,640))}" loading="lazy" alt=""><strong>${escapeHTML(item.title)}</strong><small>${escapeHTML(item.artist)}</small></button>`).join('')}</div>`:`<p class="explain">${discoverySeed?'Wir suchen Empfehlungen für dich …':'Höre einen Titel an, um passende Empfehlungen zu entdecken.'}</p>`}`;
 container.querySelectorAll('[data-discover-idx]').forEach(card=>{
   const item=tracks[Number(card.dataset.discoverIdx)];
   card.onclick=e=>e.shiftKey?addToQueue(item):playTrack(tracks,Number(card.dataset.discoverIdx));
   bindContextMenu(card,()=>trackMenu(item));
 });
}
function discoverFromHome(){
 const history=(state.settings.listeningHistory||[]);
 const candidate=history.find(t=>t?.id)?.id||state.sections.flatMap(s=>s.items).find(t=>!t.collection&&t.id)?.id;
 if(!candidate){discoverySeed='';discoveryTracks=[];renderDiscover();return}
 if(candidate===discoverySeed&&discoveryTracks.length){renderDiscover();return}
 const generation=++discoveryGeneration;
 discoverySeed=candidate;
 // Populate with personalized home songs while radio suggestions arrive.
 discoveryTracks=state.sections.flatMap(s=>s.items).filter(t=>!t.collection&&t.id&&t.id!==candidate).slice(-12);
 renderDiscover();
 makeRequest('recommendations',candidate).then(items=>{
   if(generation!==discoveryGeneration||!Array.isArray(items))return;
   const ids=new Set(), unique=[...items,...discoveryTracks].filter(item=>item?.id&&!ids.has(item.id)&&ids.add(item.id));
   discoveryTracks=rankRecommendations(unique.slice(0,20));
   renderDiscover();
 }).catch(()=>renderDiscover());
}
function scrollToDiscover(){
 if(state.page!=='home'){
   navigate('home');
   requestAnimationFrame(()=>{view.dataset.scrollDiscover='true';scrollToDiscoverWhenReady()});
 }else scrollToDiscoverWhenReady();
}
function scrollToDiscoverWhenReady(){
 const section=$('#discoverSection');
 if(!section){view.dataset.scrollDiscover='true';return}
 delete view.dataset.scrollDiscover;
 section.scrollIntoView({behavior:document.body.classList.contains('reduce-motion')?'auto':'smooth',block:'start'});
}
function renderHome(){
 const sections=state.sections;
 view.innerHTML=`<div class="page"><div class="hero"><div>
 <div class="eyebrow">${state.authenticated?'DEINE YOUTUBE-MUSIC-STARTSEITE':'DEIN SOUND. DEIN MOMENT.'}</div>
 <h1>${state.authenticated?'Für dich':'Musik, die sich genauso gut anfühlt, wie sie klingt.'}</h1>
 <button class="cta" id="explore">Musik entdecken ✦</button></div></div>
 ${sections.map((section,i)=>`<section class="section" data-section="${i}">
 <h2>${escapeHTML(section.title)}</h2><div class="cards">${section.items.map((item,j)=>`
 <button class="music-card" data-idx="${j}"><img class="art" src="${escapeHTML(coverUrl(item.cover))}" loading="lazy" alt="">
 <strong>${escapeHTML(item.title)}</strong><small>${escapeHTML(item.artist)}</small></button>`).join('')}</div></section>`).join('') ||
 '<div class="empty">Entdecke Musik über die Suche.</div>'}
 <section class="section discover-section" id="discoverSection" aria-label="Musik entdecken"></section></div>`;
 $('#explore').onclick=scrollToDiscover;
 renderDiscover();
 if(view.dataset.scrollDiscover)requestAnimationFrame(scrollToDiscoverWhenReady);
 view.querySelectorAll('[data-section]').forEach(section=>{
   const items=sections[Number(section.dataset.section)].items;
   const tracks=items.filter(item=>!item.collection);
   section.querySelectorAll('.music-card').forEach(card=>{
     const item=items[Number(card.dataset.idx)];
     card.onclick=event=>{
       if(item.collection)openPlaylist(item.id);
       else if(event.shiftKey)addToQueue(item);
       else playTrack(tracks,tracks.indexOf(item));
     };
     if(!item.collection)bindContextMenu(card,()=>trackMenu(item));
   });
 });
}
function renderSearch(){const q=$('#search').value.trim();view.innerHTML=`<div class="page"><div class="eyebrow">ENTDECKEN</div><h1>${q?'Suchergebnisse':'Was möchtest du hören?'}</h1><p class="subtitle">${q?`Ergebnisse für „${escapeHTML(q)}“`:'Suche nach Songs, Künstlern und mehr.'}</p>${state.results.length?`<section class="section"><h2>Songs</h2><div class="track-list" id="searchTracks">${state.results.map((t,i)=>trackHtml(t,i)).join('')}</div></section>`:`<div class="empty"><span class="big">⌕</span>${q?'Keine Ergebnisse gefunden.':'Beginne einfach oben zu tippen.'}</div>`}</div>`;if($('#searchTracks'))bindTrackList($('#searchTracks'),state.results)}
function renderAccountHistory(){
 const tracks=state.accountHistory;
 view.innerHTML=`<div class="page"><div class="eyebrow">DEIN KONTO</div><h1>YouTube-Music-Verlauf</h1><p class="subtitle">Wird aus deinem verbundenen YouTube-Music-Konto geladen – unabhängig von Auroras lokaler Warteschlange.</p><button class="option" id="reloadHistory">Aktualisieren</button>${!state.authenticated?'<div class="empty">Verbinde dein Konto, um deinen offiziellen Hörverlauf zu sehen.</div>':tracks.length?`<div class="track-list" id="accountHistoryTracks">${tracks.map((t,i)=>trackHtml(t,i)).join('')}</div>`:'<div class="empty">Noch keine Einträge geladen.</div>'}</div>`;
 $('#reloadHistory').onclick=()=>loadAccountHistory(true);
 if($('#accountHistoryTracks'))bindTrackList($('#accountHistoryTracks'),tracks);
}
function syncLikedSongIds(){
 if(!state.authenticated)return;
 const generation=authGeneration;
 return makeRequest('liked_song_ids').then(ids=>{
   if(generation!==authGeneration||!Array.isArray(ids))return;
   state.likes=new Set(ids);
   for(const id of ids)if(!state.ratings[id])state.ratings[id]='LIKE';
   if(state.currentTrack)updateLike(state.likes.has(state.currentTrack.id));
 }).catch(()=>{});
}
function loadAccountHistory(force=false){
 if(!state.authenticated){renderAccountHistory();return}
 const generation=++historyGeneration;
 if(force){state.accountHistory=[];renderAccountHistory()}
 return makeRequest('account_history').then(tracks=>{
   if(generation!==historyGeneration)return;
   state.accountHistory=tracks;
   if(state.page==='history')renderAccountHistory();
 }).catch(err=>{if(state.page==='history')logIssue('history-loading',err)});
}
function loadOfflineLibrary(){
 const generation=++offlineGeneration;
 return Promise.resolve(api('offline_library')).then(tracks=>{
   if(generation!==offlineGeneration)return;
   state.offlineTracks=Array.isArray(tracks)?tracks:[];
   if(state.page==='library')renderLibrary();
 }).catch(err=>logIssue('offline-library',err));
}
function renderLibrary(){
 const recent=(state.settings.listeningHistory||[]).slice(0,20);
 view.innerHTML=`<div class="page"><div class="eyebrow">DEINE MUSIK</div><h1>Bibliothek</h1><p class="subtitle">Deine Musik, deine Playlists und deine Erinnerungen.</p><div class="library-actions">${state.authenticated?'<button class="cta" id="createPlaylist">Playlist anlegen</button><button class="option" id="importPlaylist">Playlist importieren</button><input id="importPlaylistFile" type="file" accept=".json,.yousound.json,application/json" hidden>':''}</div>${state.playlists.length?`<section class="section"><h2>Playlists</h2><div class="cards">${state.playlists.map((p,i)=>`<button class="music-card playlist-card" data-playlist-idx="${i}"><img class="art" src="${escapeHTML(coverUrl(p.cover))}" alt=""><strong>${escapeHTML(p.title)}</strong><small>${escapeHTML(p.count)} Titel</small></button>`).join('')}</div></section>`:`<div class="empty"><span class="big">♫</span>${state.authenticated?'Noch keine Playlists geladen.':'Verbinde dein YouTube-Music-Konto, um die Bibliothek zu sehen.'}<br><br><button class="cta" id="libraryAction">${state.authenticated?'Aktualisieren':'Konto verbinden'}</button></div>`}<section class="section"><h2>Offline in YouSound gespeichert</h2>${state.offlineTracks.length?`<div class="track-list" id="offlineTracks">${state.offlineTracks.map((t,i)=>trackHtml(t,i)).join('')}</div><button class="option" id="removeOffline">Offline-Titel verwalten</button>`:'<p class="explain">Noch keine Offline-Titel. Nutze das Rechtsklick- oder Dreipunktmenü eines Songs, um erlaubte Titel hier zu speichern.</p>'}</section>${recent.length?`<section class="section"><h2>Zuletzt in YouSound ausgewählt</h2><div class="track-list" id="recentTracks">${recent.map((t,i)=>trackHtml(t,i)).join('')}</div></section>`:''}</div>`;
 view.querySelectorAll('[data-playlist-idx]').forEach(card=>{
 const playlist=state.playlists[Number(card.dataset.playlistIdx)];
 card.onclick=()=>openPlaylist(playlist.id);
 bindContextMenu(card,()=>playlistMenu(playlist));
 });
 if($('#recentTracks'))bindTrackList($('#recentTracks'),recent);
 if($('#offlineTracks'))bindTrackList($('#offlineTracks'),state.offlineTracks);
 if($('#removeOffline'))$('#removeOffline').onclick=()=>{
   openModal('Offline-Titel verwalten','offline');
   $('#modalBody').innerHTML=state.offlineTracks.map(t=>`<div class="server-row"><span>${escapeHTML(t.artist)} – ${escapeHTML(t.title)}</span><button class="option" data-remove="${escapeHTML(t.id)}">Entfernen</button></div>`).join('');
   $('#modalBody').querySelectorAll('[data-remove]').forEach(b=>b.onclick=async()=>{try{await makeRequest('remove_download',b.dataset.remove);closeModal();loadOfflineLibrary()}catch(e){logIssue('offline-remove',e);toast('Offline-Titel konnte nicht entfernt werden.')}});
 };
 if($('#createPlaylist'))$('#createPlaylist').onclick=showCreatePlaylist;
 if($('#importPlaylist'))$('#importPlaylist').onclick=()=>$('#importPlaylistFile').click();
 if($('#importPlaylistFile'))$('#importPlaylistFile').onchange=e=>{const file=e.target.files[0];if(file)importPlaylistFile(file)};
 if($('#libraryAction'))$('#libraryAction').onclick=()=>state.authenticated?loadPlaylists():showAuth();
}
function renderPlaylistContent(){
 const p=state.playlist;if(!p)return;disposeVirtualTracks();
 $('#playlistSearchBox').hidden=false;
 const search=$('#playlistSearch');
 if(search.value!==(p.filterText||''))search.value=p.filterText||'';
 let tracks=p.filteredTracks||p.tracks;
 if(p.sortMode){tracks=[...tracks].sort((a,b)=>{
   if(p.sortMode==='duration')return (a.duration||0)-(b.duration||0);
   return String(a[p.sortMode]||'').localeCompare(String(b[p.sortMode]||''),'de',{sensitivity:'base'});
 })}
 const sortable=p.owned&&!p.filterText&&!p.sortMode;
 const virtual=tracks.length>180;
 view.innerHTML=`<div class="page"><div class="playlist-heading"><img class="playlist-image" src="${escapeHTML(coverUrl(p.cover||p.tracks[0]?.cover))}" alt=""><div><div class="eyebrow">PLAYLIST</div><h1>${escapeHTML(p.title)}</h1><p class="subtitle">${p.tracks.length} Titel · ${p.owned?'Zum Verschieben ziehen':'Schreibgeschützt'}</p></div></div><div class="playlist-tools"><button class="cta" id="playListBtn" ${p.tracks.length?'':'disabled'}>▶</button><button class="option" id="shufflePlaylist" ${p.tracks.length?'':'disabled'}></button><span class="chip">${p.owned?'↕ Per Drag & Drop sortieren':'Playlist ansehen'}</span>${p.owned&&state.authenticated?'<button class="option" id="playlistMore" aria-haspopup="menu" aria-expanded="false" aria-controls="contextMenu"></button>':''}</div><div class="playlist-filter-row"><select class="auth-input" id="playlistSort" aria-label="Playlist sortieren"><option value="">Eigene Reihenfolge</option><option value="title" ${p.sortMode==='title'?'selected':''}>Nach Titel</option><option value="artist" ${p.sortMode==='artist'?'selected':''}>Nach Künstler</option><option value="album" ${p.sortMode==='album'?'selected':''}>Nach Album</option><option value="duration" ${p.sortMode==='duration'?'selected':''}>Nach Länge</option></select></div><div class="track-list ${virtual?'virtual-list':''}" id="playlistTracks">${virtual?'':tracks.map((t,i)=>trackHtml(t,i,sortable,true)).join('')}</div></div>`;
 setIcon($('#playListBtn'),'play','Playlist abspielen');
 $('#playListBtn').onclick=()=>playTrack(tracks,0);
 const shuffle=$('#shufflePlaylist');
 setIcon(shuffle,'shuffle','Playlist zufällig abspielen');
 shuffle.onclick=()=>{
   const shuffled=PlaybackLogic.shuffledTracks(tracks);
   setShuffle(false);
   playTrack(shuffled,0);
 };
 const more=$('#playlistMore');
 if(more){
   setIcon(more,'more','Weitere Playlist-Aktionen');
   more.onclick=event=>openContextMenu(event,playlistMenu(p),true);
 }
 if(virtual)virtualTracks=new VirtualTrackList($('#playlistTracks'),view,tracks,(t,i)=>trackHtml(t,i,sortable,true),(list,rows)=>bindTrackList(list,rows,sortable,p));
 else bindTrackList($('#playlistTracks'),tracks,sortable,p);
 search.oninput=event=>{
   p.filterText=event.target.value;
   const query=p.filterText.trim().toLocaleLowerCase();
   p.filteredTracks=query?p.tracks.filter(t=>[t.title,t.artist,t.album].join(' ').toLocaleLowerCase().includes(query)):null;
   view.scrollTo({top:0,behavior:'instant'});
   renderPlaylistContent();
 };
 $('#playlistSort').onchange=event=>{p.sortMode=event.target.value;renderPlaylistContent();$('#playlistSort').focus({preventScroll:true})};

}
function renderQueue(){disposeVirtualTracks();view.innerHTML=`<div class="page"><div class="eyebrow">ALS NÄCHSTES</div><h1>Warteschlange</h1><p class="subtitle">Hier kannst du Titel ohne Wartezeit verschieben. Die Reihenfolge gilt für diese Sitzung.</p><button class="option" id="clearQueue" ${state.queue.length?'':'disabled'}>Warteschlange leeren</button>${state.queue.length?`<div class="track-list" id="queueTracks">${state.queue.map((t,i)=>trackHtml(t,i,true)).join('')}</div>`:'<div class="empty">Deine Warteschlange ist noch leer.</div>'}</div>`;$('#clearQueue').onclick=clearQueue;if($('#queueTracks'))bindTrackList($('#queueTracks'),state.queue,true)}
function setNavigation(page){
 $('#playlistSearchBox').hidden=page!=='playlist'||!state.playlist;
 const id=state.history[state.historyIndex]?.id;
 for(const button of document.querySelectorAll('.nav button, .playlist-nav button')){
   const selected=button.dataset.page===page||(page==='playlist'&&button.dataset.id===id);
   button.classList.toggle('selected',selected);
   if(selected)button.setAttribute('aria-current','page');else button.removeAttribute('aria-current');
 }
 $('#backBtn').disabled=state.historyIndex<=0;
 $('#forwardBtn').disabled=state.historyIndex>=state.history.length-1;
}
function rememberPage(page,id){
 const current=state.history[state.historyIndex];
 if(current?.page===page&&current?.id===id)return;
 state.history.splice(state.historyIndex+1,Infinity,{page,id});
 state.historyIndex=state.history.length-1;
}
function navigate(page,refresh=false){
 closeContextMenu();
 setExpanded(false);
 clearTimeout(searchTimer);
 disposeVirtualTracks();
 playlistGeneration++;
 if(!refresh)rememberPage(page);
 state.page=page;
 setNavigation(page);
 view.scrollTop=0;
 if(page==='home'){
   if(state.sections.length&&!refresh){renderHome();return}
   loadHome();
 }else if(page==='search')renderSearch();
 else if(page==='library'){
   renderLibrary();
   if(state.authenticated&&!state.playlists.length)loadPlaylists();
 }else if(page==='history'){renderAccountHistory();if(state.authenticated)loadAccountHistory()}
 else if(page==='queue')renderQueue();
}
function loadHome(){
 const generation=++playlistGeneration;
 loading();
 makeRequest('home').then(sections=>{
   if(generation===playlistGeneration){state.sections=sections;renderHome();discoverFromHome() }
 }).catch(err=>{if(generation===playlistGeneration)failure(err)});
}
function openPlaylist(id,remember=true){
 closeContextMenu();
 setExpanded(false);
 clearTimeout(searchTimer);
 disposeVirtualTracks();
 if(remember)rememberPage('playlist',id);
 state.page='playlist';
 state.playlist=null;
 setNavigation('playlist');
 loading();
 const generation=++playlistGeneration;
 makeRequest('playlist',id).then(playlist=>{
   if(generation!==playlistGeneration)return;
   const card=state.sections.flatMap(section=>section.items).find(item=>item.collection&&item.id===id);
   state.playlist={...playlist,title:card?.title||playlist.title,cover:playlist.cover||card?.cover};
   view.scrollTo({top:0,behavior:'instant'});
   renderPlaylistContent();
 }).catch(err=>{if(generation===playlistGeneration)failure(err,()=>openPlaylist(id,false))});
}
function moveHistory(step){
 const next=state.history[state.historyIndex+step];
 if(!next)return;
 state.historyIndex+=step;
 if(next.page==='playlist')openPlaylist(next.id,false);else navigate(next.page,true);
}
function loadPlaylists(){
 if(!state.authenticated){showAuth();return}
 const generation=authGeneration, request=++libraryGeneration;
 return makeRequest('playlists').then(items=>{
   if(generation!==authGeneration)return [];
   if(request!==libraryGeneration)return items;
   state.playlists=items;
   $('#playlistNav').innerHTML=items.length?items.map(p=>`<button data-id="${escapeHTML(p.id)}">♫ &nbsp; ${escapeHTML(p.title)}</button>`).join(''):'<div class="hint">Keine Playlists gefunden.</div>';
   $('#playlistNav').querySelectorAll('button').forEach((button,i)=>{
     const playlist=items[i];
     button.onclick=()=>openPlaylist(playlist.id);
     bindContextMenu(button,()=>playlistMenu(playlist));
   });
   setNavigation(state.page);
   if(state.page==='library')renderLibrary();
   return items;
 }).catch(err=>{if(generation===authGeneration&&request===libraryGeneration)logIssue('playlist-loading',err);return null});
}
function playlistDialog(title,body,button,action){
 openModal(title,'playlist-edit');
 $('#modalBody').innerHTML=`<form id="playlistEditForm">${body}
 <button class="cta" type="submit">${button}</button>
 <p class="explain" id="playlistEditStatus" role="status"></p></form>`;
 const form=$('#playlistEditForm');
 form.querySelector('input, select, button')?.focus();
 form.onsubmit=async event=>{
   event.preventDefault();
   if(playlistMutation||!state.authenticated)return;
   const fields=new FormData(form), generation=authGeneration;
   playlistMutation=true;
   const controls=form.querySelectorAll('button[type=submit], input[type=radio]');
   controls.forEach(control=>control.disabled=true);
   $('#playlistEditStatus').textContent='Änderung wird gespeichert …';
   try{
     const update=await action(fields);
     if(generation!==authGeneration)return;
     if(form.isConnected)closeModal();
     update();
     loadPlaylists();
   }catch(err){
     logIssue('playlist-write',err);
     if(form.isConnected)$('#playlistEditStatus').textContent=err.message||'Die Änderung konnte nicht gespeichert werden. Details stehen im YouSound-Log.';
     else toast('Die Playlist-Änderung ist fehlgeschlagen.');
     const playlist=state.playlist;
     if(state.page==='playlist'&&playlist?.syncFailed&&!playlist.pendingWrites)openPlaylist(playlist.id,false);
   }finally{
     playlistMutation=false;
     controls.forEach(control=>control.disabled=false);
   }
 };
}
function showCreatePlaylist(){
 if(!state.authenticated){showAuth();return}
 playlistDialog('Private Playlist anlegen',
   '<div class="field"><label for="newPlaylistName">Name</label><input class="auth-input" id="newPlaylistName" name="name" required maxlength="150"></div>',
   'Anlegen',async fields=>{
     const result=await makeRequest('create_playlist',fields.get('name').trim());
     return ()=>{openPlaylist(result.id);toast('Playlist angelegt')};
   });
}
async function showAddToPlaylist(track,excludeId){
 if(!track?.id)return;
 if(!state.authenticated){showAuth();return}
 openModal('Zu Playlist hinzufügen','playlist-edit');
 const body=$('#modalBody');
 body.innerHTML='<p class="explain" id="playlistChoices">Playlists werden geladen …</p>';
 const loadingMarker=$('#playlistChoices'), generation=authGeneration;
 let lists=state.playlists.length?state.playlists:null;
 if(!lists)lists=await loadPlaylists();
 if(generation!==authGeneration||!loadingMarker.isConnected||!modal.open)return;
 // Older ytmusicapi releases omitted 'owned' from own-library records.
 const owned=(lists||[]).filter(playlist=>playlist.owned!==false&&playlist.id!==excludeId);
 if(!owned.length){
   loadingMarker.textContent=lists?(excludeId?'Du hast keine andere eigene Playlist.':'Du hast noch keine eigene Playlist.'):'Die Playlists konnten nicht geladen werden.';
   if(lists){
     const create=document.createElement('button');
     create.className='option';create.textContent='Playlist anlegen';
     create.onclick=showCreatePlaylist;body.append(create);
   }
   return;
 }
 playlistDialog('Zu Playlist hinzufügen',`<p class="playlist-picker-track">${escapeHTML(track.title)}</p>
   <fieldset class="playlist-picker" id="playlistTarget"><legend>Playlist auswählen</legend>
     <div class="playlist-picker-grid">${owned.map(playlist=>`
       <label class="playlist-choice" title="${escapeHTML(playlist.title)}">
         <input type="radio" name="playlist" value="${escapeHTML(playlist.id)}" required>
         <span class="playlist-choice-card">
           <img src="${escapeHTML(coverUrl(playlist.cover,240))}" alt="" loading="lazy">
           <span>${escapeHTML(playlist.title)}</span>
         </span>
       </label>`).join('')}</div>
   </fieldset>`,
   'Hinzufügen',async fields=>{
     const id=fields.get('playlist');
     await makeRequest('add_playlist_track',id,track.id);
     return ()=>{
       if(state.page==='playlist'&&state.playlist?.id===id)openPlaylist(id,false);
       toast('Titel zur Playlist hinzugefügt');
     };
   });
}
function showRemoveFromPlaylist(track){
 const playlist=state.playlist;
 if(!state.authenticated||!playlist?.owned||!track?.setVideoId)return;
 playlistDialog('Titel entfernen',`<p>„${escapeHTML(track.title)}“ aus „${escapeHTML(playlist.title)}“ entfernen?</p>`,
   'Entfernen',async ()=>{
     await makeRequest('remove_playlist_track',playlist.id,track.id,track.setVideoId);
     return ()=>{
       if(state.page==='playlist'&&state.playlist?.id===playlist.id)openPlaylist(playlist.id,false);
       toast('Titel aus Playlist entfernt');
     };
   });
}
function showEditPlaylist(playlist){
 if(!state.authenticated||!playlist.owned)return;
 playlistDialog('Playlist bearbeiten',`<div class="field">
   <label for="editPlaylistName">Name</label>
   <input class="auth-input" id="editPlaylistName" name="name" required maxlength="150" value="${escapeHTML(playlist.title)}">
 </div><div class="field">
   <button class="option" id="editPlaylistCover" type="button">Cover in YouTube Music ändern</button>
   <p class="explain">Öffnet die Playlist im Browser. Öffne die Playlist danach in YouSound erneut, um das neue Cover zu laden.</p>
 </div>`,'Speichern',async fields=>{
   const name=fields.get('name').trim();
   await makeRequest('rename_playlist',playlist.id,name);
   return ()=>{
     for(const section of state.sections){
       for(const item of section.items)if(item.collection&&item.id===playlist.id)item.title=name;
     }
     if(state.page==='playlist'&&state.playlist?.id===playlist.id){
       state.playlist.title=name;
       renderPlaylistContent();
     }else if(state.page==='home')renderHome();
     toast('Playlist umbenannt');
   };
 });
 const status=$('#playlistEditStatus');
 $('#editPlaylistCover').onclick=async()=>{
   try{await api('open_playlist_in_browser',playlist.id)}
   catch(err){status.textContent=err.message}
 };
}
function showDeletePlaylist(playlist){
 if(!state.authenticated||!playlist.owned)return;
 playlistDialog('Playlist löschen',`<p>„${escapeHTML(playlist.title)}“ aus deinem YouTube-Music-Konto löschen?</p>`,
   'Playlist löschen',async ()=>{
     await makeRequest('delete_playlist',playlist.id);
     return ()=>{
       state.history=state.history.map(item=>item.id===playlist.id?{page:'library'}:item);
       state.sections=[];
       if(state.page==='playlist'&&state.playlist?.id===playlist.id){
         state.playlist=null;
         navigate('library');
       }else if(state.page==='home')loadHome();
       toast('Playlist gelöscht');
     };
   });
}
function performSearch(query){
 const generation=++searchGeneration;
 state.results=[];
 navigate('search');
 if(!query)return;
 loading();
 const isCurrent=()=>generation===searchGeneration&&$('#search').value.trim()===query&&state.page==='search';
 makeRequest('search',query).then(items=>{
   if(isCurrent()){state.results=items;renderSearch()}
 }).catch(err=>{if(isCurrent())failure(err,()=>performSearch(query))});
}
function updateLike(liked){
 const button=$('#likeBtn');
 setIcon(button,'heart',liked?'Aus Favoriten entfernen':'Zu Favoriten hinzufügen');
 button.setAttribute('aria-pressed',String(liked));
 const dislike=$('#dislikeBtn');
 if(dislike){setIcon(dislike,'thumbsDown','Gefällt mir nicht');dislike.setAttribute('aria-pressed',String(state.currentTrack?.id&&state.ratings[state.currentTrack.id]==='DISLIKE'))}
}

function updatePlaybackControls(){
 const paused=audio.paused;
 const iconName=state.loadingStream?'loading':paused?'play':'pause';
 const label=state.loadingStream?'Titel wird geladen':paused?'Wiedergabe':'Pause';
 setIcon($('#playBtn'),iconName,label);
 document.body.classList.toggle('audio-playing',!paused&&!state.loadingStream);
 if('mediaSession' in navigator)try{navigator.mediaSession.playbackState=paused?'paused':'playing'}catch(_){}
}
function localAudioUrl(url){
 try{
   const parsed=new URL(url);
   if(parsed.protocol!=='https:'||!(parsed.hostname==='googlevideo.com'||parsed.hostname.endsWith('.googlevideo.com')))return url;
   const bytes=new TextEncoder().encode(url);let raw='';for(const byte of bytes)raw+=String.fromCharCode(byte);
   const encoded=btoa(raw).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
   return `${audioBase}/api/audio?source=${encoded}`;
 }catch(_){return url}
}
function applyStreamResult(result,nonce,resumeAt=0){
 if(nonce!==state.playbackNonce)return;
 if(playbackTiming?.nonce===nonce)playbackTiming.resolved=performance.now();
 if(!PlaybackLogic.playableUrl(result?.url)){
   logIssue('stream-invalid-url','No playable audio URL',state.currentTrack?.id);
   state.loadingStream=false;updatePlaybackControls();toast('Dieser Titel ist gerade nicht verfügbar.');return;
 }
 const source=localAudioUrl(result.url);
 audio.src=source;
 // On retries, restore the position after metadata arrives; never seek beyond a finite duration.
 audio.onloadedmetadata=()=>{
   if(nonce===state.playbackNonce&&audio.src===source&&resumeAt>0&&Number.isFinite(audio.duration)){
     audio.currentTime=Math.min(resumeAt,Math.max(0,audio.duration-0.25));
   }
 };
 audio.volume=Number($('#volume').value)/100;
 const active=()=>nonce===state.playbackNonce&&audio.src===source&&!manualPause;
 clearTimeout(resumeWatchdog);
 const watchdog=resumeWatchdog=setTimeout(()=>{
   if(!active())return;
   if(retryCurrentStream(resumeAt))return;
   audio.pause();
   state.loadingStream=false;
   updatePlaybackControls();
   toast('Der Audiostream antwortet nicht.');
 },12000);
 audio.play().then(()=>{
   clearTimeout(watchdog);
   if(!active()||watchdog!==resumeWatchdog)return;
   state.loadingStream=false;
   updatePlaybackControls();
 }).catch(err=>{
   clearTimeout(watchdog);
   if(!active()||watchdog!==resumeWatchdog)return;
   logIssue('audio-play',err,state.currentTrack?.id);
   if(err.name!=='NotAllowedError'&&retryCurrentStream(resumeAt))return;
   state.loadingStream=false;
   updatePlaybackControls();
   if(err.name!=='NotAllowedError')toast('Dieser Titel ist gerade nicht abspielbar.');
 });
}
function retryCurrentStream(resumeAt=0){
 if(streamRetryCount>=2||!state.currentTrack)return false;
 streamRetryCount++;
 const nonce=state.playbackNonce;
 const position=resumeAt||lastAudioPosition;
 clearTimeout(resumeWatchdog);
 resumeWatchdog=null;
 audio.pause();
 state.loadingStream=true;updatePlaybackControls();
 clearTimeout(playbackErrorTimer);
 playbackErrorTimer=setTimeout(()=>{
   if(nonce!==state.playbackNonce)return;
   requestStream(state.currentTrack.id,nonce,position);
 },0);
 return true;
}
function requestStream(videoId,nonce,resumeAt=0){
 const attempt=streamRetryCount;
 makeRequest('stream',videoId,attempt>0,attempt>1).then(result=>applyStreamResult(result,nonce,resumeAt)).catch(err=>{
   if(nonce!==state.playbackNonce)return;
   logIssue('stream-resolution-attempt-'+(attempt+1),err,videoId);
   // Format missing or region/rights restriction will not improve with
   // another identical lookup; don't freeze the player with 3 long requests.
   const premium=/^YouTube (?:verlangt|meldet).*Music Premium/.test(err.message||'');
   const terminal=premium||/private video|copyright|region|nicht verfügbar/i.test(err.message||'');
   if(!terminal&&retryCurrentStream(resumeAt))return;
   state.loadingStream=false;updatePlaybackControls();
   toast(premium?err.message:'Dieser Titel ist momentan nicht verfügbar.');
 });
}
function addToQueue(track){
 if(!track?.id)return;
 // Never mutate the source playlist/search results when a queue item is added.
 state.queue.push(track);
 persistQueue();
 toast(`„${track.title}“ zur Warteschlange hinzugefügt`);
 if(state.page==='queue')renderQueue();
 if(state.expanded&&state.playerTab==='queue')renderPlayerQueue();
}
function clearQueue(){
 state.queue=[];
 state.index=-1;
 state.shuffleHistory=[];
 persistQueue();
 if(state.page==='queue')renderQueue();
 if(state.expanded&&state.playerTab==='queue')renderPlayerQueue();
}
function playTrack(tracks,index){
 if(index<0||index>=tracks.length)return;
 setupEqualizer();if(audioContext?.state==='suspended')audioContext.resume();
 clearTimeout(playbackErrorTimer);
 clearTimeout(resumeWatchdog);
 lastAudioPosition=0;
 const nonce=++state.playbackNonce;
 const queueChanged=tracks!==state.queue;
 if(queueChanged){
   state.queue=tracks.slice();
   state.shuffleHistory=[];
 }
 state.index=index;
 const t=state.currentTrack=state.queue[index];
 playbackTiming={nonce,id:t.id,started:performance.now(),resolved:null};
 preloadingId='';
 if(t.__auroraNext)delete t.__auroraNext;
 const history=Array.isArray(state.settings.listeningHistory)?state.settings.listeningHistory:[];
 state.settings.listeningHistory=[{...t,playedAt:Date.now()},...history.filter(item=>item.id!==t.id)].slice(0,200);
 persistQueue();
 $('#playerTitle').textContent=t.title;$('#playerArtist').textContent=t.artist;$('#playerCover').src=coverUrl(t.cover,360);
 $('#songMoreBtn').disabled=false;
 syncExpanded();updateLike(state.likes.has(t.id));renderPriorities();
 accountPlaySeconds=0;lastPlaybackClock=0;historyReported=false;
 if('mediaSession' in navigator){try{navigator.mediaSession.metadata=new MediaMetadata({title:t.title,artist:t.artist,album:t.album||'',artwork:t.cover?[{src:t.cover}]:[]})}catch(_){}}
 audio.pause();audio.removeAttribute('src');audio.load();
 if(masterGain)masterGain.gain.value=1;crossfadeActive=false;
 state.playing=false;state.loadingStream=true;manualPause=false;streamRetryCount=0;
 updatePlaybackControls();$('#seek').value=0;
 $('#currentTime').textContent='0:00';$('#totalTime').textContent=niceTime(t.duration);
 state.suggestions=null;
 if(state.page==='queue')renderQueue();
 requestStream(t.id,nonce);
 if(state.settings.discordEnabled)Promise.resolve(api('discord_presence',true,'',t)).catch(()=>{});
 fetchLyrics(t);
 if(state.expanded&&state.playerTab==='queue')renderPlayerQueue();
}
function togglePlay(){
 setupEqualizer();
 if(audioContext?.state==='suspended')audioContext.resume();
 if(state.loadingStream)return;
 if(!audio.currentSrc&&!audio.src){if(state.queue.length)playTrack(state.queue,Math.max(0,state.index));return}
 if(audio.paused){
   manualPause=false;
   streamRetryCount=0;
   const nonce=state.playbackNonce, source=audio.src, position=lastAudioPosition;
   if(audio.error){retryCurrentStream(position);return}
   const recover=()=>{
     if(nonce===state.playbackNonce&&audio.src===source&&!manualPause&&!state.loadingStream)retryCurrentStream(position);
   };
   clearTimeout(resumeWatchdog);
   const watchdog=resumeWatchdog=setTimeout(recover,8000);
   audio.play().then(()=>clearTimeout(watchdog)).catch(err=>{
     if(nonce!==state.playbackNonce||audio.src!==source||manualPause)return;
     clearTimeout(watchdog);
     logIssue('resume-playback',err);
     if(err.name!=='NotAllowedError')recover();
   });
 }
 else{manualPause=true;clearTimeout(resumeWatchdog);audio.pause()}
}
function nextTrack(shift=1,auto=false){
 if(!state.queue.length)return;
 if(state.index<0){playTrack(state.queue,0);return}
 if(shift<0 && audio.currentTime>4 && !auto){audio.currentTime=0;return}
 let n;
 if(shift>0&&state.queue[state.index+1]?.__auroraNext){
   n=state.index+1;
 }else if(shift<0&&state.shuffle&&state.shuffleHistory.length){
   n=state.shuffleHistory.pop();
 }else{
   n=PlaybackLogic.nextIndex(state.queue.length,state.index,shift,state.shuffle,(auto?state.repeat:(state.repeat==='one'?'all':state.repeat)),[],Math.random);
   if(shift>0&&state.shuffle&&n>=0&&n!==state.index){
     state.shuffleHistory.push(state.index);
     if(state.shuffleHistory.length>100)state.shuffleHistory.shift();
   }
 }
 if(n<0){
   if(auto&&state.settings.autoQueue&&state.currentTrack){
     const currentId=state.currentTrack.id;
     makeRequest('recommendations',currentId).then(items=>{
       if(state.currentTrack?.id!==currentId)return;
       const seen=new Set(state.queue.map(item=>item.id));
       const additions=rankRecommendations(items.filter(item=>!seen.has(item.id)));
       if(additions.length){state.queue.push(...additions);persistQueue();playTrack(state.queue,state.index+1)}
       else{audio.pause();audio.currentTime=0;updatePlaybackControls()}
     }).catch(()=>{audio.pause();audio.currentTime=0;updatePlaybackControls()});return;
   }
   audio.pause();audio.currentTime=0;updatePlaybackControls();return
 }
 if(n===state.index&&auto){audio.currentTime=0;audio.play().catch(()=>{});return}
 playTrack(state.queue,n);
}
audio.onplay=()=>{state.playing=true;lastPlaybackClock=0;updatePlaybackControls()};
audio.addEventListener('playing',()=>{
 const timing=playbackTiming;
 if(!timing||timing.nonce!==state.playbackNonce||timing.resolved===null)return;
 playbackTiming=null;
 const now=performance.now();
 const lookup=Math.round(timing.resolved-timing.started);
 const player=Math.round(now-timing.resolved);
 Promise.resolve(api('log_client_issue','playback-timing',`lookup_ms=${lookup} player_ms=${player} total_ms=${lookup+player} retries=${streamRetryCount}`,timing.id)).catch(()=>{});
});
audio.onpause=()=>{state.playing=false;lastPlaybackClock=0;updatePlaybackControls()};
audio.ontimeupdate=()=>{
 if(!state.loadingStream&&!audio.error&&Number.isFinite(audio.currentTime))lastAudioPosition=audio.currentTime;
 updateProgress();
 if(!audio.paused&&!state.loadingStream&&state.currentTrack){
   const now=performance.now();
   if(lastPlaybackClock)accountPlaySeconds+=Math.min(2.0,Math.max(0,(now-lastPlaybackClock)/1000));
   lastPlaybackClock=now;
   const threshold=Math.min(20,Math.max(5,(Number(state.currentTrack.duration)||40)*0.4));
   if(!historyReported&&state.authenticated&&state.settings.historySync!==false&&accountPlaySeconds>=threshold){
     historyReported=true;
     const currentId=state.currentTrack.id;
     makeRequest('report_history',currentId).then(result=>{if(result?.reported){state.accountHistory=[];if(state.page==='history')loadAccountHistory()}}).catch(()=>{});
   }
 }
 const remaining=Number.isFinite(audio.duration)?audio.duration-audio.currentTime:Infinity;
 const next=state.queue[state.index+1];
 if(state.settings.gapless!==false&&next&&remaining<65&&remaining>3&&preloadingId!==next.id){
   preloadingId=next.id;
   makeRequest('stream',next.id,false,false,true).catch(err=>logIssue('preload',err,next.id));
 }
 const fade=Math.max(0,Math.min(12,Number(state.settings.crossfade)||0));
 if(masterGain&&fade>0&&remaining<=fade){crossfadeActive=true;masterGain.gain.value=Math.max(0.04,remaining/fade)}
 if('mediaSession' in navigator && Number.isFinite(audio.duration) && audio.duration>0){try{navigator.mediaSession.setPositionState({duration:audio.duration,playbackRate:audio.playbackRate,position:Math.min(audio.duration,audio.currentTime)})}catch(_){}}
};
audio.onended=()=>nextTrack(1,true);
audio.onerror=()=>{
 if(!audio.src||state.loadingStream||manualPause)return;
 logIssue('audio-media-error',`HTMLMediaElement error=${audio.error?.code||'unknown'}`,state.currentTrack?.id);
 if(!retryCurrentStream()){
   state.loadingStream=false;updatePlaybackControls();toast('Dieser Titel ist gerade nicht abspielbar.');
 }
};
function fetchLyrics(t){
 const gen=++lyricsGeneration;
 state.lyrics=[];state.lyricsProvider='';state.lyricsLoading=true;
 renderLyrics();
 makeRequest('lyrics',t.artist,t.title,t.album||'',t.duration||0).then(result=>{
   if(gen!==lyricsGeneration)return;
   state.lyrics=result.lines||parseLyrics(result.synced||result.plain);
   state.lyricsProvider=result.provider||'';
 }).catch(()=>{}).finally(()=>{
   if(gen!==lyricsGeneration)return;
   state.lyricsLoading=false;
   renderLyrics();
 });
}
function parseLyrics(text){return (text||'').split(/\r?\n/).filter(Boolean).map(line=>{const m=line.match(/^\[(\d+):(\d+(?:\.\d+)?)\](.*)$/);return m?{time:Number(m[1])*60+Number(m[2]),text:m[3].trim()}:{time:null,text:line.trim()}}).filter(x=>x.text)}
let activeLyric=-1;
function highlightLyrics(){
 if(!state.expanded||state.playerTab!=='lyrics'||!state.lyrics.length)return;
 let n=-1;for(let i=0;i<state.lyrics.length;i++){if(state.lyrics[i].time!==null&&state.lyrics[i].time<=audio.currentTime)n=i}
 if(n!==activeLyric){
   const lines=$('#playerLyricsPanel').querySelectorAll('.lyric-line');if(lines[activeLyric])lines[activeLyric].classList.remove('current');
   if(lines[n]){lines[n].classList.add('current');if(!matchMedia('(prefers-reduced-motion: reduce)').matches)lines[n].scrollIntoView({block:'center',behavior:state.settings.animations?'smooth':'instant'})}
   activeLyric=n
 }
 const line=state.lyrics[n];if(!line?.words?.length)return;
 const spans=$('#playerLyricsPanel').querySelectorAll('.lyric-line.current .lyric-word');
 spans.forEach((el,i)=>{const word=line.words[i];el.classList.toggle('sung',word?.time!=null&&word.time<=audio.currentTime)})
}
function renderLyrics(){
 if(!state.expanded||state.playerTab!=='lyrics')return;
 activeLyric=-1;
 const panel=$('#playerLyricsPanel');
 const provider=state.lyricsProvider==='BetterLyrics'?'<a href="https://betterlyrics.boidu.dev/" target="_blank" rel="noopener">BetterLyrics</a> · Wortgenaue Karaoke-Synchronisierung':escapeHTML(state.lyricsProvider||'Songtexte werden geladen');
 panel.innerHTML=state.lyrics.length?`<div class="explain">${provider}</div><div class="lyric-lines">${state.lyrics.map((l,i)=>`<button class="lyric-line" data-i="${i}">${l.words?.length?l.words.map(w=>`<span class="lyric-word">${escapeHTML(w.text)} </span>`).join(''):escapeHTML(l.text)}</button>`).join('')}</div>`:`<div class="empty">${state.lyricsLoading?'Songtext wird geladen …':state.currentTrack?'Für diesen Titel ist kein Songtext verfügbar.':'Wähle einen Titel aus.'}</div>`;
 panel.querySelectorAll('.lyric-line').forEach(btn=>btn.onclick=()=>{const time=state.lyrics[Number(btn.dataset.i)].time;if(time!==null)audio.currentTime=time});highlightLyrics()
}
function openModal(title,panel){
 closeContextMenu();
 modal.dataset.panel=panel;
 $('#modalTitle').textContent=title;
 if(!modal.open){
   modal.showModal();
   $('#closeModal').focus({preventScroll:true});
 }
}
function closeModal(){
 delete modal.dataset.panel;
 modal.close();
}
function showCarPreview(){
 openModal('Android Auto · 9-Zoll-Testansicht','auto-preview');
 $('#modalBody').innerHTML='<p class="explain car-preview-explain">Interaktives Design mit Demo-Musik, Playlist-Scrollen und simuliertem Fahr-/Standmodus. Für eine echte Android-Auto-App wird später ein nativer MediaLibraryService benötigt.</p><iframe id="carPreviewFrame" src="android-auto-preview.html" title="YouSound Android-Auto-Testansicht" loading="eager"></iframe>';
}
function showSettings(focusSelector){
 openModal('Einstellungen','settings');
 const random=state.settings.accentMode==='random';
 $('#modalBody').innerHTML=`
   <section class="field"><h3>Darstellung</h3><div class="theme-options">
     ${[['auto','Automatisch'],['dark','Dunkel'],['light','Hell']].map(([key,label])=>`<button class="option ${state.settings.theme===key?'on':''}" data-theme-option="${key}" aria-pressed="${state.settings.theme===key}">${label}</button>`).join('')}
   </div></section>
   <section class="field"><h3>Akzentfarbe</h3><div class="swatches">
     ${Object.entries(PALETTES).map(([color,[name]])=>`<button class="swatch ${!random&&state.settings.accent===color?'on':''}" style="--swatch:${color}" data-accent="${color}" title="${name}" aria-label="${name}" aria-pressed="${!random&&state.settings.accent===color}"></button>`).join('')}
   </div><button class="option ${random?'on':''}" id="randomAccent" aria-pressed="${random}">Bei jedem Start wechseln</button>
   <p>${random?`Aktuell: ${PALETTES[state.settings.lastRandomAccent]?.[0]||PALETTES[DEFAULT_ACCENT][0]}.`:'Wählt beim Öffnen eine andere Farbe aus der Palette.'}</p></section>
   <section class="field"><h3>Oberflächenhelligkeit</h3><div class="theme-options">${[['deep','Dunkler'],['standard','Standard'],['bright','Heller']].map(([value,label])=>`<button class="option ${state.settings.surfaceTone===value?'on':''}" data-tone-option="${value}">${label}</button>`).join('')}</div><p>Funktioniert zusätzlich zum hellen und dunklen Modus. Die bisherigen Pastelltöne bleiben erhalten; weitere kräftige Farben stehen oben bereit.</p><div class="settings-actions"><button class="option ${state.settings.translucentUI?'on':''}" id="translucentOption" aria-pressed="${Boolean(state.settings.translucentUI)}">Transparente Oberflächen: ${state.settings.translucentUI?'An':'Aus'}</button></div></section>
   <section class="field"><h3>Empfehlungspriorität</h3><p>Optional: Fünf lokale Stufen von −2 bis +2 direkt neben dem Player. Ändert nur die Reihenfolge vorhandener Musikvorschläge und niemals die YouTube-Kontobewertung oder die Warteschlange.</p><button id="priorityOption" class="option ${state.settings.priorityEnabled?'on':''}" aria-pressed="${Boolean(state.settings.priorityEnabled)}">Lokale Prioritäten: ${state.settings.priorityEnabled?'An':'Aus'}</button></section>
   <section class="field"><h3>YouTube-Music-Hörverlauf</h3><button id="historySyncOption" class="option ${state.settings.historySync===false?'':'on'}" aria-pressed="${state.settings.historySync!==false}">Gehörte Titel im Konto speichern: ${state.settings.historySync===false?'Aus':'An'}</button><p>Bei verbundenem Konto wird der Wiedergabeeintrag erst nach tatsächlichem Anhören gemeldet. Die Warteschlange bleibt vollständig lokal.</p></section>
   <section class="field"><h3>Animationen</h3><button class="option" id="animationOption" aria-pressed="${state.settings.animations!==false}">${state.settings.animations!==false?'Animationen aktiviert':'Animationen reduziert'}</button></section>
   <section class="field"><h3>Songtexte</h3><button class="option" id="glowOption" aria-pressed="${state.settings.lyricGlow!==false}">${state.settings.lyricGlow!==false?'Leuchteffekt aktiviert':'Leuchteffekt aus'}</button></section>
   <section class="field"><h3>Android Auto · Testansicht</h3><p>Interaktive 9-Zoll-Vorschau mit großen Touchflächen, scrollbaren Playlists und optionaler Lyrics-Ansicht im Standmodus. Dies ist noch keine Android-App.</p><button type="button" class="option" id="openCarPreview">9-Zoll-Vorschau öffnen</button></section>
   <section class="field"><h3>Fehlerdiagnose</h3><p>Technische Meldungen werden im internen Protokoll gespeichert. Es enthält keine vollständigen Stream-URLs oder Anmeldedaten.</p><button class="option" id="openDiagnosticLog">Protokollordner öffnen</button></section>
   <section class="field"><h3>Updates</h3><button class="option" id="checkUpdates">Nach Updates suchen</button><p id="updateCheckStatus" role="status"></p></section>
   <section class="field"><h3>Navigation und Player</h3><div class="settings-actions"><button class="option" id="sidebarVisibilityOption" aria-pressed="${state.settings.sidebarVisible!==false}">Seitenleiste: ${state.settings.sidebarVisible===false?'Ausgeblendet':'Sichtbar'}</button><button class="option" id="splitArrowOption" aria-pressed="${state.settings.splitViewArrow===true}">Splitview-Pfeil: ${state.settings.splitViewArrow?'An':'Aus'}</button></div></section>
   <section class="field"><h3>Komfortfunktionen</h3><div class="settings-actions"><button class="option" id="autoQueueOption">Automatische Warteschlange: ${state.settings.autoQueue===false?'Aus':'An'}</button><button class="option" id="visualizerOption">Visualisierung: ${state.settings.visualizer===false?'Aus':'An'}</button><button class="option" id="globalShortcuts">Globale Tastenkürzel: ${state.settings.globalShortcuts?'An':'Aus'}</button><button class="option" id="miniPlayer" ${browserMode?'hidden':''}>Mini-Player öffnen</button></div><p>Globale Kürzel: Strg+Alt+Leertaste sowie Strg+Alt+Pfeiltasten.</p></section>
   <section class="field"><h3>Discord Rich Presence</h3><button class="option" id="discordOption">${state.settings.discordEnabled?'Deaktivieren':'Aktivieren'}</button><p id="discordStatus">YouSound prüft die hinterlegte Discord-Anwendung …</p></section>
   <section class="field"><h3>Sleep-Timer</h3><div class="theme-options">${[15,30,60].map(minutes=>`<button class="option" data-sleep="${minutes}">${minutes} Minuten</button>`).join('')}<button class="option" data-sleep="0">Aus</button></div></section>
   <section class="field" id="localServerSettings" ${localAvailable?'':'hidden'}><h3>Im eigenen Browser</h3><p>YouSound Local verwendet dieselbe Bibliothek, Anmeldung und Einstellungen unter <strong>http://127.0.0.1:8765</strong>.</p><div class="server-row"><button class="option" id="openLocalServer">YouSound Local öffnen</button><button class="option" id="serverAutostart">Autostart wird geprüft …</button></div></section>`;
 const refresh=(selector)=>{storeSettings();showSettings(selector)};
 modal.querySelectorAll('[data-theme-option]').forEach(b=>b.onclick=()=>{
   state.settings.theme=b.dataset.themeOption;refresh(`[data-theme-option="${b.dataset.themeOption}"]`);
 });
 modal.querySelectorAll('[data-accent]').forEach(b=>b.onclick=()=>{
   state.settings.accentMode='fixed';state.settings.accent=b.dataset.accent;refresh(`[data-accent="${b.dataset.accent}"]`);
 });
 $('#randomAccent').onclick=()=>{
   if(random){state.settings.accent=state.settings.lastRandomAccent||DEFAULT_ACCENT;state.settings.accentMode='fixed'}
   else{state.settings.accentMode='random';chooseRandomAccent()}
   refresh('#randomAccent');
 };
 modal.querySelectorAll('[data-tone-option]').forEach(b=>b.onclick=()=>{state.settings.surfaceTone=b.dataset.toneOption;refresh(`[data-tone-option=\"${b.dataset.toneOption}\"]`)});
 $('#translucentOption').onclick=()=>{state.settings.translucentUI=!state.settings.translucentUI;refresh('#translucentOption')};
 $('#priorityOption').onclick=()=>{state.settings.priorityEnabled=!state.settings.priorityEnabled;renderPriorities();refresh('#priorityOption')};
 $('#openCarPreview').onclick=()=>showCarPreview();
 $('#openDiagnosticLog').onclick=()=>Promise.resolve(api('open_log_folder')).catch(err=>{logIssue('open-log-folder',err);toast('Protokollordner konnte nicht geöffnet werden.')});
 $('#checkUpdates').onclick=async()=>{
   const status=$('#updateCheckStatus');
   status.textContent='Suche nach Updates …';
   try{
     updateDismissed=false;
     const release=await makeRequest('check_update');
     status.textContent=release.available?`Version ${release.version} ist verfügbar.`:'YouSound ist aktuell.';
     if(release.available)showUpdateNotice(release);
   }catch(error){status.textContent='Die Suche ist fehlgeschlagen. Bitte später erneut versuchen.';logIssue('update-check',error,'')}
 };
 $('#historySyncOption').onclick=()=>{state.settings.historySync=state.settings.historySync===false;refresh('#historySyncOption')};
 $('#animationOption').onclick=()=>{state.settings.animations=state.settings.animations===false;refresh('#animationOption')};
 $('#glowOption').onclick=()=>{state.settings.lyricGlow=state.settings.lyricGlow===false;refresh('#glowOption')};
 $('#sidebarVisibilityOption').onclick=()=>{setSidebarVisible(state.settings.sidebarVisible===false);showSettings('#sidebarVisibilityOption')};
 $('#splitArrowOption').onclick=()=>{state.settings.splitViewArrow=!state.settings.splitViewArrow;applyLayoutSettings();refresh('#splitArrowOption')};
 $('#autoQueueOption').onclick=()=>{state.settings.autoQueue=state.settings.autoQueue===false;refresh('#autoQueueOption')};
 $('#visualizerOption').onclick=()=>{state.settings.visualizer=state.settings.visualizer===false;refresh('#visualizerOption')};
 $('#globalShortcuts').onclick=async()=>{state.settings.globalShortcuts=!state.settings.globalShortcuts;await api('set_global_shortcuts',state.settings.globalShortcuts);refresh('#globalShortcuts')};
 $('#miniPlayer').onclick=async()=>{closeModal();document.body.classList.add('mini-mode');await api('set_window_mode',true)};
 Promise.resolve(api('discord_configuration')).then(info=>{
   if(modal.dataset.panel!=='settings')return;
   $('#discordOption').disabled=!info?.available||!info?.windows;
   $('#discordStatus').textContent=!info?.windows?'Rich Presence ist derzeit nur unter Windows verfügbar.':info?.available?'YouSound verwendet die integrierte Discord-Anwendung; keine ID-Eingabe erforderlich.':'Für diese Version fehlt noch die registrierte Discord Application-ID des Herausgebers. Erst nach Hinterlegung beim Build ist die Funktion nutzbar.';
 }).catch(()=>{});
 $('#discordOption').onclick=async()=>{
   state.settings.discordEnabled=!state.settings.discordEnabled;
   try{await api('discord_presence',state.settings.discordEnabled,'',state.currentTrack);refresh('#discordOption')}
   catch(err){state.settings.discordEnabled=false;toast(err.message)}
 };
 modal.querySelectorAll('[data-sleep]').forEach(button=>button.onclick=()=>setSleepTimer(Number(button.dataset.sleep)));
 $('#openLocalServer').onclick=()=>Promise.resolve(api('open_local_server')).catch(err=>toast(err.message));
 Promise.resolve(api('server_autostart_status')).then(value=>{
   const button=$('#serverAutostart');if(!button)return;button.textContent=value?'Autostart ausschalten':'Autostart einschalten';button.onclick=async()=>{await api('set_server_autostart',!value);showSettings('#serverAutostart')};
 }).catch(()=>{$('#serverAutostart').hidden=true});
 if(focusSelector)modal.querySelector(focusSelector)?.focus({preventScroll:true});
}
const EQ_PRESETS={
 Neutral:[0,0,0,0,0,0,0,0,0,0],
 Bass:[6,5,4,2,0,0,-1,-1,0,1],
 Rock:[4,3,1,-1,-2,1,3,4,4,3],
 Pop:[-1,1,3,4,2,0,1,3,4,2],
 Sprache:[-4,-3,-2,0,3,5,4,2,0,-2],
 Nacht:[3,2,1,0,-1,-2,-2,-1,0,1],
};
function showAudioStudio(focusSelector){
 openModal('Audio Studio','audio');
 const eq=Array.from({length:10},(_,i)=>Number(state.settings.equalizer?.[i]||0));
 state.settings.equalizer=eq;
 $('#modalBody').innerHTML=`
 <div class="audio-studio-intro"><div><h3>10-Band-Equalizer</h3><p class="explain">Jedes Band lässt sich von −12 bis +12 dB einstellen.</p></div><button class="option ${state.settings.equalizerEnabled===false?'':'on'}" id="equalizerEnabled">Equalizer ${state.settings.equalizerEnabled===false?'aus':'an'}</button></div>
 <div class="equalizer-grid equalizer-grid-wide">${EQ_FREQUENCIES.map((frequency,index)=>`<label class="equalizer-band"><span class="eq-value">${eq[index]>0?'+':''}${eq[index]} dB</span><input type="range" min="-12" max="12" step="1" value="${eq[index]}" data-eq="${index}"><small>${frequency>=1000?frequency/1000+' kHz':frequency+' Hz'}</small></label>`).join('')}</div>
 <div class="preset-row">${Object.keys(EQ_PRESETS).map(name=>`<button class="option ${state.settings.equalizerPreset===name?'on':''}" data-preset="${name}">${name}</button>`).join('')}</div>
 <div class="audio-options-grid">
  <section class="audio-card"><h3>Dynamik</h3><button class="option" id="normalizationOption">Lautstärke-Normalisierung: ${state.settings.normalization?'An':'Aus'}</button><button class="option" id="monoOption">Mono: ${state.settings.mono?'An':'Aus'}</button><button class="option" id="gaplessOption">Lückenlose Wiedergabe: ${state.settings.gapless===false?'Aus':'An'}</button></section>
  <section class="audio-card"><h3>Übergänge</h3><label>Crossfade <strong id="crossfadeValue">${Number(state.settings.crossfade)||0} s</strong><input class="wide-range" id="crossfade" type="range" min="0" max="12" step="1" value="${Number(state.settings.crossfade)||0}"></label><label>Balance <strong id="balanceValue">${Math.round((Number(state.settings.balance)||0)*100)}</strong><input class="wide-range" id="balance" type="range" min="-1" max="1" step="0.05" value="${Number(state.settings.balance)||0}"></label></section>
  <section class="audio-card"><h3>Wiedergabe</h3><label>Geschwindigkeit <strong id="rateValue">${Number(state.settings.playbackRate)||1}×</strong><input class="wide-range" id="playbackRate" type="range" min="0.5" max="2" step="0.05" value="${Number(state.settings.playbackRate)||1}"></label><button class="option" id="pitchOption">Tonhöhe beibehalten: ${state.settings.preservePitch===false?'Aus':'An'}</button></section>
  <section class="audio-card"><h3>Ausgabegerät</h3><select class="auth-input" id="audioDevice"><option value="">Systemstandard</option></select><p class="explain">Die Geräteauswahl wird angezeigt, wenn WebView2 sie unterstützt.</p></section>
 </div>`;
 const commit=()=>{setupEqualizer();applyAudioSettings();storeSettings()};
 modal.querySelectorAll('[data-eq]').forEach(slider=>slider.oninput=()=>{
   const index=Number(slider.dataset.eq),value=Number(slider.value);state.settings.equalizer[index]=value;state.settings.equalizerPreset='Benutzerdefiniert';
   slider.previousElementSibling.textContent=`${value>0?'+':''}${value} dB`;if(equalizerFilters[index])equalizerFilters[index].gain.value=value;storeSettings();
 });
 modal.querySelectorAll('[data-preset]').forEach(button=>button.onclick=()=>{state.settings.equalizer=[...EQ_PRESETS[button.dataset.preset]];state.settings.equalizerPreset=button.dataset.preset;commit();showAudioStudio(`[data-preset="${button.dataset.preset}"]`)});
 $('#equalizerEnabled').onclick=()=>{state.settings.equalizerEnabled=state.settings.equalizerEnabled===false;commit();showAudioStudio('#equalizerEnabled')};
 $('#normalizationOption').onclick=()=>{state.settings.normalization=!state.settings.normalization;commit();showAudioStudio('#normalizationOption')};
 $('#monoOption').onclick=()=>{state.settings.mono=!state.settings.mono;commit();showAudioStudio('#monoOption')};
 $('#gaplessOption').onclick=()=>{state.settings.gapless=state.settings.gapless===false;commit();showAudioStudio('#gaplessOption')};
 $('#pitchOption').onclick=()=>{state.settings.preservePitch=state.settings.preservePitch===false;commit();showAudioStudio('#pitchOption')};
 $('#crossfade').oninput=e=>{state.settings.crossfade=Number(e.target.value);$('#crossfadeValue').textContent=`${e.target.value} s`;storeSettings()};
 $('#balance').oninput=e=>{state.settings.balance=Number(e.target.value);$('#balanceValue').textContent=String(Math.round(Number(e.target.value)*100));commit()};
 $('#playbackRate').oninput=e=>{state.settings.playbackRate=Number(e.target.value);$('#rateValue').textContent=`${Number(e.target.value).toFixed(2).replace(/0$/,'')}×`;commit()};
 const deviceSelect=$('#audioDevice');
 if(navigator.mediaDevices?.enumerateDevices&&typeof audio.setSinkId==='function')navigator.mediaDevices.enumerateDevices().then(devices=>{
   for(const [index,device] of devices.filter(item=>item.kind==='audiooutput').entries()){
     const option=document.createElement('option');option.value=device.deviceId;option.textContent=device.label||`Audio-Ausgang ${index+1}`;option.selected=device.deviceId===state.settings.audioDevice;deviceSelect.append(option);
   }
 }).catch(()=>{});else deviceSelect.disabled=true;
 deviceSelect.onchange=async()=>{try{await audio.setSinkId(deviceSelect.value);state.settings.audioDevice=deviceSelect.value;storeSettings()}catch(err){logIssue('audio-device',err);toast('Ausgabegerät konnte nicht gewechselt werden.')}};
 if(focusSelector)modal.querySelector(focusSelector)?.focus({preventScroll:true});
}
function storeSettings(){
 scheme();
 const copy={...state.settings};
 settingsWrite=settingsWrite.then(()=>api('save_settings',copy))
   .catch(err=>{logIssue('save-settings',err);toast('Einstellungen konnten nicht gespeichert werden.');});
}
function setExpanded(open,tab=state.playerTab){
 if(open===state.expanded)return;
 closeContextMenu();
 const interrupted=playerTransition.length>0;
 const liveFrames=interrupted?[view,expanded].map(el=>{
   const {opacity,transform}=getComputedStyle(el);
   return {opacity,transform};
 }):[];
 playerTransition.forEach(animation=>animation.cancel());
 state.expanded=open;
 view.inert=open;
 expanded.inert=!open;
 $('#expandPlayer').setAttribute('aria-expanded',String(open));
 $('#playerSplitToggle').setAttribute('aria-expanded',String(open));
 setIcon($('#playerSplitToggle'),open?'chevronDown':'chevronUp',open?'Splitview schließen':'Splitview öffnen');
 $('#expandPlayer').title=open?'Großen Player schließen':'Großen Player öffnen';
 $('#expandPlayer').setAttribute('aria-label',$('#expandPlayer').title);
 if(open){syncExpanded();showPlayerTab(tab)}
 const finish=()=>{
   expanded.hidden=!open;
   view.hidden=open;
   playerTransition=[];
 };
 if(document.body.classList.contains('reduce-motion')||matchMedia('(prefers-reduced-motion: reduce)').matches){finish();return}
 view.hidden=false;
 expanded.hidden=false;
 const pageUp={opacity:1,transform:'translateY(0) scale(1)'};
 const pageBack={opacity:.25,transform:'translateY(-8px)'};
 const playerUp={opacity:1,transform:'translateY(0) scale(1)'};
 const playerDown={opacity:0,transform:'translateY(10px)'};
 const timing={duration:open?195:155,easing:'cubic-bezier(.22,.78,.23,1)',fill:'both'};
 const transitions=[
   view.animate([liveFrames[0]||(open?pageUp:pageBack),open?pageBack:pageUp],timing),
   expanded.animate([liveFrames[1]||(open?playerDown:playerUp),open?playerUp:playerDown],timing)
 ];
 playerTransition=transitions;
 Promise.all(transitions.map(animation=>animation.finished)).then(()=>{
   if(playerTransition!==transitions)return;
   finish();
   transitions.forEach(animation=>animation.cancel());
 }).catch(()=>{});
}
function closeExpanded(){
 setExpanded(false);
 $('#expandPlayer').focus({preventScroll:true});
}
function syncExpanded(){
 const t=state.currentTrack;
 if(!t)return;
 $('#expandedArt').src=coverUrl(t.cover,1024);
 $('#expandedTitle').textContent=t.title;
 $('#expandedArtist').textContent=t.artist;

}
function showPlayerTab(tab){
 closeContextMenu();
 state.playerTab=tab;
 const lyrics=tab==='lyrics';
 $('#playerQueueTab').setAttribute('aria-pressed',String(!lyrics));
 $('#playerLyricsTab').setAttribute('aria-pressed',String(lyrics));
 $('#playerQueuePanel').hidden=lyrics;
 $('#playerLyricsPanel').hidden=!lyrics;
 if(lyrics)renderLyrics();else renderPlayerQueue();
}
function playerRows(tracks,active=-1,draggable=false){
 return tracks.map((track,i)=>`<button class="player-row" type="button" data-idx="${i}" ${draggable?'draggable="true"':''} ${i===active?'aria-current="true"':''}>
   <img src="${escapeHTML(coverUrl(track.cover))}" loading="lazy" draggable="false" alt="">
   <span><strong>${escapeHTML(track.title)}</strong><small>${escapeHTML(track.artist)}</small></span>
   <small>${track.duration?niceTime(track.duration):''}</small>
 </button>`).join('');
}
function renderPlayerQueue(){
 const list=$('#playerQueueList'), tracks=state.queue;
 $('#clearPlayerQueue').disabled=!tracks.length;
 list.innerHTML=tracks.length?playerRows(tracks,state.index,true):'<p class="explain">Die Warteschlange ist leer.</p>';
 bindTrackList(list,tracks,true);
 const current=state.currentTrack;
 if(!current){
   $('#playerSuggestions').textContent='Starte einen Titel, um Vorschläge zu sehen.';
   return;
 }
 if(state.suggestions===null){
   const nonce=state.playbackNonce, generation=authGeneration;
   state.suggestions={status:'loading',tracks:[]};
   makeRequest('recommendations',current.id).then(items=>{
     if(nonce!==state.playbackNonce||generation!==authGeneration)return;
     state.suggestions={status:'ready',tracks:rankRecommendations(items)};
   }).catch(()=>{
     if(nonce!==state.playbackNonce||generation!==authGeneration)return;
     state.suggestions={status:'error',tracks:[]};
   }).finally(()=>{
     if(nonce===state.playbackNonce&&generation===authGeneration&&state.expanded&&state.playerTab==='queue')renderPlayerSuggestions();
   });
 }
 renderPlayerSuggestions();
}
function renderPlayerSuggestions(){
 const container=$('#playerSuggestions'), {status,tracks}=state.suggestions;
 const rows=tracks.map((track,i)=>`<div class="suggestion-row">
   ${playerRows([track])}<button class="icon-button suggestion-add" type="button" data-add="${i}" title="Zur Warteschlange hinzufügen" aria-label="${escapeHTML(track.title)} zur Warteschlange hinzufügen">＋</button>
 </div>`);
 container.innerHTML=tracks.length?rows.join(''):`<p class="explain">${{
   loading:'Vorschläge werden geladen …',ready:'Für diesen Titel gibt es keine Vorschläge.',error:'Vorschläge konnten nicht geladen werden.'
 }[status]}</p>`;
 container.querySelectorAll('.player-row').forEach((row,i)=>{
   row.onclick=()=>playTrack(tracks,i);
   bindContextMenu(row,()=>trackMenu(tracks[i]));
 });
 container.querySelectorAll('.suggestion-add').forEach(button=>button.onclick=()=>addToQueue(tracks[Number(button.dataset.add)]));
}
function updateProgress(){
 const duration=PlaybackLogic.validDuration(audio.duration)||state.currentTrack?.duration||0;
 const pos=duration>0?Math.round(audio.currentTime/duration*1000):0;
 $('#currentTime').textContent=niceTime(audio.currentTime);
 if(duration>0)$('#totalTime').textContent=niceTime(duration);
 $('#seek').value=String(pos);
 $('#seek').style.setProperty('--seek-percent',`${Math.max(0,Math.min(100,pos/10))}%`);
 highlightLyrics();
}
function updateBufferedRanges(){
 const bar=$('#bufferedRanges');
 const duration=PlaybackLogic.validDuration(audio.duration);
 const segments=document.createDocumentFragment();
 if(duration){
   for(let index=0;index<audio.buffered.length;index++){
     const start=Math.max(0,Math.min(1,audio.buffered.start(index)/duration));
     const end=Math.max(start,Math.min(1,audio.buffered.end(index)/duration));
     const segment=document.createElement('span');
     segment.style.left=`${start*100}%`;
     segment.style.width=`${(end-start)*100}%`;
     segments.append(segment);
   }
 }
 bar.replaceChildren(segments);
}
for(const event of ['progress','durationchange','emptied','loadedmetadata'])audio.addEventListener(event,updateBufferedRanges);
function setAccount(info){
 account=info||null;
 const label=checkingSession?'Konto wird geprüft …':account?.name||(sessionPresent?'Gespeicherte Sitzung':'Konto verbinden');
 const button=$('#authBtn');
 button.title=label;
 button.setAttribute('aria-label',label);
 button.classList.toggle('connected',Boolean(state.authenticated));
}
function refreshAccountContent(){
 state.sections=[];
 state.suggestions=null;
 if(state.page==='home')loadHome();
 if(state.expanded&&state.playerTab==='queue')renderPlayerQueue();
}
function syncAuthAction(){
 for(const id of ['browserConnect','oauthConnect','importAuth','disconnect']){
   const button=$('#'+id);
   if(button)button.disabled=authAction!==null||checkingSession;
 }
 const cancel=$('#cancelBrowserConnect');
 if(cancel)cancel.hidden=authAction!=='browser_login';
 const status=$('#oauthStatus');
 if(status)status.textContent=authProgress;
}
async function connectAccount(mode,...args){
 if(authAction||sessionPresent||checkingSession)return;
 authAction=mode;
   authProgress=mode==='import_auth'?'Sitzung wird geprüft …':'Internes Anmeldefenster wird vorbereitet …';
 syncAuthAction();
 try{
   const result=await makeRequest(mode,...args);
   authGeneration++;
   state.authenticated=true;
   sessionPresent=true;
   state.playlists=[];
   state.likes.clear();state.ratings={};state.accountHistory=[];
   updateLike(false);
   setAccount(result.account);
   refreshAccountContent();
   if(modal.dataset.panel==='auth')closeModal();
   loadPlaylists();loadAccountHistory();syncLikedSongIds();
   toast('YouTube Music verbunden');
   authProgress='';
 }catch(err){
   logIssue('account-login',err);
   authProgress=isTechnicalError(err.message)?'Anmeldung fehlgeschlagen. Technische Details im YouSound-Log.':err.message;
   if(modal.dataset.panel!=='auth')toast(authProgress);
 }finally{
   authAction=null;
   if(modal.dataset.panel==='auth')syncAuthAction();
 }
}
function showAuth(){
 openModal(sessionPresent?'Dein YouTube-Music-Konto':'YouTube Music verbinden','auth');
 if(sessionPresent){
   const description=checkingSession?'YouSound prüft die gespeicherte Sitzung …':state.authenticated?'Mit YouTube Music verbunden.':'Die gespeicherte Sitzung konnte nicht bestätigt werden.';
   $('#modalBody').innerHTML=`<h3>${escapeHTML(account?.name||'YouTube Music')}</h3>
     <p class="explain">${description}</p>
     <button class="option" id="disconnect">Konto trennen</button>
     <div class="explain auth-status" id="oauthStatus" role="status"></div>`;
   $('#disconnect').onclick=disconnectAccount;
   syncAuthAction();
   return;
 }
 $('#modalBody').innerHTML=`
 <div class="explain"><p>YouSound öffnet ein eigenes internes Fenster für YouTube Music. Melde dich dort an; sobald YouTube Music dein Konto bestätigt, wird das Fenster automatisch geschlossen und die Sitzung übernommen.</p></div>
 <div class="auth-actions">
   <button class="cta" id="browserConnect">Intern anmelden</button>
   <button class="option" id="cancelBrowserConnect" hidden>Anmeldung abbrechen</button>
 </div>
 <div class="explain auth-status" id="oauthStatus" role="status"></div>
 <details class="auth-alternative"><summary>Sitzung aus deinem Standardbrowser importieren</summary>
 <p class="explain">Melde dich im Browser bei YouTube Music an. Öffne mit F12 den Reiter „Netzwerk“ und kopiere die Request-Header einer erfolgreichen POST-Anfrage an <strong>browse</strong>. Die Header enthalten sensible Sitzungsdaten.</p>
 <button class="option" id="openBrowser">YouTube Music öffnen</button>
 <textarea class="auth-raw" id="authRaw" aria-label="YouTube-Music-Request-Header" placeholder="authorization: SAPISIDHASH …&#10;cookie: …"></textarea>
 <button class="option" id="importAuth">Sitzung prüfen und verbinden</button></details>
 <details class="auth-alternative"><summary>Google OAuth mit eigener Desktop-Client-ID</summary>
 <p class="explain">Öffnet deinen Standardbrowser und benötigt eine Google-Cloud-Desktop-App mit YouTube-Berechtigung. YouTube Music kann den OAuth-Zugriff ablehnen.</p>
 <div class="field"><label for="oauthId">OAuth-Client-ID</label><input class="auth-input" id="oauthId" autocomplete="off"></div>
 <div class="field"><label for="oauthSecret">OAuth-Client-Secret</label><input class="auth-input" id="oauthSecret" type="password" autocomplete="off"></div>
 <button class="option" id="oauthConnect">OAuth starten</button></details>`;
 $('#browserConnect').onclick=()=>connectAccount('browser_login');
 $('#cancelBrowserConnect').onclick=async()=>{
   $('#cancelBrowserConnect').disabled=true;
   authProgress='Anmeldung wird abgebrochen …';
   $('#oauthStatus').textContent=authProgress;
   try{await api('cancel_browser_login')}catch(err){authProgress=err.message}
   if(modal.dataset.panel==='auth')syncAuthAction();
 };
 $('#oauthConnect').onclick=()=>connectAccount('oauth_login',$('#oauthId').value,$('#oauthSecret').value);
 $('#openBrowser').onclick=()=>api('open_login');
 $('#importAuth').onclick=()=>connectAccount('import_auth',$('#authRaw').value);
 syncAuthAction();
}
async function disconnectAccount(){
   if(authAction||checkingSession||!sessionPresent)return;
   authAction='logout';
   authProgress='Konto wird getrennt …';
   syncAuthAction();
   try{
     const result=await api('logout');
     authGeneration++;
     state.authenticated=false;
     sessionPresent=false;
     state.playlists=[];
     state.likes.clear();state.ratings={};state.accountHistory=[];
     updateLike(false);
     state.playlist=null;
     state.history=state.history.filter(item=>item.page!=='playlist');
     state.historyIndex=state.history.findLastIndex(item=>item.page===state.page);
     $('#playlistNav').innerHTML='<div class="hint">Verbinde dein Konto für deine Playlists.</div>';
     setAccount(null);
     refreshAccountContent();
     if(state.page==='library'||state.page==='playlist'||state.page==='history')navigate('library');
     else setNavigation(state.page);
     toast(result?.warning||'Lokale Sitzung gelöscht');
     authProgress='';
   }catch(err){authProgress=err.message}
   finally{
     authAction=null;
     if(modal.dataset.panel==='auth')showAuth();
   }
}
function applyLayoutSettings(){
 document.body.classList.toggle('sidebar-hidden',state.settings.sidebarVisible===false);
 $('#sidebarToggle').setAttribute('aria-pressed',String(state.settings.sidebarVisible!==false));
 const label=state.settings.sidebarVisible===false?'Seitenleiste einblenden':'Seitenleiste ausblenden';
 $('#sidebarToggle').title=label;
 $('#sidebarToggle').setAttribute('aria-label',label);
 $('#playerSplitToggle').hidden=state.settings.splitViewArrow!==true;
}
function setSidebarVisible(show){
 state.settings.sidebarVisible=Boolean(show);
 applyLayoutSettings();
 storeSettings();
}
const staticIcons={
 closeModal:['close','Dialog schließen'],collapsePlayer:['close','Großen Player schließen'],
 backBtn:['back','Zurück'],forwardBtn:['forward','Vorwärts'],refreshLists:['refresh','Playlists aktualisieren'],
 addSidebarPlaylist:['plus','Playlist erstellen'],sidebarToggle:['sidebar','Seitenleiste ein-/ausblenden'],
 settingsBtn:['settings','Einstellungen'],authBtn:['account','Konto verbinden'],audioSettingsBtn:['audio','Audio Studio'],songMoreBtn:['more','Optionen für den aktuellen Titel'],playerSplitToggle:['chevronUp','Splitview öffnen'],
 shuffleBtn:['shuffle','Zufallswiedergabe'],
 previousBtn:['previous','Vorheriger Titel'],nextBtn:['next','Nächster Titel'],
 repeatBtn:['repeat','Wiederholen aus'],muteBtn:['volume','Stummschalten'],
};
for(const [id,[name,label]] of Object.entries(staticIcons))setIcon($('#'+id),name,label);
updateLike(false);
updatePlaybackControls();
$('#nav').querySelectorAll('button').forEach(b=>b.onclick=()=>navigate(b.dataset.page));
$('#search').addEventListener('input',e=>{
 clearTimeout(searchTimer);
 const query=e.target.value.trim();
 searchTimer=setTimeout(()=>performSearch(query),280);
});
$('#search').addEventListener('keydown',e=>{
 if(e.key==='Enter'){clearTimeout(searchTimer);performSearch(e.target.value.trim())}
});
document.addEventListener('keydown',e=>{
 if(e.ctrlKey&&e.key.toLowerCase()==='k'&&!modal.open&&!state.expanded){
   e.preventDefault();$('#search').focus();$('#search').select();
 }
 if(!modal.open&&state.expanded&&e.key==='Escape'){e.preventDefault();closeExpanded()}
 if(!modal.open&&e.code==='Space'&&!e.target.closest('input, textarea, button, summary, a')){
   e.preventDefault();togglePlay();
 }
});
{
 const dialog=modal, close=closeModal;
 let pointerOnBackdrop=false;
 dialog.addEventListener('pointerdown',e=>{pointerOnBackdrop=e.target===dialog});
 dialog.addEventListener('click',e=>{if(pointerOnBackdrop&&e.target===dialog)close();pointerOnBackdrop=false});
 dialog.addEventListener('cancel',e=>{e.preventDefault();close()});
}
$('#expandPlayer').onclick=()=>setExpanded(!state.expanded);
$('#collapsePlayer').onclick=closeExpanded;
$('#playerSplitToggle').onclick=()=>setExpanded(!state.expanded);
$('#songMoreBtn').onclick=e=>openContextMenu(e,trackMenu(state.currentTrack),true);
$('#addSidebarPlaylist').onclick=()=>state.authenticated?showCreatePlaylist():showAuth();
$('#sidebarToggle').onclick=()=>setSidebarVisible(state.settings.sidebarVisible===false);
$('#clearPlayerQueue').onclick=clearQueue;
$('#playerQueueTab').onclick=()=>showPlayerTab('queue');
$('#playerLyricsTab').onclick=()=>showPlayerTab('lyrics');
$('#player').onclick=e=>{
 if(!e.target.closest('button, input, .progress'))setExpanded(!state.expanded);
};
$('#player').ondblclick=async()=>{if(document.body.classList.contains('mini-mode')){document.body.classList.remove('mini-mode');await api('set_window_mode',false)}};
$('#playBtn').onclick=togglePlay;$('#previousBtn').onclick=()=>nextTrack(-1);$('#nextBtn').onclick=()=>nextTrack(1);$('#seek').oninput=e=>{$('#seek').style.setProperty('--seek-percent',`${Number(e.target.value)/10}%`);const target=PlaybackLogic.seekTarget(Number(e.target.value)/1000,audio.duration);if(target!==null)audio.currentTime=target};$('#volume').oninput=e=>{audio.volume=Number(e.target.value)/100;persistQueue()};$('#volume').onchange=()=>{state.settings.volume=Number($('#volume').value);storeSettings()};$('#muteBtn').onclick=()=>{
 audio.muted=!audio.muted;
 setIcon($('#muteBtn'),audio.muted?'muted':'volume',audio.muted?'Ton einschalten':'Stummschalten');
};
function setShuffle(enabled){
 state.shuffle=enabled;
 state.shuffleHistory=[];
 $('#shuffleBtn').classList.toggle('active',state.shuffle);
 $('#shuffleBtn').setAttribute('aria-pressed',String(state.shuffle));
}
$('#shuffleBtn').onclick=()=>setShuffle(!state.shuffle);
$('#repeatBtn').onclick=()=>{
 state.repeat=state.repeat==='off'?'all':state.repeat==='all'?'one':'off';
 const label={off:'Wiederholen aus',all:'Playlist wiederholen',one:'Titel wiederholen'}[state.repeat];
 $('#repeatBtn').classList.toggle('active',state.repeat!=='off');
 setIcon($('#repeatBtn'),state.repeat==='one'?'repeatOne':'repeat',label);
};
$('#likeBtn').onclick=()=>setSongRating(state.currentTrack,'LIKE');
$('#dislikeBtn').onclick=()=>setSongRating(state.currentTrack,'DISLIKE');
if('mediaSession' in navigator){
 const handlers={play:()=>{if(audio.paused)togglePlay()},pause:()=>{manualPause=true;audio.pause()},previoustrack:()=>nextTrack(-1),nexttrack:()=>nextTrack(1),seekto:e=>{if(Number.isFinite(e.seekTime)&&Number.isFinite(audio.duration))audio.currentTime=Math.max(0,Math.min(e.seekTime,audio.duration))},seekbackward:e=>{audio.currentTime=Math.max(0,audio.currentTime-(e.seekOffset||10))},seekforward:e=>{if(Number.isFinite(audio.duration))audio.currentTime=Math.min(audio.duration,audio.currentTime+(e.seekOffset||10))}};
 for(const [action,fn] of Object.entries(handlers))try{navigator.mediaSession.setActionHandler(action,fn)}catch(_){}
}
$('#settingsBtn').onclick=()=>showSettings();
$('#audioSettingsBtn').onclick=()=>showAudioStudio();
$('#authBtn').onclick=showAuth;
bindContextMenu($('.playing-info'),()=>trackMenu(state.currentTrack));
$('#closeModal').onclick=closeModal;
$('#refreshLists').onclick=loadPlaylists;
$('#backBtn').onclick=()=>moveHistory(-1);
$('#forwardBtn').onclick=()=>moveHistory(1);
async function start(){
 try{
   const init=await api('initial');
   audioBase=init?.audioBase||audioBase;
   localAvailable=init?.localAvailable!==false;
   if(init){
     state.settings={...state.settings,...init.settings};sessionPresent=Boolean(init.authenticated);
     applyLayoutSettings();renderPriorities();
     if(!Array.isArray(state.settings.equalizer)||state.settings.equalizer.length!==10){
       const old=Array.isArray(state.settings.equalizer)?state.settings.equalizer:[];
       state.settings.equalizer=old.length===5?[0,old[0]||0,0,old[1]||0,0,old[2]||0,0,old[3]||0,0,old[4]||0]:Array(10).fill(0);
     }
     if(Array.isArray(state.settings.savedQueue)){
       state.queue=state.settings.savedQueue.filter(track=>track?.id&&track?.title).slice(0,500);
       state.index=Math.min(state.queue.length-1,Math.max(-1,Number(state.settings.savedQueueIndex??-1)));
       state.currentTrack=state.queue[state.index]||null;
       if(state.currentTrack){
         $('#playerTitle').textContent=state.currentTrack.title;$('#playerArtist').textContent=state.currentTrack.artist;$('#playerCover').src=coverUrl(state.currentTrack.cover,360);
         $('#songMoreBtn').disabled=false;
         renderPriorities();
         const restoredId=state.currentTrack.id;
         makeRequest('stream',restoredId,false,false,true).catch(()=>{});
       }
     }
     if(Number.isFinite(Number(state.settings.volume))){$('#volume').value=String(state.settings.volume);audio.volume=Number(state.settings.volume)/100}
     audio.playbackRate=Math.max(.5,Math.min(2,Number(state.settings.playbackRate)||1));audio.preservesPitch=state.settings.preservePitch!==false;
     if(state.settings.globalShortcuts)Promise.resolve(api('set_global_shortcuts',true)).catch(()=>{});
   }
 }catch(err){toast('Desktop-Verbindung fehlt. Bitte über main.pyw starten.')}
 if(state.settings.accentMode==='random'){chooseRandomAccent();storeSettings()}
 else scheme();
 applyLayoutSettings();renderPriorities();
 checkingSession=sessionPresent;
 setAccount(null);
 if(modal.dataset.panel==='auth')showAuth();
 if(state.historyIndex<0)navigate('home');
 loadOfflineLibrary();
 if(!checkingSession)return;
 try{
   const status=await makeRequest('auth_status');
   state.authenticated=Boolean(status.authenticated);
   account=status.account||null;
   if(state.authenticated){loadPlaylists();loadAccountHistory();syncLikedSongIds()}
   else toast('Die gespeicherte Sitzung konnte nicht bestätigt werden. Unter „Konto“ kannst du sie trennen.');
 }catch(err){
   logIssue('account-check',err);toast('Kontoüberprüfung fehlgeschlagen.');
 }finally{
   checkingSession=false;
   setAccount(account);
   if(modal.dataset.panel==='auth')showAuth();
   if(state.page==='home'&&state.sections.length){renderHome();discoverFromHome()}
   if(state.page==='library')renderLibrary();
 }
}
let started=false;
let updateDismissed=false;
function showUpdateNotice(release){
 $('#updateTitle').textContent=`YouSound ${release.version} ist verfügbar`;
 $('#updateMessage').textContent='Der Installer wird nach deiner Bestätigung von GitHub geladen und geöffnet.';
 $('#updateNotice').hidden=false;
}
async function checkForUpdates(){
 try{
   const release=await makeRequest('check_update');
   if(!release.available||updateDismissed)return;
   showUpdateNotice(release);
 }catch(error){logIssue('update-check',error,'')}
}
$('#updateLater').onclick=()=>{updateDismissed=true;$('#updateNotice').hidden=true};
$('#updateInstall').onclick=async()=>{
 const button=$('#updateInstall');
 button.disabled=true;
 $('#updateMessage').textContent='Update wird heruntergeladen und überprüft …';
 try{
   await makeRequest('install_update');
   $('#updateNotice').hidden=true;
   toast('Der Installer wurde geöffnet.');
 }catch(error){
   logIssue('update-install',error,'');
   $('#updateMessage').textContent='Das Update konnte nicht gestartet werden. Bitte versuche es erneut.';
 }finally{button.disabled=false}
};
function startOnce(){if(started)return;started=true;start();checkForUpdates();setInterval(checkForUpdates,6*60*60*1000)}
window.addEventListener('pywebviewready',startOnce);
if(browserMode||window.pywebview?.api)startOnce();
