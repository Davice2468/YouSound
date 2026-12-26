'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('fs'),vm=require('vm'),path=require('path');
const html=fs.readFileSync(path.resolve(__dirname,'../app/web/android-auto-preview.html'),'utf8');
const script=html.match(/<script>([\s\S]*?)<\/script>/)?.[1];
class Element {
 constructor(id=''){this.id=id;this.children=[];this.style={setProperty:(name,value)=>{this.style[name]=value},getPropertyValue:(name)=>this.style[name]||''};this.attributes={};this.scrollTop=0;this.clientHeight=260;this.scrollHeight=1600;this.hidden=false;this.checked=false;this.disabled=false;this.value='0';this.textContent='';this.className=''}
 set innerHTML(value){this._html=value;this.children=[]}
 get innerHTML(){return this._html||''}
 append(child){this.children.push(child)}
 replaceChildren(){this.children=[]}
 setAttribute(name,val){this.attributes[name]=val}
 scrollBy({top}){this.scrollTop=Math.max(0,Math.min(this.scrollHeight-this.clientHeight,this.scrollTop+top));this.onscroll?.()}
}
function environment(){
 const ids=[...html.matchAll(/\bid="([^"]+)"/g)].map(x=>x[1]);const elements=new Map(ids.map(id=>[id,new Element(id)]));
 const prefs=new Map();const doc={getElementById:(id)=>elements.get(id),createElement:(tag)=>new Element(tag),addEventListener:()=>{}};
 class ImageMock {set src(src){this._src=src}}
 const env=vm.createContext({window:{addEventListener:()=>{}},document:doc,Image:ImageMock,console,Date,Math,encodeURIComponent,localStorage:{getItem:k=>prefs.get(k)??null,setItem:(k,v)=>prefs.set(k,v)},setInterval:()=>{}});
 new vm.Script(script,{filename:'android-auto-preview.js'}).runInContext(env);
 return{elements,prefs,env,e:id=>elements.get(id)};
}
test('the test preview presents 9 playlists and lets us scroll 44 songs',()=>{
 const d=environment();assert.equal(d.e('playlists').children.length,9);
 d.e('playlists').children[8].onclick();assert.equal(d.e('tracks').children.length,44);
 d.e('scrollDown').onclick();assert.ok(d.e('tracks').scrollTop>0);
});
test('lyrics are unavailable in driving mode but can automatically replace the cover when parked',()=>{
 const d=environment();assert.equal(d.e('showLyrics').disabled,true);
 d.e('settingsBtn').onclick();d.e('parked').checked=true;d.e('parked').onchange();
 d.e('autoLyrics').checked=true;d.e('autoLyrics').onchange();
 assert.equal(d.e('enableLyrics').checked,true);
 d.e('next').onclick();assert.equal(d.e('lyrics').hidden,false);assert.equal(d.e('nowCover').hidden,true);
 assert.equal(d.prefs.get('aurora.auto.autoLyrics'),'true');
 d.e('parked').checked=false;d.e('parked').onchange();assert.equal(d.e('lyrics').hidden,true);
});
test('album art, title and background adapt to selected track',()=>{
 const d=environment();const first=d.e('nowTitle').textContent;
 d.e('next').onclick();assert.notEqual(d.e('nowTitle').textContent,first);
 assert.match(d.e('screen').style['--song-a'],/^#/);
 d.e('coverGradient').checked=false;d.e('coverGradient').onchange();assert.equal(d.e('screen').style['--song-a'],'#15182b');
});
